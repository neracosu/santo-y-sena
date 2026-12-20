import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { BASE_VALIDA } from '../usos/mysql.js';
import { execFile } from 'node:child_process';
import type { Entrada, PlantillaHttp, PlantillaMysql, PlantillaSsh, PlantillaWeb } from '../boveda.js';
import { ErrorCli, esSi, hayTelefono, linea, pedirConTelefono, pedirOk, validarAlias, type IoCompleta } from './comun.js';
import { lineasKeyscan, prepararLlave } from './llave.js';
import { agregarPrograma } from './programa.js';
import { detectarDesdeTexto, detectarDestino, expandirHome, leerMyCnf, leerSshConfig, puedeOfrecerBorrar, sugerirAlias } from './importar.js';

const USO = 'santo agregar <ssh|mysql|http|web|programa> <alias> [--archivo ruta]  |  santo agregar [<alias>] [--desde <ruta>[:<entrada>]]';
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

type PreSsh = { host?: string; puerto?: number; usuario?: string };

async function plantillaSsh(io: IoCompleta, pre: PreSsh = {}): Promise<PlantillaSsh> {
  const h = pre.host !== undefined ? host(pre.host) : host(await io.preguntar('Host: '));
  const p = pre.puerto ?? puerto(await io.preguntar('Puerto (vacío = 22): '), 22)!;
  const usuario = pre.usuario ?? requerido(await io.preguntar('Usuario: '), 'el usuario');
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
  for (const b of p.bases) if (!BASE_VALIDA.test(b)) throw new ErrorCli(`«${b}» no es un nombre de base válido (letras, números, _ $ y -; hasta 64).`);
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

async function plantillaHttp(io: IoCompleta, preBase?: string): Promise<PlantillaHttp> {
  const base = preBase ?? requerido(await io.preguntar('Base (https://host/prefijo): '), 'la base');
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

// Credencial para la puerta: direccion de inicio, usuario, clave y semilla TOTP opcional (spec 13.1).
async function plantillaWeb(io: IoCompleta): Promise<PlantillaWeb> {
  const inicio = requerido(await io.preguntar('Dirección de inicio (https://host/ruta): '), 'la dirección');
  let u: URL;
  try {
    u = new URL(inicio);
  } catch {
    throw new ErrorCli('La dirección no es una URL válida.');
  }
  if (u.protocol !== 'https:' || !inicio.startsWith('https://')) throw new ErrorCli('La dirección debe usar https; no se agregó nada.');
  if (u.username !== '' || u.password !== '' || /\s/.test(inicio)) throw new ErrorCli('La dirección no puede llevar usuario ni espacios; no se agregó nada.');
  return { inicio, usuario: requerido(await io.preguntar('Usuario: '), 'el usuario') };
}

// secreto = JSON {clave, totp?}: la clave y la semilla se escriben sin eco
async function secretoWeb(io: IoCompleta): Promise<string> {
  const clave = await io.leerOculto('Clave del sistema (no se mostrará): ');
  if (clave === '') throw new ErrorCli('La clave está vacía.');
  const totp = (await io.leerOculto('Semilla TOTP en base32 (opcional, Enter = ninguna; no se mostrará): ')).trim();
  return JSON.stringify({ clave, ...(totp !== '' ? { totp } : {}) });
}

// Con la boveda abierta y un telefono emparejado lo aprueba el telefono; si no (o si el relevo falla), la frase.
async function guardar(entrada: Entrada, io: IoCompleta): Promise<void> {
  if (!(await hayTelefono({ abierta: true })) || !(await pedirConTelefono({ op: 'agregar', entrada }, io))) {
    const frase = await io.leerOculto('Frase de la bóveda: ');
    await pedirOk({ op: 'agregar', frase, entrada });
  }
  const permitir = `santo permitir ${entrada.alias} 2h`;
  linea(
    io.salida,
    (await hayTelefono())
      ? `Credencial «${entrada.alias}» agregada. Al usarla, el teléfono te pedirá aprobarla (o, sin teléfono: ${permitir}).`
      : `Credencial «${entrada.alias}» agregada. Para usarla: ${permitir}`,
  );
}

export async function agregar(args: string[], io: IoCompleta): Promise<number> {
  const tipo = args[0];
  // la credencial de programa tiene su propio camino: aviso, confirmacion y la caja de programas
  if (tipo === 'programa') return agregarPrograma(args.slice(1), io);
  if (tipo !== 'ssh' && tipo !== 'mysql' && tipo !== 'http' && tipo !== 'web') return agregarGuiado(args, io);
  let archivo: string | undefined;
  const resto: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--archivo') {
      archivo = args[++i];
      if (archivo === undefined) throw new ErrorCli(`--archivo necesita una ruta. Uso: ${USO}`, 2);
    } else resto.push(args[i]!);
  }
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
  } else if (tipo === 'web') {
    if (archivo !== undefined) throw new ErrorCli('Una credencial web no se lee de un archivo; la clave se escribe en la terminal.', 2);
    const plantilla = await plantillaWeb(io);
    entrada = { alias, tipo, secreto: await secretoWeb(io), plantilla };
  } else {
    const plantilla = await plantillaHttp(io);
    entrada = { alias, tipo, secreto: await secretoDeUnaLinea(io, archivo, 'Token o clave (no se mostrará): '), plantilla };
  }

  await guardar(entrada, io);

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

