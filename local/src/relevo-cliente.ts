// Identidad del agente (dispositivo.json) y cliente del relevo (relevo/src/servidor.ts).
// El agente es dueno de su buzon con su llave Ed25519; el id del buzon es b64u(pkAgente) (11.4, 11.8).
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  azar, b64u, concatenar, deB64u, firmaNueva, firmar, hpkeNuevoDesde, sha256, verificar, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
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

export class ErrorRelevo extends Error {
  /**
   * @param estado codigo HTTP de la respuesta, o 0 si no hubo respuesta
   * @param quizaLlego sin respuesta, si el pedido pudo haber llegado al relevo (se despacho y se corto o
   *   vencio el limite); false si la conexion ni se abrio
   */
  constructor(
    readonly estado: number,
    readonly quizaLlego = false,
  ) {
    super(estado === 0 ? 'No se pudo hablar con el relevo.' : `El relevo respondió ${estado}.`);
    this.name = 'ErrorRelevo';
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

const FORMA_EPOCA = /^[A-Za-z0-9_-]{11}$/;
const MARGEN_SONDEO_MS = 15_000;
const LIMITE_PEDIDO_MS = 15_000;
/**
 * Esperas entre reintentos cuando el relevo rechaza un deposito por tope (429): el agente comparte el tope de 30
 * depositos por minuto y por IP del relevo. Cuatro reintentos, 65 s en total: pasa una ventana de un minuto.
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

export class ClienteRelevo {
  private ultimoTs = 0;
  private readonly url: string;

  constructor(
    url: string,
    private readonly ident: Dispositivo,
    private readonly reloj: () => number = Date.now,
    private readonly reintentosTope: readonly number[] = REINTENTOS_TOPE_MS,
  ) {
    this.url = url.replace(/\/+$/, '');
  }

  get buzon(): string {
    return this.ident.buzon;
  }

  // ts estrictamente creciente: el relevo acepta cada firma una sola vez
  private firmado(metodo: string, ruta: string, cuerpo: Bytes): string {
    this.ultimoTs = Math.max(this.reloj(), this.ultimoTs + 1);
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

  /**
   * Registra el buzon del agente, firmado con su llave (idempotente: con la misma llave el relevo responde
   * 201 y cuenta como lectura del dueno).
   */
  async asegurarBuzon(): Promise<void> {
    const cuerpo = utf8(JSON.stringify({ id: this.ident.buzon, tipo: 'ed25519', publica: b64u(this.ident.firma.publica) }));
    const r = await this.pedido(
      '/api/buzon',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-santo-firma': this.firmado('POST', '/api/buzon', cuerpo) },
        body: Buffer.from(cuerpo),
      },
      LIMITE_PEDIDO_MS,
    );
    await r.body?.cancel();
    if (r.status !== 201) throw new ErrorRelevo(r.status);
  }

  /**
   * Deja un mensaje en el buzon de otro (no lleva firma). Si el relevo lo rechaza por tope (429), reintenta con espera
   * creciente (`REINTENTOS_TOPE_MS`) en vez de perderlo; si al final no pudo, deja una linea fija en el registro del
   * servicio (nunca el buzon ni el mensaje) y lanza como siempre.
   */
  async mandar(buzon: string, cuerpo: object, senal?: AbortSignal): Promise<void> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(buzon)) throw new ErrorRelevo(400);
    const texto = JSON.stringify({ cuerpo });
    for (let intento = 0; ; intento++) {
      const r = await this.pedido(
        `/api/buzon/${buzon}/mensajes`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: texto },
        LIMITE_PEDIDO_MS,
        senal,
      );
      await r.body?.cancel();
      if (r.status === 202) return;
      if (r.status !== 429) throw new ErrorRelevo(r.status);
      const espera = this.reintentosTope[intento];
      if (espera === undefined) {
        console.error('agente: el relevo rechazó un mensaje por tope y no se pudo entregar tras reintentar');
        throw new ErrorRelevo(r.status);
      }
      await dormir(espera, senal);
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
    const r = await this.pedido(
      ruta,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-santo-firma': this.firmado('POST', ruta, cuerpo) },
        body: Buffer.from(cuerpo),
      },
      LIMITE_PEDIDO_MS,
    );
    await r.body?.cancel();
    if (r.status === 204) return true;
    if (r.status === 409 || r.status === 400) return false;
    throw new ErrorRelevo(r.status);
  }
}
