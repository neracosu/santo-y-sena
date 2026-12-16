import { readFileSync, chownSync, chmodSync } from 'node:fs';
import { Agente, type Ejecutores } from '../agente.js';
import { rutas } from '../config.js';
import { ejecutarSsh, ejecutarSshEnvoltura } from '../usos/ssh.js';
import { ejecutarMysql } from '../usos/mysql.js';
import { ejecutarHttp } from '../usos/http.js';
import { ErrorCli, linea, type IoCompleta } from './comun.js';

const GRUPO_USO = 'santo-uso';

/** Cableado real de los usos. http va sin permitirHttp: solo bases https. */
export function crearEjecutores(): Ejecutores {
  return {
    ssh: (e, a, f) => ejecutarSsh(e, a, f),
    'ssh-envoltura': (e, a, f) => ejecutarSshEnvoltura(e, a, f),
    mysql: (e, a, f) => ejecutarMysql(e, a, f),
    mysqldump: (e, a, f) => ejecutarMysql(e, a, f, { dump: true }),
    http: (e, a, f) => ejecutarHttp(e, a, f),
  };
}

function gidDeGrupo(nombre: string, archivoGrupos: string): number | undefined {
  let texto: string;
  try {
    texto = readFileSync(archivoGrupos, 'utf8');
  } catch {
    return undefined;
  }
  for (const l of texto.split('\n')) {
    const c = l.split(':');
    if (c[0] === nombre && c[2] !== undefined && /^[0-9]+$/.test(c[2])) return Number(c[2]);
  }
  return undefined;
}

/**
 * Si existe el grupo santo-uso, el socket pasa a ese grupo con modo 660 (Ruling 3). Si no
 * existe, no hace nada ni avisa: queda el modo que puso el agente.
 */
export function ajustarGrupoSocket(ruta: string, archivoGrupos = '/etc/group'): void {
  const gid = gidDeGrupo(GRUPO_USO, archivoGrupos);
  if (gid === undefined) return;
  try {
    chownSync(ruta, -1, gid);
    chmodSync(ruta, 0o660);
  } catch (e) {
    const cod = (e as NodeJS.ErrnoException).code ?? 'error';
    throw new ErrorCli(
      `No se pudo pasar el socket al grupo ${GRUPO_USO} (${cod}). El usuario del servicio debe pertenecer a ese grupo.`,
    );
  }
}

/** santo agente: escucha hasta que llega la senal (SIGTERM o Ctrl+C) y cierra limpio. */
export async function correrAgente(io: IoCompleta, senal: AbortSignal): Promise<number> {
  const r = rutas();
  const agente = new Agente({ rutas: r, ejecutores: crearEjecutores() });
  try {
    await agente.escuchar();
  } catch (e) {
    throw new ErrorCli(`No se pudo arrancar el agente: ${(e as Error).message}`);
  }
  try {
    ajustarGrupoSocket(r.socket, io.archivoGrupos);
  } catch (e) {
    await agente.cerrar();
    throw e;
  }
  linea(io.error, `santo agente escuchando en ${r.socket}`);
  if (!senal.aborted) await new Promise<void>((res) => senal.addEventListener('abort', () => res(), { once: true }));
  await agente.cerrar();
  return 0;
}
