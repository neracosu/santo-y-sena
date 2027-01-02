// Identidad del agente (dispositivo.json) y cliente del relevo (relevo/src/servidor.ts).
// El agente es dueno de su buzon con su llave Ed25519; el id del buzon es b64u(pkAgente) (11.4, 11.8).
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import {
  azar, b64u, concatenar, deB64u, firmaNueva, firmar, hpkeNuevoDesde, sha256, verificar, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { sellarRegistro } from '@santo-y-sena/nucleo/buzon';
import { escribirAtomico600 } from './telefonos.js';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

export type Dispositivo = {
  /** id del buzon del agente en el relevo: b64u(pkAgente), 43 caracteres */
  buzon: string;
  /** Ed25519: se presenta ante el relevo */
  firma: { publica: Bytes; privada: Bytes };
  /** X25519 del agente para HPKE (pkAgente / skAgente) */
  pkAgente: Bytes;
  parAgente: CryptoKeyPair;
};

export class ErrorDispositivo extends Error {
  constructor(m = 'El archivo de identidad del agente (dispositivo.json) no es válido.') {
    super(m);
    this.name = 'ErrorDispositivo';
  }
}

type ArchivoDispositivo = { version: 1; ed25519: string; ed25519Publica: string; x25519: string; buzon: string };

function bytes32(s: unknown): Bytes {
  if (typeof s !== 'string') throw new ErrorDispositivo();
  let b: Bytes;
  try {
    b = deB64u(s);
  } catch {
    throw new ErrorDispositivo();
  }
  if (b.length !== 32) throw new ErrorDispositivo();
  return b;
}

async function leerDispositivo(ruta: string): Promise<Dispositivo> {
  // contiene llaves privadas: si alguien abrio sus permisos, no se usa
  if ((statSync(ruta).mode & 0o077) !== 0) {
    throw new ErrorDispositivo('dispositivo.json tiene permisos abiertos; debe ser 600 y del usuario santo.');
  }
  let j: Partial<ArchivoDispositivo>;
  try {
    j = JSON.parse(readFileSync(ruta, 'utf8')) as Partial<ArchivoDispositivo>;
  } catch {
    throw new ErrorDispositivo();
  }
  if (j.version !== 1) throw new ErrorDispositivo();
  const privada = bytes32(j.ed25519);
  const publica = bytes32(j.ed25519Publica);
  // la publica guardada debe ser la de la privada
  const prueba = utf8('SyS v1 relevo dispositivo');
  if (!verificar(publica, prueba, firmar(privada, prueba))) throw new ErrorDispositivo();
  const ikm = bytes32(j.x25519);
  try {
    const x = await hpkeNuevoDesde(ikm);
    if (j.buzon !== b64u(x.publica)) throw new ErrorDispositivo();
    return { buzon: j.buzon, firma: { publica, privada }, pkAgente: x.publica, parAgente: x.par };
  } finally {
    ikm.fill(0);
  }
}

/** Lee la identidad del agente; si no existe, la crea (600, sin pisar otra que aparezca a la vez). */
export async function cargarDispositivo(ruta: string): Promise<Dispositivo> {
  if (existsSync(ruta)) return leerDispositivo(ruta);
  const f = firmaNueva();
  const ikm = azar(32);
  const x = await hpkeNuevoDesde(ikm);
  const archivo: ArchivoDispositivo = {
    version: 1,
    ed25519: b64u(f.privada),
    ed25519Publica: b64u(f.publica),
    x25519: b64u(ikm),
    buzon: b64u(x.publica),
  };
  ikm.fill(0);
  try {
    await escribirAtomico600(ruta, utf8(JSON.stringify(archivo) + '\n'), { sinPisar: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return leerDispositivo(ruta);
    throw e;
  }
  return { buzon: archivo.buzon, firma: f, pkAgente: x.publica, parAgente: x.par };
}

// ---------- cliente ----------

type Motivo = { paso: string; hacer: string };
const AVISAR = 'Si sigue igual, avísale a quien administra el relevo.';
const HORA = 'Revisa que la hora de este servidor esté bien y vuelve a intentar.';
const SIN_ALTA: Motivo = { paso: 'falta dar de alta este servidor', hacer: 'Para arreglarlo, vuelve a correr instalar.sh como administrador de este servidor.' };
const MOTIVOS: ReadonlyMap<string | undefined, Motivo> = new Map([
  ['alta-cerrada', SIN_ALTA],
  ['ritmo', { paso: 'el relevo recibió demasiados pedidos seguidos', hacer: 'Espera un rato, que puede ser de hasta una hora, y vuelve a intentar.' }],
  ['lleno-total', { paso: 'el relevo está lleno', hacer: `Vuelve a intentar más tarde. ${AVISAR}` }],
  ['lleno', { paso: 'tu teléfono tiene demasiados mensajes sin leer', hacer: 'Abre la app en tu teléfono y vuelve a intentar.' }],
  ['cupo', { paso: 'el relevo no tiene lugar en este momento', hacer: `Abre la app en tu teléfono, espera unos minutos y vuelve a intentar. ${AVISAR}` }],
  ['no-existe', { paso: 'tu teléfono no está conectado al relevo', hacer: 'Abre la app en tu teléfono y vuelve a intentar.' }],
  ['sin-respaldo', { paso: 'el relevo no reconoció a tu teléfono', hacer: 'Abre la app en tu teléfono y vuelve a intentar.' }],
  ['viejo', { paso: 'el relevo ya tiene una lista de teléfonos más nueva', hacer: HORA }],
  ['otra-llave', { paso: 'el relevo tiene anotado a este servidor con otra llave', hacer: 'Avísale a quien administra el relevo.' }],
]);

/** Que paso y que hacer, en llano, cuando el relevo contesto que no. `paso` va en minuscula y sin punto. */
export function motivoRelevo(e: ErrorRelevo): Motivo {
  const m = MOTIVOS.get(e.codigo);
  if (m) return m;
  if (e.estado === 401) return { paso: 'el relevo no aceptó la firma de este servidor', hacer: HORA };
  if (e.estado >= 500) return { paso: 'el relevo tuvo un error', hacer: `Espera unos minutos y vuelve a intentar. ${AVISAR}` };
  return { paso: `el relevo no aceptó el pedido (respondió ${e.estado})`, hacer: `Vuelve a intentar. ${AVISAR}` };
}

export const conMayuscula = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export class ErrorRelevo extends Error {
  /**
   * @param estado codigo HTTP de la respuesta, o 0 si no hubo respuesta
   * @param quizaLlego sin respuesta, si el pedido pudo haber llegado al relevo (se despacho y se corto o
   *   vencio el limite); false si la conexion ni se abrio
   * @param codigo el `codigo` del cuerpo del error, si lo trajo
   */
  constructor(
    readonly estado: number,
    readonly quizaLlego = false,
    readonly codigo?: string,
  ) {
    super(
      codigo === 'alta-cerrada' ? `${conMayuscula(SIN_ALTA.paso)}. ${SIN_ALTA.hacer}`
      : estado === 0 ? 'No se pudo hablar con el relevo.'
      : `El relevo respondió ${estado}${codigo === undefined ? '' : ` (${codigo})`}.`,
    );
    this.name = 'ErrorRelevo';
  }
}

/** El agente quedo registrado, pero el relevo no tomo su lista de telefonos (409 `viejo`, por ejemplo). */
export class ErrorLista extends ErrorRelevo {
  constructor(estado: number, codigo?: string) {
    super(estado, false, codigo);
    this.name = 'ErrorLista';
  }
}

// errores de una conexion ya abierta: el pedido pudo haber llegado al relevo antes del corte
const CORTE_TRAS_DESPACHAR = new Set([
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

/** Si un fetch que fallo sin respuesta pudo haber llegado: vencio el limite o la conexion se corto a mitad. */
function quizaLlego(e: unknown): boolean {
  const nombre = (e as { name?: unknown } | null)?.name;
  if (nombre === 'TimeoutError' || nombre === 'AbortError') return true;
  const c = (e as { cause?: { code?: unknown; name?: unknown } } | null)?.cause;
  if (c?.name === 'TimeoutError') return true;
  return typeof c?.code === 'string' && CORTE_TRAS_DESPACHAR.has(c.code);
}

/** Lo que el dueno de un buzon firma ante el relevo (11.8). */
export function bytesFirmaRelevo(metodo: string, ruta: string, ts: number, cuerpo: Bytes): Bytes {
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(ts), false);
  return concatenar(utf8('SyS v1 relevo'), utf8(metodo), utf8(ruta), t, sha256(cuerpo));
}

/** El `codigo` de una respuesta de error; undefined si no trae uno con su forma. Consume el cuerpo. */
async function codigoDe(r: Response): Promise<string | undefined> {
  try {
    const { codigo } = (await r.json()) as { codigo?: unknown };
    // va a parar al registro del servicio: nada que no sea una palabra
    return typeof codigo === 'string' && /^[a-z-]{1,32}$/.test(codigo) ? codigo : undefined;
  } catch {
    return undefined;
  }
}

const FORMA_EPOCA = /^[A-Za-z0-9_-]{11}$/;
/** Lo mas que la hora de las firmas puede ir por delante del reloj; el relevo admite 2 minutos. */
const ADELANTO_MAX_MS = 60_000;
const MARGEN_SONDEO_MS = 15_000;
const LIMITE_PEDIDO_MS = 15_000;
/**
 * Esperas entre reintentos cuando el relevo rechaza un deposito por ritmo (429): admite 60 por minuto de quien deja y
 * 60 por buzon de destino. Cuatro reintentos, 65 s en total: pasa una ventana de un minuto.
 */
export const REINTENTOS_TOPE_MS: readonly number[] = [5_000, 10_000, 20_000, 30_000];

const dormir = (ms: number, senal?: AbortSignal): Promise<void> =>
  new Promise((res, rej) => {
    if (senal?.aborted) return rej(senal.reason);
    const t = setTimeout(() => {
      senal?.removeEventListener('abort', alAbortar);
      res();
    }, ms);
    const alAbortar = (): void => {
      clearTimeout(t);
      rej(senal!.reason);
    };
    senal?.addEventListener('abort', alAbortar, { once: true });
  });

/** Lo que entrega una lectura del buzon. `epoca` es '' si el relevo no la dio (anterior, o buzon que desaparecio). */
export type Lectura = { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> };

/** Lo que el agente respalda: las llaves P-256 de sus telefonos y las sesiones de emparejar abiertas (`dura`, en s). */
export type ListaRespaldo = { telefonos: string[]; sesiones: Array<{ id: string; dura: number }> };

export type OpcionesCliente = {
  /** la lista de este momento, entera; null si no se pudo leer: no se manda ninguna (una vacia los daria de baja) */
  lista?: () => ListaRespaldo | null;
  /** archivo con el codigo de alta, si lo hay; se borra cuando el relevo admite al agente */
  rutaAlta?: string;
};

const FORMA_ALTA = /^[A-Za-z0-9_-]{22}$/;

export class ClienteRelevo {
  private ultimoTs = 0;
  private readonly url: string;
  // registro y respaldo: lo que hace falta lo pone al dia un solo vuelo, que comparten todos los que esperan
  private vuelo: Promise<void> | undefined;
  private empezado = false;
  private alta = false;
  /** sube con cada registro logrado u olvidado: un rechazo de antes no tira un registro nuevo */
  private vuelta = 0;
  /** la lista que hay que mandar y la ultima que el relevo acepto: iguales, no hay nada pendiente */
  private listaPedida = 1;
  private listaMandada = 0;
  /** por que el relevo no tomo la lista: no se insiste hasta que la pidan de nuevo */
  private rechazo: ErrorLista | undefined;

  constructor(
    url: string,
    private readonly ident: Dispositivo,
    private readonly reloj: () => number = Date.now,
    private readonly reintentosTope: readonly number[] = REINTENTOS_TOPE_MS,
    private readonly o: OpcionesCliente = {},
  ) {
    this.url = url.replace(/\/+$/, '');
  }

  get buzon(): string {
    return this.ident.buzon;
  }

  // ts estrictamente creciente: el relevo acepta cada firma una sola vez. Si el reloj volvio atras, se empieza otra vez
  // desde el: seguir por delante seria firmar en el futuro, y el relevo lo rechaza todo
  private firmado(metodo: string, ruta: string, cuerpo: Bytes): string {
    const ahora = this.reloj();
    this.ultimoTs = this.ultimoTs - ahora > ADELANTO_MAX_MS ? ahora : Math.max(ahora, this.ultimoTs + 1);
    const f = firmar(this.ident.firma.privada, bytesFirmaRelevo(metodo, ruta, this.ultimoTs, cuerpo));
    return `${this.ultimoTs}.${b64u(f)}`;
  }

  private async pedido(ruta: string, init: RequestInit, limiteMs: number, senal?: AbortSignal): Promise<Response> {
    const limite = AbortSignal.timeout(limiteMs);
    const s = senal ? AbortSignal.any([senal, limite]) : limite;
    try {
      return await fetch(this.url + ruta, { ...init, signal: s });
    } catch (e) {
      if (senal?.aborted) throw e;
      // conexion rechazada, nombre que no resuelve, puerto vedado...: no salio nada
      throw new ErrorRelevo(0, quizaLlego(e));
    }
  }

  private pedidoFirmado(metodo: 'POST' | 'PUT', ruta: string, cuerpo: Bytes, cabeceras: Record<string, string> = {}, senal?: AbortSignal): Promise<Response> {
    return this.pedido(
      ruta,
      {
        method: metodo,
        headers: { 'content-type': 'application/json', 'x-santo-firma': this.firmado(metodo, ruta, cuerpo), ...cabeceras },
        body: Buffer.from(cuerpo),
      },
      LIMITE_PEDIDO_MS,
      senal,
    );
  }

  // ---- registro y respaldo ----

  get registrado(): boolean {
    return this.alta;
  }

  private get faltaLista(): boolean {
    return this.o.lista !== undefined && this.listaMandada !== this.listaPedida;
  }

  /** Se empezo a registrar o a respaldar, y todavia falta algo. */
  get pendiente(): boolean {
    return this.empezado && (!this.alta || this.faltaLista);
  }

  /** La lista cambio, o toca insistir con una rechazada: el proximo `preparar` la manda. */
  pedirRespaldo(): void {
    this.empezado = true;
    this.listaPedida++;
    this.rechazo = undefined;
  }

  /** Vuelve a «sin registrar». Tras un alta nueva siempre sale tambien la lista. */
  olvidarRegistro(): void {
    this.alta = false;
    this.vuelta++;
    this.pedirRespaldo();
  }

  /**
   * Registra al agente y manda su lista, si hace falta; sin nada pendiente no habla con el relevo. Quien llega con un
   * vuelo en marcha lo espera. Si la lista no se pudo leer, el registro basta y sigue pendiente. Lanza `ErrorLista` si
   * solo fallo la lista; hasta `pedirRespaldo` lo repite sin volver a mandarla.
   */
  preparar(): Promise<void> {
    this.empezado = true;
    if (!this.vuelo) {
      if (this.alta && !this.faltaLista) return Promise.resolve();
      this.vuelo = this.volar();
    }
    return this.vuelo;
  }

  private async volar(): Promise<void> {
    await null; // que el vuelo quede anotado antes de poder terminar
    let repetida = false;
    try {
      // lo que cambie durante el vuelo se atiende en otra vuelta, antes de terminar
      for (;;) {
        if (!this.alta) {
          await this.registrar();
          continue;
        }
        if (!this.faltaLista) return;
        if (this.rechazo) throw this.rechazo;
        const version = this.listaPedida;
        const lista = this.o.lista?.();
        if (!lista) return;
        const r = await this.pedidoFirmado('PUT', `/api/buzon/${this.ident.buzon}/telefonos`, utf8(JSON.stringify(lista)));
        if (r.status === 204) {
          await r.body?.cancel();
          this.listaMandada = version;
          continue;
        }
        const codigo = await codigoDe(r);
        if (version !== this.listaPedida) continue;
        if (r.status === 401 || r.status === 403) {
          // el relevo perdio el buzon: se repite todo, una vez
          if (repetida) throw new ErrorRelevo(r.status, false, codigo);
          repetida = true;
          this.olvidarRegistro();
          continue;
        }
        if (r.status >= 500) throw new ErrorRelevo(r.status, false, codigo);
        this.rechazo = new ErrorLista(r.status, codigo);
      }
    } finally {
      this.vuelo = undefined;
    }
  }

  // Un relevo sin v 2 (el anterior, o algo que no es el relevo) cuenta como que no esta.
  private async llaveRelevo(): Promise<Bytes> {
    const r = await this.pedido('/api/relevo', { method: 'GET' }, LIMITE_PEDIDO_MS);
    if (r.status !== 200) {
      await r.body?.cancel();
      throw new ErrorRelevo(r.status === 404 ? 0 : r.status);
    }
    try {
      const { v, pk } = (await r.json()) as { v?: unknown; pk?: unknown };
      const llave = typeof v === 'number' && v >= 2 && typeof pk === 'string' ? deB64u(pk) : null;
      if (llave?.length === 32) return llave;
    } catch {
      // no es la respuesta del relevo
    }
    throw new ErrorRelevo(0);
  }

  private codigoDeAlta(): string | undefined {
    if (this.o.rutaAlta === undefined) return undefined;
    try {
      const codigo = readFileSync(this.o.rutaAlta, 'utf8').trim();
      return FORMA_ALTA.test(codigo) ? codigo : undefined;
    } catch {
      return undefined;
    }
  }

  // El alta va siempre con la prueba de que el agente tiene la X25519 de su id. La llave del relevo se pide cada vez, y
  // una segunda si la prueba no le sirvio (se reinicio en el medio y ya tiene otra).
  private async registrar(): Promise<void> {
    const publica = this.ident.firma.publica;
    for (let intento = 0; ; intento++) {
      const vuelta = this.vuelta;
      const pk = await this.llaveRelevo();
      let prueba: { enc: Bytes; ct: Bytes };
      try {
        prueba = await sellarRegistro(pk, this.ident.parAgente, publica);
      } catch {
        throw new ErrorRelevo(0); // una llave con la que no se puede sellar no es de un relevo
      }
      const alta = this.codigoDeAlta();
      const cuerpo = {
        id: this.ident.buzon,
        tipo: 'ed25519',
        publica: b64u(publica),
        prueba: { enc: b64u(prueba.enc), ct: b64u(prueba.ct) },
        ...(alta === undefined ? {} : { alta }),
      };
      const r = await this.pedidoFirmado('POST', '/api/buzon', utf8(JSON.stringify(cuerpo)));
      if (r.status !== 201) {
        const codigo = await codigoDe(r);
        if (r.status === 403 && codigo === 'prueba' && intento === 0) continue;
        throw new ErrorRelevo(r.status, false, codigo);
      }
      const v = await r.json().then((j: { v?: unknown } | null) => j?.v, () => undefined);
      if (typeof v !== 'number' || v < 2) throw new ErrorRelevo(0);
      if (alta !== undefined) {
        try {
          rmSync(this.o.rutaAlta!, { force: true });
        } catch {
          // ya se uso o no hacia falta: un codigo que quede no abre nada
        }
      }
      // si lo olvidaron en el medio, pudo ser por algo posterior a este registro: se repite
      if (vuelta !== this.vuelta) return;
      this.alta = true;
      this.vuelta++;
      return;
    }
  }

  /**
   * Deja un mensaje en el buzon de otro, firmado. Con `lista`, antes se registra y respalda si hace falta, y ante un 401 o
   * 403 lo repite todo una vez; un 404 es del buzon de destino y falla solo este envio. Si el relevo lo rechaza por ritmo
   * (429), reintenta con espera creciente (`REINTENTOS_TOPE_MS`) y otra firma en vez de perderlo; si no tiene lugar, falla
   * enseguida. Lo que se pierde asi deja una linea fija en el registro del servicio (nunca el buzon ni el mensaje).
   */
  async mandar(buzon: string, cuerpo: object, senal?: AbortSignal): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(buzon)) throw new ErrorRelevo(400);
    const bytes = utf8(JSON.stringify({ cuerpo }));
    let repetido = false;
    for (let intento = 0; ; ) {
      if (this.o.lista) {
        await this.prepararEnvio();
        senal?.throwIfAborted();
      }
      const vuelta = this.vuelta;
      const r = await this.pedidoFirmado('POST', `/api/buzon/${buzon}/mensajes`, bytes, { 'x-santo-de': this.ident.buzon }, senal);
      if (r.status === 202) {
        await r.body?.cancel();
        return;
      }
      const codigo = await codigoDe(r);
      if ((r.status === 401 || r.status === 403) && this.o.lista && !repetido) {
        repetido = true;
        // si otro envio ya lo puso al dia, basta con repetir
        if (vuelta === this.vuelta) this.olvidarRegistro();
        continue;
      }
      if (r.status !== 429) throw new ErrorRelevo(r.status, false, codigo);
      if (codigo === 'lleno' || codigo === 'cupo') {
        console.error('agente: el relevo no tenía lugar para un mensaje y no se entregó');
        throw new ErrorRelevo(r.status, false, codigo);
      }
      const espera = this.reintentosTope[intento++];
      if (espera === undefined) {
        console.error('agente: el relevo rechazó un mensaje por tope y no se pudo entregar tras reintentar');
        throw new ErrorRelevo(r.status, false, codigo);
      }
      await dormir(espera, senal);
    }
  }

  // Con la lista rechazada se intenta igual: puede bastar la que el relevo ya tiene. Si falla otra cosa, el mensaje no
  // salio: `quizaLlego` era de otro pedido.
  private async prepararEnvio(): Promise<void> {
    try {
      await this.preparar();
    } catch (e) {
      if (e instanceof ErrorLista) return;
      throw e instanceof ErrorRelevo ? new ErrorRelevo(e.estado, false, e.codigo) : e;
    }
  }

  /**
   * Sondeo largo del buzon propio: hasta `esperaS` segundos si no hay nada. Devuelve lo que hay, en orden. El relevo
   * no lo borra hasta que se acusa (`acusar`): una lectura cortada se repite.
   */
  async recibir(esperaS: number, senal: AbortSignal): Promise<Lectura> {
    const ruta = `/api/buzon/${this.ident.buzon}/mensajes`;
    const firma = this.firmado('GET', ruta, new Uint8Array(0));
    const r = await this.pedido(
      `${ruta}?espera=${Math.max(0, Math.floor(esperaS))}&acuse=1`,
      { method: 'GET', headers: { 'x-santo-firma': firma } },
      esperaS * 1000 + MARGEN_SONDEO_MS,
      senal,
    );
    if (r.status !== 200) {
      await r.body?.cancel();
      throw new ErrorRelevo(r.status);
    }
    let j: { epoca?: unknown; mensajes?: Array<{ n?: unknown; cuerpo?: unknown } | null> };
    try {
      j = (await r.json()) as typeof j;
    } catch {
      throw new ErrorRelevo(r.status);
    }
    const epoca = typeof j.epoca === 'string' ? j.epoca : '';
    if (!Array.isArray(j.mensajes) || j.mensajes.length === 0) return { epoca, mensajes: [] };
    // el relevo no es de fiar: con mensajes, una epoca que no tiene su forma hace fallar la lectura. Sin epoca del todo
    // es un relevo anterior.
    if (j.epoca !== undefined && !FORMA_EPOCA.test(epoca)) throw new ErrorRelevo(r.status);
    const mensajes = j.mensajes.flatMap((m) => (m && Number.isSafeInteger(m.n) ? [{ n: m.n as number, cuerpo: m.cuerpo }] : []));
    return { epoca, mensajes };
  }

  /**
   * Borra del buzon propio lo recibido hasta `hasta` (incluido). No lleva senal: el acuse sale aunque la escucha se
   * suelte. 409 (el buzon se creo de nuevo) y 400 no se arreglan repitiendo: se dan por cerrados y devuelve false.
   * Cualquier otra respuesta que no sea 204 lanza.
   */
  async acusar(epoca: string, hasta: number): Promise<boolean> {
    const ruta = `/api/buzon/${this.ident.buzon}/acuse`;
    const cuerpo = utf8(JSON.stringify({ epoca, hasta }));
    const r = await this.pedidoFirmado('POST', ruta, cuerpo);
    await r.body?.cancel();
    if (r.status === 204) return true;
    if (r.status === 409 || r.status === 400) return false;
    throw new ErrorRelevo(r.status);
  }
}
