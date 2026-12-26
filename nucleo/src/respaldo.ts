// Aprobadores de respaldo (fase 3, opcion B). Ver protocolo/ESPECIFICACION.md, «Aprobadores de respaldo (fase 3)».
// Al crear una invitacion, E puede dejar que un companero B apruebe por el. Para cada respaldo produce:
//
//   D         = uint8(version) || id(16) || IK_E(32) || IK_B(32) || SHA-256(nonce || c)(32) || uint64_be(vence)   (121 bytes)
//   firma_D   = Ed25519.Sign(IK_E, "SyS v1 delegacion" || D)                         la delegacion
//   enc, ct   = HPKE.SealBase(pk = hpke de B, info = "SyS v1 custodia" || id,
//                             aad = D || firma_D, pt = k_aprob)                      la custodia
//
// B abre la custodia, verifica la delegacion y aprueba con el mismo flujo del codigo de 4 digitos (mismos pasos,
// mismo contador y misma reserva que E: aprobarCon), firmando con SU llave:
//
//   firma     = Ed25519.Sign(IK_B, "SyS v1 respaldo-aprobacion" || A || D)
//   enc, ct   = HPKE.SealBase(pk_R, info = "SyS v1 respaldo-entrega" || id, aad = A || D, pt = k_aprob)
//
// R acepta esa aprobacion solo si firma_D verifica contra el IK_E de la huella del enlace y D nombra ese id, ese
// IK_B y el registro que R recibio. La aprobacion normal de E no cambia.
import { abrirBytes, abrirCon, aprobarCon, decodificarTexto, type Entrega } from "./aprobacion.js";
import type { EstadoReceptor } from "./codigo.js";
import { ErrorAprobacion, ErrorCodigo, ErrorMensaje, ErrorServidor } from "./errores.js";
import {
  idCrudo, type FragmentoEnlace, type GuardadoEmisor, type IdentidadEmisor, type RegistroInvitacion,
} from "./invitacion.js";
import { b64u, concatenar, deB64u, firmar, hpkeAbrir, hpkeSellar, sha256, verificar, type Bytes } from "./primitivas.js";

export const ETIQUETA_DELEGACION = "SyS v1 delegacion";
export const ETIQUETA_CUSTODIA = "SyS v1 custodia";
export const ETIQUETA_RESPALDO_APROBACION = "SyS v1 respaldo-aprobacion";
export const ETIQUETA_RESPALDO_ENTREGA = "SyS v1 respaldo-entrega";
export const LARGO_DELEGACION = 121;

/** Lo que dice D: «IK_B puede aprobar la invitacion `id` de IK_E, la de este cifrado y este vencimiento». */
export interface Delegacion {
  version: 1;
  id: string;
  emisorPublica: Bytes;
  respaldoPublica: Bytes;
  hashCifrado: Bytes; // SHA-256(nonce || c)
  vence: number; // segundos Unix
}

/** Lo que E deja en S para un respaldo. `delegacion` es D (121 bytes). */
export interface Custodia { version: 1; id: string; delegacion: Bytes; firmaDelegacion: Bytes; enc: Bytes; ct: Bytes }

/**
 * Lo que el respaldo guarda tras abrir la custodia. `guardado` tiene la misma forma que el de E y se usa con las
 * mismas funciones (recibirSolicitud, rechazar, liberarSolicitud, olvidarAprobacion): el respaldo lleva su PROPIO
 * contador de fallos y su propia solicitud activa.
 */
export interface GuardadoRespaldo { guardado: GuardadoEmisor; emisorPublica: Bytes; delegacion: Bytes; firmaDelegacion: Bytes }

/** La aprobacion de un respaldo: la de siempre mas la delegacion que la autoriza. `firma` es de IK_B. */
export interface EntregaRespaldo extends Entrega { delegacion: Bytes; firmaDelegacion: Bytes }

/** Quien aprobo, para que la pantalla de R lo diga. */
export type Apertura = { secreto: string; aprobador: "emisor" } | { secreto: string; aprobador: "respaldo"; respaldo: Bytes };

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const esBytes = (b: unknown, largo: number): b is Bytes => b instanceof Uint8Array && b.length === largo;
const iguales = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const mensajeDelegacion = (D: Bytes): Bytes => concatenar(utf8(ETIQUETA_DELEGACION), D);
const infoCustodia = (id: string): Bytes => concatenar(utf8(ETIQUETA_CUSTODIA), idCrudo(id));
const mala = (): ErrorAprobacion => new ErrorAprobacion("delegacion");

// ---------- delegacion ----------

