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

  private async tabla(modo: IDBTransactionMode): Promise<IDBObjectStore> {
    return (await this.db).transaction(TABLA, modo).objectStore(TABLA);
  }

  async leer<T>(clave: string): Promise<T | undefined> {
    return (await pedido((await this.tabla('readonly')).get(clave))) as T | undefined;
  }
  async guardar(clave: string, valor: unknown): Promise<void> {
    await pedido((await this.tabla('readwrite')).put(valor, clave));
  }
  async borrar(clave: string): Promise<void> {
    await pedido((await this.tabla('readwrite')).delete(clave));
  }
  async vaciar(): Promise<void> {
    await pedido((await this.tabla('readwrite')).clear());
  }
}
