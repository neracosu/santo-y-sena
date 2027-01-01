import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const nucleo = (f: string) => fileURLToPath(new URL(`../nucleo/src/${f}.ts`, import.meta.url));

export default defineConfig({
  // tls-global.ts: el certificado de equipo.test.ts, como raiz de confianza de los procesos de prueba.
  // Un archivo a la vez: cada uno lanza su Chromium y nunca debe haber dos pruebas con Chromium al mismo tiempo.
  test: { include: ['test/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 60_000, globalSetup: ['test/tls-global.ts'], fileParallelism: false },
  resolve: {
    // el agente y el relevo corren desde su fuente; nucleo tambien (sin su build)
    alias: [
      { find: /^@santo-y-sena\/nucleo\/primitivas$/, replacement: nucleo('primitivas') },
      { find: /^@santo-y-sena\/nucleo\/aprobacion-local$/, replacement: nucleo('aprobacion-local') },
      { find: /^@santo-y-sena\/nucleo\/puerta$/, replacement: nucleo('puerta') },
      { find: /^@santo-y-sena\/nucleo\/enlaces$/, replacement: nucleo('enlaces') },
      { find: /^@santo-y-sena\/nucleo\/equipos$/, replacement: nucleo('equipos') },
      // la politica por credencial (agente y app): sin esto se buscaria nucleo/dist, que solo existe tras construir
      { find: /^@santo-y-sena\/nucleo\/politica$/, replacement: nucleo('politica') },
      { find: /^@santo-y-sena\/nucleo\/buzon$/, replacement: nucleo('buzon') },
      // solo para respaldo.test.ts: el servidor de equipos (de fuera de este repositorio) importa el relevo asi
      { find: /^@santo-y-sena\/relevo\/src\/([a-z-]+)\.js$/, replacement: fileURLToPath(new URL('../relevo/src/', import.meta.url)) + '$1.ts' },
    ],
  },
});
