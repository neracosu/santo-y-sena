// Aprobacion de E, entrega y apertura de R. Ver protocolo/ESPECIFICACION.md seccion 5 pasos 3 a 6 y seccion 7.
import { VERSION, MAX_SECRETO, ETIQUETA_APROBACION, ETIQUETA_ENTREGA, ETIQUETA_SECRETO, MAX_INTENTOS } from "./constantes.js";
import { ErrorAprobacion, ErrorCifrado, ErrorCodigo, ErrorProtocolo, ErrorServidor } from "./errores.js";
import {
  cabecera, huella, idCrudo,
  type FragmentoEnlace, type GuardadoEmisor, type IdentidadEmisor, type RegistroInvitacion,
} from "./invitacion.js";
import { verificarRevelacion, calcularCodigo, normalizarCodigo, type EstadoReceptor } from "./codigo.js";
import { descifrar, firmar, hkdf, hpkeAbrir, hpkeSellar, sha256, verificar, type Bytes } from "./primitivas.js";

/** `aprobado` es A de la especificacion (137 bytes). */
export interface Entrega { version: 1; aprobado: Bytes; firma: Bytes; enc: Bytes; ct: Bytes }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

function concatenar(...partes: Bytes[]): Bytes {
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) { out.set(p, o); o += p.length; }
  return out;
}

