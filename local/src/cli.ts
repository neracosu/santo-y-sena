import type { UsoTipo } from './protocolo.js';
import { ErrorCancelado, ErrorCli, ErrorSinTerminal, MENSAJE_SIN_TERMINAL, linea, type Io, type IoCompleta } from './cli/comun.js';
import { crearTerminal } from './cli/terminal.js';
import { agregar, escanearReal } from './cli/agregar.js';
import { generar } from './cli/generar.js';
import { correrUso } from './cli/uso.js';
import { correrAgente } from './cli/agente.js';
import { AYUDA } from './cli/ayuda.js';
import { correrMcp } from './cli/mcp.js';
import * as ops from './cli/operaciones.js';
import * as tels from './cli/emparejar.js';
import * as prog from './cli/programa.js';
import { politica } from './cli/politica.js';

export { ErrorSinTerminal, ErrorCancelado, type Io } from './cli/comun.js';
export { crearEjecutores } from './cli/agente.js';
export { fijarEntrada } from './config.js';

const USOS = new Set<UsoTipo>(['ssh', 'ssh-envoltura', 'mysql', 'mysqldump', 'http']);

// Senal de corte: la inyectada o la de los procesos (Ctrl+C; en el agente tambien SIGTERM).
function senalDeCorte(io: Io, senales: NodeJS.Signals[]): { senal: AbortSignal; soltar: () => void } {
  if (io.interrumpir) return { senal: io.interrumpir, soltar: () => {} };
  const ac = new AbortController();
  const h = () => ac.abort();
  for (const s of senales) process.on(s, h);
  return { senal: ac.signal, soltar: () => senales.forEach((s) => process.off(s, h)) };
}

/** Punto de entrada de la linea de comandos. Devuelve el codigo de salida. */
export async function principal(argv: string[], io: Io): Promise<number> {
  const [cmd, ...args] = argv;
  // la terminal real solo se abre si hace falta y no vino inyectada
  let terminal: ReturnType<typeof crearTerminal> | undefined;
  const real = () => (terminal ??= crearTerminal());
  const c: IoCompleta = {
    entrada: io.entrada,
    salida: io.salida,
    error: io.error,
    leerOculto: io.leerOculto,
    preguntar: io.preguntar ?? ((p) => real().preguntar(p)),
    escanear: io.escanear ?? escanearReal,
    ...(io.interrumpir ? { interrumpir: io.interrumpir } : {}),
    ...(io.archivoGrupos !== undefined ? { archivoGrupos: io.archivoGrupos } : {}),
  };
  try {
    switch (cmd) {
      case undefined:
      case 'ayuda':
      case '--ayuda':
      case '--help':
      case '-h':
        io.salida.write(AYUDA);
        return 0;
      case 'agente': {
        const { senal, soltar } = senalDeCorte(io, ['SIGINT', 'SIGTERM']);
        try {
          return await correrAgente(c, senal);
        } finally {
          soltar();
        }
      }
      case 'iniciar':
        return await ops.iniciar(c);
      case 'desbloquear':
        return await ops.desbloquear(args, c);
      case 'bloquear':
        return await ops.bloquear(c);
      case 'agregar':
        return await agregar(args, c);
      case 'generar':
        return await generar(args, c);
      case 'permitir':
        return await ops.permitir(args, c);
      case 'politica':
        return await politica(args, c);
      case 'revocar':
        return await ops.revocar(args, c);
      case 'quitar':
        return await ops.quitar(args, c);
      case 'rotar':
        return await prog.rotar(args, c);
      case 'pausar':
        return await prog.pausar(args, c);
      case 'reanudar':
        return await prog.reanudar(args, c);
      case 'lista':
        return await ops.lista(c);
      case 'estado':
        return await ops.estado(c);
      case 'registro':
        return await ops.registro(args, c);
      case 'puerta':
        return await ops.puerta(args, c);
      case 'emparejar':
        return await tels.emparejar(args, c);
      case 'dispositivos':
        return await tels.dispositivos(c);
      case 'olvidar':
        return await tels.olvidar(args, c);
      case 'mcp':
        return await correrMcp(io);
      default: {
        if (USOS.has(cmd as UsoTipo)) {
          const { senal, soltar } = senalDeCorte(io, ['SIGINT']);
          try {
            return await correrUso(cmd as UsoTipo, args, c, senal);
          } finally {
            soltar();
          }
        }
        linea(io.error, `Comando desconocido: «${cmd}». Mira los comandos con: santo ayuda`);
        return 2;
      }
    }
  } catch (e) {
    if (e instanceof ErrorSinTerminal) {
      linea(io.error, MENSAJE_SIN_TERMINAL);
      return 2;
    }
    if (e instanceof ErrorCancelado) {
      linea(io.error, 'Cancelado.');
      return 130;
    }
    if (e instanceof ErrorCli) {
      linea(io.error, e.message);
      return e.codigo;
    }
    linea(io.error, `Error inesperado: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    terminal?.cerrar();
  }
}

/** Entrada y salida reales: la terminal para preguntas y frases, ssh-keyscan del sistema. */
export function ioDeProceso(): Io {
  const t = crearTerminal();
  return {
    entrada: process.stdin,
    salida: process.stdout,
    error: process.stderr,
    leerOculto: (p) => t.leerOculto(p),
    preguntar: (p) => t.preguntar(p),
    escanear: escanearReal,
  };
}
