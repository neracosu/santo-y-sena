// Alta de un miembro (fase 3). Ver protocolo/ESPECIFICACION.md, «Equipos: nomina y pase de plan (fase 3)».
// Quien recibio la invitacion al equipo genera sus llaves en su aparato y manda esto; un administrador lo
// incorpora en la nomina siguiente. La firma prueba que el candidato tiene la privada de `ik`; el nombre cifrado
// (con aad = equipo || ik) solo lo pudo armar quien tiene la llave del equipo, que viaja en la invitacion.
//
//   cuerpo = uint8(version) || equipo(16) || ik(32) || hpke(32) || nombre_cifrado(105)     (186 bytes)
//   firma  = Ed25519.Sign(ik, "SyS v1 alta-equipo" || cuerpo)
//   alta   = cuerpo || firma                                                               (250 bytes)
import { ErrorEquipo } from "./errores-equipos.js";
import { LARGO_NOMBRE_CIFRADO, type IdentidadFirma, type Miembro, type Rol } from "./nomina.js";
import { b64u, concatenar, deB64u, firmar, verificar, type Bytes } from "./primitivas.js";

export const ETIQUETA_ALTA = "SyS v1 alta-equipo";
export const VERSION_ALTA = 1;
const LARGO_CUERPO = 1 + 16 + 32 + 32 + LARGO_NOMBRE_CIFRADO;
export const LARGO_ALTA = LARGO_CUERPO + 64;

export interface DatosAlta { equipo: Bytes; hpke: Bytes; nombreCifrado: Bytes }
export interface Alta extends DatosAlta { version: 1; ik: Bytes; firma: Bytes }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const esBytes = (b: unknown, largo: number): b is Bytes => b instanceof Uint8Array && b.length === largo;

/** El candidato firma su alta con la identidad que va a usar en el equipo. */
export function firmarAlta(d: DatosAlta, candidato: IdentidadFirma): Bytes {
  if (
    !esBytes(d.equipo, 16) || !esBytes(d.hpke, 32) || !esBytes(d.nombreCifrado, LARGO_NOMBRE_CIFRADO) ||
    !esBytes(candidato.publica, 32) || !esBytes(candidato.privada, 32)
  ) {
    throw new ErrorEquipo("alta:forma");
  }
  const cuerpo = concatenar(Uint8Array.of(VERSION_ALTA), d.equipo, candidato.publica, d.hpke, d.nombreCifrado);
  return concatenar(cuerpo, firmar(candidato.privada, concatenar(utf8(ETIQUETA_ALTA), cuerpo)));
}

/** Lectura estricta de los campos. NO verifica la firma ni el equipo: eso es verificarAlta. */
export function leerAlta(alta: Bytes): Alta {
  if (!esBytes(alta, LARGO_ALTA)) throw new ErrorEquipo("alta:forma");
  if (alta[0] !== VERSION_ALTA) throw new ErrorEquipo("alta:version");
  return {
    version: 1, equipo: alta.slice(1, 17), ik: alta.slice(17, 49), hpke: alta.slice(49, 81),
    nombreCifrado: alta.slice(81, LARGO_CUERPO), firma: alta.slice(LARGO_CUERPO),
  };
}

/** Verifica un alta para `equipo`: forma, version, equipo y firma de su propio `ik`. Lanza ErrorEquipo('alta:...'). */
export function verificarAlta(alta: Bytes, equipo: Bytes): Alta {
  const a = leerAlta(alta);
  if (!esBytes(equipo, 16) || !a.equipo.every((b, i) => b === equipo[i])) throw new ErrorEquipo("alta:equipo");
  if (!verificar(a.ik, concatenar(utf8(ETIQUETA_ALTA), alta.subarray(0, LARGO_CUERPO)), a.firma)) throw new ErrorEquipo("alta:firma");
  return a;
}

/** El miembro que el administrador pone en la nomina a partir de un alta ya verificada. */
export function miembroDeAlta(a: Alta, rol: Rol): Miembro {
  return { ik: a.ik.slice(), hpke: a.hpke.slice(), nombreCifrado: a.nombreCifrado.slice(), rol };
}

// ---------- la baja: quien sale lo firma ----------
//
// Sin esto, que alguien «pidio salir» seria solo la palabra de S, y un administrador firmaria una nomina sin esa
// persona por lo que S dijo. La baja nombra la nomina que quien sale tenia verificada (su eslabon): vale para
// quitarlo de ESA nomina y de ninguna otra, asi que S no puede repetirla si esa persona vuelve a entrar.
//
//   cuerpo = uint8(version) || equipo(16) || ik(32) || eslabon(32)        (81 bytes)
//   firma  = Ed25519.Sign(ik, "SyS v1 baja-equipo" || cuerpo)
//   baja   = cuerpo || firma                                              (145 bytes)
export const ETIQUETA_BAJA = "SyS v1 baja-equipo";
export const VERSION_BAJA = 1;
const LARGO_CUERPO_BAJA = 1 + 16 + 32 + 32;
export const LARGO_BAJA = LARGO_CUERPO_BAJA + 64;