function uint64be(n: number): Bytes {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("vence invalido");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

/** A = cabecera || id || pk_R || SHA-256(nonce || c) || uint64_be(vence): 137 bytes. */
function construirA(r: RegistroInvitacion, publicaR: Bytes): Bytes {
  if (publicaR.length !== 32) throw new Error("clave publica invalida");
  return concatenar(
    cabecera(VERSION, r.id, r.emisorPublica), idCrudo(r.id), publicaR, sha256(r.nonce, r.cifrado), uint64be(r.vence),
  );
}

/** K = HKDF(k_enlace || k_aprob, salt = id, "SyS v1 secreto"). Exige las dos mitades completas. */
export function derivarK(kEnlace: Bytes, kAprob: Bytes, id: string): Bytes {
  if (kEnlace.length !== 32 || kAprob.length !== 32) throw new Error("falta una de las dos mitades de la clave");
  return hkdf(concatenar(kEnlace, kAprob), idCrudo(id), ETIQUETA_SECRETO, 32);
}

/** Borra k_aprob (acuse, vencimiento o 5.o fallo): sin ella nadie deriva K. */
export function olvidarAprobacion(guardado: GuardadoEmisor): void {
  guardado.kAprob.fill(0);
  guardado.kAprob = new Uint8Array(0);
  guardado.destruida = true;
}

function contarFallo(guardado: GuardadoEmisor): void {
  guardado.fallos += 1;
  if (guardado.fallos >= MAX_INTENTOS) {
    olvidarAprobacion(guardado);
    guardado.agotada = true;
  }
}

/** Rechazo manual de E (rechazado-por-emisor): cuenta un fallo; al 5.o destruye k_aprob. */
export function rechazar(guardado: GuardadoEmisor): void {
  if (!guardado.destruida) contarFallo(guardado);
}

const igualesBytes = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function igualesCT(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Pasos 3 a 5 de E. `ahora` en ms. Fallos que cuentan: compromiso incorrecto y codigo que no coincide.
 * Mapeo al cable: ErrorCodigo('compromiso') y ErrorCodigo('no-coincide') se envian ambos como rechazo motivo "codigo".
 * ErrorCodigo('invalido') (formato) no cuenta ni rechaza.
 */
export async function aprobar(p: {
  emisor: IdentidadEmisor; guardado: GuardadoEmisor; registro: RegistroInvitacion;
  publicaR: Bytes; nE: Bytes; nR: Bytes; compromiso: Bytes; codigoEscrito: string; ahora: number;
}): Promise<Entrega> {
  const { guardado, registro } = p;
  if (guardado.destruida || guardado.kAprob.length !== 32) throw new ErrorCodigo(guardado.agotada ? "agotada" : "cerrada");
  // El registro viene de S (no confiable): debe coincidir con lo guardado por E.
  if (
    guardado.id !== registro.id || !igualesBytes(registro.emisorPublica, p.emisor.publica) ||
    registro.vence !== guardado.vence
  ) {
    throw new ErrorAprobacion("registro-ajeno");
  }
  if (p.ahora / 1000 >= guardado.vence) {
    olvidarAprobacion(guardado);
    throw new ErrorServidor("vencida");
  }
  // Una sola aprobacion por invitacion (spec 7): no cuenta fallo. Tampoco se reenvia a la misma pk_R;
  // R que reintenta empieza de cero con un pk_R nuevo (spec 5).
  if (guardado.aprobadaPara !== null) throw new ErrorCodigo("ya-aprobada");
  if (!verificarRevelacion(p.compromiso, p.publicaR, p.nR)) {
    contarFallo(guardado);
    throw new ErrorCodigo("compromiso");
  }
  const escrito = normalizarCodigo(p.codigoEscrito);
  if (escrito === null) throw new ErrorCodigo("invalido");
  const esperado = calcularCodigo(registro.id, registro.emisorPublica, p.publicaR, p.nE, p.nR);
  if (!igualesCT(escrito, esperado)) {
    contarFallo(guardado);
    throw new ErrorCodigo("no-coincide");
  }
  const A = construirA(registro, p.publicaR);
  const firma = firmar(p.emisor.privada, concatenar(utf8(ETIQUETA_APROBACION), A));
  // Reserva sincrona (sin await entre las comprobaciones y esta linea): dos llamadas concurrentes no pasan ambas.
  guardado.aprobadaPara = p.publicaR.slice();
  let enc: Bytes, ct: Bytes;
  try {
    ({ enc, ct } = await hpkeSellar(p.publicaR, concatenar(utf8(ETIQUETA_ENTREGA), idCrudo(registro.id)), A, guardado.kAprob));
  } catch (e) {
    guardado.aprobadaPara = null;
    throw e;
  }
  return { version: 1, aprobado: A, firma, enc, ct };
}

/** Paso 6 de R. `ahora` en ms. Solo lanza ErrorAprobacion, ErrorCifrado o ErrorServidor('vencida'); nunca contenido parcial. */
export async function abrir(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega; ahora: number;
}): Promise<string> {
  let kAprob: Bytes | null = null;
  let K: Bytes | null = null;
  try {
    return await abrirInterno(p, (k) => { kAprob = k; }, (k) => { K = k; });
  } catch (e) {
    if (e instanceof ErrorProtocolo) throw e;
    const err = new ErrorAprobacion("registro");
    (err as Error & { cause?: unknown }).cause = e;
    throw err;
  } finally {
    (kAprob as Bytes | null)?.fill(0);
    (K as Bytes | null)?.fill(0);
  }
}

async function abrirInterno(
  p: { registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega; ahora: number },
  verK: (k: Bytes) => void,
  verKK: (k: Bytes) => void,
): Promise<string> {
  const { registro, fragmento, estado, entrega } = p;
  const h = huella(registro.emisorPublica);
  if (!igualesBytes(h, fragmento.huellaEmisor)) throw new ErrorAprobacion("huella");
  const A = construirA(registro, estado.publica);
  if (
    entrega.version !== 1 || !igualesBytes(A, entrega.aprobado) ||
    !verificar(registro.emisorPublica, concatenar(utf8(ETIQUETA_APROBACION), A), entrega.firma)
  ) {
    throw new ErrorAprobacion("firma");
  }
  if (p.ahora / 1000 >= registro.vence) throw new ErrorServidor("vencida");
  if (entrega.enc.length !== 32 || entrega.ct.length !== 48) throw new ErrorAprobacion("otro-dispositivo");
  let kAprob: Bytes;
  try {
    kAprob = await hpkeAbrir(estado.par, entrega.enc, concatenar(utf8(ETIQUETA_ENTREGA), idCrudo(registro.id)), A, entrega.ct);
  } catch {
    throw new ErrorAprobacion("otro-dispositivo");
  }
  verK(kAprob);
  // Limites de spec 4.0 del lado de R, antes de descifrar.
  if (registro.cifrado.length > MAX_SECRETO + 16) throw new ErrorCifrado("muy-grande");
  const K = derivarK(fragmento.kEnlace, kAprob, registro.id);
  verKK(K);
  const m = descifrar(K, registro.nonce, registro.cifrado, cabecera(VERSION, registro.id, registro.emisorPublica));
  if (m.length === 0) throw new ErrorCifrado("vacio");
  if (m.length > MAX_SECRETO) throw new ErrorCifrado("muy-grande");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(m);
  } catch {
    throw new ErrorCifrado("utf8");
  }
}
