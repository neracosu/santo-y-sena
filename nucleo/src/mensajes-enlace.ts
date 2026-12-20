// Los siete mensajes JSON de los enlaces (protocolo/ESPECIFICACION.md seccion 6): codificar y leer.
// La lectura es estricta: `version` exactamente 1, todos los campos, base64url canonico y los largos de 3.1.
// Los campos de mas se ignoran (no salen en lo leido). Lo invalido lanza ErrorMensaje('<mensaje>:<campo>').
import { MAX_SECRETO } from "./constantes.js";
import { ErrorMensaje } from "./errores.js";
import type { Entrega } from "./aprobacion.js";
import type { RegistroInvitacion } from "./invitacion.js";
import { b64u, deB64u, type Bytes } from "./primitivas.js";

export type MotivoRechazo = "codigo" | "rechazado-por-emisor";

// ---------- en el cable (bytes en base64url sin relleno) ----------
export interface CableRegistro { version: 1; id: string; c: string; nonce: string; ik_e: string; creada: number; vence: number }
export interface CableSolicitud { version: 1; id: string; compromiso: string }
export interface CableReto { version: 1; id: string; n_e: string }
export interface CableRevelacion { version: 1; id: string; pk_r: string; n_r: string }
export interface CableAprobacion { version: 1; id: string; aprobado: string; firma: string; enc: string; ct: string }
export interface CableAcuse { version: 1; id: string }
export interface CableRechazo { version: 1; id: string; motivo: MotivoRechazo }

// ---------- ya leidos ----------
export interface MensajeSolicitud { version: 1; id: string; compromiso: Bytes }
export interface MensajeReto { version: 1; id: string; nE: Bytes }
export interface MensajeRevelacion { version: 1; id: string; publicaR: Bytes; nR: Bytes }
export interface MensajeAprobacion { version: 1; id: string; entrega: Entrega }
export interface MensajeAcuse { version: 1; id: string }
export interface MensajeRechazo { version: 1; id: string; motivo: MotivoRechazo }

const LARGO_ID = 16;
const LARGO_NONCE = 24;
const LARGO_CLAVE = 32;
const LARGO_A = 137;
const LARGO_FIRMA = 64;
const LARGO_CT = 48;
const MIN_C = 17; // un byte de secreto mas la etiqueta de 16
const MAX_C = MAX_SECRETO + 16;

/** Caracteres de base64url sin relleno para n bytes. */
const chars = (n: number): number => Math.ceil((n * 4) / 3);

type Campos = Record<string, unknown>;

function objeto(tipo: string, x: unknown): Campos {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new ErrorMensaje(`${tipo}:forma`);
  const o = x as Campos;
  if (o.version !== 1) throw new ErrorMensaje(`${tipo}:version`);
  return o;
}

// El largo en caracteres se mira antes de decodificar: un campo enorme no llega al decodificador.
function bytes(tipo: string, o: Campos, campo: string, min: number, max: number = min): Bytes {
  const v = o[campo];
  if (typeof v !== "string" || v.length < chars(min) || v.length > chars(max)) throw new ErrorMensaje(`${tipo}:${campo}`);
  let b: Bytes;
  try {
    b = deB64u(v);
  } catch {
    throw new ErrorMensaje(`${tipo}:${campo}`);
  }
  if (b.length < min || b.length > max) throw new ErrorMensaje(`${tipo}:${campo}`);
  return b;
}

function id(tipo: string, o: Campos): string {
  bytes(tipo, o, "id", LARGO_ID);
  return o.id as string;
}

function entero(tipo: string, o: Campos, campo: string): number {
  const v = o[campo];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new ErrorMensaje(`${tipo}:${campo}`);
  return v;
}

function exigir(b: Bytes, largo: number, nombre: string): string {
  if (!(b instanceof Uint8Array) || b.length !== largo) throw new Error(`${nombre}: largo invalido`);
  return b64u(b);
}

function idValido(v: string): string {
  let n = -1;
  try {
    n = typeof v === "string" && v.length === chars(LARGO_ID) ? deB64u(v).length : -1;
  } catch {
    n = -1;
  }
  if (n !== LARGO_ID) throw new Error("id invalido");
  return v;
}

// ---------- registro (E -> S) ----------
export function codificarRegistro(r: RegistroInvitacion): CableRegistro {
  if (r.cifrado.length < MIN_C || r.cifrado.length > MAX_C) throw new Error("c: largo invalido");
  if (!Number.isSafeInteger(r.creada) || r.creada < 0 || !Number.isSafeInteger(r.vence) || r.vence < 0) throw new Error("tiempos invalidos");
  return {
    version: 1, id: idValido(r.id), c: b64u(r.cifrado), nonce: exigir(r.nonce, LARGO_NONCE, "nonce"),
    ik_e: exigir(r.emisorPublica, LARGO_CLAVE, "ik_e"), creada: r.creada, vence: r.vence,
  };
}

