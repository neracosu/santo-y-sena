// Los trozos cifrados de los archivos adjuntos, uno por archivo en disco: <dir>/<id>/<n>. Quien decide que se
// guarda y hasta cuando es el almacen de enlaces (enlaces.ts); aqui solo se escribe, se lee y se borra.
import {
  chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const RE_ID = /^[A-Za-z0-9_-]{22}$/;
const RE_TROZO = /^(?:0|[1-9][0-9]*)$/;
const RE_TEMPORAL = /^\..*\.tmp$/;

/** El disco no pudo guardar un trozo: sin espacio, sin cuota o con error de escritura. */
export class ErrorDisco extends Error {
  constructor(readonly causa: string) {
    super(`disco: ${causa}`);
    this.name = 'ErrorDisco';
  }
}

const codigoDe = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

/** Un cambio de nombre tambien debe llegar al disco. */
function sincronizar(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // hay sistemas de archivos que no dejan sincronizar un directorio
  }
}

export class Trozos {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // El id acaba en una ruta: solo pasa uno con la forma exacta.
  private carpeta(id: string): string {
    if (!RE_ID.test(id)) throw new Error('trozos: id invalido');
    return join(this.dir, id);
  }

  private static nombre(n: number): string {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('trozos: numero invalido');
    return String(n);
  }

  /** Temporal + fsync + rename, modo 600. Si falla no queda temporal y el trozo de antes, si habia, sigue igual. */
  escribir(id: string, n: number, datos: Buffer): void {
    const carpeta = this.carpeta(id);
    const nombre = Trozos.nombre(n);
    const tmp = join(carpeta, `.${nombre}.tmp`);
    try {
      if (mkdirSync(carpeta, { recursive: true, mode: 0o700 }) !== undefined) sincronizar(this.dir);
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeFileSync(fd, datos);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmp, 0o600);
      renameSync(tmp, join(carpeta, nombre));
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // lo quita barrer al arrancar
      }
      const codigo = codigoDe(e);
      if (codigo === 'ENOSPC' || codigo === 'EDQUOT' || codigo === 'EIO') throw new ErrorDisco(codigo);
      throw e;
    }
    sincronizar(carpeta);
  }

  leer(id: string, n: number): Buffer | null {
    const ruta = join(this.carpeta(id), Trozos.nombre(n));
    try {
      return readFileSync(ruta);
    } catch (e) {
      if (codigoDe(e) === 'ENOENT') return null;
      throw e;
    }
  }

  /** Los numeros de los trozos guardados, en orden. */
  presentes(id: string): number[] {
    const carpeta = this.carpeta(id);
    let nombres: string[];
    try {
      nombres = readdirSync(carpeta);
    } catch (e) {
      if (codigoDe(e) === 'ENOENT') return [];
      throw e;
    }
    return nombres.filter((x) => RE_TROZO.test(x)).map(Number).sort((a, b) => a - b);
  }

  /** Lo que mide en disco, sin leerlo; null si no esta. */
  tamano(id: string, n: number): number | null {
    return statSync(join(this.carpeta(id), Trozos.nombre(n)), { throwIfNoEntry: false })?.size ?? null;
  }

  /** Borra un solo trozo; si no esta, no hace nada. */
  quitar(id: string, n: number): void {
    rmSync(join(this.carpeta(id), Trozos.nombre(n)), { force: true });
  }

  /** Borra todos los trozos de ese id; si no hay, no hace nada. */
  borrar(id: string): void {
    rmSync(this.carpeta(id), { recursive: true, force: true });
  }

  /**
   * Borra las carpetas de ids que no estan en `vivos` y los temporales que dejo un corte. Lo que no tenga forma de
   * id no lo hizo esta clase y no se toca. Devuelve cuantas cosas borro.
   */
  barrer(vivos: ReadonlySet<string>): number {
    let borrados = 0;
    const quitar = (ruta: string): void => {
      rmSync(ruta, { recursive: true, force: true });
      borrados++;
    };
    for (const x of readdirSync(this.dir, { withFileTypes: true })) {
      const ruta = join(this.dir, x.name);
      if (!x.isDirectory()) {
        if (RE_TEMPORAL.test(x.name)) quitar(ruta);
      } else if (RE_ID.test(x.name)) {
        if (!vivos.has(x.name)) quitar(ruta);
        else for (const y of readdirSync(ruta)) if (RE_TEMPORAL.test(y)) quitar(join(ruta, y));
      }
    }
    return borrados;
  }
}
