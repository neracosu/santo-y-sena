// La prueba diaria de salud (13.3, 13.7): comprueba que la puerta todavia puede «entrar sola» a un sistema y abrir
// tres pantallas. No cambia nada en el sistema real: solo entra y hace GET dentro del origen del sistema. La clave
// de la prueba nunca sale a pedido de la puerta: sale con el `n` de un evento `probar` que emitio el agente.
import { request, type Dispatcher } from 'undici';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import type { ResultadoEntrada } from './entrada/navegador.js';
import { Frasco, type CookieExportada } from './frasco.js';
import type { Clave, Sistema } from './tipos.js';

export type Salud = { ok: boolean; hora: string; nota: string };

const DIA_MS = 24 * 60 * 60_000;
/** Cuando la prueba no pudo correr (sin clave, sin permiso): no cuenta como mal del sistema. */
export const NOTA_SIN_CORRER = 'La prueba no pudo correr.';

/**
 * Lleva la ultima salud de cada sistema. `alCambiar` suena cuando el resultado cambia respecto al anterior (y con el
 * primero de cada sistema): quien lo recibe avisa solo si es un paso a mal (el aviso de mal a mal no se repite).
 * Una prueba que no pudo correr (`probar` lanza) no cambia nada y no cuenta como hecha.
 */
export class Vigia {
  private readonly reloj: () => number;
  private readonly probar: (s: SistemaGuardado) => Promise<Salud>;
  private readonly alCambiar: (idSistema: string, s: Salud) => void;
  private readonly ultima = new Map<string, Salud>();
  private readonly hechaEn = new Map<string, number>();
  private readonly enCurso = new Map<string, Promise<Salud>>();
  // los sistemas que dio la ultima jornada: `ahora` solo prueba los que conoce
  private readonly conocidos = new Map<string, SistemaGuardado>();

  constructor(o: { reloj?: () => number; probar: (s: SistemaGuardado) => Promise<Salud>; alCambiar: (idSistema: string, s: Salud) => void }) {
    this.reloj = o.reloj ?? Date.now;
    this.probar = o.probar;
    this.alCambiar = o.alCambiar;
  }

  /** Una vez por dia (24 h) y sistema, con la jornada dada: los sistemas que ya se probaron hoy se saltan. */
  alTenerJornada(sistemas: SistemaGuardado[]): void {
    const t = this.reloj();
    this.conocidos.clear();
    for (const s of sistemas) this.conocidos.set(s.id, s);
    for (const s of sistemas) {
      const antes = this.hechaEn.get(s.id);
      if (this.enCurso.has(s.id) || (antes !== undefined && t - antes < DIA_MS)) continue;
      void this.correr(s);
    }
  }

  /** Prueba ahora (la pide el dueño por el panel): comparte la prueba en curso del mismo sistema. */
  ahora(idSistema: string): Promise<Salud> {
    const g = this.conocidos.get(idSistema);
    if (!g) return Promise.resolve({ ok: false, hora: new Date(this.reloj()).toISOString(), nota: NOTA_SIN_CORRER });
    return this.correr(g);
  }

  de(idSistema: string): Salud | null {
    return this.ultima.get(idSistema) ?? null;
  }

  private correr(s: SistemaGuardado): Promise<Salud> {
    const vigente = this.enCurso.get(s.id);
    if (vigente) return vigente;
    const p = (async (): Promise<Salud> => {
      let r: Salud;
      try {
        r = await this.probar(s);
      } catch {
        // sin clave o sin permiso: ni cambia la salud ni cuenta como probado hoy
        return { ok: false, hora: new Date(this.reloj()).toISOString(), nota: NOTA_SIN_CORRER };
      }
      const antes = this.ultima.get(s.id);
      this.ultima.set(s.id, r);
      this.hechaEn.set(s.id, this.reloj());
      if (antes === undefined || antes.ok !== r.ok) {
        try {
          this.alCambiar(s.id, r);
        } catch {
          // un aviso perdido no frena nada
        }
      }
      return r;
    })().finally(() => {
      this.enCurso.delete(s.id);
    });
    this.enCurso.set(s.id, p);
    return p;
  }
}

