// Cliente del relevo (relevo/src/servidor.ts). El telefono es dueno de su buzon con la llave de lectura P-256.
import { b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmaRelevo, cabeceraFirma } from './logica.js';

const TEXTO_SIN_CONEXION = 'No se pudo conectar. Revisa tu internet y vuelve a intentar.';
const TEXTO_ACTUALIZAR = 'Cierra la app y vuelve a abrirla.';
const TEXTO_SIN_RESPALDO = 'No se pudo hablar con tu servidor. Espera un momento y vuelve a intentar.';
const TEXTO_SIGUE_SIN_RESPALDO =
  'Tu servidor todavía no reconoce este teléfono. Si lo acabas de actualizar, espera unos minutos. Si sigue igual, entra en «Más» y conéctalo otra vez.';

// El relevo contesto: no es el internet de la persona.
const TEXTO_SERVICIO = 'El servicio no pudo atender tu pedido. Espera unos minutos y vuelve a intentar.';
const TEXTO_RITMO = 'Hubo demasiados intentos seguidos. Espera un rato y vuelve a intentar.';
const TEXTO_LLENO = 'Tu servidor no puede recibir más mensajes en este momento. Espera unos minutos y vuelve a intentar.';
const TEXTO_CUPO_CONECTAR = 'Este código ya se usó demasiadas veces. Empieza de nuevo en tu servidor para tener otro.';
const TEXTO_HORA = 'Revisa la hora de tu teléfono: no está bien. Ponla en automático en los ajustes y vuelve a intentar.';

function textoDe(estado: number, codigo: string | undefined): string {
  if (estado === 426) return TEXTO_ACTUALIZAR;
  if (estado === 403 && codigo === 'sin-respaldo') return TEXTO_SIN_RESPALDO;
  if (estado === 429) return codigo === 'cupo' || codigo === 'lleno' ? TEXTO_LLENO : TEXTO_RITMO;
  return estado >= 400 ? TEXTO_SERVICIO : TEXTO_SIN_CONEXION;
}

export class ErrorRelevo extends Error {
  readonly estado: number;
  /** El `codigo` que dio el relevo, si dio uno. */
  readonly codigo: string | undefined;
  constructor(estado: number, codigo?: string, mensaje = textoDe(estado, codigo)) {
    super(mensaje);
    this.name = 'ErrorRelevo';
    this.estado = estado;
    this.codigo = codigo;
  }

  /**
   * Al dejar un mensaje, si pudo llegar aunque fallara. Solo un 4xx del relevo prueba que no lo acepto: sin respuesta (0),
   * con un error de quien esta en medio (5xx) o con algo inesperado, no se sabe.
   */
  get quizaLlego(): boolean {
    return this.estado < 400 || this.estado >= 500;
  }
}

export type OpcionesCliente = {
  /** '' en el navegador (mismo origen); http://127.0.0.1:<puerto> en las pruebas. */
  base: string;
  buzon: string;
  firmar: (mensaje: Bytes) => Promise<Bytes>;
  reloj?: () => number;
  fetch?: typeof fetch;
};

/**
 * Lo que entrega una lectura del buzon. `epoca` cambia si el relevo crea el buzon de nuevo (y `n` vuelve a 1); con la
 * lista vacia puede ser ''.
 */
export type Lectura = { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> };

const EPOCA = /^[A-Za-z0-9_-]{11}$/;
/** La lectura siguiente espera al acuse: uno colgado (el telefono durmio, cambio de red) no puede frenarla para siempre. */
const PLAZO_ACUSE_MS = 15_000;
/** La version del relevo que esta app necesita. */
const VERSION_RELEVO = 2;
/** Cuanto puede seguir el relevo sin reconocer el telefono antes de decirle a la persona que quiza haya que conectarlo otra vez. */
const PLAZO_SIN_RESPALDO_MS = 2 * 60_000;
/** Lo que el relevo admite de diferencia entre la hora de una firma y la suya. */
const VENTANA_FIRMA_MS = 2 * 60_000;
/** Lo mas que la hora de las firmas puede ir por delante del reloj. */
const ADELANTO_MAX_MS = 60_000;

const enc = new TextEncoder();

export class ClienteRelevo {
  private ultimoTs = 0;
  /** desde cuando el relevo contesta `sin-respaldo`, sin que haya aceptado ningun deposito en medio */
  private sinRespaldo: number | null = null;
  private readonly reloj: () => number;
  private readonly f: typeof fetch;

