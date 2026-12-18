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
const FALTA = 'Falta construir la puerta: en puerta/ corre «npm run construir» y «node calce/construir.mjs», y en nucleo/ «npm run construir».';

let arranque;
try {
  arranque = await import('../dist/arranque.js');
} catch (e) {
  if (e && (e.code === 'ERR_MODULE_NOT_FOUND' || e.code === 'ENOENT')) {
    process.stderr.write(`${FALTA}\n`);
    process.exit(2);
  }
  throw e;
}
await arranque.principal(process.env);
