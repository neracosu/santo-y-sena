// Escalon 4 (entrada: 'persona'): la persona llena la pagina de entrada real a traves de la puerta (resuelve el
// CAPTCHA o el codigo por SMS) y en el campo de clave hay una ficha. Al reenviar el envio, la puerta cambia la ficha
// por la clave real. La ficha es de un solo uso, dura 10 minutos y vale solo para la persona y el sistema para los que
// se hizo. Nunca se adivina: si la ficha no esta como valor completo de UN solo campo de un formulario urlencoded,
// multipart o JSON, o el campo viene repetido, no se pone nada (null) y la peticion muere en la puerta.
import { randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';
import {
  candidatosDeTipo, decodificarPorciento, formatoDe, fronteras, hayNombreDeClave, leerCampos, nombrePhp, type Par, type Tipo,
} from './cuerpo.js';
import type { Clave } from './tipos.js';

export const FICHA = /sys-ficha-[A-Za-z0-9_-]{22}/;
const FICHA_G = new RegExp(FICHA.source, 'g');
const FICHA_EXACTA = new RegExp(`^${FICHA.source}$`);
/** Largo de una ficha: `sys-ficha-` y 22 caracteres base64url (16 bytes al azar). */
export const LARGO_FICHA = 32;

const VIDA_MS = 10 * 60_000;
// fichas vivas por (persona, sistema) y en toda la puerta: cada pagina de entrada servida trae una nueva
const POR_PAR = 16;
const TOTAL = 4096;

interface Viva {
  persona: string;
  idSistema: string;
  vence: number;
}

export class Fichas {
  // en orden de creacion (Map conserva el orden): la primera es la mas vieja
  private readonly vivas = new Map<string, Viva>();

  constructor(private readonly reloj: () => number) {}

  /** Una ficha nueva para (persona, sistema): un solo uso, 10 minutos. */
  nueva(persona: string, idSistema: string): string {
    const t = this.reloj();
    const delPar: string[] = [];
    for (const [k, v] of this.vivas) {
      if (v.vence <= t) this.vivas.delete(k);
      else if (v.persona === persona && v.idSistema === idSistema) delPar.push(k);
    }
    // con el tope lleno se olvidan las mas viejas (una pagina vieja que se envie da 403)
    for (const k of delPar.slice(0, Math.max(0, delPar.length - POR_PAR + 1))) this.vivas.delete(k);
    while (this.vivas.size >= TOTAL) this.vivas.delete(this.vivas.keys().next().value!);
    const f = `sys-ficha-${randomBytes(16).toString('base64url')}`;
    this.vivas.set(f, { persona, idSistema, vence: t + VIDA_MS });
    return f;
  }

  /**
   * true solo si la ficha existe, no vencio y es de esa persona y ese sistema. Se gasta SIEMPRE que exista: una ficha
   * que se intento usar mal (ajena, en otro sistema, mal puesta) ya no sirve para nada.
   */
  usar(ficha: string, persona: string, idSistema: string): boolean {
    const v = this.vivas.get(ficha);
    if (!v) return false;
    this.vivas.delete(ficha);
    return v.persona === persona && v.idSistema === idSistema && this.reloj() < v.vence;
  }

  /** Fichas vivas (pruebas). */
  cuantas(): number {
    return this.vivas.size;
  }
}

// ---------- donde aparece una ficha ----------

function coincidencias(t: string, a: Set<string>): void {
  if (!t.includes('sys-ficha-')) return;
  FICHA_G.lastIndex = 0;
  for (let m = FICHA_G.exec(t); m !== null; m = FICHA_G.exec(t)) a.add(m[0]);
}

/** Las fichas (distintas) de un texto: tal cual, con %XX decodificado una y dos veces, y con `+` como espacio. */
export function fichasEnTexto(t: string): string[] {
  const a = new Set<string>();
  coincidencias(t, a);
  const una = decodificarPorciento(t.replace(/\+/g, ' '));
  coincidencias(una, a);
  coincidencias(decodificarPorciento(una), a);
  return [...a];
}

/**
 * Las fichas (distintas) de los primeros bytes de un cuerpo: en el texto crudo (latin1 y UTF-8), decodificado, y en
 * cada nombre y valor de campo como los lee la inspeccion de la Task 9 (escapes de JSON, RFC 5987 de multipart).
 */
export function fichasEnCuerpo(tipo: Tipo, cuerpo: Buffer): string[] {
  const a = new Set<string>();
  for (const t of [cuerpo.toString('latin1'), cuerpo.toString('utf8')]) for (const f of fichasEnTexto(t)) a.add(f);
  const campos = leerCampos(tipo, cuerpo);
  for (const n of campos.nombres) coincidencias(n, a);
  for (const p of campos.pares) {
    coincidencias(p.nombre, a);
    if (p.valor !== null) coincidencias(p.valor, a);
  }
  return [...a];
}

// ---------- poner la clave ----------

type FormatoFicha = 'urlencoded' | 'multipart' | 'json';

interface Ubicada {
  formato: FormatoFicha;
  nombre: string; // el nombre del campo como lo lista leerCampos().nombres (para la exencion de la regla de clave)
  i: number; // posicion (en bytes) de la ficha dentro del cuerpo
  indice: number; // posicion del par en leerCampos().pares
}

// Un solo formato posible para todos los candidatos del Content-Type; si no, no se adivina.
function formatoUnico(tipo: Tipo): FormatoFicha | null {
  const f = new Set(candidatosDeTipo(tipo).map(formatoDe));
  if (f.size !== 1) return null;
  const x = [...f][0];
  return x === 'urlencoded' || x === 'multipart' || x === 'json' ? x : null;
}

const basePhp = (n: string): string => nombrePhp(n)?.base ?? n;

// El par de la ficha: exactamente uno con la ficha como valor completo; ningun otro nombre ni valor la lleva; y su
// nombre no se repite (ni tal cual ni como lo registra PHP).
function parDeFicha(pares: Par[], ficha: string, php: boolean): number | null {
  let indice: number | null = null;
  for (let k = 0; k < pares.length; k++) {
    const p = pares[k]!;
    if (p.nombre.includes(ficha)) return null;
    if (p.valor === null || !p.valor.includes(ficha)) continue;
    if (p.valor !== ficha || indice !== null) return null;
    indice = k;
  }
  if (indice === null) return null;
  const nombre = pares[indice]!.nombre;
  const igual = (n: string): boolean => n === nombre || (php && basePhp(n) === basePhp(nombre));
  if (pares.filter((p) => igual(p.nombre)).length !== 1) return null;
  return indice;
}

function ubicar(tipo: Tipo, cuerpo: Buffer, ficha: string): Ubicada | null {
  if (!FICHA_EXACTA.test(ficha)) return null;
  const formato = formatoUnico(tipo);
  if (formato === null) return null;
  if (formato === 'multipart' && fronteras(tipo).length !== 1) return null;
  const crudo = cuerpo.toString('latin1');
  const i = crudo.indexOf(ficha);
  // una sola aparicion cruda, y ninguna otra ficha (ni la misma escrita de otra forma) en ninguna lectura
  if (i < 0 || crudo.indexOf(ficha, i + 1) >= 0) return null;
  const halladas = fichasEnCuerpo(tipo, cuerpo);
  if (halladas.length !== 1 || halladas[0] !== ficha) return null;
  if (formato === 'json') {
    try {
      JSON.parse(cuerpo.toString('utf8'));
    } catch {
      return null;
    }
  }
  const campos = leerCampos(tipo, cuerpo);
  const indice = parDeFicha(campos.pares, ficha, formato !== 'json');
  if (indice === null) return null;
  let nombre = campos.pares[indice]!.nombre;
  if (formato === 'urlencoded') {
    // el nombre crudo del segmento de la ficha (con `+` como espacio), que es lo que lista leerCampos().nombres
    const desde = Math.max(crudo.lastIndexOf('&', i), crudo.lastIndexOf(';', i)) + 1;
    const seg = crudo.slice(desde, i);
    if (!seg.endsWith('=') || seg.indexOf('=') !== seg.length - 1) return null; // la ficha es todo el valor
    const fin = i + LARGO_FICHA;
    if (fin < crudo.length && crudo[fin] !== '&' && crudo[fin] !== ';') return null;
    nombre = Buffer.from(seg.slice(0, -1), 'latin1').toString('utf8').replace(/\+/g, ' ');
  } else if (formato === 'json') {
    if (crudo[i - 1] !== '"' || crudo[i + LARGO_FICHA] !== '"') return null;
  }
  return { formato, nombre, i, indice };
}

/** El nombre del campo que lleva la ficha (como lo lista la inspeccion), o null si no se le puede poner la clave. */
export function campoDeFicha(tipo: Tipo, cuerpo: Buffer, ficha: string): string | null {
  return ubicar(tipo, cuerpo, ficha)?.nombre ?? null;
}

/**
 * El cuerpo con la clave en el lugar de la ficha (urlencoded, multipart o JSON, codificada como lo pide el formato);
 * null si la ficha no esta como valor completo de un solo campo, si el campo se repite, si el campo no tiene nombre de
 * clave, o si con la clave puesta el cuerpo se leeria distinto (la clave no puede agregar ni quitar campos).
 */
export function ponerClave(tipo: string | undefined, cuerpo: Buffer, ficha: string, c: Clave): Buffer | null {
  const u = ubicar(tipo, cuerpo, ficha);
  if (u === null) return null;
  // la ficha solo reemplaza un campo de clave: nunca un mensaje, un correo ni un campo cualquiera
  if (!hayNombreDeClave([u.nombre])) return null;
  let puesta: Buffer;
  if (u.formato === 'urlencoded') puesta = Buffer.from(new URLSearchParams({ x: c.clave }).toString().slice(2), 'latin1');
  else if (u.formato === 'json') puesta = Buffer.from(JSON.stringify(c.clave).slice(1, -1), 'utf8');
  else {
    if (/[\r\n]/.test(c.clave)) return null;
    puesta = Buffer.from(c.clave, 'utf8');
  }
  const nuevo = Buffer.concat([cuerpo.subarray(0, u.i), puesta, cuerpo.subarray(u.i + LARGO_FICHA)]);
  // con la clave puesta, el cuerpo se lee igual: los mismos nombres y los mismos valores, salvo el de la ficha
  const antes = leerCampos(tipo, cuerpo);
  const despues = leerCampos(tipo, nuevo);
  if (despues.nombres.length !== antes.nombres.length || despues.nombres.some((n, k) => n !== antes.nombres[k])) return null;
  if (despues.pares.length !== antes.pares.length) return null;
  for (let k = 0; k < antes.pares.length; k++) {
    const a = antes.pares[k]!;
    const d = despues.pares[k]!;
    if (a.nombre !== d.nombre) return null;
    if (k === u.indice) {
      if (d.valor === null || !c.clave.startsWith(d.valor)) return null; // (los valores largos se recortan al leer)
    } else if (a.valor !== d.valor) return null;
  }
  if (fichasEnCuerpo(tipo, nuevo).length > 0) return null;
  return nuevo;
}

// ---------- vigia en flujo ----------

/**
 * Para los cuerpos que pasan en flujo (los que no se inspeccionan, o lo que sigue a los primeros 256 KiB): deja pasar
 * los bytes reteniendo los ultimos LARGO_FICHA - 1, asi una ficha nunca sale ni a medias. Si aparece una, llama a
 * `alHallar` y corta el flujo con error (la peticion al sistema real se aborta).
 */
export function vigiaDeFicha(alHallar: (ficha: string) => void): Transform {
  let cola = Buffer.alloc(0);
  const retener = LARGO_FICHA - 1;
  return new Transform({
    transform(t: Buffer, _enc, cb) {
      const s = cola.length === 0 ? t : Buffer.concat([cola, t]);
      if (s.indexOf('sys-ficha-', 0, 'latin1') >= 0) {
        const halladas = new Set<string>();
        coincidencias(s.toString('latin1'), halladas);
        if (halladas.size > 0) {
          for (const f of halladas) alHallar(f);
          cola = Buffer.alloc(0);
          return cb(new Error('ficha en el cuerpo'));
        }
      }
      const corte = Math.max(0, s.length - retener);
      cola = Buffer.from(s.subarray(corte));
      cb(null, corte > 0 ? s.subarray(0, corte) : undefined);
    },
    flush(cb) {
      const resto = cola;
      cola = Buffer.alloc(0);
      cb(null, resto.length > 0 ? resto : undefined);
    },
  });
}
