import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fuenteDeArchivo } from '../src/claves.js';

describe('fuenteDeArchivo', () => {
  let dir = '';
  let ruta = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'puerta-claves-'));
    ruta = join(dir, 'claves.json');
    await writeFile(ruta, JSON.stringify({ panel: { usuario: 'admin', clave: 'secreta', totp: 'JBSWY3DPEHPK3PXP' } }));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('con modo 644 se niega a leer', async () => {
    await chmod(ruta, 0o644);
    await expect(fuenteDeArchivo(ruta).obtener('panel')).rejects.toThrow(
      'El archivo de claves de prueba debe tener permisos 600',
    );
  });

  it('con modo 600 devuelve la clave', async () => {
    await chmod(ruta, 0o600);
    expect(await fuenteDeArchivo(ruta).obtener('panel')).toEqual({
      usuario: 'admin',
      clave: 'secreta',
      totp: 'JBSWY3DPEHPK3PXP',
    });
  });

  it('un alias inexistente da error claro', async () => {
    await chmod(ruta, 0o600);
    await expect(fuenteDeArchivo(ruta).obtener('x')).rejects.toThrow('No hay clave de prueba para «x»');
  });

  it('un alias heredado del prototipo no existe', async () => {
    await chmod(ruta, 0o600);
    await expect(fuenteDeArchivo(ruta).obtener('toString')).rejects.toThrow('No hay clave de prueba para «toString»');
  });

  it('un archivo mal formado da un error fijo que no filtra su contenido', async () => {
    await writeFile(ruta, '{"panel": {"usuario": "admin", "clave": "SECRETISIMA" ');
    await chmod(ruta, 0o600);
    const error = await fuenteDeArchivo(ruta).obtener('panel').catch((e: Error) => e);
    expect((error as Error).message).toBe('El archivo de claves de prueba no es JSON válido');
    expect((error as Error).message).not.toContain('SECRETISIMA');
  });
});
