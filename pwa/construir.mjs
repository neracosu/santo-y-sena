// Construye la PWA en dist/: app.js y sw.js (esbuild, un archivo cada uno) mas lo estatico.
// Escribe HASH con el SHA-256 de dist/app.js y dist/sw.js (se publica en el repo para comparar con lo servido).
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const dist = join(aqui, 'dist');
const nucleo = (f) => join(aqui, '..', 'nucleo', 'src', `${f}.ts`);

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const comun = {
  bundle: true,
  format: 'esm',
  target: ['es2022', 'chrome116', 'safari17'],
  platform: 'browser',
  minify: true,
  legalComments: 'none',
  charset: 'utf8',
  // misma salida en cada construccion: el HASH tiene que poder reproducirse
  sourcemap: false,
  logLevel: 'warning',
  alias: {
    '@santo-y-sena/nucleo/primitivas': nucleo('primitivas'),
    '@santo-y-sena/nucleo/aprobacion-local': nucleo('aprobacion-local'),
    '@santo-y-sena/nucleo/puerta': nucleo('puerta'),
    '@santo-y-sena/nucleo/enlaces': nucleo('enlaces'),
  },
};

await build({ ...comun, entryPoints: [join(aqui, 'src', 'app.ts')], outfile: join(dist, 'app.js') });
await build({ ...comun, entryPoints: [join(aqui, 'src', 'sw.ts')], outfile: join(dist, 'sw.js'), format: 'iife' });

cpSync(join(aqui, 'estatico'), dist, { recursive: true });

const sha = (f) => createHash('sha256').update(readFileSync(join(dist, f))).digest('hex');
const hash = `${sha('app.js')}  app.js\n${sha('sw.js')}  sw.js\n`;
writeFileSync(join(aqui, 'HASH'), hash);
process.stdout.write(hash);
