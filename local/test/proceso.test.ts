import { describe, it, expect } from 'vitest';
import { correrProceso } from '../src/usos/proceso.js';
import type { FlujoUso } from '../src/agente.js';

describe('correrProceso', () => {
  it('deja de esperar la entrada cuando el hijo termina', async () => {
    let devuelto = false;
    // entrada que nunca entrega nada ni se cierra
    const entrada: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
        return: async () => {
          devuelto = true;
          return { done: true, value: undefined };
        },
      }),
    };
    const f: FlujoUso = { entrada, salida: () => {}, error: () => {}, senal: new AbortController().signal };
    const code = await correrProceso(process.execPath, ['-e', 'process.exit(3)'], f, { env: {}, nombre: 'prueba' });
    expect(code).toBe(3);
    await new Promise((r) => setTimeout(r, 20));
    expect(devuelto).toBe(true);
  });
});
