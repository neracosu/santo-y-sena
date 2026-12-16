#!/usr/bin/env node
// Falso cliente mysql: imprime en JSON argv, lo leido de fd 3 y el stdin completo.
import { readFileSync } from 'node:fs';
let fd3 = '';
try { fd3 = readFileSync('/dev/fd/3', 'utf8'); } catch (e) { fd3 = 'ERROR:' + e.code; }
const trozos = [];
process.stdin.on('data', (d) => trozos.push(d));
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), fd3, stdin: Buffer.concat(trozos).toString('utf8') }));
  process.exit(process.env.FALSO_SALIDA ? Number(process.env.FALSO_SALIDA) : 0);
});
