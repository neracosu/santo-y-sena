#!/usr/bin/node
// Lanzador de santo: carga la CLI compilada (npm run construir la deja en dist/).
// Instalado se corre por /usr/local/bin/santo (env -i y /usr/bin/node fijos, ver instalar.sh).
import { principal, ioDeProceso, fijarEntrada } from '../dist/cli.js';

// desde /opt/santo las rutas no se toman del entorno (SANTO_SOCKET, SANTO_ESTADO)
fijarEntrada(import.meta.url);

// si quien lee la salida se va (santo ... | head), se termina sin ruido; el agente aborta el uso
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e) => {
    if (e && e.code === 'EPIPE') process.exit(141);
    throw e;
  });
}

const codigo = await principal(process.argv.slice(2), ioDeProceso());
process.exit(codigo);
