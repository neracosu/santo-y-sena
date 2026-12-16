#!/usr/bin/env node
// Falso cliente mysql: imprime en JSON argv, lo leido de fd 3 y el stdin completo.
import { readFileSync } from 'node:fs';
let fd3 = '';
try { fd3 = readFileSync('/dev/fd/3', 'utf8'); } catch (e) { fd3 = 'ERROR:' + e.code; }
const trozos = [];
process.stdin.on('data', (d) => trozos.push(d));
process.stdin.on('end', () => {
  const m = process.argv.slice(2).find((a) => a.startsWith('salir:'));
  // salir solo cuando la escritura termino: en una tuberia process.exit corta la salida grande
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), fd3, env: process.env, stdin: Buffer.concat(trozos).toString('utf8') }), () =>
    process.exit(m ? Number(m.slice(6)) : 0));
});
