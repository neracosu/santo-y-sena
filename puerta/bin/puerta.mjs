#!/usr/bin/node
// El servicio de la puerta. Lee solo variables de entorno (nunca argumentos: un secreto en la linea de comandos lo
// ve `ps`):
//   PUERTA_DOMINIO   (obligatoria) el dominio de la puerta, en minusculas y sin esquema
//   PUERTA_PUERTO    por defecto 3060 (solo escucha en 127.0.0.1)
//   PUERTA_SOCKET    por defecto /run/santo/puerta.sock (el socket de la puerta del agente)
//   PUERTA_ESTADO    por defecto /var/lib/santo-puerta (secreto y registro.jsonl; modo 700)
//   PUERTA_CHROMIUM  por defecto /usr/bin/chromium
//   PUERTA_SANDBOX   1 (por defecto) deja el sandbox de Chromium; 0 lo quita
//   PUERTA_PROPIAS   IP publicas de este servidor, separadas por comas (opcional; para un NAT)
// Necesita el build: `npm run construir` (dist/), `node calce/construir.mjs` (dist-calce/) y el del paquete nucleo.
import { existsSync } from 'node:fs';

const aqui = (ruta) => new URL(ruta, import.meta.url);
const FALTA = 'Falta construir la puerta: en puerta/ corre «npm run construir» y «node calce/construir.mjs», y en nucleo/ «npm run construir».';

// «Falta construir» solo si de verdad no existe lo construido; cualquier otro error se muestra como es
const construido = [
  aqui('../dist/arranque.js'),
  aqui('../dist-calce/calce.js'),
  aqui('../dist-calce/HASH'),
  aqui('../node_modules/@santo-y-sena/nucleo/dist/puerta.js'),
  aqui('../node_modules/@santo-y-sena/nucleo/dist/primitivas.js'),
];
if (!construido.every((u) => existsSync(u))) {
  process.stderr.write(`${FALTA}\n`);
  process.exit(2);
}

let arranque;
try {
  arranque = await import('../dist/arranque.js');
} catch (e) {
  process.stderr.write(`No se pudo cargar la puerta: ${e instanceof Error ? (e.stack ?? e.message) : 'error desconocido'}\n`);
  process.exit(1);
}
await arranque.principal(process.env);
