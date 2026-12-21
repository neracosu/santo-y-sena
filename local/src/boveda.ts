import { argon2id } from '@noble/hashes/argon2.js';
import { cifrar, descifrar, azar, concatenar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { existsSync } from 'node:fs';
import { open, readFile, rename, copyFile, unlink, chmod } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';

import type { Persona, SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import { validarPolitica, politicaVacia, type Politica } from '@santo-y-sena/nucleo/politica';

// Los tipos de la puerta viven en nucleo (los usan tres paquetes); aqui se reexportan (spec 13.1).
export type { Horario, Persona, Reglas, RecetaEnsenada, SistemaGuardado } from '@santo-y-sena/nucleo/puerta';

export type Tipo = 'ssh' | 'mysql' | 'http' | 'web';

export type PlantillaSsh = { host: string; puerto: number; usuario: string; huellaHost: string };
export type PlantillaMysql = {
  host?: string;
  puerto?: number;
  socket?: string;
  usuario: string;
  bases: string[];
  permiteDump: boolean;
};
export type PlantillaHttp = {
  base: string;
  auth:
    | { forma: 'bearer' }
    | { forma: 'cpanel'; usuario: string }
    | { forma: 'basic'; usuario: string }
    | { forma: 'cabecera'; nombre: string }
    | { forma: 'query'; parametro: string };
};

export type PlantillaWeb = { inicio: string; usuario: string };

export type Entrada =
  | { alias: string; tipo: 'ssh'; secreto: string; plantilla: PlantillaSsh; politica?: Politica }
  | { alias: string; tipo: 'mysql'; secreto: string; plantilla: PlantillaMysql; politica?: Politica }
  | { alias: string; tipo: 'http'; secreto: string; plantilla: PlantillaHttp; politica?: Politica }
  // secreto = JSON.stringify({ clave, totp? }); solo lo lee la puerta (spec 13.1)
  | { alias: string; tipo: 'web'; secreto: string; plantilla: PlantillaWeb };

export type Contenido = { entradas: Entrada[]; personas?: Persona[]; sistemas?: SistemaGuardado[] };

export class ErrorFrase extends Error {
  constructor(msg = 'La frase no abre la boveda') {
    super(msg);
    this.name = 'ErrorFrase';
  }
}

/** @internal parametros de Argon2id; las pruebas bajan m. El archivo guarda los usados. */
export const opcionesArgon = { m: 65536, t: 3, p: 1 };

// Formato v2 y v3 (protocolo/ESPECIFICACION.md, 11.9):
//   cabecera = "SYSB2" o "SYSB3" | u8 n | desc_1 .. desc_n            (1 <= n <= 8)
//   desc frase = u8 1 | u32 m | u32 t | u8 p | sal 16
//   desc tel   = u8 2 | u8 largo | idTel ASCII
//   archivo = cabecera | (nonce 24 | DK cifrada 48) por ranura | nonce 24 | contenido cifrado con DK
// v3 tiene la misma estructura que v2; solo cambia la magia, y se escribe unicamente si alguna entrada
// trae politica (un agente anterior se niega a abrirla en vez de ignorar las politicas).
// Cada ranura cifra DK con aad = "SyS v1 ranura" | su propio descriptor; el contenido usa aad = cabecera.

export type Ranura = { tipo: 'frase'; m: number; t: number; p: number; sal: Bytes } | { tipo: 'tel'; id: string };

const cod = new TextEncoder();
const MAGIA_V1 = cod.encode('SYSB1');
const MAGIA_V2 = cod.encode('SYSB2');
export const MAGIA_V3 = 'SYSB3';
const MAGIA_V3_BYTES = cod.encode(MAGIA_V3);
const ETIQUETA_RANURA = cod.encode('SyS v1 ranura');
const LARGO_CABECERA_V1 = 5 + 4 + 4 + 1 + 16;
const LARGO_DESC_FRASE = 1 + 4 + 4 + 1 + 16;
const LARGO_SELLO = 24 + 32 + 16; // nonce | DK cifrada
const MAX_RANURAS = 8;
const LARGO_DK = 32;
const MAX_M = 1 << 22; // 4 GiB en KiB: tope de cordura al leer un archivo ajeno
const MAX_T = 64;
const ID_TEL = /^[A-Za-z0-9_-]{1,32}$/;
const INVALIDO = 'Archivo de boveda invalido';

// ---- utilidades ----

function derivar(frase: string, sal: Bytes, m: number, t: number, p: number): Bytes {
  const f = cod.encode(frase);
  try {
    return argon2id(f, sal, { m, t, p, dkLen: 32 });
  } finally {
    f.fill(0);
  }
}

function argonValido(m: number, t: number, p: number): boolean {
  return m >= 8 && m <= MAX_M && t >= 1 && t <= MAX_T && p >= 1;
}

function empiezaCon(b: Bytes, magia: Bytes): boolean {
  if (b.length < magia.length) return false;
  for (let i = 0; i < magia.length; i++) if (b[i] !== magia[i]) return false;
  return true;
}

function iguales(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return d === 0;
}

function descriptor(r: Ranura): Bytes {
  if (r.tipo === 'frase') {
    const d = new Uint8Array(LARGO_DESC_FRASE);
    const v = new DataView(d.buffer);
    d[0] = 1;
    v.setUint32(1, r.m);
    v.setUint32(5, r.t);
    d[9] = r.p;
    d.set(r.sal, 10);
    return d;
  }
  const id = cod.encode(r.id);
  return concatenar(new Uint8Array([2, id.length]), id);
}

function validarIdTel(id: string): void {
  if (!ID_TEL.test(id)) throw new Error('El identificador del teléfono debe tener de 1 a 32 caracteres entre A-Z, a-z, 0-9, _ y -.');
}

async function escribirAtomico(ruta: string, datos: Uint8Array): Promise<void> {
  const tmp = join(dirname(ruta), `.${basename(ruta)}.${process.pid}.${Date.now()}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try {
    await fh.writeFile(datos);
    await fh.sync();
  } catch (e) {
    await fh.close();
    await unlink(tmp).catch(() => {});
    throw e;
  }
  await fh.close();
  await chmod(tmp, 0o600);
  try {
    await rename(tmp, ruta);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// Guarda la version anterior como .bak (600) y escribe la nueva de forma atomica.
async function reescribir(ruta: string, datos: Uint8Array): Promise<void> {
  if (existsSync(ruta)) {
    await copyFile(ruta, ruta + '.bak');
    await chmod(ruta + '.bak', 0o600);
  }
  await escribirAtomico(ruta, datos);
}

// ---- v1 (solo lectura, para migrar) ----

function abrirV1(b: Bytes, frase: string): Contenido {
  if (b.length < LARGO_CABECERA_V1 + 24 + 16) throw new ErrorFrase(INVALIDO);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = v.getUint32(5);
  const t = v.getUint32(9);
  const p = b[13] ?? 0;
  if (!argonValido(m, t, p)) throw new ErrorFrase('Parametros de boveda invalidos');
  const cab = b.subarray(0, LARGO_CABECERA_V1);
  const sal = b.subarray(14, LARGO_CABECERA_V1);
  const nonce = b.subarray(LARGO_CABECERA_V1, LARGO_CABECERA_V1 + 24);
  const cifrado = b.subarray(LARGO_CABECERA_V1 + 24);
  const clave = derivar(frase, sal, m, t, p);
  let plano: Bytes | undefined;
  try {
    plano = descifrar(clave, nonce, cifrado, cab);
    return conListas(JSON.parse(new TextDecoder().decode(plano)) as Contenido);
  } catch {
    throw new ErrorFrase();
  } finally {
    clave.fill(0);
    plano?.fill(0);
  }
}

// ---- v2 ----

type RanuraDisco = { ranura: Ranura; desc: Bytes; sello: Bytes };
type ArchivoV2 = { magia: Bytes; ranuras: RanuraDisco[]; cabecera: Bytes; nonce: Bytes; cifrado: Bytes };

// Lee y valida la estructura; cualquier desviacion es «archivo de boveda invalido».
function leerV2(b: Bytes): ArchivoV2 {
  try {
    if (!(empiezaCon(b, MAGIA_V2) || empiezaCon(b, MAGIA_V3_BYTES)) || b.length < 6) throw new Error();
    const n = b[5]!;
    if (n < 1 || n > MAX_RANURAS) throw new Error();
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const leidas: { ranura: Ranura; desc: Bytes }[] = [];
    let off = 6;
    for (let i = 0; i < n; i++) {
      const tipo = b[off];
      if (tipo === 1) {
        if (off + LARGO_DESC_FRASE > b.length) throw new Error();
        const m = v.getUint32(off + 1);
        const t = v.getUint32(off + 5);
        const p = b[off + 9]!;
        if (!argonValido(m, t, p)) throw new Error();
        const sal = b.slice(off + 10, off + LARGO_DESC_FRASE);
        leidas.push({ ranura: { tipo: 'frase', m, t, p, sal }, desc: b.slice(off, off + LARGO_DESC_FRASE) });
        off += LARGO_DESC_FRASE;
      } else if (tipo === 2) {
        const largo = b[off + 1];
        if (largo === undefined || off + 2 + largo > b.length) throw new Error();
        const crudo = b.subarray(off + 2, off + 2 + largo);
        const id = String.fromCharCode(...crudo);
        if (!ID_TEL.test(id)) throw new Error();
        leidas.push({ ranura: { tipo: 'tel', id }, desc: b.slice(off, off + 2 + largo) });
        off += 2 + largo;
      } else throw new Error();
    }
    if (leidas.filter((r) => r.ranura.tipo === 'frase').length !== 1) throw new Error();
    const ids = leidas.flatMap((r) => (r.ranura.tipo === 'tel' ? [r.ranura.id] : []));
    if (new Set(ids).size !== ids.length) throw new Error();
    const cabecera = b.slice(0, off);
    if (b.length < off + n * LARGO_SELLO + 24 + 16) throw new Error();
    const ranuras = leidas.map((r, i) => ({
      ...r,
      sello: b.slice(off + i * LARGO_SELLO, off + (i + 1) * LARGO_SELLO),
    }));
    off += n * LARGO_SELLO;
    return { magia: b.slice(0, 5), ranuras, cabecera, nonce: b.slice(off, off + 24), cifrado: b.slice(off + 24) };
  } catch {
    throw new ErrorFrase(INVALIDO);
  }
}

function sellarRanura(llave: Bytes, dk: Bytes, desc: Bytes): Bytes {
  const { nonce, cifrado } = cifrar(llave, dk, concatenar(ETIQUETA_RANURA, desc));
  return concatenar(nonce, cifrado);
}

function abrirRanura(llave: Bytes, r: RanuraDisco): Bytes {
  try {
    const dk = descifrar(llave, r.sello.subarray(0, 24), r.sello.subarray(24), concatenar(ETIQUETA_RANURA, r.desc));
    if (dk.length !== LARGO_DK) throw new Error();
    return dk;
  } catch {
    throw new ErrorFrase();
  }
}

// Arma el archivo: cabecera nueva desde las ranuras, sus sellos tal cual y el contenido con nonce nuevo.
function armar(magia: Bytes, ranuras: RanuraDisco[], dk: Bytes, plano: Bytes): Bytes {
  const cabecera = concatenar(magia, new Uint8Array([ranuras.length]), ...ranuras.map((r) => r.desc));
  const { nonce, cifrado } = cifrar(dk, plano, cabecera);
  return concatenar(cabecera, ...ranuras.map((r) => r.sello), nonce, cifrado);
}

// Unico sitio donde se decide la magia: v3 si alguna entrada trae una politica no vacia, v2 si ninguna.
// Valida y normaliza las politicas (una vacia queda ausente); no toca el objeto del llamador.
function normalizarEntradas(c: Contenido): Contenido {
  const entradas = c.entradas.map((e) => {
    const { politica, ...resto } = e as Entrada & { politica?: unknown };
    if (politica === undefined) return e;
    if (e.tipo === 'web') throw new Error('Una credencial web no lleva politica.');
    const p = validarPolitica(politica);
    return politicaVacia(p) ? (resto as Entrada) : ({ ...resto, politica: p } as Entrada);
  });
  return { ...c, entradas };
}

function sellarJson(ranuras: RanuraDisco[], dk: Bytes, c: Contenido): Bytes {
  const norm = normalizarEntradas(c);
  const hay = norm.entradas.some((e) => e.tipo !== 'web' && e.politica !== undefined);
  const plano = cod.encode(JSON.stringify(norm));
  try {
    return armar(hay ? MAGIA_V3_BYTES : MAGIA_V2, ranuras, dk, plano);
  } finally {
    plano.fill(0);
  }
}

// Descifra el contenido con DK; si DK no es la de esta boveda o la cabecera cambio, ErrorFrase.
function descifrarContenido(a: ArchivoV2, dk: Bytes): Bytes {
  try {
    return descifrar(dk, a.nonce, a.cifrado, a.cabecera);
  } catch {
    throw new ErrorFrase();
  }
}

// Una boveda de la 1b no trae personas ni sistemas: ausentes equivalen a la lista vacia (spec 13.1).
function conListas(c: Contenido): Contenido {
  c.personas ??= [];
  c.sistemas ??= [];
  return c;
}

// Al leer, una politica que no valida (o en una entrada web) invalida la boveda entera.
function aContenido(plano: Bytes): Contenido {
  try {
    const c = JSON.parse(new TextDecoder().decode(plano)) as Contenido;
    c.entradas = normalizarEntradas(c).entradas;
    return conListas(c);
  } catch {
    throw new ErrorFrase(INVALIDO);
  } finally {
    plano.fill(0);
  }
}

function ranuraFrase(frase: string, dk: Bytes): RanuraDisco {
  const { m, t, p } = opcionesArgon;
  const ranura: Ranura = { tipo: 'frase', m, t, p, sal: azar(16) };
  const desc = descriptor(ranura);
  const llave = derivar(frase, ranura.sal, m, t, p);
  try {
    return { ranura, desc, sello: sellarRanura(llave, dk, desc) };
  } finally {
    llave.fill(0);
  }
}

async function leer(ruta: string): Promise<Bytes> {
  return new Uint8Array(await readFile(ruta));
}

// Abre con DK y devuelve el archivo leido y el contenido en claro (bytes; el llamador los pone en cero).
async function abrirParaEscribir(ruta: string, dk: Bytes): Promise<{ a: ArchivoV2; plano: Bytes }> {
  const a = leerV2(await leer(ruta));
  return { a, plano: descifrarContenido(a, dk) };
}

// ---- API ----

export async function crearBoveda(ruta: string, frase: string): Promise<void> {
  if (existsSync(ruta)) throw new Error('La boveda ya existe');
  const dk = azar(LARGO_DK);
  try {
    await escribirAtomico(ruta, sellarJson([ranuraFrase(frase, dk)], dk, { entradas: [] }));
  } finally {
    dk.fill(0);
  }
}

/** Abre con la frase. Si el archivo es v1, lo convierte a v2 (DK nueva) y deja el v1 como .bak. */
export async function abrirConFrase(
  ruta: string,
  frase: string,
): Promise<{ dk: Bytes; contenido: Contenido; migrada: boolean }> {
  const b = await leer(ruta);
  if (empiezaCon(b, MAGIA_V1)) {
    const contenido = abrirV1(b, frase);
    const dk = azar(LARGO_DK);
    try {
      await reescribir(ruta, sellarJson([ranuraFrase(frase, dk)], dk, contenido));
    } catch (e) {
      dk.fill(0);
      throw e;
    }
    return { dk, contenido, migrada: true };
  }
  const a = leerV2(b);
  const r = a.ranuras.find((x) => x.ranura.tipo === 'frase')!;
  const f = r.ranura as Extract<Ranura, { tipo: 'frase' }>;
  const llave = derivar(frase, f.sal, f.m, f.t, f.p);
  let dk: Bytes;
  try {
    dk = abrirRanura(llave, r);
  } finally {
    llave.fill(0);
  }
  try {
    return { dk, contenido: aContenido(descifrarContenido(a, dk)), migrada: false };
  } catch (e) {
    dk.fill(0);
    throw e;
  }
}

/** Abre con la llave de un telefono emparejado (ranura tel:<idTel>). */
export async function abrirConTelefono(
  ruta: string,
  idTel: string,
  kTel: Bytes,
): Promise<{ dk: Bytes; contenido: Contenido }> {
  const b = await leer(ruta);
  if (!empiezaCon(b, MAGIA_V2) && !empiezaCon(b, MAGIA_V3_BYTES)) throw new ErrorFrase();
  const a = leerV2(b);
  const r = a.ranuras.find((x) => x.ranura.tipo === 'tel' && x.ranura.id === idTel);
  if (!r || kTel.length !== 32) throw new ErrorFrase();
  const dk = abrirRanura(kTel, r);
  try {
    return { dk, contenido: aContenido(descifrarContenido(a, dk)) };
  } catch (e) {
    dk.fill(0);
    throw e;
  }
}

/** Lee el contenido con la DK que el agente tiene en memoria (sin frase ni telefono). */
export async function abrirConDk(ruta: string, dk: Bytes): Promise<Contenido> {
  const { plano } = await abrirParaEscribir(ruta, dk);
  return aContenido(plano);
}

/** Vuelve a cifrar el contenido con DK; las ranuras quedan tal cual. */
export async function guardarConDk(ruta: string, dk: Bytes, c: Contenido): Promise<void> {
  const { a, plano } = await abrirParaEscribir(ruta, dk);
  plano.fill(0);
  await reescribir(ruta, sellarJson(a.ranuras, dk, c));
}

export async function agregarRanuraTel(ruta: string, dk: Bytes, idTel: string, kTel: Bytes): Promise<void> {
  validarIdTel(idTel);
  if (kTel.length !== 32) throw new Error('La llave del teléfono debe medir 32 bytes.');
  const { a, plano } = await abrirParaEscribir(ruta, dk);
  try {
    if (a.ranuras.some((r) => r.ranura.tipo === 'tel' && r.ranura.id === idTel)) {
      throw new Error(`Ya hay un teléfono con el identificador «${idTel}».`);
    }
    if (a.ranuras.length >= MAX_RANURAS) throw new Error(`La bóveda admite como máximo ${MAX_RANURAS} ranuras.`);
    const ranura: Ranura = { tipo: 'tel', id: idTel };
    const desc = descriptor(ranura);
    const nueva = { ranura, desc, sello: sellarRanura(kTel, dk, desc) };
    await reescribir(ruta, armar(a.magia, [...a.ranuras, nueva], dk, plano));
  } finally {
    plano.fill(0);
  }
}

/**
 * Quita la ranura tel:<idTel>. El .bak tampoco la conserva: queda igual a la version nueva (con la
 * anterior, la K_tel del telefono olvidado seguiria abriendo esa copia, 11.10).
 */
export async function quitarRanuraTel(ruta: string, dk: Bytes, idTel: string): Promise<void> {
  const { a, plano } = await abrirParaEscribir(ruta, dk);
  try {
    const quedan = a.ranuras.filter((r) => !(r.ranura.tipo === 'tel' && r.ranura.id === idTel));
    if (quedan.length === a.ranuras.length) throw new Error(`No hay ningún teléfono con el identificador «${idTel}».`);
    const nueva = armar(a.magia, quedan, dk, plano);
    await reescribir(ruta, nueva);
    await escribirAtomico(ruta + '.bak', nueva);
  } finally {
    plano.fill(0);
  }
}

/** Lista las ranuras sin abrir nada. Una v1 tiene solo la de la frase. */
export async function ranuras(ruta: string): Promise<Array<{ tipo: 'frase' | 'tel'; id?: string }>> {
  const b = await leer(ruta);
  if (empiezaCon(b, MAGIA_V1)) return [{ tipo: 'frase' }];
  return leerV2(b).ranuras.map(({ ranura: r }) => (r.tipo === 'tel' ? { tipo: 'tel', id: r.id } : { tipo: 'frase' }));
}
