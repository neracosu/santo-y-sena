#!/usr/bin/node
// Lanzador del relevo: carga el servidor compilado (npm run construir lo deja en dist/).
import { readFileSync } from 'node:fs';
import { crearRelevo, leerTopesArchivos, PUERTO_DEFECTO } from '../dist/servidor.js';
import { leerVapid, pushWeb } from '../dist/push.js';
import { cargarExtensiones } from '../dist/cargar-extensiones.js';

const datos = process.env.RELEVO_DATOS || '/var/lib/santo-relevo/buzones.json';
// archivo de los enlaces persona a persona (misma carpeta de estado que los buzones)
const enlaces = process.env.RELEVO_ENLACES || '/var/lib/santo-relevo/enlaces.json';
// carpeta de los trozos cifrados de los archivos adjuntos
const archivos = process.env.RELEVO_ARCHIVOS || '/var/lib/santo-relevo/archivos';
// JSON opcional con otros topes para ellos (claves de TopesArchivos); si trae algo mal, el relevo no arranca y dice que
const topesArchivos = process.env.RELEVO_TOPES_ARCHIVOS ? leerTopesArchivos(process.env.RELEVO_TOPES_ARCHIVOS) : undefined;
const dirPwa = process.env.RELEVO_PWA || new URL('../../pwa/dist', import.meta.url).pathname;
const puerto = Number(process.env.PORT || PUERTO_DEFECTO);

let push;
let vapidPublica;
if (process.env.RELEVO_VAPID) {
  const v = leerVapid(process.env.RELEVO_VAPID);
  push = pushWeb(v);
  vapidPublica = v.publicKey;
}

// https://<dominio de la puerta>, solo si la app del miembro habla con ella (CSP connect-src)
const origenPuerta = process.env.RELEVO_PUERTA || undefined;

// archivo con el secreto que Apache manda en X-Santo-Proxy (lo crea instalar.sh); sin el, se cree a todo par local
const secretoProxy = process.env.RELEVO_PROXY ? readFileSync(process.env.RELEVO_PROXY, 'utf8').trim() : undefined;

// modulos aparte para las rutas bajo /api/equipos/: rutas absolutas separadas por «:»; sin la variable, ninguno
const extensiones = await cargarExtensiones(process.env.RELEVO_EXTENSIONES, { env: process.env });

let r;
try {
  r = crearRelevo({ datos, puerto, dirPwa, push, vapidPublica, origenPuerta, secretoProxy, enlaces, archivos, topesArchivos, extensiones });
} catch (e) {
  if (e?.name !== 'ErrorArchivoBuzones') throw e;
  // una linea para el dueno, sin traza; sale con error para que systemd reintente
  console.error(`relevo: ${e.message}`);
  process.exit(1);
}
await r.escuchar();
for (const s of ['SIGTERM', 'SIGINT']) {
  process.on(s, () => r.cerrar().then(() => process.exit(0)));
}
