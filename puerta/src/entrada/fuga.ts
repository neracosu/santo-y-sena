import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CookieExportada } from '../frasco.js';
import type { Clave } from '../tipos.js';

// La clave no debe salir de la entrada por la direccion de llegada ni por una cookie legible
// (formularios GET, routers viejos que guardan `Authorization=Basic ...` en una cookie sin HttpOnly).

// Formas en que la clave puede aparecer: literal, codificada (encodeURIComponent o de formulario) y en base64
// (sola o como `usuario:clave`, con y sin relleno, normal o para URL).
function formas(c: Clave): string[] {
  if (c.clave === '') return [];
  const f = new Set<string>([c.clave, encodeURIComponent(c.clave), new URLSearchParams({ x: c.clave }).toString().slice(2)]);
  for (const t of [c.clave, `${c.usuario}:${c.clave}`]) {
    const b = Buffer.from(t, 'utf8');
    f.add(b.toString('base64'));
    f.add(b.toString('base64').replace(/=+$/, ''));
    f.add(b.toString('base64url'));
  }
  f.delete('');
  return [...f];
}

function decodificado(t: string): string {
  try {
    return decodeURIComponent(t.replace(/\+/g, ' '));
  } catch {
    return t;
  }
}

export function contieneClave(texto: string, c: Clave): boolean {
  const d = decodificado(texto);
  return formas(c).some((x) => texto.includes(x) || d.includes(x));
}

// Direccion de llegada sin la clave: si va en la consulta o el fragmento (formulario GET), se quitan;
// si va en la ruta, null (no hay forma segura de mandarla al navegador).
export function llegadaSinClave(llegada: string, c: Clave): string | null {
  if (!contieneClave(llegada, c)) return llegada;
  let u: URL;
  try {
    u = new URL(llegada);
  } catch {
    return null;
  }
  const limpia = u.origin + u.pathname;
  return contieneClave(limpia, c) ? null : limpia;
}

// Una cookie legible que lleva la clave se queda en el frasco como HttpOnly: el sistema la sigue recibiendo,
// el navegador nunca.
export function cookiesSinClave(cookies: CookieExportada[], c: Clave): CookieExportada[] {
  return cookies.map((k) => (!k.httpOnly && contieneClave(k.value, c) ? { ...k, httpOnly: true } : k));
}

// ---- huella de la clave, para despues de la entrada ----
//
// Despues de entrar la clave ya no esta en la puerta: la sesion guarda solo una huella de cada forma de la clave
// (y de la semilla TOTP): un hash rodante con base al azar (filtro barato) y un HMAC con una llave al azar de la
// sesion (confirmacion). Con eso se reconoce y se tacha una forma de la clave en cualquier texto, en flujo. No
// guarda copia de la clave; con un volcado de memoria (huella y llave) se podrian probar claves adivinadas. Lo que no cubre: otras codificaciones que no estan en `formas` (entidades HTML, JSON con
// \uXXXX, mayusculas cambiadas).

const P = 67_108_859; // primo < 2^26: base * valor < 2^52, exacto en un double
const LARGO_MINIMO_HUELLA = 6; // mas corta daria falsos positivos en todo texto (y una clave asi no protege nada)

export interface Tramo {
  i: number;
  largo: number;
}

// Huella de un conjunto de cadenas sobre una vista de caracteres (texto JS, o latin1 de los bytes UTF-8).
export class Huella {
  private readonly llave = randomBytes(32);
  private readonly base = 256 + Math.floor(Math.random() * (P - 512));
  // largo -> (hash rodante -> HMAC de las formas con ese hash)
  private readonly porLargo = new Map<number, { pot: number; hashes: Map<number, Buffer[]> }>();
  readonly maximo: number;
  readonly conSalto: boolean; // alguna forma lleva \n (entonces no se suelta texto en cada salto de linea)