// ---- la prueba misma ----

export interface DepsPrueba {
  /** entra al sistema con Chromium (con el cupo de los sondeos) */
  entrar(s: Sistema, c: Clave): Promise<ResultadoEntrada>;
  /** la salida con la guarda de destinos; la comparte la puerta, aqui no se destruye */
  salida(s: Sistema): Dispatcher;
  /** sale de verdad del sistema real (la sesion de prueba no se queda abierta) */
  salir(s: Sistema, r: { cookies: CookieExportada[]; llegada: string; ua: string }): void;
  reloj?: () => number;
  /** plazo de la navegacion (20 s) */
  plazoMs?: number;
}

const PANTALLAS = 3;
const TOPE_CUERPO = 512 * 1024;
const REDIRECCIONES = 3;
const PLAZO_NAVEGAR_MS = 20_000;
// enlaces que cambian algo, salen o bajan archivos: la prueba nunca los sigue
// unica fuente de esta expresion: campana/pasos.mjs (un .mjs no importa un .ts) guarda una copia y
// test/campana.test.ts comprueba que sean iguales
export const PELIGROSOS = /(log-?out|log-?off|sign-?out|salir|cerrar|desconect|exit|delete|borrar|eliminar|remove|destroy|\.(zip|gz|tar|pdf|exe|png|jpe?g|gif|svg|ico|css|js|mp[34]|csv|xlsx?))/i;

const NOTAS_ENTRADA: Record<string, string> = {
  'sin-campos': 'No pudo entrar: no se encontró el formulario de entrada.',
  rechazada: 'No pudo entrar: el sistema no aceptó la clave.',
  tiempo: 'No pudo entrar: el sistema tardó demasiado.',
  navegador: 'No pudo entrar: no se pudo abrir el navegador.',
};

const sinConsulta = (u: URL): string => u.origin + u.pathname;

function enlacesDe(html: string, base: URL, origen: string): URL[] {
  const salida: URL[] = [];
  const re = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (let m = re.exec(html); m !== null; m = re.exec(html)) {
    const crudo = (m[1] ?? m[2] ?? '').trim();
    if (crudo === '' || crudo.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(crudo)) continue;
    try {
      const u = new URL(crudo, base);
      u.hash = '';
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== origen) continue;
      if (PELIGROSOS.test(u.pathname)) continue;
      salida.push(u);
    } catch {
      // un enlace roto no frena la prueba
    }
  }
  return salida;
}

async function leerTexto(cuerpo: Dispatcher.ResponseData['body']): Promise<string> {
  const trozos: Buffer[] = [];
  let n = 0;
  for await (const t of cuerpo) {
    const b = Buffer.from(t as Uint8Array);
    n += b.length;
    trozos.push(b);
    if (n >= TOPE_CUERPO) break;
  }
  cuerpo.destroy();
  return Buffer.concat(trozos).toString('utf8');
}

