// Los dos archivos de la denuncia de enlaces con archivo, junto al de enlaces: `denuncias.json`, que solo escribe el
// relevo, y `vetos.json`, que solo escribe el operador (operador.ts) y el relevo lee.
import { chmodSync, closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const GUARDAR_DENUNCIAS_MS = 90 * 86_400_000;
/** Denuncias guardadas a la vez: el archivo se reescribe entero con cada una. */
export const MAX_DENUNCIAS = 10_000;
const AVISO_LLENO_MS = 3_600_000;

/** `cuenta` es la de una extension (null: sin cuenta); `red`, la marca de la IP que declaro el archivo; `hora`, ms. */
export interface Denuncia { n: number; id: string; ik_e: string; cuenta: string | null; red: string; hora: number; motivo: string }
/** `siguiente` es el numero de la proxima: no se repite aunque se purguen todas. */
export interface ArchivoDenuncias { version: 1; siguiente: number; denuncias: Denuncia[] }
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

/** Temporal + fsync + rename + fsync de la carpeta, modo 600. Si falla, el archivo de antes sigue igual. */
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
  // sin esto un corte de luz puede devolver el archivo de antes. El cambio ya esta hecho: si falla, no se lanza
  try {
    const carpeta = openSync(dirname(ruta), 'r');
    try {
      fsyncSync(carpeta);
    } finally {
      closeSync(carpeta);
    }
  } catch {
    // hay sistemas de archivos que no dejan sincronizar una carpeta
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
export function leerDenuncias(ruta: string): ArchivoDenuncias {
  const j = leerJson(ruta);
  if (j === undefined) return { version: 1, siguiente: 1, denuncias: [] };
  if (!objeto(j) || j.version !== 1 || !Array.isArray(j.denuncias) || !j.denuncias.every(denunciaValida)) throw new Error('forma');
  const minimo = Math.max(0, ...j.denuncias.map((d) => d.n)) + 1;
  const { siguiente = minimo } = j; // un archivo de antes no lo trae
  if (!Number.isSafeInteger(siguiente) || (siguiente as number) < minimo) throw new Error('forma');
  return { version: 1, siguiente: siguiente as number, denuncias: j.denuncias };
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
  private siguiente = 1;
  private avisoLleno = -Infinity;
  /** No se pudo leer el archivo al arrancar: hasta reiniciar no se anota ni se escribe nada, para no pisar lo que tenga. */
  private sinArchivo = false;

  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
    private readonly tope = MAX_DENUNCIAS,
    /** Para las pruebas: otra forma de leerlo. */
    leer: (ruta: string) => ArchivoDenuncias = leerDenuncias,
  ) {
    try {
      const a = leer(ruta);
      this.filas = a.denuncias;
      this.siguiente = a.siguiente;
    } catch (e) {
      // nada de esto impide arrancar: las denuncias no valen tumbar los enlaces ni las aprobaciones
      const apagar = (que: string, codigo: string | undefined): void => {
        this.sinArchivo = true;
        console.error(`relevo: ${basename(ruta)} no se pudo ${que} (${codigo ?? 'error'}); no se toca, y no se guardan denuncias hasta reiniciar`);
      };
      // si es el disco el que no deja leerlo (permisos, E/S, descriptores), el archivo puede estar bien: no se aparta
      const codigo = codigoDe(e);
      if (codigo !== undefined) {
        apagar('leer', codigo);
        return;
      }
      // leido pero dañado: se aparta
      const malo = `${ruta}.malo-${reloj()}`;
      try {
        renameSync(ruta, malo);
      } catch (x) {
        apagar('apartar, y esta dañado', codigoDe(x));
        return;
      }
      console.error(`relevo: el archivo de denuncias no se pudo leer; se aparto como ${basename(malo)} y se empieza vacio`);
      // los numeros que ya se usaron no se saben: se sigue desde uno que no pudo salir, y se guarda ya por si se reinicia
      const desde = Math.floor(reloj() / 1000);
      this.siguiente = desde;
      try {
        this.guardar([], desde);
      } catch {
        // se guarda con la primera denuncia
      }
    }
  }

  private guardar(filas: Denuncia[], siguiente: number): void {
    const a: ArchivoDenuncias = { version: 1, siguiente, denuncias: filas };
    escribirAtomico(this.ruta, a);
    this.filas = filas;
    this.siguiente = siguiente;
  }

  /** Si no se puede escribir, lanza y no queda anotada. Con el tope alcanzado, o sin archivo, no la guarda: null. */
  anotar(d: Omit<Denuncia, 'n' | 'hora'>): Denuncia | null {
    if (this.sinArchivo) return null;
    if (this.filas.length >= this.tope) {
      if (this.reloj() - this.avisoLleno >= AVISO_LLENO_MS) {
        this.avisoLleno = this.reloj();
        console.error(`relevo: el archivo de denuncias esta lleno (${this.tope}); las nuevas no se guardan`);
      }
      return null;
    }
    const fila: Denuncia = {
      n: this.siguiente, id: d.id, ik_e: d.ik_e, cuenta: d.cuenta, red: d.red, hora: this.reloj(), motivo: d.motivo,
    };
    this.guardar([...this.filas, fila], this.siguiente + 1);
    return fila;
  }

  lista(): Denuncia[] {
    return [...this.filas];
  }

  /** Quita las de 90 dias o mas. */
  purgar(): void {
    const quedan = this.filas.filter((d) => this.reloj() - d.hora < GUARDAR_DENUNCIAS_MS);
    if (quedan.length < this.filas.length) this.guardar(quedan, this.siguiente);
  }
}

export class Vetos {
  private llaves = new Set<string>();
  private redes = new Map<string, number>();
  private cuentas = new Set<string>();
  private borrar: string[] = [];
  /** La version del archivo que esta en memoria; '' es que no hay archivo. */
  private marca = '';
  /** La ultima version que el disco no dejo leer: ya se aviso. */
  private ilegible: string | undefined;

  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
    /** Para las pruebas: otra forma de leerlo. */
    private readonly leer: (ruta: string) => ArchivoVetos = leerVetos,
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

  /**
   * Vuelve a leer el archivo si cambio. Dañado se ignora entero: ni veta a nadie ni tumba el servicio. Si es el disco
   * el que no deja leerlo, siguen los vetos de antes y se intenta otra vez en la proxima recarga.
   */
  recargar(): void {
    const marca = this.marcaActual();
    if (marca === this.marca) return;
    let v: ArchivoVetos = { version: 1, llaves: {}, redes: {}, cuentas: {}, borrar: {} };
    try {
      v = this.leer(this.ruta);
    } catch (e) {
      const codigo = codigoDe(e);
      if (codigo !== undefined) {
        if (this.ilegible !== marca) console.error(`relevo: ${basename(this.ruta)} no se pudo leer (${codigo}); siguen los vetos de antes y se reintenta`);
        this.ilegible = marca;
        return;
      }
      console.error(`relevo: ${basename(this.ruta)} no se pudo leer; se ignora entero y no hay ningun veto`);
    }
    this.marca = marca;
    this.ilegible = undefined;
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
