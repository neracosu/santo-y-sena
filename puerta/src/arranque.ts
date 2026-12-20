// El arranque del servicio de la puerta: lee SOLO variables de entorno (nunca argumentos: un secreto en la linea de
// comandos lo ve `ps`), guarda el secreto de la instalacion, abre el registro y cierra limpio con SIGTERM/SIGINT.
// bin/puerta.mjs es solo un envoltorio de `principal`.
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { autoridadPorSocket } from './agente.js';
import { direccionesPropias } from './salida.js';
import { crearPuerta, PUERTO_DEFECTO } from './servidor.js';

/** Tope total del cierre: las sesiones salen de los sistemas reales en 6 s como maximo; despues, Chromium y el resto. */
export const TOPE_CIERRE_MS = 20_000;

export const SOCKET_DEFECTO = '/run/santo/puerta.sock';
export const ESTADO_DEFECTO = '/var/lib/santo-puerta';
export const CHROMIUM_DEFECTO = '/usr/bin/chromium';

export interface OpcionesArranque {
  dominio: string;
  puerto: number;
  socket: string;
  estado: string;
  chromium: string;
  /** true (por defecto) deja el sandbox de Chromium; 0 en PUERTA_SANDBOX lo quita (--no-sandbox) */
  sandbox: boolean;
  /** direcciones publicas de este servidor que la interfaz de red no muestra (NAT); se suman a las de sus interfaces */
  propias: string[];
}

/** Un fallo de arranque con un mensaje pensado para quien opera el servicio (sale con codigo 2). */
export class ErrorArranque extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorArranque';
  }
}

const ETIQUETA = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function dominioValido(d: string): boolean {
  if (d.length > 253) return false;
  const etiquetas = d.split('.');
  if (etiquetas.length < 2 || !etiquetas.every((e) => ETIQUETA.test(e))) return false;
  return /^[a-z]{2,}$/.test(etiquetas[etiquetas.length - 1]!); // una IP no es un dominio
}

const rutaDe = (env: NodeJS.ProcessEnv, nombre: string, defecto: string): string => {
  const v = env[nombre];
  if (v === undefined) return defecto;
  if (!isAbsolute(v) || /[\0\r\n]/.test(v)) throw new ErrorArranque(`${nombre} debe ser una ruta absoluta.`);
  return v;
};

/** La configuracion desde las variables de entorno. Los valores por defecto se comprueban como texto, sin arrancar. */
export function configDeEntorno(env: NodeJS.ProcessEnv): OpcionesArranque {
  const dominio = env.PUERTA_DOMINIO;
  if (dominio === undefined || dominio === '') throw new ErrorArranque('Falta PUERTA_DOMINIO: el dominio de la puerta (por ejemplo puerta.ejemplo.com).');
  if (!dominioValido(dominio)) throw new ErrorArranque('PUERTA_DOMINIO no es un dominio válido: minúsculas, sin esquema, sin ruta ni puerto.');
  let puerto = PUERTO_DEFECTO;
  if (env.PUERTA_PUERTO !== undefined) {
    puerto = /^[0-9]{1,5}$/.test(env.PUERTA_PUERTO) ? Number(env.PUERTA_PUERTO) : 0;
    if (puerto < 1 || puerto > 65535) throw new ErrorArranque('PUERTA_PUERTO debe ser un entero entre 1 y 65535.');
  }
  let sandbox = true;
  if (env.PUERTA_SANDBOX !== undefined) {
    if (env.PUERTA_SANDBOX !== '1' && env.PUERTA_SANDBOX !== '0') throw new ErrorArranque('PUERTA_SANDBOX debe ser 1 o 0.');
    sandbox = env.PUERTA_SANDBOX === '1';
  }
  let propias: string[] = [];
  if (env.PUERTA_PROPIAS !== undefined && env.PUERTA_PROPIAS !== '') {
    propias = env.PUERTA_PROPIAS.split(',').map((x) => x.trim());
    if (!propias.every((x) => isIP(x) !== 0)) throw new ErrorArranque('PUERTA_PROPIAS debe ser una lista de direcciones IP separadas por comas.');
  }
  return {
    dominio,
    puerto,
    socket: rutaDe(env, 'PUERTA_SOCKET', SOCKET_DEFECTO),
    estado: rutaDe(env, 'PUERTA_ESTADO', ESTADO_DEFECTO),
    chromium: rutaDe(env, 'PUERTA_CHROMIUM', CHROMIUM_DEFECTO),
    sandbox,
    propias,
  };
}