function registro(x: unknown, conCreada: boolean): RegistroInvitacion {
  const t = "registro";
  const o = objeto(t, x);
  const elId = id(t, o);
  const cifrado = bytes(t, o, "c", MIN_C, MAX_C);
  const nonce = bytes(t, o, "nonce", LARGO_NONCE);
  const emisorPublica = bytes(t, o, "ik_e", LARGO_CLAVE);
  const creada = conCreada ? entero(t, o, "creada") : 0;
  const vence = entero(t, o, "vence");
  return { version: 1, id: elId, cifrado, nonce, emisorPublica, creada, vence };
}

/** El `registro` completo, como lo sube E. No juzga los tiempos (vigencia, vencido): eso es regla de S y de E. */
export function leerRegistro(x: unknown): RegistroInvitacion {
  return registro(x, true);
}

/**
 * El registro como S se lo sirve a R (spec 5, paso 6): sin `creada`, que no va firmada ni le hace falta a R.
 * En lo leido `creada` queda en 0.
 */
export function leerRegistroServido(x: unknown): RegistroInvitacion {
  return registro(x, false);
}

// ---------- solicitud (R -> S -> E) ----------
export function codificarSolicitud(elId: string, compromiso: Bytes): CableSolicitud {
  return { version: 1, id: idValido(elId), compromiso: exigir(compromiso, LARGO_CLAVE, "compromiso") };
}
export function leerSolicitud(x: unknown): MensajeSolicitud {
  const o = objeto("solicitud", x);
  return { version: 1, id: id("solicitud", o), compromiso: bytes("solicitud", o, "compromiso", LARGO_CLAVE) };
}

// ---------- reto (E -> S -> R) ----------
export function codificarReto(elId: string, nE: Bytes): CableReto {
  return { version: 1, id: idValido(elId), n_e: exigir(nE, LARGO_CLAVE, "n_e") };
}
export function leerReto(x: unknown): MensajeReto {
  const o = objeto("reto", x);
  return { version: 1, id: id("reto", o), nE: bytes("reto", o, "n_e", LARGO_CLAVE) };
}

// ---------- revelacion (R -> S -> E) ----------
export function codificarRevelacion(elId: string, publicaR: Bytes, nR: Bytes): CableRevelacion {
  return { version: 1, id: idValido(elId), pk_r: exigir(publicaR, LARGO_CLAVE, "pk_r"), n_r: exigir(nR, LARGO_CLAVE, "n_r") };
}
export function leerRevelacion(x: unknown): MensajeRevelacion {
  const t = "revelacion";
  const o = objeto(t, x);
  return { version: 1, id: id(t, o), publicaR: bytes(t, o, "pk_r", LARGO_CLAVE), nR: bytes(t, o, "n_r", LARGO_CLAVE) };
}

// ---------- aprobacion (E -> S -> R) ----------
export function codificarAprobacion(elId: string, e: Entrega): CableAprobacion {
  return {
    version: 1, id: idValido(elId), aprobado: exigir(e.aprobado, LARGO_A, "aprobado"), firma: exigir(e.firma, LARGO_FIRMA, "firma"),
    enc: exigir(e.enc, LARGO_CLAVE, "enc"), ct: exigir(e.ct, LARGO_CT, "ct"),
  };
}
export function leerAprobacion(x: unknown): MensajeAprobacion {
  const t = "aprobacion";
  const o = objeto(t, x);
  const elId = id(t, o);
  const aprobado = bytes(t, o, "aprobado", LARGO_A);
  const firma = bytes(t, o, "firma", LARGO_FIRMA);
  const enc = bytes(t, o, "enc", LARGO_CLAVE);
  const ct = bytes(t, o, "ct", LARGO_CT);
  return { version: 1, id: elId, entrega: { version: 1, aprobado, firma, enc, ct } };
}

// ---------- acuse (R -> S -> E) ----------
export function codificarAcuse(elId: string): CableAcuse {
  return { version: 1, id: idValido(elId) };
}
export function leerAcuse(x: unknown): MensajeAcuse {
  const o = objeto("acuse", x);
  return { version: 1, id: id("acuse", o) };
}

// ---------- rechazo (E -> S -> R) ----------
export function codificarRechazo(elId: string, motivo: MotivoRechazo): CableRechazo {
  if (motivo !== "codigo" && motivo !== "rechazado-por-emisor") throw new Error("motivo invalido");
  return { version: 1, id: idValido(elId), motivo };
}
export function leerRechazo(x: unknown): MensajeRechazo {
  const o = objeto("rechazo", x);
  const elId = id("rechazo", o);
  const m = o.motivo;
  if (m !== "codigo" && m !== "rechazado-por-emisor") throw new ErrorMensaje("rechazo:motivo");
  return { version: 1, id: elId, motivo: m };
}
