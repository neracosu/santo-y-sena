// El ejecutable de la puerta, para correrlo como proceso hijo en las pruebas: llama a la misma `principal` que
// bin/puerta.mjs (que carga el build de dist/, que las pruebas no necesitan). Solo la prueba conoce el calce.
import { principal } from '../../src/arranque.js';

const dirCalce = process.env.CALCE_DE_PRUEBA;
const lento = Number(process.env.ARRANQUE_LENTO_MS ?? 0);
delete process.env.CALCE_DE_PRUEBA;
delete process.env.ARRANQUE_LENTO_MS;
const antes = lento > 0 ? async () => { process.stdout.write('arrancando\n'); await new Promise((r) => setTimeout(r, lento)); } : undefined;
await principal(process.env, { ...(dirCalce ? { dirCalce } : {}), ...(antes ? { antes } : {}) });