/** `eslabon` es el de la nomina vigente que quien sale tiene verificada. */
export interface DatosBaja { equipo: Bytes; eslabon: Bytes }
export interface Baja extends DatosBaja { version: 1; ik: Bytes; firma: Bytes }

/** Quien sale firma su baja con su identidad del equipo. */
export function firmarBaja(d: DatosBaja, quien: IdentidadFirma): Bytes {
  if (!esBytes(d.equipo, 16) || !esBytes(d.eslabon, 32) || !esBytes(quien.publica, 32) || !esBytes(quien.privada, 32)) throw new ErrorEquipo("baja:forma");
  const cuerpo = concatenar(Uint8Array.of(VERSION_BAJA), d.equipo, quien.publica, d.eslabon);
  return concatenar(cuerpo, firmar(quien.privada, concatenar(utf8(ETIQUETA_BAJA), cuerpo)));
}

/** Lectura estricta. NO verifica la firma ni el equipo: eso es verificarBaja. */
export function leerBaja(baja: Bytes): Baja {
  if (!esBytes(baja, LARGO_BAJA)) throw new ErrorEquipo("baja:forma");
  if (baja[0] !== VERSION_BAJA) throw new ErrorEquipo("baja:version");
  return { version: 1, equipo: baja.slice(1, 17), ik: baja.slice(17, 49), eslabon: baja.slice(49, LARGO_CUERPO_BAJA), firma: baja.slice(LARGO_CUERPO_BAJA) };
}

/**
 * Verifica una baja para `equipo`: forma, version, equipo y firma de su propio `ik`. Lanza ErrorEquipo('baja:...').
 * Quien la usa DEBE comprobar ademas que `eslabon` es el de la nomina de la que va a quitar a ese `ik`.
 */
export function verificarBaja(baja: Bytes, equipo: Bytes): Baja {
  const b = leerBaja(baja);
  if (!esBytes(equipo, 16) || !b.equipo.every((x, i) => x === equipo[i])) throw new ErrorEquipo("baja:equipo");
  if (!verificar(b.ik, concatenar(utf8(ETIQUETA_BAJA), baja.subarray(0, LARGO_CUERPO_BAJA)), b.firma)) throw new ErrorEquipo("baja:firma");
  return b;
}

// ---------- la invitacion al equipo: lo que el administrador manda como secreto de un enlace ----------

/** Lo que fija quien se une: el equipo, la llave de administracion (quien firmo la serie 1) y la llave de los nombres. */
export interface InvitacionEquipo { equipo: Bytes; llaveAdmin: Bytes; kEquipo: Bytes }

export const PREFIJO_INVITACION_EQUIPO = "sys-equipo";

/** `sys-equipo.1.<equipo>.<llave de administracion>.<k_equipo>`, cada parte en base64url sin relleno. */
export function codificarInvitacionEquipo(i: InvitacionEquipo): string {
  if (!esBytes(i.equipo, 16) || !esBytes(i.llaveAdmin, 32) || !esBytes(i.kEquipo, 32)) throw new ErrorEquipo("invitacion:forma");
  return `${PREFIJO_INVITACION_EQUIPO}.1.${b64u(i.equipo)}.${b64u(i.llaveAdmin)}.${b64u(i.kEquipo)}`;
}

/** Lectura estricta (se admite espacio alrededor, por el copiar y pegar). Lanza ErrorEquipo('invitacion:...'). */
export function leerInvitacionEquipo(texto: string): InvitacionEquipo {
  if (typeof texto !== "string") throw new ErrorEquipo("invitacion:forma");
  const p = texto.trim().split(".");
  if (p.length < 2 || p[0] !== PREFIJO_INVITACION_EQUIPO) throw new ErrorEquipo("invitacion:forma");
  if (p[1] !== "1") throw new ErrorEquipo(/^[0-9]+$/.test(p[1]!) ? "invitacion:version" : "invitacion:forma");
  if (p.length !== 5) throw new ErrorEquipo("invitacion:forma");
  const parte = (x: string, largo: number): Bytes => {
    let b: Bytes;
    try {
      b = deB64u(x);
    } catch {
      throw new ErrorEquipo("invitacion:forma");
    }
    if (b.length !== largo || b64u(b) !== x) throw new ErrorEquipo("invitacion:forma");
    return b;
  };
  return { equipo: parte(p[2]!, 16), llaveAdmin: parte(p[3]!, 32), kEquipo: parte(p[4]!, 32) };
}