export function codificarDelegacion(d: Delegacion): Bytes {
  if (
    d.version !== 1 || !esBytes(d.emisorPublica, 32) || !esBytes(d.respaldoPublica, 32) || !esBytes(d.hashCifrado, 32) ||
    !Number.isSafeInteger(d.vence) || d.vence < 0 || iguales(d.emisorPublica, d.respaldoPublica)
  ) {
    throw mala();
  }
  let id: Bytes;
  try {
    id = idCrudo(d.id);
  } catch {
    throw mala();
  }
  const vence = new Uint8Array(8);
  new DataView(vence.buffer).setBigUint64(0, BigInt(d.vence), false);
  return concatenar(Uint8Array.of(1), id, d.emisorPublica, d.respaldoPublica, d.hashCifrado, vence);
}

/** Lectura estricta de D. No verifica la firma. Lanza ErrorAprobacion('delegacion'). */
export function leerDelegacion(D: Bytes): Delegacion {
  if (!esBytes(D, LARGO_DELEGACION) || D[0] !== 1) throw mala();
  const vence = new DataView(D.buffer, D.byteOffset + 113, 8).getBigUint64(0, false);
  if (vence > BigInt(Number.MAX_SAFE_INTEGER)) throw mala();
  const d: Delegacion = {
    version: 1, id: b64u(D.subarray(1, 17)), emisorPublica: D.slice(17, 49), respaldoPublica: D.slice(49, 81),
    hashCifrado: D.slice(81, 113), vence: Number(vence),
  };
  if (iguales(d.emisorPublica, d.respaldoPublica)) throw mala();
  return d;
}

// ---------- E: crear la custodia ----------

/**
 * E delega en un respaldo (su `ik` y su llave `hpke` salen de la nomina verificada). `ahora` en ms. No cambia el
 * estado de E. Lanza ErrorAprobacion('delegacion' | 'registro-ajeno'), ErrorCodigo('cerrada' | 'agotada') o
 * ErrorServidor('vencida').
 */
export async function crearCustodia(p: {
  emisor: IdentidadEmisor; guardado: GuardadoEmisor; registro: RegistroInvitacion;
  respaldo: { ik: Bytes; hpke: Bytes }; ahora: number;
}): Promise<Custodia> {
  const { emisor, guardado, registro, respaldo } = p;
  if (!esBytes(respaldo.ik, 32) || !esBytes(respaldo.hpke, 32) || iguales(respaldo.ik, emisor.publica)) throw mala();
  if (guardado.destruida || guardado.kAprob.length !== 32) throw new ErrorCodigo(guardado.agotada ? "agotada" : "cerrada");
  const hashCifrado = sha256(registro.nonce, registro.cifrado);
  if (
    guardado.id !== registro.id || !iguales(registro.emisorPublica, emisor.publica) ||
    registro.vence !== guardado.vence || !iguales(hashCifrado, guardado.hashCifrado)
  ) {
    throw new ErrorAprobacion("registro-ajeno");
  }
  if (p.ahora / 1000 >= guardado.vence) throw new ErrorServidor("vencida");
  const delegacion = codificarDelegacion({
    version: 1, id: registro.id, emisorPublica: emisor.publica, respaldoPublica: respaldo.ik, hashCifrado, vence: guardado.vence,
  });
  const firmaDelegacion = firmar(emisor.privada, mensajeDelegacion(delegacion));
  const { enc, ct } = await hpkeSellar(respaldo.hpke, infoCustodia(registro.id), concatenar(delegacion, firmaDelegacion), guardado.kAprob);
  return { version: 1, id: registro.id, delegacion, firmaDelegacion, enc, ct };
}

// ---------- B: abrir la custodia y aprobar ----------

/**
 * El respaldo abre una custodia que le sirvio S. `respaldo.publica` es su IK_B y `respaldo.par` su par HPKE;
 * `emisorPublica` es el IK_E que el respaldo espera (el del companero, tomado de la nomina verificada, nunca de S).
 * `ahora` en ms. Verifica la delegacion ANTES de abrir. Lanza ErrorAprobacion('delegacion' | 'custodia') o
 * ErrorServidor('vencida').
 */
export async function abrirCustodia(p: {
  custodia: Custodia; respaldo: { publica: Bytes; par: CryptoKeyPair }; emisorPublica: Bytes; ahora: number;
}): Promise<GuardadoRespaldo> {
  const c = p.custodia;
  if (c.version !== 1 || !esBytes(p.emisorPublica, 32) || !esBytes(p.respaldo.publica, 32)) throw mala();
  const d = leerDelegacion(c.delegacion);
  if (d.id !== c.id || !iguales(d.emisorPublica, p.emisorPublica) || !iguales(d.respaldoPublica, p.respaldo.publica)) throw mala();
  if (!verificar(d.emisorPublica, mensajeDelegacion(c.delegacion), c.firmaDelegacion)) throw mala();
  if (p.ahora / 1000 >= d.vence) throw new ErrorServidor("vencida");
  let kAprob: Bytes;
  try {
    if (!esBytes(c.enc, 32) || !esBytes(c.ct, 48)) throw new Error("largo");
    kAprob = await hpkeAbrir(p.respaldo.par, c.enc, infoCustodia(c.id), concatenar(c.delegacion, c.firmaDelegacion), c.ct);
    if (kAprob.length !== 32) throw new Error("largo");
  } catch {
    throw new ErrorAprobacion("custodia");
  }
  return {
    guardado: {
      id: d.id, kAprob, fallos: 0, destruida: false, agotada: false, vence: d.vence, aprobadaPara: null,
      hashCifrado: d.hashCifrado, solicitudActiva: null, posiblementeFiltrada: false,
    },
    emisorPublica: d.emisorPublica, delegacion: c.delegacion.slice(), firmaDelegacion: c.firmaDelegacion.slice(),
  };
}

