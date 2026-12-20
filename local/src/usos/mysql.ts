import { openSync, writeSync, closeSync, unlinkSync, existsSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createConnection, type FieldPacket } from 'mysql2';
import type { Entrada, PlantillaMysql } from '../boveda.js';
import type { FlujoUso } from '../agente.js';
import { correrProceso } from './proceso.js';
import { ErrorUso } from './error.js';
import { FormatoMysql, type EventoSql } from './formato-mysql.js';

export { ErrorUso };

const SOCKET_DEFECTO = '/run/mysqld/mysqld.sock';
/** Nombre de base valido: nada de usuario@host, espacios, rutas ni opciones. */
export const BASE_VALIDA = /^[A-Za-z0-9_$-]{1,64}$/;
const SIN_VALOR = new Set(['-N', '-B', '-t', '-v', '--table', '--batch', '--skip-column-names']);

/** Valida los argumentos del cliente contra la lista blanca. Devuelve los argumentos normalizados. */
export function validarArgsMysql(p: PlantillaMysql, args: string[], dump: boolean): string[] {
  if (dump && !p.permiteDump) throw new ErrorUso('Esta credencial no permite volcados (mysqldump).');
  const salida: string[] = [];
  let base: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (dump) {
      if (a === '--single-transaction' || a === '-v') {
        salida.push(a);
        continue;
      }
    } else if (SIN_VALOR.has(a)) {
      salida.push(a);
      continue;
    } else if (a === '-e') {
      const sql = args[i + 1];
      if (sql === undefined) throw new ErrorUso('La opción -e necesita una sentencia SQL.');
      salida.push('-e', sql);
      i++;
      continue;
    } else if (a.startsWith('--execute=')) {
      salida.push('-e', a.slice('--execute='.length));
      continue;
    }
    if (a.startsWith('-') || a === '') throw new ErrorUso(`El argumento «${a}» no está permitido.`);
    if (base !== undefined) throw new ErrorUso('Solo se admite una base de datos.');
    if (!BASE_VALIDA.test(a)) throw new ErrorUso(`«${a}» no es un nombre de base válido (letras, números, _ $ y -; hasta 64).`);
    if (!p.bases.includes(a)) throw new ErrorUso(`La base «${a}» no está permitida para esta credencial.`);
    base = a;
    salida.push(a);
  }
  if (dump && base === undefined) throw new ErrorUso('mysqldump necesita el nombre de una base permitida.');
  return salida;
}

// Valor entre comillas dobles segun las reglas de los archivos de opciones de MySQL.
function valor(v: string): string {
  if (v.includes('\0')) throw new ErrorUso('La credencial contiene un carácter no válido.');
  const esc = v
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${esc}"`;
}

const LOCALES_DUMP = new Set(['localhost', '127.0.0.1', '::1']);

function contenidoFd3(e: Entrada & { tipo: 'mysql' }): string {
  const p = e.plantilla;
  validarPuerto(p);
  let s = `[client]\nuser=${valor(p.usuario)}\npassword=${valor(e.secreto)}\n`;
  if (p.host !== undefined) {
    s += `host=${valor(p.host)}\n`;
    if (p.puerto !== undefined) s += `port=${p.puerto}\n`;
    // remoto = cualquier host que no sea de esta maquina: TLS obligatorio y verificado, como en `mysql`. Van las dos
    // formas (MariaDB y MySQL) con `loose-`: la que el cliente instalado no conoce se ignora en vez de fallar
    if (!LOCALES_DUMP.has(p.host)) s += 'loose-ssl-verify-server-cert\nloose-ssl-mode=VERIFY_IDENTITY\n';
  } else if (p.socket !== undefined) {
    s += `socket=${valor(p.socket)}\n`;
    if (p.puerto !== undefined) s += `port=${p.puerto}\n`;
  } else {
    s += `socket=${valor(SOCKET_DEFECTO)}\n`;
    if (p.puerto !== undefined) s += `port=${p.puerto}\n`;
  }
  // mysqldump ignora el grupo [mysql]
  return s + '[mysql]\nlocal-infile=0\n';
}