/** GET de una pantalla (con hasta 3 redirecciones dentro del origen). Devuelve el HTML, 'fuera' si sale del origen o null si no abrio bien. */
async function abrir(d: Dispatcher, frasco: Frasco, url: URL, ua: string, origen: string, entrada: string | null, senal: AbortSignal): Promise<{ html: string; fin: URL } | 'fuera' | null> {
  let actual = url;
  for (let i = 0; i <= REDIRECCIONES; i++) {
    const cookie = frasco.cabecera(actual.href);
    const r = await request(actual, {
      method: 'GET',
      dispatcher: d,
      headers: { 'user-agent': ua !== '' ? ua : 'Mozilla/5.0', accept: 'text/html,*/*', 'accept-encoding': 'identity', ...(cookie !== '' ? { cookie } : {}) },
      signal: senal,
    });
    const sc = r.headers['set-cookie'];
    if (sc) frasco.guardar(Array.isArray(sc) ? sc : [sc], actual.href);
    if (r.statusCode >= 300 && r.statusCode < 400) {
      const loc = r.headers.location;
      await r.body.dump({ limit: 65_536 }).catch(() => undefined);
      if (typeof loc !== 'string') return null;
      const sig = new URL(loc, actual);
      // un enlace que sale del sistema no es una pantalla del sistema: no se sigue ni se cuenta
      if (sig.origin !== origen) return 'fuera';
      // volver a la pagina de entrada es perder la sesion
      if (entrada !== null && sinConsulta(sig) === entrada && sinConsulta(url) !== entrada) return null;
      actual = sig;
      continue;
    }
    if (r.statusCode < 200 || r.statusCode >= 300) {
      await r.body.dump({ limit: 65_536 }).catch(() => undefined);
      return null;
    }
    const tipo = String(r.headers['content-type'] ?? '');
    const html = /html/i.test(tipo) || tipo === '' ? await leerTexto(r.body) : (await r.body.dump({ limit: 65_536 }).catch(() => undefined), '');
    return { html, fin: actual };
  }
  return null;
}

/**
 * Entra sola con la clave de prueba y abre tres pantallas por enlaces del mismo origen (GET). Las notas son fijas:
 * nunca llevan la clave, el usuario, la direccion ni el texto de un error. La sesion de prueba se cierra siempre.
 */
export async function probarEntrada(d: DepsPrueba, s: Sistema, clave: Clave): Promise<Salud> {
  const reloj = d.reloj ?? Date.now;
  const salud = (ok: boolean, nota: string): Salud => ({ ok, hora: new Date(reloj()).toISOString(), nota });
  let r: ResultadoEntrada;
  try {
    r = await d.entrar(s, clave);
  } catch {
    return salud(false, NOTAS_ENTRADA.navegador!);
  }
  if (!r.ok) return salud(false, NOTAS_ENTRADA[r.motivo] ?? NOTAS_ENTRADA.navegador!);
  const frasco = new Frasco();
  const corte = new AbortController();
  const reloj2 = setTimeout(() => corte.abort(), d.plazoMs ?? PLAZO_NAVEGAR_MS);
  try {
    frasco.importar(r.cookies, r.llegada);
    const inicio = new URL(s.inicio);
    const origen = inicio.origin;
    let entrada: string | null = null;
    try {
      entrada = r.entrada ? sinConsulta(new URL(r.entrada)) : null;
    } catch {
      entrada = null;
    }
    const dispatcher = d.salida(s);
    const vistas = new Set<string>();
    const cola: URL[] = [new URL(r.llegada)];
    let abiertas = 0;
    while (abiertas < PANTALLAS && cola.length > 0) {
      const u = cola.shift()!;
      const sin = sinConsulta(u);
      if (vistas.has(sin)) continue;
      vistas.add(sin);
      const p = await abrir(dispatcher, frasco, u, r.ua, origen, entrada, corte.signal);
      if (p === 'fuera' && abiertas > 0) continue;
      if (!p || p === 'fuera') return salud(false, `Entró sola, pero la pantalla ${abiertas + 1} no abrió bien.`);
      abiertas++;
      for (const e of enlacesDe(p.html, p.fin, origen)) if (!vistas.has(sinConsulta(e))) cola.push(e);
    }
    return salud(true, abiertas >= PANTALLAS ? `Entró sola y abrió ${PANTALLAS} pantallas.` : `Entró sola y abrió ${abiertas} pantalla${abiertas === 1 ? '' : 's'} (no hay más enlaces).`);
  } catch {
    return salud(false, 'Entró sola, pero la navegación falló.');
  } finally {
    clearTimeout(reloj2);
    try {
      d.salir(s, { cookies: r.cookies, llegada: r.llegada, ua: r.ua });
    } catch {
      // la salida es de mejor esfuerzo
    }
    frasco.vaciar();
  }
}