/**
 * Pasos 3 a 5 hechos por un respaldo: las mismas comprobaciones y los mismos errores que `aprobar` (aprobacion.ts),
 * con el contador de `custodia.guardado`. `respaldo` es la identidad de firma del respaldo (IK_B), que debe ser
 * la que nombra la delegacion; si no, lanza ErrorAprobacion('delegacion') sin contar fallo.
 */
export async function aprobarComoRespaldo(p: {
  respaldo: IdentidadEmisor; custodia: GuardadoRespaldo; registro: RegistroInvitacion;
  publicaR: Bytes; nR: Bytes; codigoEscrito: string; ahora: number;
}): Promise<EntregaRespaldo> {
  const { delegacion, firmaDelegacion, emisorPublica, guardado } = p.custodia;
  if (!iguales(leerDelegacion(delegacion).respaldoPublica, p.respaldo.publica)) throw mala();
  const { A, firma, enc, ct } = await aprobarCon(
    { emisorPublica, guardado, registro: p.registro, publicaR: p.publicaR, nR: p.nR, codigoEscrito: p.codigoEscrito, ahora: p.ahora },
    (a) => firmar(p.respaldo.privada, concatenar(utf8(ETIQUETA_RESPALDO_APROBACION), a, delegacion)),
    (a, kAprob) => hpkeSellar(
      p.publicaR, concatenar(utf8(ETIQUETA_RESPALDO_ENTREGA), idCrudo(p.registro.id)), concatenar(a, delegacion), kAprob,
    ),
  );
  return { version: 1, aprobado: A, firma, enc, ct, delegacion: delegacion.slice(), firmaDelegacion: firmaDelegacion.slice() };
}

// ---------- R: abrir con la aprobacion de un respaldo ----------

/**
 * Paso 6 de R con la aprobacion de un respaldo. Orden: huella del enlace; A reconstruido e igual a `aprobado`;
 * delegacion (forma, mismo id, mismo IK_E, mismo SHA-256(nonce || c) y mismo vence que el registro recibido, firma
 * de IK_E); firma de IK_B sobre A || D; vencimiento; HPKE; descifrado. Devuelve el secreto y el IK_B que aprobo.
 * Lanza lo mismo que `abrir`, mas ErrorAprobacion('delegacion').
 */
export async function abrirConRespaldo(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: EntregaRespaldo; ahora: number;
}): Promise<{ secreto: string; respaldo: Bytes }> {
  const { m, respaldo } = await abrirConRespaldoBytes(p);
  return { secreto: decodificarTexto(m), respaldo };
}

async function abrirConRespaldoBytes(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: EntregaRespaldo; ahora: number;
}): Promise<{ m: Bytes; respaldo: Bytes }> {
  const { registro, entrega } = p;
  let respaldo: Bytes | null = null;
  const m = await abrirCon(p, {
    firmaValida: (A) => {
      const d = leerDelegacion(entrega.delegacion);
      if (
        d.id !== registro.id || !iguales(d.emisorPublica, registro.emisorPublica) ||
        !iguales(d.hashCifrado, sha256(registro.nonce, registro.cifrado)) || d.vence !== registro.vence ||
        !verificar(registro.emisorPublica, mensajeDelegacion(entrega.delegacion), entrega.firmaDelegacion)
      ) {
        throw mala();
      }
      respaldo = d.respaldoPublica;
      return verificar(d.respaldoPublica, concatenar(utf8(ETIQUETA_RESPALDO_APROBACION), A, entrega.delegacion), entrega.firma);
    },
    info: () => concatenar(utf8(ETIQUETA_RESPALDO_ENTREGA), idCrudo(registro.id)),
    aad: (A) => concatenar(A, entrega.delegacion),
  });
  return { m, respaldo: respaldo! };
}

/**
 * Paso 6 de R sin saber de antemano quien aprobo: una entrega con delegacion va por abrirConRespaldo y una sin
 * ella por `abrir`. El resultado dice quien aprobo («Aprobado por un respaldo de quien te lo envio»).
 */
