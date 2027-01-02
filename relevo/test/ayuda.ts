// Lo que comparten las pruebas de los tres paquetes: las llaves, y un agente y un telefono que hablan con el relevo como los
// de verdad (se registran con prueba y codigo, respaldan, firman lo que dejan y acusan lo que leen). El de antes es ClienteViejo.
import { webcrypto } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { idBuzonTelefono, sellarRegistro } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u, firmaNueva, firmar, hpkeNuevo, sha256 } from '@santo-y-sena/nucleo/primitivas';
import { ejecutarAltas } from '../src/altas.js';
import { CABECERA_DE } from '../src/autorizar.js';
import { crearRelevo, type TopesRelevo } from '../src/servidor.js';

export const enc = new TextEncoder();

export function bytesFirmados(metodo: string, ruta: string, ts: number, cuerpo: Uint8Array): Uint8Array {
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(ts));
  const partes = [enc.encode('SyS v1 relevo'), enc.encode(metodo), enc.encode(ruta), t, sha256(cuerpo)];
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export interface Dueno {
  tipo: 'ed25519' | 'p256';
  publica: string;
  firmar(metodo: string, ruta: string, ts: number, cuerpo?: string): Promise<string>;
}

export function duenoEd(): Dueno {
  const k = firmaNueva();
  return {
    tipo: 'ed25519',
    publica: b64u(k.publica),
    async firmar(m, r, ts, c = '') {
      return `${ts}.${b64u(firmar(k.privada, bytesFirmados(m, r, ts, enc.encode(c))))}`;
    },
  };
}

/** El dueno de un buzon de telefono; con `par`, el de esa llave. */
export async function duenoP256(par?: CryptoKeyPair): Promise<Dueno & { par: CryptoKeyPair }> {
  const suyo = par ?? ((await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair);
  const raw = new Uint8Array(await webcrypto.subtle.exportKey('raw', suyo.publicKey));
  return {
    par: suyo,
    tipo: 'p256',
    publica: b64u(raw),
    async firmar(m, r, ts, c = '') {
      const f = new Uint8Array(
        await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, suyo.privateKey, bytesFirmados(m, r, ts, enc.encode(c)) as unknown as ArrayBuffer),
      );
      return `${ts}.${b64u(f)}`;
    },
  };
}

/** El relevo de la prueba. `dir`: su carpeta de datos. `ts`: la hora para firmar, otra en cada llamada. */
export interface RelevoDePrueba { base: string; dir: string; ts(): number }

/**
 * Un relevo en un puerto al azar, con sus archivos en `dir` (`buzones.json` y los de al lado). `pushes`: la carga de cada aviso que
 * mando. El reloj solo avanza al firmar o si lo mueve la prueba.
 */
export async function relevoEn(dir: string, reloj: { t: number }, topes: Partial<TopesRelevo> = {}) {
  const pushes: string[] = [];
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({
      datos: join(dir, 'buzones.json'), puerto, dirPwa: dir, reloj: () => reloj.t,
      topes: { creacionesPorIpHora: 1000, ...topes }, push: async (_sub, carga) => void pushes.push(carga),
    });
    try {
      await r.escuchar();
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      continue;
    }
    return { base: `http://127.0.0.1:${puerto}`, dir, reloj, pushes, ts: () => ++reloj.t, cerrar: () => r.cerrar() };
  }
}

/** El archivo que dejaba el relevo de antes, con esos buzones; los de telefono, con avisos. Al arrancar se migra y quedan en gracia. */
export function escribirV1(ruta: string, partes: Parte[], ahora: number): void {
  const push = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } };
  const buzones = partes.map(({ id, d }) => [id, { tipo: d.tipo, publica: d.publica, push: d.tipo === 'p256' ? push : null, siguiente: 1, mensajes: [], leido: ahora }]);
  writeFileSync(ruta, JSON.stringify({ version: 1, buzones: Object.fromEntries(buzones) }), { mode: 0o600 });
}

/** Una hora para firmar que sigue a `reloj` y no se repite. */
export function horaQueCrece(reloj: () => number = Date.now): () => number {
  let ultimo = 0;
  return () => (ultimo = Math.max(reloj(), ultimo + 1));
}

