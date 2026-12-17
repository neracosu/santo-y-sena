// Ayuda para las pruebas del servidor: levanta la puerta delante de sistemas de mentira y da un
// cliente HTTP que habla con ella como lo haria un navegador detras de Apache (Host del subdominio
// opaco, cookies por host). Todo en 127.0.0.1 y puertos al azar.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Agent, request } from 'undici';
import { crearPuerta, type OpcionesPuerta } from '../src/servidor.js';
import type { Sistema } from '../src/tipos.js';
import { CLAVE, USUARIO, type SistemaDeMentira } from './fijos/sistemas.js';

export const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
export const DOMINIO = 'puerta.test';
const raiz = new URL('..', import.meta.url).pathname;
export const DIR_CALCE = join(raiz, 'dist-calce');

export function asegurarCalce(): void {
  if (!existsSync(join(DIR_CALCE, 'HASH')) || !existsSync(join(DIR_CALCE, 'calce.js'))) {
    execFileSync('node', [join(raiz, 'calce/construir.mjs')], { stdio: 'ignore' });
  }
}

export type Puerta = Awaited<ReturnType<typeof crearPuerta>>;

export interface Respuesta {
  url: string;
  estado: number;
  cabeceras: Record<string, string | string[] | undefined>;
  cuerpo: Buffer;
  texto: string;
}

export interface OpcionesPedir {
  metodo?: string;
  cuerpo?: string | Buffer | Readable;
  cabeceras?: Record<string, string>;
  seguir?: boolean; // seguir redirecciones dentro de la puerta
  contar?: boolean; // no guardar el cuerpo: solo contar bytes (descargas grandes)
}

const setCookies = (c: Record<string, string | string[] | undefined>): string[] => {
  const v = c['set-cookie'];
  return Array.isArray(v) ? v : v ? [v] : [];
};

// Cliente con cookies por host. Guarda cada respuesta (salvo las contadas) para revisarlas al final.
export class Cliente {
  readonly respuestas: Respuesta[] = [];
  readonly cookies = new Map<string, Map<string, string>>();
  bytes = 0; // del ultimo pedido con `contar`

  constructor(
    private readonly puerto: number,
    private readonly agente: Agent,
    private readonly ip?: string, // X-Forwarded-For que pondria Apache
  ) {}

  cookie(host: string, nombre: string): string | undefined {
    return this.cookies.get(host)?.get(nombre);
  }

  private guardarCookies(host: string, cab: Respuesta['cabeceras']): void {
    let jar = this.cookies.get(host);
    if (!jar) this.cookies.set(host, (jar = new Map()));
    for (const linea of setCookies(cab)) {
      const [par, ...attrs] = linea.split(';');
      const i = par!.indexOf('=');
      const nombre = par!.slice(0, i).trim();
      const valor = par!.slice(i + 1).trim();
      if (attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a))) jar.delete(nombre);
      else jar.set(nombre, valor);
    }
  }

  async pedir(url: string, o: OpcionesPedir = {}): Promise<Respuesta> {
    let actual = new URL(url);
    let metodo = o.metodo ?? 'GET';
    let cuerpo = o.cuerpo;
    for (let saltos = 0; ; saltos++) {
      const host = actual.hostname;
      const jar = this.cookies.get(host);
      const cookie = jar && jar.size > 0 ? [...jar].map(([k, v]) => `${k}=${v}`).join('; ') : undefined;
      const res = await request(`http://127.0.0.1:${this.puerto}${actual.pathname}${actual.search}`, {
        method: metodo as 'GET',
        dispatcher: this.agente,
        headers: {
          host,
          ...(cookie ? { cookie } : {}),
          ...(this.ip ? { 'x-forwarded-for': this.ip } : {}),
          ...(o.cabeceras ?? {}),
        },
        ...(cuerpo !== undefined ? { body: cuerpo } : {}),
      });
      let datos = Buffer.alloc(0);
      if (o.contar) {
        this.bytes = 0;
        for await (const t of res.body) this.bytes += (t as Buffer).length;
      } else {
        datos = Buffer.from(await res.body.arrayBuffer());
      }
      const r: Respuesta = { url: actual.href, estado: res.statusCode, cabeceras: res.headers, cuerpo: datos, texto: datos.toString('utf8') };
      if (!o.contar) this.respuestas.push(r);
      this.guardarCookies(host, res.headers);
      const loc = res.headers.location;
      if (!o.seguir || typeof loc !== 'string' || res.statusCode < 300 || res.statusCode >= 400 || saltos >= 8) return r;
      const siguiente = new URL(loc, actual);
      if (!siguiente.hostname.endsWith(`.${DOMINIO}`)) return r;
      actual = siguiente;
      metodo = 'GET';
      cuerpo = undefined;
    }
  }
}

