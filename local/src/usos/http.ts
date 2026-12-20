import type { Entrada, PlantillaHttp } from '../boveda.js';
import type { FlujoUso } from '../agente.js';
import { ErrorUso } from './error.js';

const METODOS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const MAX_REDIRECCIONES = 5;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// cabeceras que el cliente nunca puede fijar
const PROHIBIDAS = new Set(['authorization', 'cookie', 'host', 'proxy-authorization', 'content-length', 'transfer-encoding', 'connection']);

type Opciones = { permitirHttp?: boolean };
type Pedido = { metodo: string; ruta: string; cabeceras: [string, string][]; cuerpo: boolean };

export function baseValida(p: PlantillaHttp, o: Opciones): URL {
  let b: URL;
  try {
    b = new URL(p.base);
  } catch {
    throw new ErrorUso('La base de la credencial no es una URL válida.');
  }
  if (b.protocol !== 'https:' && !(o.permitirHttp && b.protocol === 'http:'))
    throw new ErrorUso('La base de la credencial debe usar https.');
  if (b.username !== '' || b.password !== '') throw new ErrorUso('La base de la credencial no debe llevar usuario ni clave.');
  return b;
}

function analizar(p: PlantillaHttp, args: string[]): Pedido {
  const metodo = args[0];
  if (metodo === undefined || !METODOS.has(metodo)) throw new ErrorUso('Método no permitido (GET, POST, PUT, PATCH, DELETE o HEAD).');
  const ruta = args[1];
  if (ruta === undefined) throw new ErrorUso('Falta la ruta.');
  const propia = p.auth.forma === 'cabecera' ? p.auth.nombre.toLowerCase() : undefined;
  const cabeceras: [string, string][] = [];
  let cuerpo = false;
  for (let i = 2; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--salida') continue; // la CLI escribe a archivo de su lado
    if (a === '--cuerpo') {
      if (args[++i] !== '-') throw new ErrorUso('--cuerpo solo admite «-» (la CLI resuelve los archivos).');
      cuerpo = true;
    } else if (a === '--cabecera') {
      const v = args[++i];
      if (v === undefined) throw new ErrorUso('--cabecera necesita Nombre:valor.');
      const k = v.indexOf(':');
      const nombre = k < 0 ? '' : v.slice(0, k);
      const valor = k < 0 ? '' : v.slice(k + 1).trim();
      if (!TOKEN.test(nombre) || /[\0\r\n]/.test(valor)) throw new ErrorUso('Cabecera mal formada.');
      const n = nombre.toLowerCase();
      if (PROHIBIDAS.has(n) || n === propia) throw new ErrorUso(`La cabecera «${nombre}» no está permitida.`);
      cabeceras.push([nombre, valor]);
    } else {
      throw new ErrorUso(`El argumento «${a}» no está permitido.`);
    }
  }
  if (cuerpo && (metodo === 'GET' || metodo === 'HEAD')) throw new ErrorUso(`${metodo} no admite cuerpo.`);
  return { metodo, ruta, cabeceras, cuerpo };
}

function segmentosOk(pathname: string): boolean {
  for (const s of pathname.split('/')) {
    let d: string;
    try {
      d = decodeURIComponent(s);
    } catch {
      return false;
    }
    if (d === '.' || d === '..' || d.includes('/') || d.includes('\\')) return false;
  }
  return true;
}

function dentro(u: URL, base: URL): boolean {
  if (u.origin !== base.origin || u.username !== '' || u.password !== '') return false;
  if (!segmentosOk(u.pathname)) return false;
  const pref = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  return u.pathname === base.pathname || u.pathname.startsWith(pref);
}

