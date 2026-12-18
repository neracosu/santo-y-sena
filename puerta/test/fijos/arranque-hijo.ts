// El ejecutable de la puerta, para correrlo como proceso hijo en las pruebas: llama a la misma `principal` que
// bin/puerta.mjs (que carga el build de dist/, que las pruebas no necesitan). Solo la prueba conoce el calce.
import { principal } from '../../src/arranque.js';

const dirCalce = process.env.CALCE_DE_PRUEBA;
delete process.env.CALCE_DE_PRUEBA;
await principal(process.env, dirCalce ? { dirCalce } : {});