export async function abrirAprobada(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega | EntregaRespaldo; ahora: number;
}): Promise<Apertura> {
  const { m, aprobador, respaldo } = await abrirAprobadaBytes(p);
  const secreto = decodificarTexto(m);
  return aprobador === "respaldo" ? { secreto, aprobador, respaldo: respaldo! } : { secreto, aprobador };
}

/** Lo mismo sin decodificar: `m` es un texto UTF-8 o el sobre de un archivo (esSobre, archivo.ts). `respaldo` solo si aprobo uno. */
export async function abrirAprobadaBytes(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega | EntregaRespaldo; ahora: number;
}): Promise<{ m: Bytes; aprobador: "emisor" | "respaldo"; respaldo?: Bytes }> {
  const e = p.entrega;
  if ("delegacion" in e) {
    const { m, respaldo } = await abrirConRespaldoBytes({ ...p, entrega: e });
    return { m, aprobador: "respaldo", respaldo };
  }
  return { m: await abrirBytes({ ...p, entrega: e }), aprobador: "emisor" };
}

// ---------- en el cable (JSON, bytes en base64url sin relleno; mismas reglas que la seccion 6) ----------

export interface CableCustodia { version: 1; id: string; delegacion: string; firma_delegacion: string; enc: string; ct: string }
export interface CableAprobacionRespaldo {
  version: 1; id: string; aprobado: string; delegacion: string; firma_delegacion: string; firma: string; enc: string; ct: string;
}
export interface MensajeAprobacionRespaldo { version: 1; id: string; entrega: EntregaRespaldo }

const chars = (n: number): number => Math.ceil((n * 4) / 3);

function exigir(b: Bytes, largo: number, nombre: string): string {
  if (!esBytes(b, largo)) throw new Error(`${nombre}: largo invalido`);
  return b64u(b);
}

function idValido(id: string): string {
  idCrudo(id);
  return id;
}

// Lector estricto de un mensaje: `version` 1, todos los campos y los largos exactos; lo de mas se ignora.
function lector(tipo: string, x: unknown): (campo: string, largo: number) => Bytes {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new ErrorMensaje(`${tipo}:forma`);
  const o = x as Record<string, unknown>;
  if (o.version !== 1) throw new ErrorMensaje(`${tipo}:version`);
  return (campo, largo) => {
    const v = o[campo];
    if (typeof v !== "string" || v.length !== chars(largo)) throw new ErrorMensaje(`${tipo}:${campo}`);
    try {
      const b = deB64u(v);
      if (b.length === largo) return b;
    } catch { /* cae al error de abajo */ }
    throw new ErrorMensaje(`${tipo}:${campo}`);
  };
}

/** `custodia`, E -> S -> B. */
export function codificarCustodia(c: Custodia): CableCustodia {
  return {
    version: 1, id: idValido(c.id), delegacion: exigir(c.delegacion, LARGO_DELEGACION, "delegacion"),
    firma_delegacion: exigir(c.firmaDelegacion, 64, "firma_delegacion"), enc: exigir(c.enc, 32, "enc"), ct: exigir(c.ct, 48, "ct"),
  };
}
export function leerCustodia(x: unknown): Custodia {
  const campo = lector("custodia", x);
  const id = b64u(campo("id", 16));
  const delegacion = campo("delegacion", LARGO_DELEGACION);
  const firmaDelegacion = campo("firma_delegacion", 64);
  return { version: 1, id, delegacion, firmaDelegacion, enc: campo("enc", 32), ct: campo("ct", 48) };
}

/** `aprobacion-respaldo`, B -> S -> R. */
export function codificarAprobacionRespaldo(id: string, e: EntregaRespaldo): CableAprobacionRespaldo {
  return {
    version: 1, id: idValido(id), aprobado: exigir(e.aprobado, 137, "aprobado"),
    delegacion: exigir(e.delegacion, LARGO_DELEGACION, "delegacion"), firma_delegacion: exigir(e.firmaDelegacion, 64, "firma_delegacion"),
    firma: exigir(e.firma, 64, "firma"), enc: exigir(e.enc, 32, "enc"), ct: exigir(e.ct, 48, "ct"),
  };
}
export function leerAprobacionRespaldo(x: unknown): MensajeAprobacionRespaldo {
  const campo = lector("aprobacion-respaldo", x);
  const id = b64u(campo("id", 16));
  const aprobado = campo("aprobado", 137);
  const delegacion = campo("delegacion", LARGO_DELEGACION);
  const firmaDelegacion = campo("firma_delegacion", 64);
  const firma = campo("firma", 64);
  return { version: 1, id, entrega: { version: 1, aprobado, delegacion, firmaDelegacion, firma, enc: campo("enc", 32), ct: campo("ct", 48) } };
}
