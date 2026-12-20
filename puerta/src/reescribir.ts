import { pipeline, Transform, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib';
import { HTMLRewriter } from 'html-rewriter-wasm';
import type { Huella, Tramo } from './entrada/fuga.js';
import { traducirTexto, type Mapa } from './traducir.js';

// Reescritura en flujo de los cuerpos de texto que vienen del sistema real.
//
// Todo el trabajo sobre texto se hace en `latin1` (un caracter por byte): los bytes fuera de ASCII
// pasan idénticos sea cual sea la codificación de la pagina; los origenes que se cambian son ASCII.
// Para el HTML, el analizador (lol-html) solo habla UTF-8, asi que cada byte se envuelve como el
// caracter latin1 equivalente (UTF-8 de U+0000..U+00FF) y al salir se desenvuelve: sin perdida.

export interface Hallazgos {
  campoDeClave: boolean; // se llena al terminar el flujo
}

export interface OpcionesReescritor {
  tipo: string | undefined; // Content-Type
  codificacion: string | undefined; // Content-Encoding del sistema real
  mapa: Mapa;
  calce?: { src: string; nonce: string; config: string }; // solo para HTML
  hallazgos?: Hallazgos;
  origenReal?: string; // origen real del sistema: da el esquema de las URL sin esquema (//host)
  tachar?: string[]; // valores de las cookies HttpOnly del frasco: no deben llegar a la persona en un cuerpo
  huella?: Huella; // huella de la clave (vista latin1): cada forma de la clave se tacha del cuerpo
  soloTachar?: boolean; // sin reescribir aunque sea un tipo reescribible (un 206, un flujo de eventos)
}

const TIPOS_TEXTO = new Set([
  'text/html',
  'text/css',
  'application/javascript',
  'text/javascript',
  'application/json',
  'application/xml',
  'text/xml',
]);

function esTextoReescribible(base: string): boolean {
  return TIPOS_TEXTO.has(base) || base.endsWith('+json') || base.endsWith('+xml');
}

// Fabrica de descompresor (se crea al llegar el primer trozo, porque deflate se decide por el primer byte)
type Fabrica = (primero: Buffer) => Transform;

// Content-Encoding: deflate deberia ser zlib, pero algunos servidores mandan deflate crudo
function esZlib(b: Buffer): boolean {
  return b.length >= 2 && (b[0]! & 0x0f) === 8 && ((b[0]! << 8) | b[1]!) % 31 === 0;
}

function descompresor(codificacion: string | undefined): Fabrica | null | undefined {
  // undefined: sin compresion; null: codificacion que no sabemos deshacer
  const c = (codificacion ?? '').trim().toLowerCase();
  if (c === '' || c === 'identity') return undefined;
  if (c === 'gzip' || c === 'x-gzip') return () => createGunzip();
  if (c === 'br') return () => createBrotliDecompress();
  if (c === 'deflate') return (primero) => (esZlib(primero) ? createInflate() : createInflateRaw());
  return null;
}

// ---- sustitucion de texto con ventana de arrastre ----

// Caracteres que pueden formar parte de un origen en cualquiera de sus formas (literal, escapada con
// \/, codificada con %XX o sin esquema). Un origen nunca contiene otro caracter, asi que cortar el
// flujo justo despues de uno que no esta en este conjunto nunca parte un origen.
function esDeOrigen(c: number): boolean {
  return (
    (c >= 48 && c <= 58) || // 0-9 y :
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 46 || c === 45 || c === 95 || // . - _
    c === 47 || c === 92 || c === 37 || // / \ %
    c === 91 || c === 93 // [ ]
  );
}

const VENTANA_MINIMA = 1024;
const TOPE_VISTOS = 4096;

// esquema://host[:puerto] en forma literal, escapada (https:\/\/) o codificada (https%3A%2F%2F)
// host DNS: etiquetas de 1 a 63 caracteres, hasta 253 en total (el lookahead acota el largo; es lineal)
const HOST = String.raw`(?=[A-Za-z0-9.-]{1,253}(?![A-Za-z0-9.-]))(?:[A-Za-z0-9-]{1,63}\.){0,126}[A-Za-z0-9-]{1,63}`;
const DESCUBRE = new RegExp(String.raw`(https?|wss?)(?::\\?\/\\?\/|%3A%2F%2F)(${HOST})(?:(?::|%3A)(\d{1,5}))?`, 'gi');

// cualquier inicio posible de un origen, con o sin esquema
const FRONTERA = new RegExp(String.raw`(?:(?:https?|wss?)(?::\\?\/\\?\/|%3A%2F%2F)|\/\/)${HOST}(?:(?::|%3A)\d{1,5})?`, 'gi');

class Sustituidor {
  private resto = ''; // lo retenido: a lo sumo la ventana (>= 1024) mas ~300 caracteres de un origen (esquema + host de 253 + puerto)
  private readonly vistos = new Set<string>();

  constructor(private readonly mapa: Mapa) {}

  // Devuelve el texto ya traducido que se puede emitir; lo que podria ser un origen a medias se guarda.
  empujar(texto: string, fin: boolean): string {
    const s = this.resto + texto;
    let corte = s.length;
    if (!fin) {
      corte = 0;
      for (let i = s.length - 1; i >= 0; i--) {
        if (!esDeOrigen(s.charCodeAt(i))) {
          corte = i + 1;
          break;
        }
      }
      // una racha sin separadores mas larga que la ventana (no es texto normal): se corta por ventana
      const ventana = this.ventana();
      if (s.length - corte > ventana) corte = this.corteSeguro(s, s.length - ventana);
    }
    this.resto = s.slice(corte);
    const listo = s.slice(0, corte);
    if (listo === '') return '';
    this.descubrir(listo);
    return traducirTexto(listo, this.mapa);
  }

  // Corte por ventana dentro de una racha larga: si cae dentro de un origen (o pegado a su final, donde
  // aun cuenta el lookahead de la sustitucion), se retrocede al inicio de ese origen.
  private corteSeguro(s: string, corte: number): number {
    for (const m of s.matchAll(FRONTERA)) {
      const a = m.index;
      const b = a + m[0].length + 6;
      if (a >= corte) break;
      if (corte < b) return a;
    }
    return corte;
  }

  // El largo de la forma mas larga de un origen asignado (la codificada triplica los separadores)
  private ventana(): number {
    let mayor = 0;
    for (const p of this.mapa.pares()) mayor = Math.max(mayor, p.real.length);
    return Math.max(VENTANA_MINIMA, mayor * 3 + 32);
  }

  // Asigna host de la puerta a los origenes permitidos que aun no estaban en el mapa
  private descubrir(texto: string): void {
    for (const m of texto.matchAll(DESCUBRE)) {
      const esquema = m[1]!.toLowerCase();
      const secure = esquema === 'https' || esquema === 'wss';
      this.descubrirOrigen(`${secure ? 'https' : 'http'}://${m[2]!.toLowerCase()}${m[3] ? ':' + m[3] : ''}`);
    }
  }

  descubrirOrigen(origen: string): boolean {
    if (this.vistos.has(origen)) return this.mapa.aPuerta(origen + '/') !== null;
    if (this.vistos.size >= TOPE_VISTOS) this.vistos.clear();
    this.vistos.add(origen);
    return this.mapa.aPuerta(origen + '/') !== null;
  }
}

// ---- tachado de secretos (valores de cookies HttpOnly) ----

export const TACHADO = '[oculto]';
const LARGO_MINIMO_SECRETO = 16;

/**
 * Las formas en que el valor de una cookie puede aparecer en una respuesta: tal cual, codificado, y decodificado
 * (lo que un sistema imprime al leerla: `$_COOKIE`, phpinfo), tambien con `+` como espacio. Las muy cortas no cuentan.
 */
export function formasDeSecreto(v: string): string[] {
  const formas = new Set<string>([v, encodeURIComponent(v)]);
  for (const crudo of [v, v.replace(/\+/g, ' ')]) {
    try {
      const d = decodeURIComponent(crudo);
      if (d.length >= LARGO_MINIMO_SECRETO) formas.add(d);
    } catch {
      // un %XX mal formado: no hay forma decodificada
    }
  }
  return [...formas];
}

// Quita del texto los valores de las cookies HttpOnly (literal y en forma encodeURIComponent) y, con la huella de
// la sesion, cada forma de la clave del sistema y de la semilla TOTP, aunque lleguen partidos entre trozos: retiene a
// lo sumo (largo del secreto mas largo - 1) caracteres. Ningun secreto cruza un salto de linea, asi que lo que esta
// antes del ultimo \n sale en el acto (un flujo de eventos no se demora).
class Tachador {
  private resto = '';
  private readonly re: RegExp | null;
  private readonly retener: number;
  private readonly saltoLibre: boolean;

  constructor(
    secretos: string[],
    private readonly huella?: Huella,
  ) {
    const formas = new Set<string>();
    for (const v of secretos) {
      if (v.length < LARGO_MINIMO_SECRETO) continue;
      for (const f of formasDeSecreto(v)) formas.add(f);
    }
    // en latin1 (un caracter por byte): un valor fuera de ASCII se busca por sus bytes UTF-8
    const lista = [...formas].map((f) => Buffer.from(f, 'utf8').toString('latin1')).sort((a, b) => b.length - a.length);
    this.re = lista.length === 0 ? null : new RegExp(lista.map((f) => f.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|'), 'g');
    if (huella?.vacia()) this.huella = undefined;
    const maximo = Math.max(lista[0]?.length ?? 0, this.huella?.maximo ?? 0);
    this.retener = maximo === 0 ? 0 : maximo - 1;
    this.saltoLibre = !lista.some((f) => f.includes('\n')) && !this.huella?.conSalto;
  }

  activo(): boolean {
    return this.re !== null || this.huella !== undefined;
  }

  empujar(texto: string, fin: boolean): string {
    if (!this.activo()) return texto;
    const s = this.resto + texto;
    let limite = fin ? s.length : Math.max(0, s.length - this.retener);
    if (!fin && this.saltoLibre) limite = Math.max(limite, s.lastIndexOf('\n') + 1);
    const tramos: Tramo[] = [];
    if (this.re) {
      this.re.lastIndex = 0;
      for (let m = this.re.exec(s); m !== null && m.index < limite; m = this.re.exec(s)) tramos.push({ i: m.index, largo: m[0].length });
    }
    if (this.huella) for (const t of this.huella.tramos(s)) if (t.i < limite) tramos.push(t);
    tramos.sort((a, b) => a.i - b.i || b.largo - a.largo);
    let salida = '';
    let desde = 0;
    for (const t of tramos) {
      if (t.i < desde) continue;
      salida += s.slice(desde, t.i) + TACHADO;
      desde = t.i + t.largo;
    }
    // lo que empieza antes del limite y no es un secreto ya no puede serlo: sale; el resto se retiene
    const corte = Math.max(limite, desde);
    salida += s.slice(desde, corte);
    this.resto = s.slice(corte);
    return salida;
  }
}

// ---- HTML ----

function escaparAtributo(s: string): string {
  let r = '';
  for (const ch of s) {
    if (ch === '&') r += '&amp;';
    else if (ch === '<') r += '&lt;';
    else if (ch === '>') r += '&gt;';
    else if (ch === '"') r += '&quot;';
    else if (ch === "'") r += '&#39;';
    else if (ch < ' ' || ch > '~') r += `&#${ch.codePointAt(0)};`;
    else r += ch;
  }
  return r;
}

function etiquetaCalce(c: { src: string; nonce: string; config: string }): string {
  const nonce = c.nonce === '' ? '' : ` nonce="${escaparAtributo(c.nonce)}"`;
  return `<script${nonce} src="${escaparAtributo(c.src)}" data-config="${escaparAtributo(c.config)}"></script>`;
}

const ATRIBUTOS_URL = ['href', 'src', 'action', 'formaction', 'srcset', 'data'];

class Reescritura extends Transform {
  private readonly sust: Sustituidor | null; // null: solo se tacha (texto que no se reescribe)
  private readonly tach: Tachador;
  private readonly html: boolean;
  private rw: HTMLRewriter | undefined;
  private readonly decodificador = new StringDecoder('utf8');
  private salidaHtml = '';
  private liberado = false;
  private descompresor: Transform | undefined;
  private listo: Promise<void> | undefined;
  private inicio: Buffer = Buffer.alloc(0); // primeros bytes mientras se decide el descompresor

  constructor(base: string, private readonly fabrica: Fabrica | undefined, private readonly o: OpcionesReescritor, soloTachar = false) {
    super();
    this.sust = soloTachar ? null : new Sustituidor(o.mapa);
    this.tach = new Tachador(o.tachar ?? [], o.huella);
    this.html = !soloTachar && base === 'text/html';
    if (this.html) this.armarHtml();
  }

  private armarDescompresor(primero: Buffer): Transform {
    const descomp = this.fabrica!(primero);
    this.descompresor = descomp;
    const sumidero = new Writable({
      write: (trozo: Buffer, _enc, cb) => {
        this.alimentar(trozo).then(() => cb(), cb);
      },
    });
    this.listo = new Promise<void>((resolver, rechazar) => {
      pipeline(descomp, sumidero, (err) => {
        if (err) {
          rechazar(err);
          this.destroy(err);
        } else resolver();
      });
    });
    this.listo.catch(() => {}); // el rechazo se atiende en _flush o con destroy
    return descomp;
  }

  private armarHtml(): void {
    const { mapa, calce, hallazgos } = this.o;
    const rw = new HTMLRewriter((trozo) => {
      this.salidaHtml += this.decodificador.write(Buffer.from(trozo));
    });
    this.rw = rw;

    if (hallazgos) {
      rw.on('input[type="password" i]', {
        element: () => {
          hallazgos.campoDeClave = true;
        },
      });
    }

    // urls sin esquema (//host/...) en atributos: asigna el host hermano para que la sustitucion lo cambie
    let esquemaBase = 'https:';
    try {
      if (this.o.origenReal) esquemaBase = new URL(this.o.origenReal).protocol;
    } catch {
      // se queda en https
    }
    const relativas = new RegExp(String.raw`(?:^|[\s,;=])\/\/(${HOST}(?::\d{1,5})?)`, 'g');
    const descubrirRelativas = (valor: string) => {
      for (const m of valor.matchAll(relativas)) this.sust?.descubrirOrigen(`${esquemaBase}//${m[1]!.toLowerCase()}`);
    };
    for (const a of ATRIBUTOS_URL) {
      rw.on(`[${a}]`, {
        element: (el) => {
          const v = el.getAttribute(a);
          if (v) descubrirRelativas(v);
        },
      });
    }
    rw.on('meta[content]', {
      element: (el) => {
        const v = el.getAttribute('content');
        if (v) descubrirRelativas(v);
      },
    });

    // SRI: la puerta modifica el contenido de lo que sirve, asi que el hash dejaria de coincidir
    const sirveLaPuerta = (url: string): boolean => {
      const v = url.trim();
      if (v.startsWith('//')) return mapa.aPuerta(esquemaBase + v) !== null;
      if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return /^(https?|wss?):/i.test(v) && mapa.aPuerta(v) !== null;
      return true; // relativa: mismo origen
    };
    for (const [etiqueta, atributo] of [['script', 'src'], ['link', 'href']] as const) {
      rw.on(`${etiqueta}[integrity]`, {
        element: (el) => {
          const url = el.getAttribute(atributo);
          if (url !== null && sirveLaPuerta(url)) el.removeAttribute('integrity');
        },
      });
    }

    if (calce) {
      const etiqueta = etiquetaCalce(calce);
      let puesto = false;
      rw.on('*', {
        element: (el) => {
          if (puesto) return;
          const t = el.tagName.toLowerCase();
          if (t === 'html') return;
          puesto = true;
          if (t === 'head') el.prepend(etiqueta, { html: true });
          else el.before(etiqueta, { html: true });
        },
      });
    }
  }

  // bytes ya descomprimidos -> bytes de salida
  private async alimentar(trozo: Buffer): Promise<void> {
    if (this.destroyed) return;
    let texto: string;
    if (this.rw) {
      await this.rw.write(Buffer.from(trozo.toString('latin1'), 'utf8'));
      if (this.destroyed) return;
      texto = this.salidaHtml;
      this.salidaHtml = '';
    } else {
      texto = trozo.toString('latin1');
    }
    const t = this.tach.empujar(texto, false);
    await this.emitir(this.sust ? this.sust.empujar(t, false) : t);
  }

  private async terminar(): Promise<void> {
    if (this.destroyed) return;
    let texto = '';
    if (this.rw) {
      await this.rw.end();
      this.liberar();
      if (this.destroyed) return;
      texto = this.salidaHtml + this.decodificador.end();
      this.salidaHtml = '';
    }
    const t = this.tach.empujar(texto, true);
    await this.emitir(this.sust ? this.sust.empujar(t, true) : t);
  }

  // Empuja la salida y, si el lector esta lleno, espera a que lea (contrapresion hasta el descompresor)
  private async emitir(texto: string): Promise<void> {
    if (texto === '' || this.destroyed) return;
    if (!this.push(Buffer.from(texto, 'latin1')) && !this.destroyed) {
      await new Promise<void>((resolver) => {
        this.alLeer = resolver;
      });
    }
  }

  private alLeer: (() => void) | undefined;

  override _read(n: number): void {
    super._read(n);
    const r = this.alLeer;
    this.alLeer = undefined;
    r?.();
  }

  private liberar(): void {
    if (this.liberado || !this.rw) return;
    this.liberado = true;
    this.rw.free();
  }

  override _transform(trozo: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    if (this.fabrica) {
      if (this.descompresor) {
        this.descompresor.write(trozo, (err) => cb(err));
        return;
      }
      // deflate se decide por los dos primeros bytes: se espera a tenerlos
      this.inicio = Buffer.concat([this.inicio, trozo]);
      if (this.inicio.length < 2) return cb();
      const todo = this.inicio;
      this.inicio = Buffer.alloc(0);
      this.armarDescompresor(todo).write(todo, (err) => cb(err));
    } else this.alimentar(trozo).then(() => cb(), cb);
  }

  override _flush(cb: (e?: Error | null) => void): void {
    const fin = async () => {
      if (this.fabrica && !this.descompresor && this.inicio.length > 0) {
        this.armarDescompresor(this.inicio).write(this.inicio);
        this.inicio = Buffer.alloc(0);
      }
      if (this.descompresor) {
        this.descompresor.end();
        await this.listo;
      }
      await this.terminar();
    };
    fin().then(() => cb(), cb);
  }

  override _destroy(err: Error | null, cb: (e?: Error | null) => void): void {
    this.liberar();
    this.descompresor?.destroy();
    const r = this.alLeer;
    this.alLeer = undefined;
    r?.();
    cb(err);
  }
}

/** ¿sabe la puerta deshacer esta Content-Encoding? (sin codificacion tambien cuenta) */
export function codificacionConocida(codificacion: string | undefined): boolean {
  return descompresor(codificacion) !== null;
}

/**
 * Devuelve null si el cuerpo pasa intacto (binario, tipo desconocido o compresion desconocida). Un `text/*` que no se
 * reescribe (text/plain, un flujo de eventos), una respuesta sin Content-Type o lo que llega con `soloTachar`, con
 * secretos que tachar, pasan solo por el tachado: una pagina de depuracion que imprime la peticion no muestra la
 * sesion real ni la clave.
 */
export function reescritor(o: OpcionesReescritor): Transform | null {
  const base = (o.tipo ?? '').split(';')[0]!.trim().toLowerCase();
  const reescribible = !o.soloTachar && esTextoReescribible(base);
  const hayQueTachar = (o.tachar ?? []).some((x) => x.length >= LARGO_MINIMO_SECRETO) || (o.huella !== undefined && !o.huella.vacia());
  if (!reescribible && !(hayQueTachar && (o.soloTachar || base === '' || base.startsWith('text/')))) return null;
  const descomp = descompresor(o.codificacion);
  if (descomp === null) return null;
  return new Reescritura(base, descomp, o, !reescribible);
}