function urlInicial(ruta: string, base: URL): URL {
  // solo rutas absolutas del host (una sola barra inicial), sin caracteres de control ni ambiguos
  if (!ruta.startsWith('/') || ruta.startsWith('//') || /[\s\\#\u0000-\u001f\u007f]/.test(ruta))
    throw new ErrorUso('La ruta no es válida.');
  const crudo = ruta.split('?')[0]!;
  if (!segmentosOk(crudo)) throw new ErrorUso('La ruta no es válida.');
  let u: URL;
  try {
    u = new URL(ruta, base);
  } catch {
    throw new ErrorUso('La ruta no es válida.');
  }
  if (!dentro(u, base)) throw new ErrorUso('La ruta queda fuera del prefijo de la credencial.');
  return u;
}

/** Devuelve la URL a pedir y las cabeceras de autenticacion, recalculadas para esa URL. */
export function autenticar(e: Entrada & { tipo: 'http' }, u: URL, extra: [string, string][]): { url: URL; cab: Headers } {
  const a = e.plantilla.auth;
  const url = new URL(u);
  const cab = new Headers();
  for (const [n, v] of extra) cab.append(n, v);
  switch (a.forma) {
    case 'bearer':
      cab.set('authorization', `Bearer ${e.secreto}`);
      break;
    case 'basic':
      cab.set('authorization', `Basic ${Buffer.from(`${a.usuario}:${e.secreto}`).toString('base64')}`);
      break;
    case 'cpanel':
      cab.set('authorization', `cpanel ${a.usuario}:${e.secreto}`);
      break;
    case 'cabecera':
      cab.set(a.nombre, e.secreto);
      break;
    case 'query':
      url.searchParams.set(a.parametro, e.secreto);
      break;
  }
  return { url, cab };
}

// Lee el cuerpo de la entrada. Un corte (bloquear, revocar, quien pidio se fue) no espera a que la entrada termine:
// devuelve null y el uso acaba; si no, el uso quedaria «en curso» con el secreto en memoria.
async function leerEntrada(f: FlujoUso): Promise<Buffer | null> {
  const trozos: Buffer[] = [];
  const leer = (async (): Promise<Buffer> => {
    for await (const b of f.entrada) trozos.push(Buffer.from(b));
    return Buffer.concat(trozos);
  })();
  leer.catch(() => undefined);
  if (f.senal.aborted) return null;
  let soltar = (): void => undefined;
  const corte = new Promise<null>((res) => {
    const h = (): void => res(null);
    f.senal.addEventListener('abort', h, { once: true });
    soltar = () => f.senal.removeEventListener('abort', h);
  });
  try {
    return await Promise.race([leer, corte]);
  } finally {
    soltar();
  }
}

export async function ejecutarHttp(e: Entrada, args: string[], flujo: FlujoUso, o: Opciones = {}): Promise<number> {
  if (e.tipo !== 'http') throw new ErrorUso('La credencial no es de tipo http.');
  const enc = new TextEncoder();
  let base: URL;
  let pedido: Pedido;
  let actual: URL;
  try {
    base = baseValida(e.plantilla, o);
    pedido = analizar(e.plantilla, args);
    actual = urlInicial(pedido.ruta, base);
  } catch (err) {
    if (!(err instanceof ErrorUso)) throw err;
    flujo.error(enc.encode(`${err.message}\n`));
    return 2;
  }
  if (flujo.senal.aborted) return 143;

  try {
    const cuerpo = pedido.cuerpo ? await leerEntrada(flujo) : undefined;
    if (cuerpo === null) return 143;
    let metodo = pedido.metodo;
    let enviar = cuerpo;
    let resp: Response;
    for (let saltos = 0; ; saltos++) {
      const { url, cab } = autenticar(e, actual, pedido.cabeceras);
      resp = await fetch(url, {
        method: metodo,
        headers: cab,
        body: enviar !== undefined && enviar.length > 0 ? new Uint8Array(enviar) : undefined,
        redirect: 'manual',
        signal: flujo.senal,
      });
      const loc = resp.headers.get('location');
      if (resp.status < 300 || resp.status >= 400 || loc === null || saltos >= MAX_REDIRECCIONES) break;
      let sig: URL;
      try {
        sig = new URL(loc, actual);
      } catch {
        break;
      }
      // la clave de query nunca viaja en la Location: se recalcula
      if (e.plantilla.auth.forma === 'query') sig.searchParams.delete(e.plantilla.auth.parametro);
      if (!dentro(sig, base)) break;
      await resp.body?.cancel();
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && metodo === 'POST')) {
        if (metodo !== 'HEAD') metodo = 'GET';
        enviar = undefined;
      }
      actual = sig;
    }
    flujo.salida(enc.encode(`HTTP ${resp.status}\n`));
    if (metodo !== 'HEAD' && resp.body) {
      for await (const b of resp.body) flujo.salida(b);
    }
    return resp.status >= 200 && resp.status < 300 ? 0 : 1;
  } catch {
    if (flujo.senal.aborted) return 143;
    // el mensaje de fetch puede incluir la URL (y con ella la clave de query): no se reenvia
    flujo.error(enc.encode('La petición HTTP falló.\n'));
    return 1;
  }
}
