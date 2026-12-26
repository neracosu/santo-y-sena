import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ErrorDisco, Trozos } from '../src/trozos.js';

const A = 'A'.repeat(22);
const B = 'B'.repeat(22);
const modo = (ruta: string): number => statSync(ruta).mode & 0o777;

function nuevo(): { dir: string; t: Trozos } {
  const dir = join(mkdtempSync(join(tmpdir(), 'tr-')), 'archivos');
  return { dir, t: new Trozos(dir) };
}

describe('trozos en disco', () => {
  it('escribe y lee, con modo 700 en las carpetas y 600 en los trozos', () => {
    const { dir, t } = nuevo();
    expect(modo(dir)).toBe(0o700);
    expect(t.leer(A, 0)).toBeNull();
    t.escribir(A, 0, Buffer.from([1, 2, 3]));
    expect(t.leer(A, 0)).toEqual(Buffer.from([1, 2, 3]));
    expect(t.leer(A, 1)).toBeNull();
    expect(t.leer(B, 0)).toBeNull();
    expect(modo(join(dir, A))).toBe(0o700);
    expect(modo(join(dir, A, '0'))).toBe(0o600);
    expect(readdirSync(join(dir, A))).toEqual(['0']);
    // otra instancia sobre la misma carpeta ve lo mismo
    expect(new Trozos(dir).leer(A, 0)).toEqual(Buffer.from([1, 2, 3]));
  });

  it('presentes sale en orden numerico y solo cuenta trozos', () => {
    const { dir, t } = nuevo();
    expect(t.presentes(A)).toEqual([]);
    for (const n of [10, 2, 0, 1]) t.escribir(A, n, Buffer.from([n]));
    writeFileSync(join(dir, A, '.3.tmp'), 'x');
    writeFileSync(join(dir, A, '04'), 'x');
    expect(t.presentes(A)).toEqual([0, 1, 2, 10]);
  });

  it('reescribir el mismo n lo reemplaza', () => {
    const { t } = nuevo();
    t.escribir(A, 0, Buffer.from('uno, mas largo'));
    t.escribir(A, 0, Buffer.from('dos'));
    expect(t.leer(A, 0)!.toString()).toBe('dos');
    expect(t.presentes(A)).toEqual([0]);
  });

  it('tamano y quitar, de un solo trozo', () => {
    const { t } = nuevo();
    t.escribir(A, 0, Buffer.from('cinco'));
    t.escribir(A, 1, Buffer.from('x'));
    expect(t.tamano(A, 0)).toBe(5);
    expect(t.tamano(A, 2)).toBeNull();
    t.quitar(A, 0);
    t.quitar(A, 0);
    expect(t.presentes(A)).toEqual([1]);
    expect(() => t.tamano(A, -1)).toThrow();
    expect(() => t.quitar('../x', 0)).toThrow();
  });

  it('borrar quita la carpeta y repetirlo no lanza', () => {
    const { dir, t } = nuevo();
    t.escribir(A, 0, Buffer.from('x'));
    t.escribir(B, 0, Buffer.from('y'));
    t.borrar(A);
    t.borrar(A);
    expect(readdirSync(dir)).toEqual([B]);
  });

  it('barrer quita las carpetas huerfanas y los temporales, y nada mas', () => {
    const { dir, t } = nuevo();
    t.escribir(A, 0, Buffer.from('x'));
    t.escribir(B, 0, Buffer.from('y'));
    writeFileSync(join(dir, A, '.1.tmp'), 'a medias');
    writeFileSync(join(dir, '.suelto.tmp'), 'a medias');
    mkdirSync(join(dir, 'otra-cosa')); // no la hizo Trozos: no se toca
    expect(t.barrer(new Set([A]))).toBe(3);
    expect(readdirSync(dir).sort()).toEqual([A, 'otra-cosa'].sort());
    expect(readdirSync(join(dir, A))).toEqual(['0']);
    expect(t.barrer(new Set([A]))).toBe(0);
  });

  it('un id o un n que no valen lanzan sin tocar el disco', () => {
    const { dir, t } = nuevo();
    for (const id of ['', 'corto', '../'.repeat(7) + 'x', `${A}A`, `${A}\n`, `${A.slice(1)}/`]) {
      expect(() => t.escribir(id, 0, Buffer.from('x')), id).toThrow();
      expect(() => t.leer(id, 0), id).toThrow();
      expect(() => t.presentes(id), id).toThrow();
      expect(() => t.borrar(id), id).toThrow();
    }
    for (const n of [-1, 1.5, NaN, Infinity]) {
      expect(() => t.escribir(A, n, Buffer.from('x')), String(n)).toThrow();
      expect(() => t.leer(A, n), String(n)).toThrow();
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  // /dev/full responde ENOSPC a toda escritura: un disco lleno de verdad, sin simular fs
  it.skipIf(!existsSync('/dev/full'))('disco lleno: ErrorDisco, sin temporal y con el trozo de antes intacto', () => {
    const { dir, t } = nuevo();
    t.escribir(A, 0, Buffer.from('antes'));
    for (const n of [0, 1]) {
      symlinkSync('/dev/full', join(dir, A, `.${n}.tmp`));
      expect(() => t.escribir(A, n, Buffer.from('nuevo'))).toThrow(ErrorDisco);
    }
    expect(readdirSync(join(dir, A))).toEqual(['0']);
    expect(t.leer(A, 0)!.toString()).toBe('antes');
  });

  it('otro fallo del disco no se disfraza de ErrorDisco', () => {
    const { dir, t } = nuevo();
    writeFileSync(join(dir, A), 'un archivo donde iba la carpeta');
    let e: unknown;
    try {
      t.escribir(A, 0, Buffer.from('x'));
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(ErrorDisco);
  });
});
