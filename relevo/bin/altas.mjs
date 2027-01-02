#!/usr/bin/node
// La orden del operador sobre quien entra al relevo: los codigos de alta y los agentes admitidos. Se
// corre con el mismo usuario del servicio, porque el relevo tiene que poder leer los archivos que quedan.
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ejecutarAltas, rechazoDueno } from '../dist/altas.js';

const dir = dirname(process.env.RELEVO_DATOS || '/var/lib/santo-relevo/buzones.json');

// escritos por root quedarian con modo 600 de root: el relevo no los leeria y la orden no haria nada
const dueno = statSync(dir, { throwIfNoEntry: false })?.uid;
if (dueno !== undefined && dueno !== process.getuid()) {
  console.error(rechazoDueno(dir, process.getuid(), fileURLToPath(import.meta.url)));
  process.exit(1);
}

process.exitCode = ejecutarAltas(process.argv.slice(2), { dir, ahora: () => Date.now(), decir: (s) => console.log(s), error: (s) => console.error(s) });