// ---- agregar con deteccion del tipo (--desde o primera pregunta) ----

type Origen = { ruta: string; entrada?: string; texto: string };

// ruta[:entrada]; se parte en el ULTIMO «:» solo si lo de despues no esta vacio y la ruta entera no es un archivo
function leerOrigen(desde: string): Origen {
  const entera = expandirHome(desde);
  if (existsSync(entera)) return { ruta: entera, texto: leerArchivo(entera) };
  const i = desde.lastIndexOf(':');
  if (i > 0 && i < desde.length - 1) {
    const ruta = expandirHome(desde.slice(0, i));
    return { ruta, entrada: desde.slice(i + 1), texto: leerArchivo(ruta) };
  }
  throw new ErrorCli(`No se pudo leer el archivo ${entera}.`);
}

async function pedirAlias(io: IoCompleta, dado: string | undefined, sugerido: string): Promise<string> {
  if (dado !== undefined) return validarAlias(dado, USO);
  const r = (await io.preguntar(`Alias (Enter = ${sugerido}): `)).trim();
  return validarAlias(r === '' ? sugerido : r, USO);
}

async function agregarGuiado(args: string[], io: IoCompleta): Promise<number> {
  let desde: string | undefined;
  const resto: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--desde') {
      desde = args[++i];
      if (desde === undefined) throw new ErrorCli(`--desde necesita una ruta. Uso: ${USO}`, 2);
    } else resto.push(args[i]!);
  }
  if (resto.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${USO}`, 2);
  const aliasDado = resto[0] !== undefined ? validarAlias(resto[0], USO) : undefined;

  let entrada: Entrada;
  let original: { ruta: string; tipo: 'mysql' | 'ssh-llave' | 'ssh-config'; otrosGrupos: boolean } | undefined;

  if (desde !== undefined) {
    const o = leerOrigen(desde);
    const detectado = detectarDesdeTexto(o.texto);
    if (detectado === 'mysql') {
      const c = leerMyCnf(o.texto, o.entrada ?? 'client');
      if (c.usuario === undefined) throw new ErrorCli('El my.cnf no trae «user».');
      if (c.clave === undefined || c.clave === '') throw new ErrorCli('El my.cnf no trae «password».');
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('mysql', { usuario: c.usuario }));
      const bases = (await io.preguntar('Bases (por defecto; separadas por comas): '))
        .split(',')
        .map((b) => b.trim())
        .filter((b) => b !== '');
      if (bases.length === 0) throw new ErrorCli('Hace falta al menos una base.');
      for (const b of bases) if (!BASE_VALIDA.test(b)) throw new ErrorCli(`«${b}» no es un nombre de base válido (letras, números, _ $ y -; hasta 64).`);
      const permiteDump = esSi(await io.preguntar('¿Permitir mysqldump? (s/n): '));
      const plantilla: PlantillaMysql = {
        ...(c.host !== undefined ? { host: host(c.host) } : {}),
        ...(c.puerto !== undefined ? { puerto: c.puerto } : {}),
        ...(c.host === undefined && c.socket !== undefined ? { socket: c.socket } : {}),
        usuario: c.usuario,
        bases,
        permiteDump,
      };
      entrada = { alias, tipo: 'mysql', secreto: c.clave, plantilla };
      original = { ruta: o.ruta, tipo: 'mysql', otrosGrupos: c.otrosGrupos };
    } else if (detectado === 'ssh-llave' && o.entrada === undefined) {
      const secreto = await prepararLlave(o.texto, () => io.leerOculto('Frase de la llave SSH: '));
      const plantilla = await plantillaSsh(io);
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('ssh', { host: plantilla.host }));
      entrada = { alias, tipo: 'ssh', secreto, plantilla };
      original = { ruta: o.ruta, tipo: 'ssh-llave', otrosGrupos: false };
    } else if (o.entrada !== undefined && detectado === null) {
      const c = leerSshConfig(o.texto, o.entrada);
      if (c.identityFile === undefined) throw new ErrorCli(`El Host «${o.entrada}» no trae IdentityFile.`);
      const secreto = await prepararLlave(leerArchivo(c.identityFile), () => io.leerOculto('Frase de la llave SSH: '));
      const plantilla = await plantillaSsh(io, { host: c.hostName, puerto: c.puerto, ...(c.usuario !== undefined ? { usuario: c.usuario } : {}) });
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('ssh', { host: plantilla.host }));
      entrada = { alias, tipo: 'ssh', secreto, plantilla };
      original = { ruta: o.ruta, tipo: 'ssh-config', otrosGrupos: false };
    } else {
      throw new ErrorCli('No reconozco ese archivo. Usa un my.cnf, una llave privada o ~/.ssh/config:<Host>.');
    }
  } else {
    const d = detectarDestino(await io.preguntar('Pega el destino (usuario@host, una URL https o «mysql»): '));
    if (d === null) throw new ErrorCli('No reconozco ese destino; usa usuario@host, una URL https o «mysql». No se agregó nada.');
    if (d.tipo === 'ssh') {
      const plantilla = await plantillaSsh(io, { host: d.host, usuario: d.usuario, ...(d.puerto !== undefined ? { puerto: d.puerto } : {}) });
      const secreto = await prepararLlave(await llavePegada(io), () => io.leerOculto('Frase de la llave SSH: '));
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('ssh', { host: d.host }));
      entrada = { alias, tipo: 'ssh', secreto, plantilla };
    } else if (d.tipo === 'http') {
      const plantilla = await plantillaHttp(io, d.base);
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('http', { host: new URL(d.base).hostname }));
      entrada = { alias, tipo: 'http', secreto: await secretoDeUnaLinea(io, undefined, 'Token o clave (no se mostrará): '), plantilla };
    } else {
      const plantilla = await plantillaMysql(io);
      const alias = await pedirAlias(io, aliasDado, sugerirAlias('mysql', { usuario: plantilla.usuario }));
      entrada = { alias, tipo: 'mysql', secreto: await secretoDeUnaLinea(io, undefined, 'Contraseña de MySQL (no se mostrará): '), plantilla };
    }
  }

  await guardar(entrada, io);

  if (original !== undefined && puedeOfrecerBorrar(original.ruta, original.tipo, original.otrosGrupos)) {
    if (esSi(await io.preguntar(`¿Borro el archivo original ${original.ruta}? (s/N): `))) {
      try {
        unlinkSync(original.ruta);
        linea(io.salida, 'Archivo original borrado.');
      } catch {
        // la credencial ya quedo guardada: es un aviso, no un fallo
        linea(io.error, `Aviso: no se pudo borrar ${original.ruta}; bórralo tú.`);
      }
    }
  }
  return 0;
}
