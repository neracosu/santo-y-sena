import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
  resolve: {
    // en produccion el export "default" de nucleo apunta a dist/ (compilado);
    // las pruebas corren desde la fuente sin necesitar ese build
    alias: [
      {
        find: /^@santo-y-sena\/nucleo\/primitivas$/,
        replacement: fileURLToPath(new URL('../nucleo/src/primitivas.ts', import.meta.url)),
      },
    ],
  },
});
