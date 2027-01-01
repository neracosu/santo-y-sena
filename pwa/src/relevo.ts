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
   * Sondeo largo: hasta `espera` segundos si no hay nada. Devuelve los cuerpos, en orden. No se puede cortar: el relevo
   * vacia el buzon al contestar y una lectura abandonada perderia lo que traia.
   */
  async recibir(espera: number): Promise<unknown[]> {
    const ruta = `/api/buzon/${this.o.buzon}/mensajes`;
    const firma = await this.firmado('GET', ruta, new Uint8Array(0));
    const r = await this.pedir(ruta, { method: 'GET', headers: { 'x-santo-firma': firma } }, `?espera=${espera}`);
    if (r.status !== 200) throw new ErrorRelevo(r.status);
    const j = (await r.json()) as { mensajes?: Array<{ cuerpo?: unknown }> };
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
