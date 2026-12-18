import { CookieJar } from 'tough-cookie';
import { request } from 'undici';
import { puertoDe, type CookieExportada } from '../frasco.js';
import { hostPermitido } from '../origenes.js';
import { salidaPara } from '../salida.js';
import type { Clave, Sistema } from '../tipos.js';
import { cookiesSinClave, llegadaSinClave } from './fuga.js';
import type { ResultadoEntrada } from './navegador.js';

// Lo aprendido de un login en navegador. Nunca guarda valores: solo direcciones y nombres de campos.
export interface Receta {
  formulario: string;
  accion: string;
  campos: { usuario: string; clave: string };
}

const MAX_SALTOS = 5;
const MAX_CUERPO = 1_048_576;
const TOPE_MS = 30_000;
const UA_POR_DEFECTO = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36';

class Rechazo extends Error {}

function decodificar(v: string): string {
  return v
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function atributos(tag: string): Record<string, string> {
  const salida: Record<string, string> = {};
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const cuerpo = tag.replace(/^<\w+/, '').replace(/\/?>$/, '');
  for (let m = re.exec(cuerpo); m; m = re.exec(cuerpo)) {
    salida[m[1]!.toLowerCase()] = decodificar(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return salida;
}

// Ocultos del formulario que contiene el campo de clave; null si el formulario ya no es el mismo.
function ocultosDe(html: string, campos: Receta['campos']): Array<[string, string]> | null {
  for (const f of html.matchAll(/<form\b[^>]*>([\s\S]*?)(?:<\/form\s*>|$)/gi)) {
    const inputs = [...f[1]!.matchAll(/<input\b[^>]*>/gi)].map((m) => atributos(m[0]));
    const tieneClave = inputs.some((i) => i['name'] === campos.clave && (i['type'] ?? '').toLowerCase() === 'password');
    const tieneUsuario = inputs.some((i) => i['name'] === campos.usuario);
    if (!tieneClave || !tieneUsuario) continue;
    return inputs
      .filter((i) => (i['type'] ?? '').toLowerCase() === 'hidden' && i['name'] && i['name'] !== campos.usuario && i['name'] !== campos.clave)
      .map((i) => [i['name']!, i['value'] ?? '']);
  }
  return null;
}

// `vistas`: nombre=valor -> puertos de los origenes que pusieron la cookie (el frasco la ata a ellos)
function exportar(jar: CookieJar, vistas: Map<string, Set<string>>): CookieExportada[] {
  return jar.serializeSync().cookies.flatMap((c) => {
    if (!c.key || !c.domain) return [];
    const puertos = vistas.get(`${c.key}=${String(c.value ?? '')}`);
    const exp = typeof c.expires === 'string' && c.expires !== 'Infinity' ? Date.parse(c.expires) : NaN;
    return [{
      name: c.key,
      value: String(c.value ?? ''),
      domain: c.hostOnly ? String(c.domain) : `.${String(c.domain)}`,
      path: String(c.path ?? '/'),
      expires: Number.isNaN(exp) ? -1 : Math.floor(exp / 1000),
      httpOnly: !!c.httpOnly,
      secure: !!c.secure,
      ...(c.sameSite ? { sameSite: String(c.sameSite) } : {}),
      ...(puertos ? { puertos: [...puertos] } : {}),
    }];
  });
}

const firmaHttpOnly = (jar: CookieJar): Set<string> =>
  new Set(jar.serializeSync().cookies.filter((c) => c.httpOnly).map((c) => `${c.domain}|${c.path}|${c.key}=${c.value}`));

// Repite el login con HTTP puro usando una receta aprendida. Sale siempre por salidaPara(s).
export async function repetir(r: Receta, c: Clave, s: Sistema, ua: string = UA_POR_DEFECTO): Promise<ResultadoEntrada> {
  const dispatcher = salidaPara(s);
  const jar = new CookieJar(undefined, { rejectPublicSuffixes: true, looseMode: true });
  const vistas = new Map<string, Set<string>>();
  const signal = AbortSignal.timeout(TOPE_MS);
  const verificar = (u: URL): void => {
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !hostPermitido(s, u.hostname)) throw new Rechazo();
  };

  async function pedir(inicial: string, metodo: 'GET' | 'POST', cuerpo?: string): Promise<{ url: string; cuerpo: string }> {
    let url = new URL(inicial);
    let m = metodo;
    let datos = cuerpo;
    for (let saltos = 0; ; saltos++) {
      verificar(url);
      const cookie = jar.getCookieStringSync(url.href);
      const res = await request(url, {
        method: m,
        dispatcher,
        signal,
        headers: {
          'user-agent': ua,
          accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          ...(cookie ? { cookie } : {}),
          ...(m === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(r.formulario).origin, referer: r.formulario } : {}),
        },
        ...(m === 'POST' && datos !== undefined ? { body: datos } : {}),
      });
      const sc = res.headers['set-cookie'];
      for (const linea of Array.isArray(sc) ? sc : sc ? [sc] : []) {
        const puesta = jar.setCookieSync(linea, url.href, { ignoreError: true });
        if (!puesta) continue;
        const k = `${puesta.key}=${puesta.value}`;
        let v = vistas.get(k);
        if (!v) vistas.set(k, (v = new Set()));
        v.add(puertoDe(url.href));
      }
      const loc = res.headers['location'];
      if (res.statusCode >= 300 && res.statusCode < 400 && typeof loc === 'string') {
        await res.body.dump();
        if (saltos >= MAX_SALTOS) throw new Rechazo();
        url = new URL(loc, url);
        if (res.statusCode !== 307 && res.statusCode !== 308) {
          m = 'GET';
          datos = undefined;
        }
        continue;
      }
      const trozos: Buffer[] = [];
      let n = 0;
      for await (const t of res.body) {
        trozos.push(t as Buffer);
        n += (t as Buffer).length;
        if (n >= MAX_CUERPO) break;
      }
      res.body.destroy();
      return { url: url.href, cuerpo: Buffer.concat(trozos).toString('utf8') };
    }
  }

  try {
    verificar(new URL(r.accion));
    const pagina = await pedir(r.formulario, 'GET');
    const ocultos = ocultosDe(pagina.cuerpo, r.campos);
    if (!ocultos) return { ok: false, motivo: 'rechazada' };
    const antes = firmaHttpOnly(jar);
    const form = new URLSearchParams(ocultos);
    form.set(r.campos.usuario, c.usuario);
    form.set(r.campos.clave, c.clave);
    const final = await pedir(r.accion, 'POST', form.toString());
    const nueva = [...firmaHttpOnly(jar)].some((f) => !antes.has(f));
    if (!nueva || /type\s*=\s*["']?password/i.test(final.cuerpo)) return { ok: false, motivo: 'rechazada' };
    // la llegada y las cookies legibles terminan en el navegador: nunca con la clave
    const llegada = llegadaSinClave(final.url, c);
    if (llegada === null) return { ok: false, motivo: 'rechazada' };
    return { ok: true, cookies: cookiesSinClave(exportar(jar, vistas), c), ua, llegada, receta: r };
  } catch (e) {
    // sin detalle del error: podria arrastrar la direccion o el cuerpo de la peticion
    return { ok: false, motivo: signal.aborted || (e instanceof Error && e.name === 'TimeoutError') ? 'tiempo' : 'rechazada' };
  } finally {
    await dispatcher.close().catch(() => undefined);
  }
}
