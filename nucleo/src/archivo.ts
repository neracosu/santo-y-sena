// Archivos adjuntos de un enlace: el sobre (lo que viaja como secreto `m`), los escalones de relleno y el cifrado
// por trozos del archivo, que se sube aparte.
//
//   sobre = 0xFF || 0x01 || k_archivo(32) || SHA-256(archivo)(32) || uint64_be(tamano)
//           || uint8(largo) nombre || uint8(largo) tipo || uint16_be(largo) nota
//   trozo = XChaCha20-Poly1305(k_archivo, nonce = 0(19) || uint32_be(indice) || ultimo(1),
//                              aad = "SyS v1 archivo" || id)
//
// 0xFF nunca aparece en un UTF-8 valido: un sobre no se confunde con un secreto de texto. El nonce no es al azar
// porque k_archivo si lo es y sirve para un solo archivo: volver a cifrar un trozo da los mismos bytes (reanudar).
import { ETIQUETA_ARCHIVO } from "./constantes.js";
import { ErrorArchivo } from "./errores.js";
import { idCrudo } from "./invitacion.js";
import { azar, cifrarConNonce, concatenar, descifrarConNonce, type Bytes } from "./primitivas.js";

export { ErrorArchivo };

export const TROZO = 262_144;
/** Topes en bytes UTF-8. */
export const MAX_NOMBRE = 255;
export const MAX_TIPO = 127;
export const MAX_NOTA_SOBRE = 4096;

const MARCA = 0xff;
const VERSION_SOBRE = 1;
const LARGO_LLAVE = 32;
const LARGO_HASH = 32;
const LARGO_ETIQUETA_AEAD = 16;
const MAX_TAMANO = 2 ** 40;
const MAX_TROZOS = 2 ** 32 - 1;
const ESCALON_MINIMO = 1024;
const MIB = 1_048_576;

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

// ---------- escalones y plan de trozos ----------

function exigirTamano(tamano: number): void {
  if (tamano === 0) throw new ErrorArchivo("vacio");
  if (!Number.isInteger(tamano) || tamano < 0 || tamano > MAX_TAMANO) throw new ErrorArchivo("tamano");
}

/** El escalon de un tamano: lo unico que S llega a saber de cuanto mide el archivo. */
export function tamanoRelleno(tamano: number): number {
  exigirTamano(tamano);
  if (tamano > MIB) return Math.ceil(tamano / MIB) * MIB;
  let r = ESCALON_MINIMO;
  while (r < tamano) r *= 2;
  return r;
}

export interface PlanTrozos { relleno: number; trozos: number; bytesCifrados: number }

/** Todos los trozos miden TROZO en claro, salvo el unico de un archivo cuyo escalon es menor. */
export function planDeTrozos(tamano: number): PlanTrozos {
  const relleno = tamanoRelleno(tamano);
  const trozos = Math.ceil(relleno / TROZO);
  return { relleno, trozos, bytesCifrados: relleno + LARGO_ETIQUETA_AEAD * trozos };
}

/** El plan que corresponde a lo que declara una subida, o null si no sale de ningun archivo. Nunca lanza. */
export function planDesdeCifrado(trozos: number, bytesCifrados: number): PlanTrozos | null {
  const relleno = bytesCifrados - LARGO_ETIQUETA_AEAD * trozos;
  if (!Number.isInteger(relleno) || relleno < ESCALON_MINIMO || relleno > MAX_TAMANO) return null;
  const plan = planDeTrozos(relleno);
  return plan.relleno === relleno && plan.trozos === trozos ? plan : null;
}

function exigirIndice(indice: number, total: number): void {
  if (!Number.isInteger(total) || total > MAX_TROZOS || !Number.isInteger(indice) || indice < 0 || indice >= total) {
    throw new ErrorArchivo("trozo");
  }
}

function largoTrozoClaro(plan: PlanTrozos, indice: number): number {
  exigirIndice(indice, plan.trozos);
  return Math.min(TROZO, plan.relleno - indice * TROZO);
}

export function largoTrozoCifrado(plan: PlanTrozos, indice: number): number {
  return largoTrozoClaro(plan, indice) + LARGO_ETIQUETA_AEAD;
}