/** Crea la carpeta de estado con modo 700; si existe, tiene que ser una carpeta tuya sin acceso de grupo ni de otros. */
export function prepararEstado(estado: string): void {
  let st = (() => {
    try {
      return lstatSync(estado);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new ErrorArranque(`No se pudo revisar la carpeta de estado ${estado}.`);
    }
  })();
  if (st === null) {
    try {
      mkdirSync(estado, { recursive: true, mode: 0o700 });
      st = lstatSync(estado);
    } catch {
      throw new ErrorArranque(`No se pudo crear la carpeta de estado ${estado}.`);
    }
  }
  if (!st.isDirectory()) throw new ErrorArranque(`La ruta de estado ${estado} no es una carpeta.`);
  if (st.uid !== process.getuid!()) throw new ErrorArranque(`La carpeta de estado ${estado} no es de este usuario.`);
  if ((st.mode & 0o077) !== 0) throw new ErrorArranque(`La carpeta de estado ${estado} tiene acceso de grupo u otros: debe tener permisos 700.`);
}

/** El secreto de la instalacion (32 bytes, modo 600): se crea la primera vez y despues se reutiliza. */
export function leerOCrearSecreto(estado: string): Uint8Array {
  const ruta = join(estado, 'secreto');
  const abrir = (): number => {
    try {
      return openSync(ruta, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      const c = (e as NodeJS.ErrnoException).code;
      if (c === 'ELOOP') throw new ErrorArranque('El secreto de la puerta es un enlace: no se usa.');
      throw e;
    }
  };
  let fd: number;
  try {
    fd = abrir();
  } catch (e) {
    if (e instanceof ErrorArranque) throw e;
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new ErrorArranque('No se pudo abrir el secreto de la puerta.');
    // creacion atomica: se escribe completo (modo 600) en un temporal del mismo directorio y se enlaza con su nombre
    // (link falla con EEXIST si otro arranque se adelanto): nunca queda un secreto vacio o a medias
    const temporal = `${ruta}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temporal, randomBytes(32), { flag: 'wx', mode: 0o600 });
      linkSync(temporal, ruta);
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code !== 'EEXIST') throw new ErrorArranque('No se pudo crear el secreto de la puerta.');
    } finally {
      try {
        unlinkSync(temporal);
      } catch {
        // no existia o ya se fue
      }
    }
    try {
      fd = abrir();
    } catch (e3) {
      if (e3 instanceof ErrorArranque) throw e3;
      throw new ErrorArranque('No se pudo abrir el secreto de la puerta.');
    }
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ErrorArranque('El secreto de la puerta no es un archivo.');
    if ((st.mode & 0o077) !== 0) throw new ErrorArranque('El secreto de la puerta tiene permisos demasiado abiertos: debe ser 600.');
    if (st.size !== 32) throw new ErrorArranque('El secreto de la puerta debe medir 32 bytes; no se regenera solo (cambiaría todos los subdominios).');
    const b = Buffer.alloc(32);
    if (readSync(fd, b, 0, 32, 0) !== 32) throw new ErrorArranque('No se pudo leer el secreto de la puerta.');
    return new Uint8Array(b);
  } finally {
    closeSync(fd);
  }
}

/** Todos los procesos que descienden de `raiz` (hijos, nietos...), segun `ps`. */
export function descendientesDe(raiz: number): number[] {
  let tabla: string;
  try {
    tabla = execFileSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  } catch {
    return [];
  }
  const hijos = new Map<number, number[]>();
  for (const l of tabla.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(l);
    if (!m) continue;
    const lista = hijos.get(Number(m[2])) ?? [];
    lista.push(Number(m[1]));
    hijos.set(Number(m[2]), lista);
  }
  const fuera: number[] = [];
  const cola = [raiz];
  while (cola.length > 0) {
    for (const h of hijos.get(cola.pop()!) ?? []) {
      fuera.push(h);
      cola.push(h);
    }
  }
  return fuera;
}

/** Mata (SIGKILL) a todo descendiente de `raiz`: los Chromium que lanzo la puerta y no se cerraron a tiempo. */
export function matarDescendientes(raiz: number = process.pid): void {
  for (const p of descendientesDe(raiz)) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      // ya se fue
    }
  }
}

/**
 * Corre `cerrar` con un tope total: sale con 0 si cierra bien, y con 1 si falla o se acaba el tiempo. Si se acaba el
 * tiempo, antes de salir llama a `alVencer` (matar lo que quede vivo).
 */
export async function cerrarConTope(cerrar: () => Promise<void>, topeMs: number, salir: (codigo: number) => void, alVencer?: () => void): Promise<void> {
  let reloj: NodeJS.Timeout | undefined;
  const tope = new Promise<'tope'>((res) => {
    reloj = setTimeout(() => res('tope'), topeMs);
  });
  const r = await Promise.race([cerrar().then(() => 'ok' as const, () => 'mal' as const), tope]);
  clearTimeout(reloj);
  if (r === 'tope') {
    try {
      alVencer?.();
    } catch {
      // salir igual
    }
  }
  salir(r === 'ok' ? 0 : 1);
}

export interface ExtrasArranque {
  /** donde esta el calce construido (por defecto el de al lado de este archivo, `../dist-calce`) */
  dirCalce?: string;
  /** solo para pruebas: corre antes de arrancar (para alargar el arranque) */
  antes?: () => Promise<void>;
}

/**
 * El secreto que Apache manda en X-Santo-Proxy. Sale del secreto de la instalacion (no hay otro archivo que cuidar)
 * y se deja escrito en <estado>/proxy.secreto (600) para que root lo copie al include de Apache.
 */
export function secretoDelProxy(estado: string, secreto: Uint8Array): string {
  const s = createHmac('sha256', secreto).update('SyS v1 puerta proxy').digest('base64url');
  const ruta = join(estado, 'proxy.secreto');
  let actual: string | null = null;
  try {
    if (lstatSync(ruta).isFile()) actual = String(readFileSync(ruta, 'utf8'));
  } catch {
    actual = null;
  }
  if (actual !== s + '\n') {
    try {
      unlinkSync(ruta);
    } catch {
      // no existia
    }
    try {
      writeFileSync(ruta, s + '\n', { flag: 'wx', mode: 0o600 });
    } catch {
      throw new ErrorArranque('No se pudo escribir el secreto del proxy de la puerta.');
    }
  }
  return s;
}

/** Arranca la puerta con la configuracion dada. Lanza ErrorArranque con un mensaje claro si falta algo. */
export async function arrancar(c: OpcionesArranque, x: ExtrasArranque = {}): Promise<Awaited<ReturnType<typeof crearPuerta>>> {
  try {
    accessSync(c.chromium, constants.X_OK);
  } catch {
    throw new ErrorArranque(`No se encontró Chromium en ${c.chromium} (PUERTA_CHROMIUM): instálalo o indica su ruta.`);
  }
  const dirCalce = x.dirCalce ?? fileURLToPath(new URL('../dist-calce', import.meta.url));
  if (!existsSync(join(dirCalce, 'calce.js')) || !existsSync(join(dirCalce, 'HASH'))) {
    throw new ErrorArranque(`Falta el calce construido en ${dirCalce}: corre «node calce/construir.mjs» en puerta/.`);
  }
  prepararEstado(c.estado);
  const secreto = leerOCrearSecreto(c.estado);
  try {
    return await crearPuerta({
      dominio: c.dominio,
      puerto: c.puerto,
      secreto,
      secretoProxy: secretoDelProxy(c.estado, secreto),
      autoridad: autoridadPorSocket(c.socket),
      propias: [...new Set([...direccionesPropias(), ...c.propias])],
      chromium: c.chromium,
      ...(c.sandbox ? { sandbox: true } : {}),
      comprobarChromium: true,
      dirCalce,
      registro: join(c.estado, 'registro.jsonl'),
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new ErrorArranque(`El puerto ${c.puerto} ya está en uso.`);
    throw new ErrorArranque(`No se pudo arrancar la puerta: ${e instanceof Error ? e.message : 'error desconocido'}.`);
  }
}

/** Lo que corre bin/puerta.mjs: configura, arranca y cierra limpio con SIGTERM o SIGINT. Un fallo de arranque sale con 2. */
export async function principal(env: NodeJS.ProcessEnv, x: ExtrasArranque = {}): Promise<void> {
  let puerta: Awaited<ReturnType<typeof arrancar>> | undefined;
  let pedida = false;
  let cerrando = false;
  const cerrar = (): void => {
    if (cerrando || puerta === undefined) return;
    cerrando = true;
    const p = puerta;
    // si el tope vence, no puede quedar ningun Chromium huerfano
    void cerrarConTope(() => p.cerrar(), TOPE_CIERRE_MS, (codigo) => process.exit(codigo), () => matarDescendientes());
  };
  // las señales se registran ANTES de arrancar: una que llegue durante el arranque cierra limpio al terminar de arrancar
  for (const senal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(senal, () => {
      pedida = true;
      cerrar();
    });
  }
  let c: OpcionesArranque;
  try {
    c = configDeEntorno(env);
    await x.antes?.();
    puerta = await arrancar(c, x);
  } catch (e) {
    process.stderr.write(`${e instanceof ErrorArranque ? e.message : 'No se pudo arrancar la puerta.'}\n`);
    process.exit(2);
  }
  if (pedida) {
    cerrar();
    return;
  }
  process.stdout.write(`Puerta escuchando en 127.0.0.1:${puerta.puerto} (${c.dominio}).\n`);
}
