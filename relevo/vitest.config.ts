import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // cada escritura del almacen hace fsync: con disco ocupado algunas pruebas tardan mas de 5 s
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
  resolve: {
    // en produccion el export "default" de nucleo apunta a dist/ (compilado);
    // las pruebas corren desde la fuente sin necesitar ese build
    alias: [
      {
        find: /^@santo-y-sena\/nucleo\/primitivas$/,
        replacement: fileURLToPath(new URL('../nucleo/src/primitivas.ts', import.meta.url)),
      },
      {
        find: /^@santo-y-sena\/nucleo\/enlaces$/,
        replacement: fileURLToPath(new URL('../nucleo/src/enlaces.ts', import.meta.url)),
      },
      {
        find: /^@santo-y-sena\/nucleo\/equipos$/,
        replacement: fileURLToPath(new URL('../nucleo/src/equipos.ts', import.meta.url)),
      },
      {
        find: /^@santo-y-sena\/nucleo\/buzon$/,
        replacement: fileURLToPath(new URL('../nucleo/src/buzon.ts', import.meta.url)),
      },
    ],
  },
});
