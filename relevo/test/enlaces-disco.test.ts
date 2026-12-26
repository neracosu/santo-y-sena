// Fallos al escribir el archivo de enlaces. Va aparte porque simula una escritura corta en node:fs.
import { existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { firmaNueva } from '@santo-y-sena/nucleo/primitivas';
import { codificarRegistro, crearInvitacion } from '@santo-y-sena/nucleo/enlaces';
import { Enlaces } from '../src/enlaces.js';

const fallo = vi.hoisted(() => ({ corta: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    // con el disco casi lleno write(2) escribe lo que cabe y devuelve cuanto fue, sin error
    writeSync: (fd: number, datos: string) => {
      const b = Buffer.from(datos);
      return fs.writeSync(fd, b, 0, fallo.corta ? Math.floor(b.length / 2) : b.length);
    },
  };
});
afterEach(() => { fallo.corta = false; });

const T0 = 1_800_000_000_000;
function preparar() {
  const dir = mkdtempSync(join(tmpdir(), 'ed-'));
  const ruta = join(dir, 'e.json');
  const e = firmaNueva();
  const registro = () => codificarRegistro(crearInvitacion('x', e, T0).registro);
  const al = new Enlaces(ruta, () => T0);
  const r = registro();
  al.registrar(r);
  return { dir, ruta, al, r, registro };
}

describe('enlaces: el disco falla al guardar el JSON', () => {
  it('una escritura corta nunca reemplaza el archivo bueno por uno cortado', () => {
    const s = preparar();
    const otra = s.registro();
    fallo.corta = true;
    let entro = true;
    try {
      s.al.registrar(otra);
    } catch {
      entro = false;
    }
    fallo.corta = false;
    const s2 = new Enlaces(s.ruta, () => T0);
    expect(s2.item(s.r.id)).toBeDefined();
    expect(s2.item(otra.id) !== undefined).toBe(entro);
    expect(readdirSync(s.dir)).toEqual(['e.json']);
  });

  it.skipIf(!existsSync('/dev/full'))('sin espacio: la operacion falla, no queda nada a medias y el archivo bueno sigue', () => {
    const s = preparar();
    const antes = readFileSync(s.ruta, 'utf8');
    const v = s.al.version(s.r.ik_e);
    const otra = s.registro();
    symlinkSync('/dev/full', join(s.dir, '.e.json.tmp'));
    expect(() => s.al.registrar(otra)).toThrow(/ENOSPC/);
    expect(s.al.item(otra.id)).toBeUndefined();
    expect(s.al.version(s.r.ik_e)).toBe(v);
    expect(readFileSync(s.ruta, 'utf8')).toBe(antes);
    expect(readdirSync(s.dir)).toEqual(['e.json']);
    s.al.registrar(otra);
    expect(new Enlaces(s.ruta, () => T0).item(otra.id)).toBeDefined();
  });
});
