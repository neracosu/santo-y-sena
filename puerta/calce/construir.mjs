// Construye el calce en dist-calce/calce.js (IIFE minificado, un solo archivo) y escribe dist-calce/HASH.
// HASH es el SHA-256 en hex del archivo: el servidor lo usa para nombrar /__puerta/calce.<hash>.js
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const dist = join(aqui, '..', 'dist-calce');

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [join(aqui, 'calce.ts')],
  outfile: join(dist, 'calce.js'),
  bundle: true,
  format: 'iife',
  target: ['es2022', 'chrome116', 'safari17', 'firefox115'],
  platform: 'browser',
  minify: true,
  legalComments: 'none',
  charset: 'utf8',
  sourcemap: false,
  logLevel: 'warning',
});

const hash = createHash('sha256').update(readFileSync(join(dist, 'calce.js'))).digest('hex');
writeFileSync(join(dist, 'HASH'), hash + '\n');
process.stdout.write(hash + '\n');
