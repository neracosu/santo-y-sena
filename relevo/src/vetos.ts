// Los dos archivos de la denuncia de enlaces con archivo, junto al de enlaces: `denuncias.json`, que solo escribe el
// relevo, y `vetos.json`, que solo escribe el operador (operador.ts) y el relevo lee.
import { chmodSync, closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const GUARDAR_DENUNCIAS_MS = 90 * 86_400_000;

/** `cuenta` es la de una extension (null: sin cuenta); `red`, la marca de la IP que declaro el archivo; `hora`, ms. */
export interface Denuncia { n: number; id: string; ik_e: string; cuenta: string | null; red: string; hora: number; motivo: string }
/** Los valores son ms: desde cuando, salvo en `redes`, que es hasta cuando. `borrar` son ids de enlaces por destruir. */
export interface ArchivoVetos {
  version: 1;
  llaves: Record<string, number>;
  redes: Record<string, number>;
  cuentas: Record<string, number>;
  borrar: Record<string, number>;
}

const codigoDe = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const objeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Temporal + fsync + rename, modo 600. Si falla, el archivo de antes sigue igual. */
export function escribirAtomico(ruta: string, contenido: unknown): void {
  const tmp = join(dirname(ruta), `.${basename(ruta)}.tmp`);
  try {
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(contenido));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, ruta);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // la proxima escritura lo reemplaza
    }
    throw e;
  }
}

// El JSON de ese archivo; undefined si no existe. Lanza si no se deja leer.
function leerJson(ruta: string): unknown {
  let texto: string;
  try {
    texto = readFileSync(ruta, 'utf8');
  } catch (e) {
    if (codigoDe(e) === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(texto);
}

function denunciaValida(x: unknown): x is Denuncia {
  return (
    objeto(x) && Number.isSafeInteger(x.n) && typeof x.id === 'string' && typeof x.ik_e === 'string' &&
    (x.cuenta === null || typeof x.cuenta === 'string') && typeof x.red === 'string' && Number.isSafeInteger(x.hora) && typeof x.motivo === 'string'
  );
}

/** Las denuncias guardadas, la mas vieja primero; ninguna si no hay archivo. Lanza si esta dañado. */
export function leerDenuncias(ruta: string): Denuncia[] {
  const j = leerJson(ruta);
  if (j === undefined) return [];
  if (!objeto(j) || j.version !== 1 || !Array.isArray(j.denuncias) || !j.denuncias.every(denunciaValida)) throw new Error('forma');
  return j.denuncias;
}

/** Los vetos guardados; ninguno si no hay archivo. Lanza si esta dañado. */
export function leerVetos(ruta: string): ArchivoVetos {
  const j = leerJson(ruta);
  if (j === undefined) return { version: 1, llaves: {}, redes: {}, cuentas: {}, borrar: {} };
  const horas = (x: unknown): x is Record<string, number> => objeto(x) && Object.values(x).every((v) => Number.isSafeInteger(v));
  if (!objeto(j) || j.version !== 1 || !horas(j.llaves) || !horas(j.redes) || !horas(j.cuentas) || !horas(j.borrar)) throw new Error('forma');
  return { version: 1, llaves: j.llaves, redes: j.redes, cuentas: j.cuentas, borrar: j.borrar };
}

export class Denuncias {
  private filas: Denuncia[] = [];

  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
  ) {
    try {
      this.filas = leerDenuncias(ruta);
    } catch {
      // como el de enlaces: dañado no impide arrancar, se aparta
      const malo = `${ruta}.malo-${reloj()}`;
      renameSync(ruta, malo);
      console.error(`relevo: el archivo de denuncias no se pudo leer; se aparto como ${basename(malo)} y se empieza vacio`);
    }
  }

  private guardar(filas: Denuncia[]): void {
    escribirAtomico(this.ruta, { version: 1, denuncias: filas });
    this.filas = filas;
  }

  /** Si no se puede escribir, lanza y no queda anotada. */
  anotar(d: Omit<Denuncia, 'n' | 'hora'>): Denuncia {
    const fila: Denuncia = {
      n: (this.filas.at(-1)?.n ?? 0) + 1, id: d.id, ik_e: d.ik_e, cuenta: d.cuenta, red: d.red, hora: this.reloj(), motivo: d.motivo,
    };
    this.guardar([...this.filas, fila]);
    return fila;
  }

  lista(): Denuncia[] {
    return [...this.filas];
  }

  /** Quita las de 90 dias o mas. */
  purgar(): void {
    const quedan = this.filas.filter((d) => this.reloj() - d.hora < GUARDAR_DENUNCIAS_MS);
    if (quedan.length < this.filas.length) this.guardar(quedan);
  }
}

export class Vetos {
  private llaves = new Set<string>();
  private redes = new Map<string, number>();
  private cuentas = new Set<string>();
  private borrar: string[] = [];
  /** La version del archivo que esta en memoria; '' es que no hay archivo. */
  private marca = '';

  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
  ) {}

  // Cambia con cada escritura y tambien si solo cambian los permisos.
  private marcaActual(): string {
    try {
      const s = statSync(this.ruta, { throwIfNoEntry: false });
      return s ? `${s.mtimeMs} ${s.ctimeMs} ${s.ino} ${s.size}` : '';
    } catch (e) {
      return `error ${codigoDe(e)}`;
    }
  }

  /** Vuelve a leer el archivo si cambio. Dañado se ignora entero: ni veta a nadie ni tumba el servicio. */
  recargar(): void {
    const marca = this.marcaActual();
    if (marca === this.marca) return;
    this.marca = marca;
    let v: ArchivoVetos = { version: 1, llaves: {}, redes: {}, cuentas: {}, borrar: {} };
    try {
      v = leerVetos(this.ruta);
    } catch {
      console.error(`relevo: ${basename(this.ruta)} no se pudo leer; se ignora entero y no hay ningun veto`);
    }
    this.llaves = new Set(Object.keys(v.llaves));
    this.redes = new Map(Object.entries(v.redes));
    this.cuentas = new Set(Object.keys(v.cuentas));
    this.borrar = Object.keys(v.borrar);
  }

  vetado(p: { ikE: string; red: string; cuenta: string | null }): boolean {
    return this.llaves.has(p.ikE) || this.reloj() < (this.redes.get(p.red) ?? 0) || (p.cuenta !== null && this.cuentas.has(p.cuenta));
  }

  /** Los enlaces que el operador mando a borrar (puede que ya no existan). */
  porBorrar(): string[] {
    return [...this.borrar];
  }
}
