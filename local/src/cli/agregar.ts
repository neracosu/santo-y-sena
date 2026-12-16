import { readFileSync, unlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import type { Entrada, PlantillaHttp, PlantillaMysql, PlantillaSsh } from '../boveda.js';
import { ErrorCli, esSi, linea, pedirOk, validarAlias, type IoCompleta } from './comun.js';
import { lineasKeyscan, prepararLlave } from './llave.js';

const USO = 'santo agregar <ssh|mysql|http> <alias> [--archivo ruta]';
const HOST = /^[A-Za-z0-9._:%-]+$/;
const FORMAS = ['bearer', 'cpanel', 'basic', 'cabecera', 'query'] as const;

/** ssh-keyscan del sistema, sin shell, con tope de 5 s por host. */
export function escanearReal(host: string, puerto: number): Promise<string> {
  return new Promise((res, rej) => {
    execFile('/usr/bin/ssh-keyscan', ['-T', '5', '-p', String(puerto), host], { timeout: 20_000 }, (err, stdout) => {
      if (err && !stdout) rej(new ErrorCli(`ssh-keyscan no pudo hablar con ${host}:${puerto}.`));
      else res(stdout);
    });
  });
}

function puerto(t: string, defecto: number | undefined): number | undefined {
  const v = t.trim();
  if (v === '') return defecto;
  const n = Number(v);
  if (!/^[0-9]+$/.test(v) || n < 1 || n > 65535) throw new ErrorCli('El puerto debe ser un número entre 1 y 65535.');
  return n;
}

function requerido(t: string, campo: string): string {
  const v = t.trim();
  if (v === '') throw new ErrorCli(`Falta ${campo}.`);
  return v;
}

function host(t: string): string {
  const h = requerido(t, 'el host');
  if (!HOST.test(h) || h.startsWith('-')) throw new ErrorCli('El host no es válido.');
  return h;
}

// Texto del secreto: del archivo (la CLI lo lee como este usuario) o de la terminal sin eco.
function leerArchivo(ruta: string): string {
  try {
    return readFileSync(ruta, 'utf8');
  } catch {
    throw new ErrorCli(`No se pudo leer el archivo ${ruta}.`);
  }
}

async function secretoDeUnaLinea(io: IoCompleta, archivo: string | undefined, pregunta: string): Promise<string> {
  const t = archivo !== undefined ? leerArchivo(archivo).replace(/\r?\n$/, '') : await io.leerOculto(pregunta);
  if (t === '') throw new ErrorCli('El secreto está vacío.');
  return t;
}

// Una llave pegada llega linea por linea hasta la del final (-----END ...).
async function llavePegada(io: IoCompleta): Promise<string> {
  const lineas: string[] = [];
  let p = 'Pega la llave privada (no se mostrará) y pulsa Enter: ';
  for (let i = 0; i < 2000; i++) {
    const l = await io.leerOculto(p);
    p = '';
    lineas.push(l);
    if (/^-----END [A-Z0-9 ]+-----$/.test(l.trim())) return lineas.join('\n') + '\n';
    if (i === 0 && !l.startsWith('-----BEGIN ')) throw new ErrorCli('Eso no parece una llave privada (falta -----BEGIN ...).');
  }
  throw new ErrorCli('La llave pegada es demasiado larga.');
}

async function plantillaSsh(io: IoCompleta): Promise<PlantillaSsh> {
  const h = host(await io.preguntar('Host: '));
  const p = puerto(await io.preguntar('Puerto (vacío = 22): '), 22)!;
  const usuario = requerido(await io.preguntar('Usuario: '), 'el usuario');
  const lineas = lineasKeyscan(await io.escanear(h, p));
  if (lineas.length === 0) throw new ErrorCli(`ssh-keyscan no devolvió ninguna llave de ${h}:${p}.`);
  linea(io.salida, `Llaves que presenta ${h}:${p}:`);
  lineas.forEach((l, i) => linea(io.salida, `  ${i + 1}) ${l.tipo} ${l.huella}`));
  linea(io.salida, 'Compárala con la huella que ves en el servidor (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub).');
  const n = Number((await io.preguntar(`¿Cuál fijo? (1-${lineas.length}): `)).trim());
  const elegida = Number.isInteger(n) ? lineas[n - 1] : undefined;
  if (!elegida) throw new ErrorCli('Opción no válida; no se agregó nada.');
  if (!esSi(await io.preguntar(`¿Confirmas ${elegida.tipo} ${elegida.huella}? (s/n): `)))
    throw new ErrorCli('No se confirmó la huella; no se agregó nada.');
  return { host: h, puerto: p, usuario, huellaHost: elegida.linea };
}

async function plantillaMysql(io: IoCompleta): Promise<PlantillaMysql> {
  const h = (await io.preguntar('Host (vacío = socket local): ')).trim();
  const p: PlantillaMysql = { usuario: '', bases: [], permiteDump: false };
  if (h !== '') {
    p.host = host(h);
    const pt = puerto(await io.preguntar('Puerto (vacío = 3306): '), undefined);
    if (pt !== undefined) p.puerto = pt;
  } else {
    const s = (await io.preguntar('Socket (vacío = /run/mysqld/mysqld.sock): ')).trim();
    if (s !== '') p.socket = s;
  }
  p.usuario = requerido(await io.preguntar('Usuario: '), 'el usuario');
  linea(
    io.salida,
    'Las bases son la base por defecto y la lista para elegir; lo que se puede leer o cambiar lo deciden los GRANT del usuario MySQL. Usa un usuario MySQL dedicado, con GRANT solo sobre esas bases.',
  );
  p.bases = (await io.preguntar('Bases (por defecto; separadas por comas): '))
    .split(',')
    .map((b) => b.trim())
    .filter((b) => b !== '');
  if (p.bases.length === 0) throw new ErrorCli('Hace falta al menos una base.');
  p.permiteDump = esSi(await io.preguntar('¿Permitir mysqldump? (s/n): '));
  // orden estable de las claves
  return {
    ...(p.host !== undefined ? { host: p.host } : {}),
    ...(p.puerto !== undefined ? { puerto: p.puerto } : {}),
    ...(p.socket !== undefined ? { socket: p.socket } : {}),
    usuario: p.usuario,
    bases: p.bases,
    permiteDump: p.permiteDump,
  };
}

async function plantillaHttp(io: IoCompleta): Promise<PlantillaHttp> {
  const base = requerido(await io.preguntar('Base (https://host/prefijo): '), 'la base');
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new ErrorCli('La base no es una URL válida.');
  }
  if (u.protocol !== 'https:') throw new ErrorCli('La base debe usar https (https://host/prefijo); no se agregó nada.');
  const forma = (await io.preguntar(`Autenticación (${FORMAS.join(', ')}): `)).trim() as (typeof FORMAS)[number];
  switch (forma) {
    case 'bearer':
      return { base, auth: { forma } };
    case 'cpanel':
    case 'basic':
      return { base, auth: { forma, usuario: requerido(await io.preguntar('Usuario: '), 'el usuario') } };
    case 'cabecera':
      return { base, auth: { forma, nombre: requerido(await io.preguntar('Nombre de la cabecera: '), 'el nombre') } };
    case 'query':
      return { base, auth: { forma, parametro: requerido(await io.preguntar('Parámetro de la query: '), 'el parámetro') } };
    default:
      throw new ErrorCli(`Autenticación no válida; elige una de: ${FORMAS.join(', ')}.`);
  }
}