  constructor(formas: string[]) {
    let maximo = 0;
    let conSalto = false;
    for (const f of formas) {
      if (f.length < LARGO_MINIMO_HUELLA) continue;
      let e = this.porLargo.get(f.length);
      if (!e) {
        let pot = 1;
        for (let k = 1; k < f.length; k++) pot = (pot * this.base) % P;
        this.porLargo.set(f.length, (e = { pot, hashes: new Map() }));
      }
      const h = this.hash(f, 0, f.length);
      const l = e.hashes.get(h) ?? [];
      l.push(this.mac(f));
      e.hashes.set(h, l);
      maximo = Math.max(maximo, f.length);
      if (f.includes('\n')) conSalto = true;
    }
    this.maximo = maximo;
    this.conSalto = conSalto;
  }

  vacia(): boolean {
    return this.porLargo.size === 0;
  }

  private mac(t: string): Buffer {
    return createHmac('sha256', this.llave).update(t, 'utf8').digest();
  }

  private hash(t: string, desde: number, largo: number): number {
    let h = 0;
    for (let k = desde; k < desde + largo; k++) h = (h * this.base + t.charCodeAt(k)) % P;
    return h;
  }

  /** Tramos (sin solaparse, de izquierda a derecha, el mas largo primero) donde aparece una forma. */
  tramos(t: string): Tramo[] {
    const hallados: Tramo[] = [];
    for (const [largo, e] of this.porLargo) {
      if (t.length < largo) continue;
      let h = this.hash(t, 0, largo);
      for (let i = 0; ; i++) {
        const macs = e.hashes.get(h);
        if (macs) {
          const m = this.mac(t.slice(i, i + largo));
          if (macs.some((x) => timingSafeEqual(x, m))) hallados.push({ i, largo });
        }
        if (i + largo >= t.length) break;
        h = (h - ((t.charCodeAt(i) * e.pot) % P) + P) % P;
        h = (h * this.base + t.charCodeAt(i + largo)) % P;
      }
    }
    hallados.sort((a, b) => a.i - b.i || b.largo - a.largo);
    const salida: Tramo[] = [];
    let fin = 0;
    for (const x of hallados) {
      if (x.i < fin) continue;
      salida.push(x);
      fin = x.i + x.largo;
    }
    return salida;
  }
}

export interface HuellaClave {
  /** ¿lleva el texto alguna forma de la clave (tambien tras decodificarlo)? */
  lleva(texto: string): boolean;
  /** el texto con cada forma de la clave cambiada por `tachado` (en texto JS o en bytes UTF-8 vistos en latin1) */
  tachar(texto: string, tachado: string): string;
  /** la misma huella sobre la vista latin1 de los bytes UTF-8 (cuerpos) */
  bytes: Huella;
  /** la huella sobre texto JS (cabeceras, cookies) */
  texto: Huella;
}


/** Huella de la clave (y de la semilla TOTP) para una sesion: nunca guarda la clave ni la semilla. */
export function huellaDeClave(c: Clave): HuellaClave {
  const lista = formas(c);
  if (c.totp && c.totp.length >= 8) lista.push(c.totp, c.totp.replace(/=+$/, ''));
  const texto = new Huella(lista);
  const bytes = new Huella(lista.map((f) => Buffer.from(f, 'utf8').toString('latin1')));
  // en texto JS y, por si llega como bytes UTF-8 leidos en latin1 (una cabecera de undici), tambien en esa vista
  const tachar = (t: string, tachado: string): string => tacharCon(bytes, tacharCon(texto, t, tachado), tachado);
  const tacharCon = (h: Huella, t: string, tachado: string): string => {
    const tr = h.tramos(t);
    if (tr.length === 0) return t;
    let s = '';
    let desde = 0;
    for (const x of tr) {
      s += t.slice(desde, x.i) + tachado;
      desde = x.i + x.largo;
    }
    return s + t.slice(desde);
  };
  return {
    lleva(t: string): boolean {
      if (texto.vacia() || t.length === 0) return false;
      if (texto.tramos(t).length > 0) return true;
      const d = decodificado(t);
      return d !== t && texto.tramos(d).length > 0;
    },
    tachar,
    bytes,
    texto,
  };
}
