import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const nucleo = (f: string) => fileURLToPath(new URL(`../nucleo/src/${f}.ts`, import.meta.url));

export default defineConfig({
  // contra el relevo real (fsync en cada escritura): con disco ocupado algunas pruebas pasan de 5 s
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
  resolve: {
    // las pruebas (y el bundle de esbuild) usan la fuente de nucleo, sin su build
    alias: [
      { find: /^@santo-y-sena\/nucleo\/primitivas$/, replacement: nucleo('primitivas') },
      { find: /^@santo-y-sena\/nucleo\/aprobacion-local$/, replacement: nucleo('aprobacion-local') },
      { find: /^@santo-y-sena\/nucleo\/puerta$/, replacement: nucleo('puerta') },
      { find: /^@santo-y-sena\/nucleo\/enlaces$/, replacement: nucleo('enlaces') },
      { find: /^@santo-y-sena\/nucleo\/equipos$/, replacement: nucleo('equipos') },
      { find: /^@santo-y-sena\/nucleo\/politica$/, replacement: nucleo('politica') },
      { find: /^@santo-y-sena\/nucleo\/buzon$/, replacement: nucleo('buzon') },
    ],
  },
});
