import { defineConfig } from 'vitest/config';

export default defineConfig({
  // los archivos con Chromium no corren a la vez: tope de 2 navegadores vivos en todo momento
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000, fileParallelism: false },
});