/** Un codigo de alta recien creado con la orden del operador. `ahora` es la hora del relevo, no siempre la del sistema. */
export function codigoDeAlta(dirDatos: string, ahora = Date.now()): string {
  const dicho: string[] = [];
  const io = { dir: dirDatos, ahora: () => ahora, decir: (x: string) => void dicho.push(x), error: (x: string) => void dicho.push(x) };
  if (ejecutarAltas(['crear', '--solo-codigo'], io) !== 0) throw new Error(dicho.join('\n'));
  return dicho[0]!;
}

/** El dueno de un buzon y el id de ese buzon. */
export interface Parte { id: string; d: Dueno }
type Sesiones = Array<{ id: string; dura: number }>;
type Lectura = { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> };
interface Extra { query?: string; cabeceras?: Record<string, string> }

/** Una peticion firmada por `d`; `cuerpo` va tal cual si es texto. */
export async function pedirFirmado(s: Pick<RelevoDePrueba, 'base' | 'ts'>, d: Dueno, metodo: string, ruta: string, cuerpo: unknown = '', o: Extra = {}): Promise<Response> {
  const texto = typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo);
  const headers = { ...(texto ? { 'content-type': 'application/json' } : {}), 'x-santo-firma': await d.firmar(metodo, ruta, s.ts(), texto), ...o.cabeceras };
  return fetch(s.base + ruta + (o.query ?? ''), { method: metodo, headers, ...(texto ? { body: texto } : {}) });
}

async function exigir(r: Response, estado: number): Promise<void> {
  if (r.status !== estado) throw new Error(`el relevo contesto ${r.status} y no ${estado}: ${await r.text()}`);
}

/** Lo que hacen igual un agente y un telefono. `s.base` se mira en cada peticion: la prueba puede reiniciar el relevo. */
function comun(s: RelevoDePrueba, { id, d }: Parte) {
  return {
    id,
    d,
    pedir: (metodo: string, ruta: string, cuerpo?: unknown, o?: Extra) => pedirFirmado(s, d, metodo, ruta, cuerpo, o),
    dejar: (destino: string, cuerpo: unknown) =>
      pedirFirmado(s, d, 'POST', `/api/buzon/${destino}/mensajes`, { cuerpo }, { cabeceras: { [CABECERA_DE]: id } }),
    async leer(espera = 0): Promise<Lectura> {
      const r = await pedirFirmado(s, d, 'GET', `/api/buzon/${id}/mensajes`, '', { query: `?espera=${espera}&acuse=1` });
      await exigir(r, 200);
      return (await r.json()) as Lectura;
    },
    acusar: (epoca: string, hasta: number) => pedirFirmado(s, d, 'POST', `/api/buzon/${id}/acuse`, { epoca, hasta }),
  };
}

export interface TelefonoPrueba {
  id: string;
  par: CryptoKeyPair;
  d: Dueno;
  dejar(destino: string, cuerpo: unknown): Promise<Response>;
  leer(espera?: number): Promise<Lectura>;
  acusar(epoca: string, hasta: number): Promise<Response>;
  /** cualquier otra peticion, firmada con su llave */
  pedir(metodo: string, ruta: string, cuerpo?: unknown, o?: Extra): Promise<Response>;
}

export interface AgentePrueba extends TelefonoPrueba {
  /** reemplaza la lista entera: llaves P-256 de sus telefonos y sesiones de emparejar */
  respaldar(telefonos: string[], sesiones?: Sesiones): Promise<Response>;
  /** lo ultimo que el relevo le acepto */
  readonly lista: { telefonos: string[]; sesiones: Sesiones };
}

/** Las llaves de un agente que todavia no se registro. */
export async function identidadDeAgente(): Promise<Parte & { par: CryptoKeyPair }> {
  const x = await hpkeNuevo();
  return { id: b64u(x.publica), par: x.par, d: duenoEd() };
}

