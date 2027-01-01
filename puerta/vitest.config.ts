import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const nucleo = (f: string) => fileURLToPath(new URL(`../nucleo/src/${f}.ts`, import.meta.url));

export default defineConfig({
  // los archivos con Chromium no corren a la vez: tope de 2 navegadores vivos en todo momento
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000, fileParallelism: false },
  resolve: {
    // en produccion el export "default" de nucleo apunta a dist/ (compilado);
    // las pruebas corren desde la fuente sin necesitar ese build
    alias: [
      { find: /^@santo-y-sena\/nucleo\/primitivas$/, replacement: nucleo('primitivas') },
      { find: /^@santo-y-sena\/nucleo\/aprobacion-local$/, replacement: nucleo('aprobacion-local') },
      { find: /^@santo-y-sena\/nucleo\/puerta$/, replacement: nucleo('puerta') },
      { find: /^@santo-y-sena\/nucleo\/enlaces$/, replacement: nucleo('enlaces') },
      { find: /^@santo-y-sena\/nucleo\/equipos$/, replacement: nucleo('equipos') },
      { find: /^@santo-y-sena\/nucleo\/buzon$/, replacement: nucleo('buzon') },
    ],
  },
});
