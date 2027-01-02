// Telefonos emparejados (<estado>/telefonos.json, 600) y escritura atomica de los archivos de estado.
// Solo datos publicos: la K_tel de cada telefono nunca toca el disco del agente (vive en su ranura).
import { open, rename, unlink, chmod, link } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { concatenar, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { PREFIJO_SPKI_P256, spkiP256Valido } from '@santo-y-sena/nucleo/aprobacion-local';

export type TelefonoGuardado = {
  /** idTel: 8 bytes al azar en base64url (11 caracteres); la ranura es tel:<id> */
  id: string;
  nombre: string;
  /** los bytes van en base64url sin relleno */
  credId: string;
  spki: string;
  /** ultimo contador de firmas aceptado (11.7 regla 5) */
  contador: number;
  pkLecturaX25519: string;
  pkLecturaP256: string;
  pkEntregaX25519: string;
  /** el que dio al emparejar; uno viejo ya no es el suyo en el relevo: para escribirle se usa `buzonDe` */
  buzonTel: string;
  /** fecha ISO-8601 UTC del emparejamiento */
  creado: string;
};

export const ID_TEL = /^[A-Za-z0-9_-]{1,32}$/;
const B64U = /^[A-Za-z0-9_-]*$/;

export class ErrorTelefonos extends Error {
  constructor() {
    super('El archivo de teléfonos emparejados no es válido.');
    this.name = 'ErrorTelefonos';
  }
}

function valido(x: unknown): x is TelefonoGuardado {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const t = x as Record<string, unknown>;
  const textos = ['credId', 'spki', 'pkLecturaX25519', 'pkLecturaP256', 'pkEntregaX25519'] as const;
  return (
    typeof t.id === 'string' && ID_TEL.test(t.id) &&
    typeof t.nombre === 'string' &&
    textos.every((k) => typeof t[k] === 'string' && B64U.test(t[k] as string)) &&
    typeof t.contador === 'number' && Number.isInteger(t.contador) && t.contador >= 0 && t.contador <= 0xffffffff &&
    typeof t.buzonTel === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(t.buzonTel) &&
    typeof t.creado === 'string'
  );
}

/** El buzon de un telefono en el relevo: sale siempre de su llave de lectura. Lanza si no es una P-256. */
export function buzonDe(t: TelefonoGuardado): string {
  return idBuzonTelefono(deB64u(t.pkLecturaP256));
}

/** Si su llave de lectura es un punto de la curva P-256: con otra, el relevo no lo acepta. */
export function llaveLecturaValida(t: TelefonoGuardado): boolean {
  try {
    return spkiP256Valido(concatenar(PREFIJO_SPKI_P256, deB64u(t.pkLecturaP256)));
  } catch {
    return false;
  }
}

/** Lista de telefonos emparejados; vacia solo si el archivo no existe. Si no se puede alcanzar o leer, lanza. */
export function leerTelefonos(ruta: string): TelefonoGuardado[] {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(ruta, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ErrorTelefonos();
  }
  if (!Array.isArray(v) || !v.every(valido)) throw new ErrorTelefonos();
  return v;
}

export async function guardarTelefonos(ruta: string, lista: TelefonoGuardado[]): Promise<void> {
  await escribirAtomico600(ruta, new TextEncoder().encode(JSON.stringify(lista, null, 2) + '\n'));
}

/**
 * Escribe en un temporal 600 del mismo directorio, fsync, lo pone en su lugar y fsync del directorio. Con `sinPisar`, falla
 * (EEXIST) si el archivo ya existe en vez de reemplazarlo: dos agentes no se pisan una identidad.
 */
export async function escribirAtomico600(ruta: string, datos: Uint8Array, o: { sinPisar?: boolean } = {}): Promise<void> {
  const tmp = join(dirname(ruta), `.${basename(ruta)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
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
  try {
    await chmod(tmp, 0o600);
    if (o.sinPisar) {
      await link(tmp, ruta);
      await unlink(tmp);
    } else {
      await rename(tmp, ruta);
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
  // El nombre nuevo solo queda firme cuando el directorio llega al disco. Si esto falla el archivo ya esta en su
  // lugar: no se informa como error de escritura.
  try {
    const d = await open(dirname(ruta), 'r');
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch {
    // hay sistemas de archivos que no dejan sincronizar un directorio
  }
}