export async function agregar(args: string[], io: IoCompleta): Promise<number> {
  const tipo = args[0];
  let archivo: string | undefined;
  const resto: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--archivo') {
      archivo = args[++i];
      if (archivo === undefined) throw new ErrorCli(`--archivo necesita una ruta. Uso: ${USO}`, 2);
    } else resto.push(args[i]!);
  }
  if (tipo !== 'ssh' && tipo !== 'mysql' && tipo !== 'http') throw new ErrorCli(`Tipo no válido. Uso: ${USO}`, 2);
  const alias = validarAlias(resto[0], USO);
  if (resto.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${USO}`, 2);

  let entrada: Entrada;
  if (tipo === 'ssh') {
    const plantilla = await plantillaSsh(io);
    const texto = archivo !== undefined ? leerArchivo(archivo) : await llavePegada(io);
    const secreto = await prepararLlave(texto, () => io.leerOculto('Frase de la llave SSH: '));
    entrada = { alias, tipo, secreto, plantilla };
  } else if (tipo === 'mysql') {
    const plantilla = await plantillaMysql(io);
    entrada = { alias, tipo, secreto: await secretoDeUnaLinea(io, archivo, 'Contraseña de MySQL (no se mostrará): '), plantilla };
  } else {
    const plantilla = await plantillaHttp(io);
    entrada = { alias, tipo, secreto: await secretoDeUnaLinea(io, archivo, 'Token o clave (no se mostrará): '), plantilla };
  }

  const frase = await io.leerOculto('Frase de la bóveda: ');
  await pedirOk({ op: 'agregar', frase, entrada });
  linea(io.salida, `Credencial «${alias}» agregada. Para usarla: santo permitir ${alias} 2h`);

  if (archivo !== undefined && esSi(await io.preguntar(`¿Borro el archivo original ${archivo}? (s/n): `))) {
    try {
      unlinkSync(archivo);
      linea(io.salida, 'Archivo original borrado.');
    } catch {
      // la credencial ya quedo guardada: es un aviso, no un fallo
      linea(io.error, `Aviso: no se pudo borrar ${archivo}; bórralo tú.`);
    }
  }
  return 0;
}
