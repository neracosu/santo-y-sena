#!/usr/bin/node
// La orden del operador sobre los archivos adjuntos: denuncias, vetos y borrar un enlace. Se corre con el mismo
// usuario del servicio, porque el relevo tiene que poder leer el vetos.json que queda.
import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { ejecutar } from '../dist/operador.js';

const dir = dirname(process.env.RELEVO_ENLACES || '/var/lib/santo-relevo/enlaces.json');

// escrito por root quedaria con modo 600 de root: el relevo no lo leeria y no habria ningun veto
const dueno = statSync(dir, { throwIfNoEntry: false })?.uid;
if (dueno !== undefined && dueno !== process.getuid()) {
  console.error(`Córrelo con el usuario del servicio, que es el dueño de ${dir}.`);
  process.exit(1);
}

process.exitCode = ejecutar(process.argv.slice(2), { dir, ahora: () => Date.now(), decir: (s) => console.log(s), error: (s) => console.error(s) });