// ---------- sobre ----------

export interface Sobre { kArchivo: Bytes; hash: Bytes; tamano: number; nombre: string; tipo: string; nota: string }

export function esSobre(m: Bytes): boolean {
  return m[0] === MARCA;
}

function codificarMeta(meta: { nombre: string; tipo: string; nota: string }): { nombre: Bytes; tipo: Bytes; nota: Bytes } {
  const nombre = utf8(meta.nombre);
  const tipo = utf8(meta.tipo);
  const nota = utf8(meta.nota);
  if (nombre.length === 0 || nombre.length > MAX_NOMBRE) throw new ErrorArchivo("nombre");
  if (tipo.length > MAX_TIPO) throw new ErrorArchivo("tipo");
  if (nota.length > MAX_NOTA_SOBRE) throw new ErrorArchivo("nota");
  return { nombre, tipo, nota };
}

export function codificarSobre(s: Sobre): Bytes {
  if (s.kArchivo.length !== LARGO_LLAVE || s.hash.length !== LARGO_HASH) throw new ErrorArchivo("sobre");
  exigirTamano(s.tamano);
  const { nombre, tipo, nota } = codificarMeta(s);
  const tamano = new Uint8Array(8);
  new DataView(tamano.buffer).setBigUint64(0, BigInt(s.tamano), false);
  const largoNota = new Uint8Array(2);
  new DataView(largoNota.buffer).setUint16(0, nota.length, false);
  return concatenar(
    Uint8Array.of(MARCA, VERSION_SOBRE), s.kArchivo, s.hash, tamano,
    Uint8Array.of(nombre.length), nombre, Uint8Array.of(tipo.length), tipo, largoNota, nota,
  );
}

/** Lectura estricta: version 1, largos en rango, UTF-8 valido y ningun byte de sobra. Lanza ErrorArchivo('sobre'). */
export function leerSobre(m: Bytes): Sobre {
  const malo = (): ErrorArchivo => new ErrorArchivo("sobre");
  let pos = 0;
  const tomar = (n: number): Bytes => {
    if (pos + n > m.length) throw malo();
    pos += n;
    return m.slice(pos - n, pos);
  };
  const entero = (bytes: number): number => tomar(bytes).reduce((a, b) => a * 256 + b, 0);
  const texto = (bytesLargo: number, min: number, max: number): string => {
    const largo = entero(bytesLargo);
    if (largo < min || largo > max) throw malo();
    const b = tomar(largo);
    try {
      // ignoreBOM: un BOM inicial es parte del texto, no se descarta.
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
    } catch {
      throw malo();
    }
  };
  if (entero(1) !== MARCA || entero(1) !== VERSION_SOBRE) throw malo();
  const kArchivo = tomar(LARGO_LLAVE);
  const hash = tomar(LARGO_HASH);
  const tamano = entero(8); // sobre 2^53 pierde precision, pero igual queda fuera de rango
  if (tamano < 1 || tamano > MAX_TAMANO) throw malo();
  const nombre = texto(1, 1, MAX_NOMBRE);
  const tipo = texto(1, 0, MAX_TIPO);
  const nota = texto(2, 0, MAX_NOTA_SOBRE);
  if (pos !== m.length) throw malo();
  return { kArchivo, hash, tamano, nombre, tipo, nota };
}

// ---------- trozos ----------

function nonceTrozo(indice: number, total: number): Bytes {
  exigirIndice(indice, total);
  const nonce = new Uint8Array(24);
  new DataView(nonce.buffer).setUint32(19, indice, false);
  nonce[23] = indice === total - 1 ? 1 : 0;
  return nonce;
}

const aadTrozo = (id: string): Bytes => concatenar(utf8(ETIQUETA_ARCHIVO), idCrudo(id));

/** `id` es el de la invitacion. `kArchivo` debe ser de un solo archivo: el nonce sale del indice. */
export function cifrarTrozo(kArchivo: Bytes, id: string, indice: number, total: number, claro: Bytes): Bytes {
  return cifrarConNonce(kArchivo, nonceTrozo(indice, total), claro, aadTrozo(id));
}

