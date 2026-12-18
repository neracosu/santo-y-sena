import { describe, expect, it } from 'vitest';
import { Ajustes } from '../src/ajustes.js';

describe('Ajustes', () => {
  const nuevo = (): { a: Ajustes; reloj: { t: number } } => {
    const reloj = { t: 1_000_000 };
    return { a: new Ajustes(() => reloj.t), reloj };
  };

  it('dos fallos de descompresion seguidos dejan el sistema sin comprimir durante 1 h', () => {
    const { a, reloj } = nuevo();
    expect(a.sinComprimir('x')).toBe(false);
    a.anotarFallo('x', 'descompresion');
    expect(a.sinComprimir('x')).toBe(false);
    a.anotarFallo('x', 'descompresion');
    expect(a.sinComprimir('x')).toBe(true);
    expect(a.sinComprimir('otro')).toBe(false);
    reloj.t += 3_600_000 - 1;
    expect(a.sinComprimir('x')).toBe(true);
    reloj.t += 2;
    expect(a.sinComprimir('x')).toBe(false);
    expect(a.resumen('x')).toEqual([]);
  });

  it('una respuesta buena corta la racha: dos fallos no seguidos no ajustan', () => {
    const { a } = nuevo();
    a.anotarFallo('x', 'descompresion');
    a.anotarBien('x', 'descompresion');
    a.anotarFallo('x', 'descompresion');
    expect(a.sinComprimir('x')).toBe(false);
  });

  it('el resumen dice que se ajusto y hasta cuando, sin datos del sistema; olvidar lo limpia', () => {
    const { a } = nuevo();
    a.anotarFallo('x', 'descompresion');
    a.anotarFallo('x', 'descompresion');
    a.anotarFallo('x', 'csp');
    a.anotarFallo('x', 'csp');
    const r = a.resumen('x');
    expect(r).toHaveLength(2);
    expect(r[0]).toMatch(/Sin compresión hasta \d{4}-/);
    expect(a.sinComprimir('x')).toBe(true); // csp no cambia la compresion
    a.olvidar('x');
    expect(a.resumen('x')).toEqual([]);
    expect(a.sinComprimir('x')).toBe(false);
  });

  it('la memoria tiene tope: con 256 sistemas ajustados no se anotan mas, y los inactivos se podan', () => {
    const { a } = nuevo();
    for (let i = 0; i < 256; i++) {
      a.anotarFallo(`s${i}`, 'descompresion');
      a.anotarFallo(`s${i}`, 'descompresion');
    }
    a.anotarFallo('nuevo', 'descompresion');
    a.anotarFallo('nuevo', 'descompresion');
    expect(a.sinComprimir('nuevo')).toBe(false);
    expect(a.sinComprimir('s0')).toBe(true);
  });
});
