import { spawn } from 'node:child_process';
import { openSync, writeSync, closeSync, unlinkSync, existsSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { Entrada, PlantillaMysql } from '../boveda.js';
import type { FlujoUso } from '../agente.js';

export class ErrorUso extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ErrorUso';
  }
}

const SOCKET_DEFECTO = '/run/mysqld/mysqld.sock';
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

function contenidoFd3(e: Entrada & { tipo: 'mysql' }): string {
  const p = e.plantilla;
  if (p.puerto !== undefined && !(Number.isInteger(p.puerto) && p.puerto >= 1 && p.puerto <= 65535))
    throw new ErrorUso('El puerto debe ser un entero entre 1 y 65535.');
  let s = `[client]\nuser=${valor(p.usuario)}\npassword=${valor(e.secreto)}\n`;
  if (p.host !== undefined) {
    s += `host=${valor(p.host)}\n`;
    if (p.puerto !== undefined) s += `port=${p.puerto}\n`;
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

function entornoMinimo(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
  if (process.env.LANG !== undefined) env.LANG = process.env.LANG;
  if (process.env.LC_ALL !== undefined) env.LC_ALL = process.env.LC_ALL;
  return env;
}

export async function ejecutarMysql(
  e: Entrada,
  args: string[],
  flujo: FlujoUso,
  o: { binario?: string; dump?: boolean } = {},
): Promise<number> {
  if (e.tipo !== 'mysql') throw new ErrorUso('La credencial no es de tipo mysql.');
  const dump = o.dump ?? false;
  const validos = validarArgsMysql(e.plantilla, args, dump);
  const fd3 = contenidoFd3(e);
  const binario = o.binario ?? (dump ? '/usr/bin/mysqldump' : '/usr/bin/mysql');
  const enc = new TextEncoder();
  const fdSecreto = abrirAnonimo(fd3);

  return new Promise<number>((resolver) => {
    let hijo;
    try {
      hijo = spawn(binario, ['--defaults-file=/dev/fd/3', ...(dump ? [] : ['--sandbox']), ...validos], {
        stdio: ['pipe', 'pipe', 'pipe', fdSecreto],
        env: entornoMinimo(),
      });
    } catch {
      closeSync(fdSecreto);
      flujo.error(enc.encode('No se pudo ejecutar el cliente mysql.\n'));
      resolver(127);
      return;
    }
    closeSync(fdSecreto);
    let listo = false;
    const fin = (c: number) => {
      if (listo) return;
      listo = true;
      flujo.senal.removeEventListener('abort', matar);
      resolver(c);
    };
    const matar = () => hijo.kill('SIGTERM');
    hijo.on('error', () => {
      flujo.error(enc.encode('No se pudo ejecutar el cliente mysql.\n'));
      fin(127);
    });
    hijo.on('close', (code, sig) => fin(code ?? (sig === 'SIGTERM' ? 143 : 1)));
    hijo.stdout!.on('data', (b: Buffer) => flujo.salida(b));
    hijo.stderr!.on('data', (b: Buffer) => flujo.error(b));

    if (flujo.senal.aborted) matar();
    else flujo.senal.addEventListener('abort', matar, { once: true });

    // stdin: retransmitir y cerrar al terminar la entrada
    const stdin = hijo.stdin!;
    stdin.on('error', () => {});
    void (async () => {
      try {
        for await (const b of flujo.entrada) {
          if (listo) return;
          if (!stdin.write(b)) {
            await new Promise<void>((r) => {
              const hecho = () => {
                stdin.off('drain', hecho);
                stdin.off('close', hecho);
                r();
              };
              stdin.on('drain', hecho);
              stdin.on('close', hecho);
            });
          }
        }
      } catch {
        // la entrada fallo: se cierra igual
      }
      stdin.end();
    })();
  });
}