/** El cuerpo con que se registra un agente: con su prueba y, si se da, con el codigo. */
export async function cuerpoDeAlta(s: { base: string }, x: Parte & { par: CryptoKeyPair }, alta?: string) {
  const { pk } = (await (await fetch(`${s.base}/api/relevo`)).json()) as { pk: string };
  const sobre = await sellarRegistro(deB64u(pk), x.par, deB64u(x.d.publica));
  return { id: x.id, tipo: x.d.tipo, publica: x.d.publica, prueba: { enc: b64u(sobre.enc), ct: b64u(sobre.ct) }, ...(alta === undefined ? {} : { alta }) };
}

/**
 * Un agente ya registrado, con su codigo de alta. Sin telefonos todavia. El de verdad manda su lista justo despues de registrarse,
 * aunque este vacia; este, ninguna hasta el primer `respaldar`, y el relevo distingue «nunca mando lista» de «lista vacia».
 */
export async function agenteDePrueba(s: RelevoDePrueba): Promise<AgentePrueba> {
  const x = await identidadDeAgente();
  await exigir(await pedirFirmado(s, x.d, 'POST', '/api/buzon', await cuerpoDeAlta(s, x, codigoDeAlta(s.dir, s.ts()))), 201);
  return agenteCon(s, x);
}

/** El agente de esas llaves, sin registrarlo. */
export function agenteCon(s: RelevoDePrueba, x: Parte & { par: CryptoKeyPair }): AgentePrueba {
  const lista: AgentePrueba['lista'] = { telefonos: [], sesiones: [] };
  return {
    ...comun(s, x),
    par: x.par,
    lista,
    async respaldar(telefonos, sesiones = []) {
      const r = await pedirFirmado(s, x.d, 'PUT', `/api/buzon/${x.id}/telefonos`, { telefonos, sesiones });
      if (r.status === 204) Object.assign(lista, { telefonos: [...telefonos], sesiones: [...sesiones] });
      return r;
    },
  };
}

/** Un telefono registrado y en la lista de su agente, junto a los que ya tuviera. */
export async function telefonoDePrueba(s: RelevoDePrueba, agente: AgentePrueba): Promise<TelefonoPrueba> {
  const d = await duenoP256();
  const id = idBuzonTelefono(deB64u(d.publica));
  await exigir(await agente.respaldar([...agente.lista.telefonos, d.publica], agente.lista.sesiones), 204);
  await exigir(await pedirFirmado(s, d, 'POST', '/api/buzon', { id, tipo: 'p256', publica: d.publica, agente: agente.id }), 201);
  return telefonoCon(s, d);
}

/** El telefono de esas llaves, sin registrarlo ni respaldarlo. */
export function telefonoCon(s: RelevoDePrueba, d: Dueno & { par: CryptoKeyPair }): TelefonoPrueba {
  return { ...comun(s, { id: idBuzonTelefono(deB64u(d.publica)), d }), par: d.par };
}

/**
 * La app del telefono como era en 4466559: id al azar en el alta y sin nombrar a su agente, lectura sin acuse (el relevo borra al
 * contestar) y deposito sin firma. Con `id` y `dueno`, la de un telefono ya emparejado. Las pruebas que lo usan hablan
 * como cliente viejo a proposito.
 */
export class ClienteViejo {
  readonly id: string;
  private readonly dueno: Promise<Dueno>;

  constructor(private readonly o: { base: string; ts(): number; id?: string; dueno?: Dueno }) {
    this.id = o.id ?? b64u(azar(16));
    this.dueno = Promise.resolve(o.dueno ?? duenoP256());
  }

  private async pedir(metodo: string, ruta: string, cuerpo = '', query = ''): Promise<Response> {
    return pedirFirmado(this.o, await this.dueno, metodo, ruta, cuerpo, { query });
  }

  async registrar(): Promise<Response> {
    const { tipo, publica } = await this.dueno;
    return this.pedir('POST', '/api/buzon', JSON.stringify({ id: this.id, tipo, publica }));
  }

  leer(espera = 0): Promise<Response> {
    return this.pedir('GET', `/api/buzon/${this.id}/mensajes`, '', `?espera=${espera}`);
  }

  dejar(destino: string, cuerpo: unknown, cabeceras: Record<string, string> = {}): Promise<Response> {
    return fetch(`${this.o.base}/api/buzon/${destino}/mensajes`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...cabeceras }, body: JSON.stringify({ cuerpo }),
    });
  }
}
