import { describe, it, expect } from 'vitest';
import { hora, horaFinal } from '../src/cli/comun.js';

describe('hora', () => {
  it('al cerrar la frase no repite el punto de «p. m.»', () => {
    const t = '2026-12-17T20:05:00Z';
    expect(horaFinal(t).endsWith('..')).toBe(false);
    expect(horaFinal(t).endsWith('.')).toBe(true);
    expect(horaFinal(t)).toBe(hora(t).endsWith('.') ? hora(t) : hora(t) + '.');
  });
  it('si la hora ya termina en punto no agrega otro', () => {
    for (const h of ['2026-12-17T03:05:00Z', '2026-12-17T20:05:00Z']) expect(horaFinal(h)).not.toMatch(/\.\.$/);
  });
});