/** Lanza ErrorCifrado si el trozo no es exactamente el `indice` de `total` de ese enlace. */
export function descifrarTrozo(kArchivo: Bytes, id: string, indice: number, total: number, cifrado: Bytes): Bytes {
  return descifrarConNonce(kArchivo, nonceTrozo(indice, total), cifrado, aadTrozo(id));
}

/** El corte `indice` de `datos` (el archivo completo), ya relleno con ceros hasta el largo del plan. */
export function trozoClaro(datos: Bytes, plan: PlanTrozos, indice: number): Bytes {
  const claro = new Uint8Array(largoTrozoClaro(plan, indice));
  if (datos.length > plan.relleno) throw new ErrorArchivo("tamano");
  const inicio = indice * TROZO;
  claro.set(datos.subarray(inicio, inicio + claro.length));
  return claro;
}

// ---------- archivo completo ----------

async function sha256Nativo(datos: Bytes): Promise<Bytes> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", datos as Uint8Array<ArrayBuffer>));
}

export async function prepararArchivo(
  datos: Bytes, meta: { nombre: string; tipo: string; nota: string },
): Promise<{ sobre: Sobre; plan: PlanTrozos }> {
  const plan = planDeTrozos(datos.length);
  codificarMeta(meta); // falla antes de calcular el hash de un archivo grande
  const hash = await sha256Nativo(datos);
  return {
    sobre: { kArchivo: azar(LARGO_LLAVE), hash, tamano: datos.length, nombre: meta.nombre, tipo: meta.tipo, nota: meta.nota },
    plan,
  };
}

/** Une los trozos ya descifrados, en orden. Solo devuelve bytes si el largo, el relleno en cero y el SHA-256 cuadran. */
export async function armarArchivo(sobre: Sobre, claros: Bytes[]): Promise<Bytes> {
  const plan = planDeTrozos(sobre.tamano);
  if (claros.length !== plan.trozos) throw new ErrorArchivo("trozo");
  if (claros.some((c, i) => c.length !== largoTrozoClaro(plan, i))) throw new ErrorArchivo("tamano");
  const datos = new Uint8Array(sobre.tamano);
  claros.forEach((claro, i) => {
    const inicio = i * TROZO;
    const utiles = Math.min(claro.length, Math.max(0, sobre.tamano - inicio));
    if (claro.subarray(utiles).some((b) => b !== 0)) throw new ErrorArchivo("relleno");
    if (utiles > 0) datos.set(claro.subarray(0, utiles), inicio);
  });
  const hash = await sha256Nativo(datos);
  if (hash.length !== sobre.hash.length || hash.some((b, i) => b !== sobre.hash[i])) throw new ErrorArchivo("hash");
  return datos;
}

// ---------- nombre para guardar ----------

const MAX_CARACTERES_NOMBRE = 200;
const MAX_EXTENSION = 16;
const NOMBRE_OMISION = "archivo";
const RESERVADO_WINDOWS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\s*(?:\.|$)/i;

/** El nombre viene de quien envia: se deja sin rutas, controles, saltos de linea, bidi ni caracteres que un sistema no acepte. */
export function nombreSeguro(nombre: string): string {
  const base = nombre.normalize("NFC").split(/[/\\]/).pop()!
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"|?*]/gu, "")
    .replace(/^[.\s]+/, "");
  const limpio = recortar(sinFinal(base));
  return limpio === "" || RESERVADO_WINDOWS.test(limpio) ? NOMBRE_OMISION : limpio;
}

function sinFinal(s: string): string {
  let fin = s.length;
  while (fin > 0 && /[.\s]/.test(s.charAt(fin - 1))) fin--;
  return s.slice(0, fin);
}

// Cuenta caracteres Unicode, no unidades UTF-16: no parte un emoji en dos.
function recortar(nombre: string): string {
  const letras = Array.from(nombre);
  if (letras.length <= MAX_CARACTERES_NOMBRE) return nombre;
  const punto = letras.lastIndexOf(".");
  const extension = punto > 0 && letras.length - punto - 1 <= MAX_EXTENSION ? letras.slice(punto) : [];
  return sinFinal(letras.slice(0, MAX_CARACTERES_NOMBRE - extension.length).join("") + extension.join(""));
}