// Node crea las tuberias extra como socketpair y abrir /dev/fd/3 sobre un socket falla (ENXIO).
// Se usa un archivo anonimo en memoria (tmpfs): 0600, O_EXCL, borrado antes de lanzar el proceso;
// el cliente lo reabre por /dev/fd/3 y nada queda con nombre en disco.
function abrirAnonimo(contenido: string): number {
  if (!existsSync('/dev/shm')) throw new ErrorUso('No hay /dev/shm en este servidor; no se puede pasar la credencial de forma segura.');
  const ruta = `/dev/shm/.santo-${randomBytes(16).toString('hex')}`;
  const fd = openSync(ruta, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    unlinkSync(ruta);
    writeSync(fd, contenido);
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

// Solo para mysqldump (el uso mysql no lanza procesos). EDITOR y VISUAL fijos a /bin/false por
// si algun dia un cliente intentara abrir un editor.
export function entornoMinimo(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', EDITOR: '/bin/false', VISUAL: '/bin/false' };
  if (process.env.LANG !== undefined) env.LANG = process.env.LANG;
  if (process.env.LC_ALL !== undefined) env.LC_ALL = process.env.LC_ALL;
  return env;
}

// ---- uso mysql: driver mysql2 dentro del agente ----
// El cliente mysql tiene su propio lenguaje de comandos (\r y connect reconectan a otro host con la
// misma clave; \e abre un editor) y --sandbox no lo bloquea todo. Por eso el SQL nunca pasa por el
// cliente: va al servidor tal cual por mysql2, con la conexion fija de la plantilla.

export type ConfigConexion = {
  usuario: string;
  clave: string;
  base?: string;
  host?: string;
  puerto?: number;
  socket?: string;
  /** MySQL remoto: TLS obligatorio y con el certificado verificado. */
  ssl?: { rejectUnauthorized: true };
};

/** Contrapresion: devuelve una promesa mientras el destino no drena; undefined si puede seguir. */
export type Drenar = () => Promise<void> | undefined;

export type ConexionSql = {
  /** Corre el SQL (una o varias sentencias) y entrega cada conjunto de resultados en orden. */
  consultar(sql: string, alEvento: (e: EventoSql) => void, drenar?: Drenar): Promise<void>;
  /** KILL QUERY del hilo de esta conexion, por una conexion aparte. Nunca lanza. */
  matar?(): Promise<void>;
  destruir(): void;
  cerrar(): Promise<void>;
};

export type ConectarSql = (c: ConfigConexion) => Promise<ConexionSql>;

export type OpcionesMysql = {
  // solo mysqldump: ruta del binario
  binario?: string;
  dump?: boolean;
  // solo mysql: conexion inyectable (las pruebas usan una falsa)
  conectar?: ConectarSql;
};

// tipos de columna numericos del protocolo (se alinean a la derecha en -t)
const NUMERICOS = new Set([0, 1, 2, 3, 4, 5, 8, 9, 13, 246]);
export const TOPE_SQL = 64 * 1024 * 1024;

/** Emisor minimo de una consulta mysql2 (lo que usa enlazarConsulta). */
export type EmisorConsulta = {
  on(ev: string, fn: (...a: any[]) => void): unknown;
};

/**
 * Enlaza los eventos de una consulta mysql2 con alEvento. Tras cada fila, si el destino no drena
 * (drenar devuelve una promesa), pausa la lectura del socket hasta que drene: un SELECT enorme
 * no se acumula en memoria.
 */
export function enlazarConsulta(
  q: EmisorConsulta,
  pausa: { pause(): void; resume(): void },
  alEvento: (e: EventoSql) => void,
  drenar: Drenar | undefined,
  alFin: (fallo: unknown) => void,
): void {
  let fallo: unknown;
  q.on('fields', (campos: FieldPacket[] | undefined) => {
    if (!Array.isArray(campos)) return;
    alEvento({ t: 'campos', columnas: campos.map((f) => ({ nombre: f.name, numerica: NUMERICOS.has(f.columnType ?? -1) })) });
  });
  q.on('result', (r: unknown) => {
    if (Array.isArray(r)) {
      alEvento({ t: 'fila', valores: r.map((v: unknown) => (v === null || v === undefined ? null : new Uint8Array(v as Buffer))) });
    } else {
      alEvento({ t: 'ok', afectadas: Number((r as { affectedRows?: number }).affectedRows ?? 0) });
    }
    const d = drenar?.();
    if (d !== undefined) {
      pausa.pause();
      void d.then(() => pausa.resume(), () => pausa.resume());
    }
  });
  q.on('error', (e: unknown) => (fallo = e));
  q.on('end', () => alFin(fallo));
}

/** KILL QUERY por una conexion aparte y corta, con la misma configuracion. Ignora todo error. */
export function matarConsulta(c: ConfigConexion, hilo: number | null | undefined): Promise<void> {
  if (typeof hilo !== 'number') return Promise.resolve();
  return new Promise<void>((res) => {
    let listo = false;
    const fin = (con?: { destroy(): void }) => {
      if (listo) return;
      listo = true;
      clearTimeout(t);
      try {
        con?.destroy();
      } catch {}
      res();
    };
    let con: ReturnType<typeof createConnection> | undefined;
    const t = setTimeout(() => fin(con), 3000);
    try {
      con = createConnection({
        user: c.usuario,
        password: c.clave,
        ...(c.socket !== undefined ? { socketPath: c.socket } : { host: c.host, port: c.puerto ?? 3306 }),
        flags: ['-LOCAL_FILES'],
        enableCleartextPlugin: false,
        connectTimeout: 3000,
        ...(c.ssl !== undefined ? { ssl: c.ssl } : {}),
      });
      con.on('error', () => fin(con));
      con.connect((err) => {
        if (err) return fin(con);
        con!.query(`KILL QUERY ${Math.trunc(hilo)}`, () => fin(con));
      });
    } catch {
      fin(con);
    }
  });
}

/** Conexion real con mysql2. Sin LOCAL INFILE (ni la bandera ni infileStreamFactory) y sin clave en claro. */
export const conectarMysql2: ConectarSql = (c) =>
  new Promise<ConexionSql>((resolver, rechazar) => {
    const con = createConnection({
      user: c.usuario,
      password: c.clave,
      ...(c.base !== undefined ? { database: c.base } : {}),
      ...(c.socket !== undefined ? { socketPath: c.socket } : { host: c.host, port: c.puerto ?? 3306 }),
      multipleStatements: true,
      flags: ['-LOCAL_FILES'],
      enableCleartextPlugin: false,
      connectTimeout: 10_000,
      ...(c.ssl !== undefined ? { ssl: c.ssl } : {}),
    });
    // los errores fatales llegan tambien como evento: sin oyente tumbarian el agente
    con.on('error', () => {});
    con.connect((err) => {
      if (err) {
        con.destroy();
        rechazar(err);
        return;
      }
      resolver({
        consultar: (sql, alEvento, drenar) =>
          new Promise<void>((res, rej) => {
            const q = con.query({ sql, rowsAsArray: true, typeCast: false });
            enlazarConsulta(q, con, alEvento, drenar, (fallo) => (fallo !== undefined ? rej(fallo) : res()));
          }),
        matar: () => matarConsulta(c, con.threadId),
        destruir: () => con.destroy(),
        cerrar: () =>
          new Promise<void>((res) => {
            con.end(() => res());
          }),
      });
    });
  });

type PlanMysql = { sql: string | undefined; base: string | undefined; tabla: boolean; sinCabecera: boolean; detallado: boolean };

// Lee los argumentos ya validados por validarArgsMysql.
function planMysql(validos: string[]): PlanMysql {
  const plan: PlanMysql = { sql: undefined, base: undefined, tabla: false, sinCabecera: false, detallado: false };
  for (let i = 0; i < validos.length; i++) {
    const a = validos[i]!;
    if (a === '-e') plan.sql = validos[++i]!; // como el cliente: vale el ultimo -e
    else if (a === '-N' || a === '--skip-column-names') plan.sinCabecera = true;
    else if (a === '-t' || a === '--table') plan.tabla = true;
    else if (a === '-v') plan.detallado = true;
    else if (a === '-B' || a === '--batch') continue; // ya es por lotes: la salida nunca es una terminal
    else plan.base = a;
  }
  return plan;
}

const LOCALES = new Set(['localhost', '127.0.0.1', '::1']);

/** La conexion sale solo de la plantilla. host «localhost» es el socket local, como en el cliente mysql. */
export function configConexion(e: Entrada & { tipo: 'mysql' }, base: string | undefined): ConfigConexion {
  const p = e.plantilla;
  validarPuerto(p);
  const c: ConfigConexion = { usuario: p.usuario, clave: e.secreto, ...(base !== undefined ? { base } : {}) };
  if (p.host !== undefined && p.host !== 'localhost') {
    c.host = p.host;
    if (p.puerto !== undefined) c.puerto = p.puerto;
    // remoto = cualquier host que no sea de esta maquina: TLS obligatorio y verificado
    if (!LOCALES.has(p.host)) c.ssl = { rejectUnauthorized: true };
  } else c.socket = p.socket ?? SOCKET_DEFECTO;
  return c;
}

function validarPuerto(p: PlantillaMysql): void {
  if (p.puerto !== undefined && !(Number.isInteger(p.puerto) && p.puerto >= 1 && p.puerto <= 65535))
    throw new ErrorUso('El puerto debe ser un entero entre 1 y 65535.');
}

async function leerSql(entrada: AsyncIterable<Uint8Array>): Promise<string> {
  const trozos: Uint8Array[] = [];
  let n = 0;
  for await (const t of entrada) {
    n += t.length;
    if (n > TOPE_SQL) throw new ErrorUso('El SQL por la entrada pasa de 64 MiB.');
    trozos.push(t);
  }
  return Buffer.concat(trozos).toString('utf8');
}

/** «ERROR errno (sqlstate): mensaje», como el cliente. Nunca lleva la clave. */
export function textoErrorMysql(err: unknown, clave: string, alConectar: boolean): string {
  const e = (err ?? {}) as { errno?: unknown; sqlState?: unknown; message?: unknown; code?: unknown };
  let t: string;
  if (typeof e.errno === 'number' && e.errno > 0 && typeof e.sqlState === 'string' && typeof e.message === 'string') {
    t = `ERROR ${e.errno} (${e.sqlState}): ${e.message}`;
  } else {
    const codigo = typeof e.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(e.code) ? ` (${e.code})` : '';
    t = alConectar
      ? `ERROR 2002 (HY000): No se pudo conectar con el servidor MySQL${codigo}.`
      : `ERROR 2013 (HY000): Se perdió la conexión con el servidor MySQL${codigo}.`;
  }
  if (clave.length >= 4) t = t.split(clave).join('****');
  return t.replace(/[\r\n]+/g, ' ') + '\n';
}

const ABORTADO = Symbol('abortado');

async function usoMysql(e: Entrada & { tipo: 'mysql' }, validos: string[], flujo: FlujoUso, conectar: ConectarSql): Promise<number> {
  const plan = planMysql(validos);
  // sin base en los argumentos vale la primera de la plantilla: es la base por defecto (spec)
  const cfg = configConexion(e, plan.base ?? e.plantilla.bases[0]);
  const cod = new TextEncoder();
  const error = (err: unknown, alConectar: boolean) => flujo.error(cod.encode(textoErrorMysql(err, e.secreto, alConectar)));

  if (flujo.senal.aborted) return 143;
  let soltar = () => {};
  const abortado = new Promise<typeof ABORTADO>((r) => {
    const h = () => r(ABORTADO);
    flujo.senal.addEventListener('abort', h, { once: true });
    soltar = () => flujo.senal.removeEventListener('abort', h);
  });
  try {
    const sql = plan.sql ?? (await Promise.race([leerSql(flujo.entrada), abortado]));
    if (sql === ABORTADO) return 143;

    const conectando = conectar(cfg);
    let con: ConexionSql | typeof ABORTADO;
    try {
      con = await Promise.race([conectando, abortado]);
    } catch (err) {
      error(err, true);
      return 1;
    }
    if (con === ABORTADO) {
      conectando.then((c) => c.destruir(), () => {});
      return 143;
    }

    const fmt = new FormatoMysql(plan, (b) => flujo.salida(b));
    try {
      if (sql.trim() !== '') {
        const r = await Promise.race([con.consultar(sql, (ev) => fmt.evento(ev), flujo.drenar), abortado]);
        if (r === ABORTADO) {
          // el servidor sigue con la consulta aunque se cierre el socket: se la corta antes
          await Promise.race([con.matar?.().catch(() => {}), new Promise((r) => setTimeout(r, 3500).unref())]);
          con.destruir();
          return 143;
        }
      }
      fmt.terminar();
    } catch (err) {
      fmt.terminar();
      error(err, false);
      con.destruir();
      return 1;
    }
    await Promise.race([con.cerrar(), abortado]);
    con.destruir();
    return 0;
  } finally {
    soltar();
  }
}

export async function ejecutarMysql(e: Entrada, args: string[], flujo: FlujoUso, o: OpcionesMysql = {}): Promise<number> {
  if (e.tipo !== 'mysql') throw new ErrorUso('La credencial no es de tipo mysql.');
  const dump = o.dump ?? false;
  const validos = validarArgsMysql(e.plantilla, args, dump);
  if (!dump) return usoMysql(e, validos, flujo, o.conectar ?? conectarMysql2);
  // mysqldump: binario con la clave por fd 3; su lista blanca no admite SQL ni comandos del cliente
  const fd3 = contenidoFd3(e);
  const binario = o.binario ?? '/usr/bin/mysqldump';
  const fdSecreto = abrirAnonimo(fd3);
  try {
    // el spawn es sincrono: al volver el hijo ya heredo el fd y se puede cerrar
    return correrProceso(binario, ['--defaults-file=/dev/fd/3', ...validos], flujo, {
      env: entornoMinimo(),
      nombre: 'mysqldump',
      fdsExtra: [fdSecreto],
    });
  } finally {
    closeSync(fdSecreto);
  }
}
