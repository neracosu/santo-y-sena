// Cliente del relevo (relevo/src/servidor.ts). El telefono es dueno de su buzon con la llave de lectura P-256.
import { b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmaRelevo, cabeceraFirma } from './logica.js';

export class ErrorRelevo extends Error {
  readonly estado: number;
  constructor(estado: number, mensaje = 'No se pudo hablar con el relevo. Revisa la conexión y vuelve a intentar.') {
    super(mensaje);
    this.name = 'ErrorRelevo';
    this.estado = estado;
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
    let r: Response;
    try {
      r = await this.f(this.o.base + ruta + consulta, { ...init, cache: 'no-store' });
    } catch (e) {
      if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
      throw new ErrorRelevo(0);
    }
    return r;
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

  /** Sondeo largo: hasta `espera` segundos si no hay nada. Devuelve los cuerpos, en orden. */
  async recibir(espera: number, senal?: AbortSignal): Promise<unknown[]> {
    const ruta = `/api/buzon/${this.o.buzon}/mensajes`;
    const firma = await this.firmado('GET', ruta, new Uint8Array(0));
    // la lectura entrega y vacia el buzon: cancelarla solo vale mientras no llegaron los encabezados; si ya llegaron,
    // el cuerpo se termina de leer (cancelarlo a medias perderia mensajes que el relevo ya borro)
    const interno = new AbortController();
    const cancelar = (): void => interno.abort();
    if (senal?.aborted) cancelar();
    senal?.addEventListener('abort', cancelar);
    let j: { mensajes?: Array<{ cuerpo?: unknown }> };
    try {
      const r = await this.pedir(ruta, { method: 'GET', headers: { 'x-santo-firma': firma }, signal: interno.signal }, `?espera=${espera}`);
      senal?.removeEventListener('abort', cancelar);
      if (r.status !== 200) throw new ErrorRelevo(r.status);
      j = (await r.json()) as { mensajes?: Array<{ cuerpo?: unknown }> };
    } finally {
      senal?.removeEventListener('abort', cancelar);
    }
    return Array.isArray(j.mensajes) ? j.mensajes.map((m) => m.cuerpo) : [];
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
