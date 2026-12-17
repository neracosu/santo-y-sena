#!/usr/bin/node
// Puerta de prueba: carga el servidor compilado (npm run construir lo deja en dist/) y el calce
// construido (node calce/construir.mjs lo deja en dist-calce/).
// Uso: node bin/puerta-prueba.mjs <config.json>
// La configuracion lleva el secreto de la instalacion: modo 600 y fuera del repositorio.
//   { "dominio": "puerta.ejemplo", "puerto": 3060, "secreto": "<64+ hex>", "esquema": "https",
//     "claves": "/ruta/claves-de-prueba.json", "chromium": "/ruta/chrome", "registro": "/ruta/registro.jsonl",
//     "dirCalce": "(opcional)", "sistemas": [ { "id", "nombre", "inicio", "alias", ... } ] }
// Imprime, por cada sistema, un enlace de entrada para la persona `prueba` (60 s, un solo uso).
// Enter imprime enlaces nuevos. Unico emisor de vales de la entrega 1.
import { readFileSync, statSync } from 'node:fs';
import { fuenteDeArchivo } from '../dist/claves.js';
import { crearPuerta, enlaceDeEntrada, PUERTO_DEFECTO } from '../dist/servidor.js';

function salir(mensaje) {
  process.stderr.write(mensaje + '\n');
  process.exit(2);
}

const ruta = process.argv[2];
if (!ruta) salir('Uso: puerta-prueba <config.json>');
if ((statSync(ruta).mode & 0o777) !== 0o600) salir('El archivo de configuración debe tener permisos 600.');
let c;
try {
  c = JSON.parse(readFileSync(ruta, 'utf8'));
} catch {
  salir('El archivo de configuración no es JSON válido.');
}
const secreto = /^[0-9a-f]+$/i.test(String(c.secreto ?? '')) ? Buffer.from(c.secreto, 'hex') : Buffer.alloc(0);
if (secreto.length < 32) salir('Falta el secreto de la instalación (64 o más caracteres hex).');
if (!Array.isArray(c.sistemas) || c.sistemas.length === 0) salir('La configuración no trae sistemas.');
for (const k of ['dominio', 'claves', 'chromium', 'registro']) if (typeof c[k] !== 'string') salir(`Falta «${k}» en la configuración.`);
const esquema = c.esquema === 'http' ? 'http' : 'https';

const puerta = await crearPuerta({
  dominio: c.dominio,
  puerto: Number(c.puerto ?? PUERTO_DEFECTO),
  secreto: new Uint8Array(secreto),
  sistemas: c.sistemas,
  fuente: fuenteDeArchivo(c.claves),
  chromium: c.chromium,
  dirCalce: c.dirCalce ?? new URL('../dist-calce', import.meta.url).pathname,
  registro: c.registro,
  esquema,
});

function imprimir() {
  for (const s of c.sistemas) process.stdout.write(`${s.nombre}: ${enlaceDeEntrada(puerta, s, 'prueba', esquema)}\n`);
}
process.stdout.write(`Puerta escuchando en 127.0.0.1:${puerta.puerto}. Cada enlace vale 60 s y una sola vez; Enter imprime otros.\n`);
imprimir();
process.stdin.on('data', imprimir);

// Chromium se lanza sin manejar señales: hay que cerrar la puerta (y sus navegadores) antes de salir
let cerrando = false;
for (const senal of ['SIGINT', 'SIGTERM']) {
  process.on(senal, () => {
    if (cerrando) return;
    cerrando = true;
    puerta.cerrar().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
