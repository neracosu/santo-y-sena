#!/usr/bin/env node
// Falso cliente ssh: segun el ultimo argumento (el comando remoto) informa argv, entorno y
// archivos del directorio temporal, habla con el agente, o se queda esperando.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { connect } from 'node:net';

const argv = process.argv.slice(2);
const opt = (n) => {
  const i = argv.findIndex((a, k) => a === '-o' && argv[k + 1]?.startsWith(n + '='));
  return i < 0 ? undefined : argv[i + 1].slice(n.length + 1);
};
const sock = opt('IdentityAgent');
const dir = dirname(sock);
const cmd = argv[argv.length - 1];

function cadena(b) {
  const l = Buffer.alloc(4);
  l.writeUInt32BE(b.length);
  return Buffer.concat([l, b]);
}
function paquete(tipo, cuerpo = Buffer.alloc(0)) {
  return cadena(Buffer.concat([Buffer.from([tipo]), cuerpo]));
}

if (cmd === 'informe') {
  const archivos = {};
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = statSync(p);
    archivos[n] = st.isFile() ? readFileSync(p, 'utf8') : `<${st.isSocket() ? 'socket' : 'otro'}>`;
  }
  const modo = (statSync(dir).mode & 0o777).toString(8);
  process.stdout.write(JSON.stringify({ argv, env: process.env, dir, modo, archivos }));
  process.exit(0);
} else if (cmd === 'agente') {
  // pide identidades y luego intenta agregar, quitar, quitar todas y bloquear
  const pedidos = [
    paquete(11),
    paquete(17, Buffer.concat([cadena(Buffer.from('ssh-ed25519')), cadena(Buffer.alloc(32)), cadena(Buffer.alloc(64)), cadena(Buffer.from('x'))])),
    paquete(18, cadena(Buffer.alloc(51))),
    paquete(19),
    paquete(22, cadena(Buffer.from('frase'))),
    paquete(27, cadena(Buffer.from('session-bind@openssh.com'))),
  ];
  const c = connect(sock);
  let buf = Buffer.alloc(0);
  const tipos = [];
  c.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
      const n = buf.readUInt32BE(0);
      tipos.push(buf[4]);
      buf = buf.subarray(4 + n);
    }
    if (tipos.length === pedidos.length) {
      process.stdout.write(JSON.stringify({ tipos }));
      c.end();
      process.exit(0);
    }
  });
  c.on('error', (e) => {
    process.stdout.write(JSON.stringify({ error: e.code }));
    process.exit(3);
  });
  for (const p of pedidos) c.write(p);
} else if (cmd === 'dormir') {
  process.stdout.write(JSON.stringify({ dir }));
  setInterval(() => {}, 1000);
} else {
  process.exit(9);
}
