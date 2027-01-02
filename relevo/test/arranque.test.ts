// El lanzador (bin/relevo.mjs) ante un archivo de buzones que no se puede usar. Corre sobre la fuente, sin dist.
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../dist/servidor.js', () => import('../src/servidor.js'));
vi.mock('../dist/push.js', () => import('../src/push.js'));
vi.mock('../dist/cargar-extensiones.js', () => import('../src/cargar-extensiones.js'));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('dice en una linea que paso y sale con error, sin traza', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ar-'));
  const datos = join(dir, 'buzones.json');
  mkdirSync(datos); // no se puede leer como archivo
  for (const [k, v] of Object.entries({ RELEVO_DATOS: datos, RELEVO_ENLACES: join(dir, 'e.json'), RELEVO_ARCHIVOS: join(dir, 'archivos'), RELEVO_PWA: dir, PORT: '1' })) vi.stubEnv(k, v);
  for (const k of ['RELEVO_TOPES_ARCHIVOS', 'RELEVO_VAPID', 'RELEVO_PUERTA', 'RELEVO_PROXY', 'RELEVO_EXTENSIONES']) vi.stubEnv(k, '');
  const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const salir = vi.spyOn(process, 'exit').mockImplementation(() => {
    throw new Error('salio');
  });
  // @ts-expect-error el lanzador es JavaScript sin tipos
  await expect(import('../bin/relevo.mjs')).rejects.toThrow('salio');
  expect(salir).toHaveBeenCalledWith(1);
  expect(errores.mock.calls.length).toBe(1);
  const linea = String(errores.mock.calls[0]![0]);
  expect(linea).toContain(`relevo: No se pudo leer el archivo de buzones (${datos})`);
  expect(linea).toContain('quedó intacto');
  expect(linea).not.toContain('\n');
});
