// El almacen del telefono: cuando algo cuenta como guardado, y como se ven sus fallos.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlmacenIndexado, AlmacenMemoria, ErrorAlmacen, vigilado, type Almacen } from '../src/almacen.js';

type Fin = 'completa' | 'aborta' | 'aborta-sin-causa' | 'falla-el-pedido';

/**
 * Un IndexedDB de mentira con una tabla. Como el de verdad, el pedido avisa `onsuccess` antes de que la transaccion
 * termine, y esta puede abortar despues: entonces no queda nada escrito. `terminar` es lo que espera entre una cosa y otra.
 */
function indexadoFalso(o: { fin: Fin; terminar?: Promise<void> }) {
  const datos = new Map<string, unknown>();
  const registro: string[] = [];
  const modos: unknown[][] = [];
  const transaction = (_tabla: string, ...modo: unknown[]) => {
    modos.push(modo);
    const tx = { error: null as unknown, oncomplete: null, onabort: null, onerror: null } as Record<string, unknown>;
    const pedir = (cambio: () => unknown) => {
      const r = { result: undefined as unknown, error: null as unknown } as Record<string, unknown>;
      const llamar = (x: Record<string, unknown>, que: string, arg?: unknown) => {
        registro.push(que);
        (x[que] as ((e: unknown) => void) | null | undefined)?.(arg);
      };
      void (async () => {
        await Promise.resolve();
        if (o.fin === 'falla-el-pedido') {
          r.error = new Error('pedido rechazado');
          llamar(r, 'onerror', { target: r });
          llamar(tx, 'onerror', { target: r });
          tx.error = r.error;
          return llamar(tx, 'onabort', { target: tx });
        }
        const previo = new Map(datos);
        r.result = cambio();
        llamar(r, 'onsuccess', { target: r });
        await o.terminar;
        await new Promise((ok) => setTimeout(ok, 5));
        if (o.fin === 'completa') return llamar(tx, 'oncomplete');
        datos.clear();
        for (const [k, v] of previo) datos.set(k, v);
        if (o.fin === 'aborta') tx.error = new DOMException('sin espacio', 'QuotaExceededError');
        llamar(tx, 'onabort', { target: tx });
      })();
      return r;
    };
    tx.objectStore = () => ({
      get: (k: string) => pedir(() => datos.get(k)),
      put: (v: unknown, k: string) => pedir(() => void datos.set(k, v)),
      delete: (k: string) => pedir(() => void datos.delete(k)),
      clear: () => pedir(() => datos.clear()),
    });
    return tx;
  };
  const indexedDB = {
    open: () => {
      const r = { result: { transaction } } as Record<string, unknown>;
      queueMicrotask(() => (r.onsuccess as () => void)());
      return r;
    },
  };
  return { indexedDB, datos, registro, modos };
}

afterEach(() => vi.unstubAllGlobals());

const OPERACIONES: Array<[string, (a: Almacen) => Promise<void>]> = [
  ['guardar', (a) => a.guardar('a', 2)],
  ['borrar', (a) => a.borrar('a')],
  ['vaciar', (a) => a.vaciar()],
];

describe('AlmacenIndexado', () => {
  it.each(OPERACIONES)('%s termina cuando termina la transaccion, no el pedido', async (_n, hacer) => {
    let terminar: () => void = () => undefined;
    const f = indexadoFalso({ fin: 'completa', terminar: new Promise((ok) => (terminar = ok)) });
    vi.stubGlobal('indexedDB', f.indexedDB);
    let listo = false;
    const p = hacer(new AlmacenIndexado()).then(() => (listo = true));
    await vi.waitFor(() => expect(f.registro).toContain('onsuccess'));
    await new Promise((ok) => setTimeout(ok, 10));
    expect(listo).toBe(false);
    terminar();
    await p;
    expect(f.registro).toEqual(['onsuccess', 'oncomplete']);
    // y eso, cuando ya esta en el disco: un corte de energia no se lleva algo que el relevo ya borro
    expect(f.modos).toEqual([['readwrite', { durability: 'strict' }]]);
  });

  it.each(OPERACIONES)('%s falla si la transaccion aborta despues de onsuccess', async (_n, hacer) => {
    const f = indexadoFalso({ fin: 'aborta' });
    f.datos.set('a', 1);
    vi.stubGlobal('indexedDB', f.indexedDB);
    await expect(hacer(new AlmacenIndexado())).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(f.registro).toEqual(['onsuccess', 'onabort']);
    expect([...f.datos]).toEqual([['a', 1]]);
  });

  it('falla siempre con un error, aunque el navegador no diga la causa', async () => {
    vi.stubGlobal('indexedDB', indexadoFalso({ fin: 'aborta-sin-causa' }).indexedDB);
    await expect(new AlmacenIndexado().guardar('a', 2)).rejects.toBeInstanceOf(Error);
  });

  it('falla con la causa del pedido', async () => {
    vi.stubGlobal('indexedDB', indexadoFalso({ fin: 'falla-el-pedido' }).indexedDB);
    await expect(new AlmacenIndexado().guardar('a', 2)).rejects.toThrow('pedido rechazado');
    await expect(new AlmacenIndexado().leer('a')).rejects.toThrow('pedido rechazado');
  });

  it('lee lo guardado', async () => {
    vi.stubGlobal('indexedDB', indexadoFalso({ fin: 'completa' }).indexedDB);
    const a = new AlmacenIndexado();
    await a.guardar('a', 2);
    expect(await a.leer('a')).toBe(2);
    await a.borrar('a');
    expect(await a.leer('a')).toBeUndefined();
  });
});

describe('vigilado', () => {
  it('todo fallo sale como ErrorAlmacen, con su causa', async () => {
    const causa = new Error('roto');
    const mal = async () => {
      throw causa;
    };
    const a = vigilado({ leer: mal, guardar: mal, borrar: mal, vaciar: mal });
    for (const p of [a.leer('a'), a.guardar('a', 1), a.borrar('a'), a.vaciar()]) {
      const e = await p.catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ErrorAlmacen);
      expect(e).toMatchObject({ name: 'ErrorAlmacen', cause: causa });
    }
  });

  it('sin fallos no cambia nada', async () => {
    const m = new AlmacenMemoria();
    const a = vigilado(m);
    await a.guardar('a', 1);
    await a.guardar('b', 2);
    expect(await a.leer('a')).toBe(1);
    await a.borrar('a');
    expect(await m.leer('a')).toBeUndefined();
    await a.vaciar();
    expect(await m.leer('b')).toBeUndefined();
  });
});