export interface SistemaMontado {
  id: string;
  nombre?: string;
  real: SistemaDeMentira;
  inicio?: string; // por defecto real.url + '/'
}

export interface Montaje {
  puerta: Puerta;
  registro: string;
  host(id: string, origenReal?: string): string; // subdominio opaco de un origen del sistema
  cliente(ip?: string): Cliente;
  entrar(c: Cliente, id: string, persona?: string, host?: string): Promise<Respuesta>; // canje con volver=/
  cerrar(): Promise<void>;
}

export async function montar(sistemas: SistemaMontado[], extra: Partial<OpcionesPuerta> = {}): Promise<Montaje> {
  asegurarCalce();
  const dir = mkdtempSync(join(tmpdir(), 'puerta-'));
  const registro = join(dir, 'registro.jsonl');
  const lista: Sistema[] = sistemas.map((s) => ({
    id: s.id,
    nombre: s.nombre ?? `Panel ${s.id}`,
    inicio: s.inicio ?? `${s.real.url}/`,
    alias: s.id,
    permitirInternos: true,
  }));
  const puerta = await crearPuerta({
    dominio: DOMINIO,
    puerto: 0,
    secreto: randomBytes(32),
    sistemas: lista,
    fuente: { obtener: async () => ({ usuario: USUARIO, clave: CLAVE }) },
    chromium: CHROME,
    dirCalce: DIR_CALCE,
    registro,
    ...extra,
  });
  const agente = new Agent({ keepAliveTimeout: 1000 });
  const host = (id: string, origenReal?: string): string => {
    const s = lista.find((x) => x.id === id)!;
    const h = puerta.origenes.hostDe(id, origenReal ?? new URL(s.inicio).origin);
    if (!h) throw new Error(`sin host para ${id}`);
    return h;
  };
  return {
    puerta,
    registro,
    host,
    cliente: (ip?: string) => new Cliente(puerta.puerto, agente, ip),
    async entrar(c, id, persona = 'prueba', h = host(id)) {
      const vale = puerta.pases.crearVale(persona, id, h);
      return c.pedir(`https://${h}/__puerta/canjear?vale=${vale}&volver=%2F`);
    },
    async cerrar() {
      await agente.close();
      await puerta.cerrar();
      for (const s of sistemas) await s.real.cerrar();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Cliente WebSocket minimo (RFC 6455) a mano: deja mandar Cookie y Origin a gusto y ver el rechazo crudo.

export interface MarcoWs {
  opcode: number;
  carga: Buffer;
}

export interface ClienteWs {
  estado: number; // del apreton (101 si abrio)
  clave: string; // Sec-WebSocket-Key que mando
  cabeceras: Record<string, string>;
  crudo: string; // cabecera de la respuesta tal cual
  socket: Socket;
  cerrado: Promise<void>; // se cumple cuando el socket se cierra
  escribir(buf: Buffer): Promise<void>; // con contrapresion
  enviar(carga: Buffer | string, opcode?: number): Promise<void>;
  recibir(): Promise<MarcoWs | null>; // null: el socket se cerro
  bytes(): number; // bytes recibidos tras el apreton (solo con `contar`)
  destruir(): void;
}

export function marcoEnmascarado(carga: Buffer, opcode = 0x1): Buffer {
  const n = carga.length;
  const mascara = randomBytes(4);
  const cab = n < 126 ? Buffer.from([0x80 | opcode, 0x80 | n]) : n < 65_536 ? Buffer.from([0x80 | opcode, 0x80 | 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127]), Buffer.alloc(8)]);
  if (n >= 65_536) cab.writeBigUInt64BE(BigInt(n), 2);
  const cuerpo = Buffer.from(carga) as Buffer<ArrayBuffer>;
  for (let i = 0; i < cuerpo.length; i++) cuerpo[i]! ^= mascara[i % 4]!;
  return Buffer.concat([cab, mascara, cuerpo]);
}

export interface OpcionesWs {
  ruta?: string;
  cookie?: string; // valor completo de la cabecera Cookie
  origin?: string | null; // null: sin cabecera Origin
  extra?: Record<string, string>;
  ip?: string; // X-Forwarded-For
  contar?: boolean; // tras el apreton solo cuenta bytes (no arma marcos ni los guarda)
}

export function abrirWs(puerto: number, host: string, o: OpcionesWs = {}): Promise<ClienteWs> {
  return new Promise((resolver, rechazar) => {
    const socket = connect(puerto, '127.0.0.1');
    let cabeza: Buffer = Buffer.alloc(0);
    let resto: Buffer = Buffer.alloc(0);
    let abierto = false;
    let contados = 0;
    let cerro = false;
    const cola: MarcoWs[] = [];
    const esperando: Array<(m: MarcoWs | null) => void> = [];
    const cerrado = new Promise<void>((ok) => socket.once('close', () => {
      cerro = true;
      for (const e of esperando.splice(0)) e(null);
      ok();
    }));
    socket.on('error', () => undefined);

    const marcos = (): void => {
      for (;;) {
        if (resto.length < 2) return;
        const opcode = resto[0]! & 0x0f;
        let largo = resto[1]! & 0x7f;
        let pos = 2;
        if (largo === 126) {
          if (resto.length < 4) return;
          largo = resto.readUInt16BE(2);
          pos = 4;
        } else if (largo === 127) {
          if (resto.length < 10) return;
          largo = Number(resto.readBigUInt64BE(2));
          pos = 10;
        }
        if (resto.length < pos + largo) return;
        const m = { opcode, carga: Buffer.from(resto.subarray(pos, pos + largo)) };
        resto = resto.subarray(pos + largo);
        const e = esperando.shift();
        if (e) e(m);
        else cola.push(m);
      }
    };

    const clave = randomBytes(16).toString('base64');
    const armar = (estado: number, crudo: string): ClienteWs => {
      const cabeceras: Record<string, string> = {};
      for (const l of crudo.split('\r\n').slice(1)) {
        const i = l.indexOf(':');
        if (i > 0) cabeceras[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      const escribir = (buf: Buffer): Promise<void> =>
        new Promise((ok) => {
          if (socket.destroyed) return ok();
          if (socket.write(buf)) ok();
          else socket.once('drain', () => ok());
        });
      return {
        estado,
        clave,
        cabeceras,
        crudo,
        socket,
        cerrado,
        escribir,
        enviar: (carga, opcode = typeof carga === 'string' ? 0x1 : 0x2) => escribir(marcoEnmascarado(typeof carga === 'string' ? Buffer.from(carga) : carga, opcode)),
        recibir: () => {
          const m = cola.shift();
          if (m) return Promise.resolve(m);
          if (cerro) return Promise.resolve(null);
          return new Promise((ok) => esperando.push(ok));
        },
        bytes: () => contados,
        destruir: () => socket.destroy(),
      };
    };

    socket.on('data', (t: Buffer) => {
      if (abierto && o.contar) {
        contados += t.length;
        return;
      }
      if (abierto) {
        resto = resto.length === 0 ? t : Buffer.concat([resto, t]);
        marcos();
        return;
      }
      cabeza = Buffer.concat([cabeza, t]);
      const fin = cabeza.indexOf('\r\n\r\n');
      if (fin < 0) return;
      const crudo = cabeza.subarray(0, fin).toString('latin1');
      const estado = Number(/^HTTP\/1\.1 (\d{3})/.exec(crudo)?.[1] ?? 0);
      abierto = true;
      resto = Buffer.from(cabeza.subarray(fin + 4));
      if (o.contar) {
        contados += resto.length;
        resto = Buffer.alloc(0);
      }
      resolver(armar(estado, crudo));
      marcos();
    });
    socket.on('close', () => {
      if (!abierto) rechazar(new Error('cerrado antes del apreton'));
    });
    const lineas = [
      `GET ${o.ruta ?? '/ws'} HTTP/1.1`,
      `Host: ${host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Key: ${clave}`,
      'Sec-WebSocket-Version: 13',
      ...(o.origin === null ? [] : [`Origin: ${o.origin ?? `https://${host}`}`]),
      ...(o.cookie ? [`Cookie: ${o.cookie}`] : []),
      ...(o.ip ? [`X-Forwarded-For: ${o.ip}`] : []),
      ...Object.entries(o.extra ?? {}).map(([k, v]) => `${k}: ${v}`),
    ];
    socket.write(lineas.join('\r\n') + '\r\n\r\n');
  });
}
