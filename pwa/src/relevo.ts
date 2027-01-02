// Cliente del relevo (relevo/src/servidor.ts). El telefono es dueno de su buzon con la llave de lectura P-256.
import { b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmaRelevo, cabeceraFirma } from './logica.js';

export class ErrorRelevo extends Error {
  readonly estado: number;
  constructor(estado: number, mensaje = 'No se pudo conectar. Revisa tu internet y vuelve a intentar.') {
    super(mensaje);
    this.name = 'ErrorRelevo';
    this.estado = estado;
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

const enc = new TextEncoder();

export class ClienteRelevo {
  private ultimoTs = 0;
  private readonly reloj: () => number;
  private readonly f: typeof fetch;

  constructor(private readonly o: OpcionesCliente) {
    this.reloj = o.reloj ?? (() => Date.now());
    this.f = o.fetch ?? ((...a) => fetch(...a));
  }

  get buzon(): string {
    return this.o.buzon;
  }

  /** ts estrictamente creciente: el relevo acepta cada firma una sola vez. */
  private ts(): number {
    this.ultimoTs = Math.max(this.reloj(), this.ultimoTs + 1);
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

  /**
   * Registra el buzon con su duena (SEC1 sin comprimir, 65 bytes), firmado con ella. Idempotente: volver a
   * registrarlo cuenta como lectura y evita que venza por inactividad.
   */
  async crear(publicaP256: Bytes): Promise<void> {
    const cuerpo = enc.encode(JSON.stringify({ id: this.o.buzon, tipo: 'p256', publica: b64u(publicaP256) }));
    const firma = await this.firmado('POST', '/api/buzon', cuerpo);
    const r = await this.pedir('/api/buzon', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-santo-firma': firma },
      body: cuerpo.slice().buffer as ArrayBuffer,
    });
    if (r.status !== 201) throw new ErrorRelevo(r.status);
  }

  /**
   * Sondeo largo: hasta `espera` segundos si no hay nada. Devuelve lo que hay, en orden. El relevo no lo borra hasta que
   * se acusa (`acusar`): una lectura cortada se repite. Una respuesta sin la forma debida es una lectura fallida.
   */
  async recibir(espera: number): Promise<Lectura> {
    const ruta = `/api/buzon/${this.o.buzon}/mensajes`;
    const firma = await this.firmado('GET', ruta, new Uint8Array(0));
    const r = await this.pedir(ruta, { method: 'GET', headers: { 'x-santo-firma': firma } }, `?espera=${espera}&acuse=1`);
    if (r.status !== 200) throw new ErrorRelevo(r.status);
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
      if (r.status !== 204) throw new ErrorRelevo(r.status);
    } finally {
      clearTimeout(plazo);
    }
  }

  /** Deja un mensaje en otro buzon (no hace falta firma). */
  async dejar(buzon: string, cuerpo: object): Promise<void> {
    const r = await this.pedir(`/api/buzon/${encodeURIComponent(buzon)}/mensajes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cuerpo }),
    });
    if (r.status !== 202) throw new ErrorRelevo(r.status);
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
    if (r.status !== 204) throw new ErrorRelevo(r.status);
  }

  async borrar(): Promise<void> {
    const ruta = `/api/buzon/${this.o.buzon}`;
    const firma = await this.firmado('DELETE', ruta, new Uint8Array(0));
    const r = await this.pedir(ruta, { method: 'DELETE', headers: { 'x-santo-firma': firma } });
    if (r.status !== 204 && r.status !== 401) throw new ErrorRelevo(r.status);
  }

  /** Clave publica VAPID del relevo, o null si no tiene Web Push. */
  async vapid(): Promise<string | null> {
    const r = await this.pedir('/api/vapid', { method: 'GET' });
    if (r.status !== 200) return null;
    const j = (await r.json()) as { publica?: unknown };
    return typeof j.publica === 'string' ? j.publica : null;
  }
}
