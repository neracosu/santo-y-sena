import { describe, expect, it } from 'vitest';
import { Ritmo } from '../src/comun.js';

describe('Ritmo', () => {
  it('cuenta dentro de la ventana', () => {
    const r = new Ritmo(2, 1000);
    r.contar('a', 5000);
    expect(r.puede('a', 5000)).toBe(true);
    r.contar('a', 5000);
    expect(r.puede('a', 5999)).toBe(false);
    expect(r.puede('a', 6000)).toBe(true);
  });

  it('si atrasan el reloj, lo que quedo por delante no cuenta', () => {
    const r = new Ritmo(1, 1000);
    r.contar('a', 3_600_000);
    expect(r.puede('a', 5000)).toBe(true);
    r.contar('a', 5000);
    expect(r.puede('a', 5001)).toBe(false);
  });
});
