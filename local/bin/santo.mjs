#!/usr/bin/env node
// Lanzador de santo: carga la CLI compilada (npm run construir la deja en dist/).
import { principal, ioDeProceso } from '../dist/cli.js';

// si quien lee la salida se va (santo ... | head), se termina sin ruido; el agente aborta el uso
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e) => {
    if (e && e.code === 'EPIPE') process.exit(141);
    throw e;
  });
}

const codigo = await principal(process.argv.slice(2), ioDeProceso());
process.exit(codigo);
