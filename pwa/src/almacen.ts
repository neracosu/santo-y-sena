// Almacen clave-valor del telefono: IndexedDB en el navegador, un Map en las pruebas.
// IndexedDB guarda CryptoKey no exportables tal cual (clon estructurado), sin sacar sus bytes.

export interface Almacen {
  leer<T>(clave: string): Promise<T | undefined>;
  guardar(clave: string, valor: unknown): Promise<void>;
  borrar(clave: string): Promise<void>;
  vaciar(): Promise<void>;
}

export class AlmacenMemoria implements Almacen {
  private m = new Map<string, unknown>();
  async leer<T>(clave: string): Promise<T | undefined> {
    return this.m.get(clave) as T | undefined;
  }
  async guardar(clave: string, valor: unknown): Promise<void> {
    this.m.set(clave, valor);
  }
  async borrar(clave: string): Promise<void> {
    this.m.delete(clave);
  }
  async vaciar(): Promise<void> {
    this.m.clear();
  }
}

/** El telefono no pudo leer o guardar (sin espacio, casi siempre). No dice nada de lo que se iba a guardar. */
export class ErrorAlmacen extends Error {
  constructor(causa: unknown) {
    super('Este teléfono no pudo guardar o leer sus datos. Libera espacio y vuelve a intentar.', { cause: causa });
    this.name = 'ErrorAlmacen';
  }
}

/** El mismo almacen, con todo fallo convertido en `ErrorAlmacen`: asi no se confunde con otro error. */
export function vigilado(a: Almacen): Almacen {
  const vigilar = async <T>(f: () => Promise<T>): Promise<T> => {
    try {
      return await f();
    } catch (e) {
      throw e instanceof ErrorAlmacen ? e : new ErrorAlmacen(e);
    }
  };
  return {
    leer: <T>(clave: string) => vigilar(() => a.leer<T>(clave)),
    guardar: (clave, valor) => vigilar(() => a.guardar(clave, valor)),
    borrar: (clave) => vigilar(() => a.borrar(clave)),
    vaciar: () => vigilar(() => a.vaciar()),
  };
}

const BASE = 'santo-y-sena';
const TABLA = 'kv';

function pedido<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((ok, mal) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}

export class AlmacenIndexado implements Almacen {
  private db: Promise<IDBDatabase>;

  constructor() {
    this.db = new Promise((ok, mal) => {
      const r = indexedDB.open(BASE, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(TABLA);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => mal(r.error);
    });
  }

  /**
   * Termina cuando termina la transaccion, no el pedido: con `onsuccess` todavia puede abortar por falta de espacio, y
   * quien llama ya habria dado por guardado (y acusado al relevo) algo que no quedo. `strict`: termina cuando esta en el
   * disco, para que un corte de energia tampoco se lo lleve.
   */
  private async escribir(f: (tabla: IDBObjectStore) => IDBRequest): Promise<void> {
    const db = await this.db;
    await new Promise<void>((ok, mal) => {
      const tx = db.transaction(TABLA, 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => ok();
      tx.onerror = (e) => mal(tx.error ?? (e.target as IDBRequest).error);
      tx.onabort = () => mal(tx.error ?? new Error('La transaccion se corto'));
      f(tx.objectStore(TABLA));
    });
  }

  async leer<T>(clave: string): Promise<T | undefined> {
    return (await pedido((await this.db).transaction(TABLA, 'readonly').objectStore(TABLA).get(clave))) as T | undefined;
  }
  guardar(clave: string, valor: unknown): Promise<void> {
    return this.escribir((t) => t.put(valor, clave));
  }
  borrar(clave: string): Promise<void> {
    return this.escribir((t) => t.delete(clave));
  }
  vaciar(): Promise<void> {
    return this.escribir((t) => t.clear());
  }
}