  constructor(private readonly o: OpcionesCliente) {
    this.reloj = o.reloj ?? (() => Date.now());
    this.f = o.fetch ?? ((...a) => fetch(...a));
  }

  get buzon(): string {
    return this.o.buzon;
  }

  /**
   * ts estrictamente creciente: el relevo acepta cada firma una sola vez. Si el reloj volvio atras, se empieza otra vez desde
   * el: seguir por delante seria firmar en el futuro, y el relevo lo rechaza todo.
   */
  private ts(): number {
    const ahora = this.reloj();
    this.ultimoTs = this.ultimoTs - ahora > ADELANTO_MAX_MS ? ahora : Math.max(ahora, this.ultimoTs + 1);
    return this.ultimoTs;
  }

  private async firmado(metodo: string, ruta: string, cuerpo: Bytes): Promise<string> {
    const ts = this.ts();
    return cabeceraFirma(ts, await this.o.firmar(bytesFirmaRelevo(metodo, ruta, ts, cuerpo)));
  }

  private async pedir(ruta: string, init: RequestInit, consulta = ''): Promise<Response> {
    try {
      return await this.f(this.o.base + ruta + consulta, { ...init, cache: 'no-store' });
    } catch {
      throw new ErrorRelevo(0);
    }
  }

  /** El error de una respuesta que no es la esperada. `conectando`: el pedido era para conectar este telefono. */
  private async fallo(r: Response, conectando = false): Promise<ErrorRelevo> {
    let codigo: string | undefined;
    try {
      const j = r.status >= 400 ? ((await r.json()) as { codigo?: unknown } | null) : null;
      if (typeof j?.codigo === 'string') codigo = j.codigo;
    } catch {
      // no lo contesto el relevo, o se corto: queda el estado
    }
    if (r.status === 429 && codigo === 'cupo' && conectando) return new ErrorRelevo(r.status, codigo, TEXTO_CUPO_CONECTAR);
    if (r.status === 401 && this.horaMala(r)) return new ErrorRelevo(r.status, codigo, TEXTO_HORA);
    if (r.status !== 403 || codigo !== 'sin-respaldo') return new ErrorRelevo(r.status, codigo);
    const ahora = this.reloj();
    this.sinRespaldo ??= ahora;
    return new ErrorRelevo(r.status, codigo, ahora - this.sinRespaldo >= PLAZO_SIN_RESPALDO_MS ? TEXTO_SIGUE_SIN_RESPALDO : undefined);
  }

  /** Si el reloj del telefono y la hora con que contesto el servidor se llevan mas de lo que admite una firma. */
  private horaMala(r: Response): boolean {
    return Math.abs(Date.parse(r.headers.get('date') ?? '') - this.reloj()) > VENTANA_FIRMA_MS;
  }

