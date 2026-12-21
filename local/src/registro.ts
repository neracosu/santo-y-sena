import { openSync, writeSync, closeSync, fchmodSync, fstatSync, readSync, renameSync, statSync } from 'node:fs';

export type FilaRegistro = {
  hora: string;
  alias: string;
  uso: string;
  destino: string;
  codigo: number | null;
  origen: string;
  // aprobada, rechazada, vencida y pausa: solicitudes al telefono (11.7); horario y tope: la politica lo rechazo
  resultado: 'ok' | 'rechazado' | 'aprobada' | 'rechazada' | 'vencida' | 'pausa' | 'horario' | 'tope';
  /** solo en la fila que resume entregas (15.5): cuantas mas hubo del mismo alias hasta esa hora */
  veces?: number;
};

/** Al llegar a este tamano el registro pasa a `<ruta>.1` (una sola generacion) y se empieza uno nuevo. */
export const TOPE_REGISTRO = 5 * 1024 * 1024;
/** Lo mas que lee `leerRegistro` de cada archivo: la cola, nunca el archivo entero. */
export const TOPE_LECTURA_REGISTRO = 4 * 1024 * 1024;
const TROZO = 64 * 1024;

// Agrega una linea JSON al registro. Nunca recibe valores secretos: solo metadatos del uso.
export function anotar(ruta: string, r: FilaRegistro, tope = TOPE_REGISTRO): void {
  const fila: FilaRegistro = {
    hora: r.hora,
    alias: r.alias,
    uso: r.uso,
    destino: r.destino,
    codigo: r.codigo,
    origen: r.origen,
    resultado: r.resultado,
    ...(r.veces !== undefined ? { veces: r.veces } : {}),
  };
  rotarSiToca(ruta, tope);
  const fd = openSync(ruta, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify(fila) + '\n');
  } finally {
    closeSync(fd);
  }
}

// Rotacion por tamano: el archivo entero pasa a `.1` con un rename (atomico; reemplaza la generacion anterior y
// conserva su modo 600). Si no se puede, se sigue escribiendo en el mismo: perder la rotacion no pierde el registro.
function rotarSiToca(ruta: string, tope: number): void {
  try {
    if (statSync(ruta).size < tope) return;
    renameSync(ruta, ruta + '.1');
  } catch {
    // no existe todavia, o no se pudo rotar
  }
}

/**
 * Las ultimas n filas, en orden; ignora lineas rotas. Lee solo la cola del archivo (hacia atras, por trozos, hasta
 * `topeBytes`); si el archivo vivo no trae n filas, completa con la cola de la generacion anterior (`.1`).
 */
export function leerRegistro(ruta: string, ultimos: number, topeBytes = TOPE_LECTURA_REGISTRO): FilaRegistro[] {
  if (ultimos <= 0) return [];
  const filas = leerCola(ruta, ultimos, topeBytes);
  if (filas.length >= ultimos) return filas;
  return [...leerCola(ruta + '.1', ultimos - filas.length, topeBytes), ...filas];
}

function leerCola(ruta: string, ultimos: number, topeBytes: number): FilaRegistro[] {
  let fd: number;
  try {
    fd = openSync(ruta, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  try {
    const total = fstatSync(fd).size;
    const piso = Math.max(0, total - topeBytes);
    const trozos: Buffer[] = [];
    let pos = total;
    let saltos = 0;
    // hace falta un salto de linea mas que filas: el que cierra la fila anterior a la primera que se devuelve
    while (pos > piso && saltos <= ultimos) {
      const n = Math.min(TROZO, pos - piso);
      const b = Buffer.allocUnsafe(n);
      let leido = 0;
      while (leido < n) {
        const k = readSync(fd, b, leido, n - leido, pos - n + leido);
        if (k <= 0) break;
        leido += k;
      }
      // el archivo se achico mientras se leia (una rotacion): lo leido hasta aqui no sirve como cola
      if (leido < n) return [];
      pos -= n;
      trozos.unshift(b);
      for (let i = 0; i < n; i++) if (b[i] === 0x0a) saltos++;
    }
    // se decodifica todo junto: un caracter partido entre dos trozos queda entero
    const lineas = Buffer.concat(trozos).toString('utf8').split('\n');
    // si no se llego al principio del archivo, la primera linea esta cortada
    if (pos > 0) lineas.shift();
    const filas: FilaRegistro[] = [];
    for (const l of lineas) {
      if (!l) continue;
      try {
        filas.push(JSON.parse(l) as FilaRegistro);
      } catch {
        // linea rota: se ignora
      }
    }
    return filas.slice(-ultimos);
  } finally {
    closeSync(fd);
  }
}
