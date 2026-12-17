// Ayuda para las pruebas del servidor: levanta la puerta delante de sistemas de mentira y da un
// cliente HTTP que habla con ella como lo haria un navegador detras de Apache (Host del subdominio
// opaco, cookies por host). Todo en 127.0.0.1 y puertos al azar.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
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