  /**
   * Registra el buzon con su duena (SEC1 sin comprimir, 65 bytes), firmado con ella. Nombra al agente que lo respalda y,
   * mientras empareja, la sesion. Idempotente: volver a registrarlo cuenta como lectura y evita que venza por inactividad.
   * Un relevo de antes (sin `v`) cuenta como no disponible.
   */
  async crear(publicaP256: Bytes, o: { agente: string; sesion?: string }): Promise<void> {
    const { agente, sesion } = o;
    const cuerpo = enc.encode(JSON.stringify({ id: this.o.buzon, tipo: 'p256', publica: b64u(publicaP256), agente, sesion }));
    const firma = await this.firmado('POST', '/api/buzon', cuerpo);
    const r = await this.pedir('/api/buzon', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-santo-firma': firma },
      body: cuerpo.slice().buffer as ArrayBuffer,
    });
    if (r.status !== 201) throw await this.fallo(r, sesion !== undefined);
    let v: unknown;
    try {
      v = ((await r.json()) as { v?: unknown } | null)?.v;
    } catch {
      // sin la forma debida: como si no tuviera `v`
    }
    if (typeof v !== 'number' || v < VERSION_RELEVO) throw new ErrorRelevo(0);
  }

  /**
   * Sondeo largo: hasta `espera` segundos si no hay nada. Devuelve lo que hay, en orden. El relevo no lo borra hasta que
   * se acusa (`acusar`): una lectura cortada se repite. Una respuesta sin la forma debida es una lectura fallida.
   */
  async recibir(espera: number): Promise<Lectura> {
    const ruta = `/api/buzon/${this.o.buzon}/mensajes`;
    const firma = await this.firmado('GET', ruta, new Uint8Array(0));
    const r = await this.pedir(ruta, { method: 'GET', headers: { 'x-santo-firma': firma } }, `?espera=${espera}&acuse=1`);
    if (r.status !== 200) throw await this.fallo(r);
    let j: { epoca?: unknown; mensajes?: unknown } | null;
    try {
      j = (await r.json()) as typeof j;
    } catch {
      throw new ErrorRelevo(0);
    }
    const lista = (Array.isArray(j?.mensajes) ? j.mensajes : []) as Array<{ n?: unknown; cuerpo?: unknown } | null>;
    if (lista.length === 0) return { epoca: '', mensajes: [] };
    const epoca = j?.epoca;
    if (typeof epoca !== 'string' || !EPOCA.test(epoca)) throw new ErrorRelevo(0);
    return { epoca, mensajes: lista.flatMap((m) => (m && Number.isSafeInteger(m.n) ? [{ n: m.n as number, cuerpo: m.cuerpo }] : [])) };
  }

  /**
   * Borra del buzon propio lo recibido hasta `hasta` (incluido). Lanza con todo lo que no sea un 204: quien llama decide
   * si repetirlo sirve (un 409, el buzon se creo de nuevo, o un 400 no se arreglan asi).
   */
  async acusar(epoca: string, hasta: number): Promise<void> {
    const ruta = `/api/buzon/${this.o.buzon}/acuse`;
    const cuerpo = enc.encode(JSON.stringify({ epoca, hasta }));
    const firma = await this.firmado('POST', ruta, cuerpo);
    // a mano: AbortSignal.timeout falta en navegadores que aun se usan
    const ctl = new AbortController();
    const plazo = setTimeout(() => ctl.abort(), PLAZO_ACUSE_MS);
    try {
      const r = await this.pedir(ruta, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-santo-firma': firma },
        body: cuerpo.slice().buffer as ArrayBuffer,
        signal: ctl.signal,
      });
      if (r.status !== 204) throw await this.fallo(r);
    } finally {
      clearTimeout(plazo);
    }
  }

  /** Deja un mensaje en otro buzon, firmado por el dueno de este. */
  async dejar(buzon: string, cuerpo: object): Promise<void> {
    const ruta = `/api/buzon/${encodeURIComponent(buzon)}/mensajes`;
    const texto = JSON.stringify({ cuerpo });
    const firma = await this.firmado('POST', ruta, enc.encode(texto));
    const r = await this.pedir(ruta, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-santo-de': this.o.buzon, 'x-santo-firma': firma },
      body: texto,
    });
    if (r.status !== 202) throw await this.fallo(r, (cuerpo as { t?: unknown }).t === 'emparejar');
    // leer no cuenta: un telefono que su servidor quito todavia puede leer su buzon un tiempo
    this.sinRespaldo = null;
  }

  async fijarPush(suscripcion: unknown): Promise<void> {
    const ruta = `/api/buzon/${this.o.buzon}/push`;
    const cuerpo = enc.encode(JSON.stringify({ suscripcion }));
    const firma = await this.firmado('PUT', ruta, cuerpo);
    const r = await this.pedir(ruta, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-santo-firma': firma },
      body: cuerpo.slice().buffer as ArrayBuffer,
    });
    if (r.status !== 204) throw await this.fallo(r);
  }

  async borrar(): Promise<void> {
    const ruta = `/api/buzon/${this.o.buzon}`;
    const firma = await this.firmado('DELETE', ruta, new Uint8Array(0));
    const r = await this.pedir(ruta, { method: 'DELETE', headers: { 'x-santo-firma': firma } });
    if (r.status !== 204 && r.status !== 401) throw await this.fallo(r);
  }

  /** Clave publica VAPID del relevo, o null si no tiene Web Push. */
  async vapid(): Promise<string | null> {
    const r = await this.pedir('/api/vapid', { method: 'GET' });
    if (r.status !== 200) return null;
    const j = (await r.json()) as { publica?: unknown };
    return typeof j.publica === 'string' ? j.publica : null;
  }
}
