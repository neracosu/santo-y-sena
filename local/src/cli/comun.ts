import type { Readable, Writable } from 'node:stream';
import { ESPERANDO_TELEFONO, pedir, type Pedido, type Respuesta } from '../protocolo.js';
import { rutas } from '../config.js';

// ---- entrada y salida de la CLI (inyectables en las pruebas) ----

export type Io = {
  entrada: Readable;
  salida: Writable;
  error: Writable;
  // lee de la terminal sin eco (frases, claves); lanza ErrorSinTerminal si no hay terminal
  leerOculto: (pregunta: string) => Promise<string>;
  // lee de la terminal con eco (datos de la plantilla); por defecto la terminal real
  preguntar?: (pregunta: string) => Promise<string>;
  // corre ssh-keyscan y devuelve su salida; por defecto el ssh-keyscan del sistema
  escanear?: (host: string, puerto: number) => Promise<string>;
  // corta el uso en curso o detiene el agente; por defecto Ctrl+C (y SIGTERM en el agente)
  interrumpir?: AbortSignal;
  // archivo de grupos donde santo agente busca santo-uso; por defecto /etc/group (las pruebas lo cambian)
  archivoGrupos?: string;
};

export type IoCompleta = Required<Omit<Io, 'interrumpir' | 'archivoGrupos'>> & { interrumpir?: AbortSignal; archivoGrupos?: string };

// ---- errores con su codigo de salida ----

export const MENSAJE_SIN_TERMINAL = 'Este comando necesita tu terminal; córrelo en una sesión SSH tuya, no dentro de la IA.';

export const AVISO_NIVEL =
  'Nivel Blindado: tus claves viven en el usuario «santo» y nunca llegan a este usuario. Mientras un permiso esté vigente, cualquier programa que corra como este usuario (la IA o un sitio) puede usarlo.';

export class ErrorSinTerminal extends Error {
  constructor() {
    super(MENSAJE_SIN_TERMINAL);
    this.name = 'ErrorSinTerminal';
  }
}

export class ErrorCancelado extends Error {
  constructor() {
    super('Cancelado.');
    this.name = 'ErrorCancelado';
  }
}

// Error que se muestra tal cual y termina con su codigo (1 por defecto; 2 = uso incorrecto).
export class ErrorCli extends Error {
  constructor(
    msg: string,
    readonly codigo = 1,
  ) {
    super(msg);
    this.name = 'ErrorCli';
  }
}

// ---- utilidades ----

export function linea(w: Writable, t: string): void {
  w.write(t + '\n');
}

export const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validarAlias(alias: string | undefined, uso: string): string {
  if (alias === undefined) throw new ErrorCli(`Falta el alias. Uso: ${uso}`, 2);
  if (!ALIAS.test(alias)) throw new ErrorCli(`Alias no válido: «${alias}» (letras, números, punto, guion y guion bajo; hasta 64).`, 2);
  return alias;
}

export const PERMISO_MAX_MIN = 720;

/** 30m, 2h, 90m... entre 1 minuto y 12 h. Devuelve minutos o undefined si no vale. */
export function duracionAMinutos(d: string): number | undefined {
  const m = /^([0-9]{1,4})([mh])$/.exec(d);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === 'h' ? 60 : 1);
  return n >= 1 && n <= PERMISO_MAX_MIN ? n : undefined;
}

export function noConecta(socket: string): ErrorCli {
  return new ErrorCli(`No se pudo conectar con el agente en ${socket}. ¿Está corriendo el servicio santo-agente?`);
}

export function rutaSocket(): string {
  return rutas().socket;
}

// Pedido simple al agente; un fallo de conexion se vuelve un ErrorCli legible.
export async function pedirAgente(p: Pedido, alOtro?: Parameters<typeof pedir>[2]): Promise<Respuesta> {
  const socket = rutaSocket();
  try {
    return await pedir(socket, p, alOtro);
  } catch {
    throw noConecta(socket);
  }
}

// Motivos por los que, sin la aprobacion del telefono, se le ofrece la frase a la persona.
// 'horario': cambiar la politica de una credencial fuera de su franja no se le pide al telefono (18.7).
const RESPALDO_FRASE = new Set(['relevo', 'pausa', 'freno', 'sin-telefono', 'bloqueada', 'horario']);

/**
 * Pide al agente algo que aprueba el telefono (sin frase). Mientras espera, avisa en stderr. Devuelve
 * true si se aprobo; false si conviene seguir con la frase (y ya dijo por que); si se rechazo o no hubo
 * respuesta, termina con el mensaje del agente.
 */
export async function pedirConTelefono(p: Pedido, io: IoCompleta): Promise<boolean> {
  const r = await pedirAgente(p, (m) => {
    if (m.t === 'esperando') linea(io.error, ESPERANDO_TELEFONO);
  });
  if (r.ok) return true;
  if (r.motivo !== undefined && RESPALDO_FRASE.has(r.motivo)) {
    linea(io.error, r.mensaje);
    return false;
  }
  throw new ErrorCli(r.mensaje);
}

/** ¿Hay telefonos emparejados (y la boveda esta abierta, si se pide)? */
export async function hayTelefono(o: { abierta?: boolean } = {}): Promise<boolean> {
  const r = await pedirAgente({ op: 'estado' });
  if (!r.ok) return false;
  const e = r.datos as { telefonos?: unknown; desbloqueada?: unknown; hayBoveda?: unknown };
  if (typeof e.telefonos !== 'number' || e.telefonos < 1 || e.hayBoveda !== true) return false;
  return o.abierta ? e.desbloqueada === true : true;
}

// Pide y exige ok; si el agente rechaza, su mensaje termina el comando con codigo 1.
export async function pedirOk(p: Pedido): Promise<unknown> {
  const r = await pedirAgente(p);
  if (!r.ok) throw new ErrorCli(r.mensaje);
  return r.datos;
}

export function hora(iso: string): string {
  return new Date(iso).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' });
}

/** La hora lista para cerrar una frase: «p. m.» ya trae su punto, no se duplica. */
export function horaFinal(iso: string): string {
  const h = hora(iso);
  return h.endsWith('.') ? h : h + '.';
}

export function esSi(r: string): boolean {
  return /^(s|si|sí)$/i.test(r.trim());
}
