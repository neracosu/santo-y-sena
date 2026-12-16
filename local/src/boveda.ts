import { argon2id } from '@noble/hashes/argon2.js';
import { cifrar, descifrar, azar, concatenar } from '@santo-y-sena/nucleo/src/primitivas';
import { existsSync } from 'node:fs';
import { open, readFile, rename, copyFile, unlink, chmod } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';

export type Tipo = 'ssh' | 'mysql' | 'http';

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

export type Entrada =
  | { alias: string; tipo: 'ssh'; secreto: string; plantilla: PlantillaSsh }
  | { alias: string; tipo: 'mysql'; secreto: string; plantilla: PlantillaMysql }
  | { alias: string; tipo: 'http'; secreto: string; plantilla: PlantillaHttp };

export type Contenido = { entradas: Entrada[] };

export class ErrorFrase extends Error {
  constructor(msg = 'La frase no abre la boveda') {
    super(msg);
    this.name = 'ErrorFrase';
  }
}

/** @internal parametros de Argon2id; las pruebas bajan m. El archivo guarda los usados. */
export const opcionesArgon = { m: 65536, t: 3, p: 1 };

const MAGIA = new TextEncoder().encode('SYSB1');
const LARGO_CABECERA = 5 + 4 + 4 + 1 + 16;
const MAX_M = 1 << 22; // 4 GiB en KiB: tope de cordura al leer un archivo ajeno
const MAX_T = 64;

function cabecera(m: number, t: number, p: number, sal: Uint8Array): Uint8Array {
  const c = new Uint8Array(LARGO_CABECERA);
  const v = new DataView(c.buffer);
  c.set(MAGIA, 0);
  v.setUint32(5, m);
  v.setUint32(9, t);
  c[13] = p;
  c.set(sal, 14);
  return c;
}

function derivar(frase: string, sal: Uint8Array, m: number, t: number, p: number): Uint8Array {
  return argon2id(new TextEncoder().encode(frase), sal, { m, t, p, dkLen: 32 });
}

function sellar(frase: string, c: Contenido): Uint8Array {
  const { m, t, p } = opcionesArgon;
  const sal = azar(16);
  const cab = cabecera(m, t, p, sal);
  const clave = derivar(frase, sal, m, t, p);
  try {
    const { nonce, cifrado } = cifrar(clave, new TextEncoder().encode(JSON.stringify(c)), cab);
    return concatenar(cab, nonce, cifrado);
  } finally {
    clave.fill(0);
  }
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

export async function crearBoveda(ruta: string, frase: string): Promise<void> {
  if (existsSync(ruta)) throw new Error('La boveda ya existe');
  await escribirAtomico(ruta, sellar(frase, { entradas: [] }));
}

export async function abrirBoveda(ruta: string, frase: string): Promise<Contenido> {
  const b = new Uint8Array(await readFile(ruta));
  if (b.length < LARGO_CABECERA + 24 + 16) throw new ErrorFrase('Archivo de boveda invalido');
  for (let i = 0; i < MAGIA.length; i++) if (b[i] !== MAGIA[i]) throw new ErrorFrase('Archivo de boveda invalido');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = v.getUint32(5);
  const t = v.getUint32(9);
  const p = b[13] ?? 0;
  if (m < 8 || m > MAX_M || t < 1 || t > MAX_T || p < 1) throw new ErrorFrase('Parametros de boveda invalidos');
  const cab = b.subarray(0, LARGO_CABECERA);
  const sal = b.subarray(14, LARGO_CABECERA);
  const nonce = b.subarray(LARGO_CABECERA, LARGO_CABECERA + 24);
  const cifrado = b.subarray(LARGO_CABECERA + 24);
  const clave = derivar(frase, sal, m, t, p);
  try {
    const plano = descifrar(clave, nonce, cifrado, cab);
    return JSON.parse(new TextDecoder().decode(plano)) as Contenido;
  } catch {
    throw new ErrorFrase();
  } finally {
    clave.fill(0);
  }
}

export async function guardarBoveda(ruta: string, frase: string, c: Contenido): Promise<void> {
  if (existsSync(ruta)) {
    await copyFile(ruta, ruta + '.bak');
    await chmod(ruta + '.bak', 0o600);
  }
  await escribirAtomico(ruta, sellar(frase, c));
}
