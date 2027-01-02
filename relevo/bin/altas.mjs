#!/usr/bin/node
// La orden del operador sobre los codigos de alta: crear, listar y anular. Se corre con el mismo usuario del
// servicio, porque el relevo tiene que poder leer el altas.json que queda.
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ejecutarAltas, rechazoDueno } from '../dist/altas.js';

const dir = dirname(process.env.RELEVO_DATOS || '/var/lib/santo-relevo/buzones.json');

// escrito por root quedaria con modo 600 de root: el relevo no lo leeria y ningun codigo serviria
const dueno = statSync(dir, { throwIfNoEntry: false })?.uid;
if (dueno !== undefined && dueno !== process.getuid()) {
  console.error(rechazoDueno(dir, process.getuid(), fileURLToPath(import.meta.url)));
  process.exit(1);
}

process.exitCode = ejecutarAltas(process.argv.slice(2), { dir, ahora: () => Date.now(), decir: (s) => console.log(s), error: (s) => console.error(s) });
