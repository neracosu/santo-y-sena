// Aprobacion de E, entrega y apertura de R. Ver protocolo/ESPECIFICACION.md seccion 5 pasos 3 a 6 y seccion 7.
import {
  VERSION, MAX_SECRETO, ETIQUETA_APROBACION, ETIQUETA_ENTREGA, ETIQUETA_SECRETO, MAX_INTENTOS, VIGENCIA_SOLICITUD_MS,
} from "./constantes.js";
import { ErrorAprobacion, ErrorCifrado, ErrorCodigo, ErrorProtocolo, ErrorServidor } from "./errores.js";
import {
  cabecera, huella, idCrudo,
  type FragmentoEnlace, type GuardadoEmisor, type IdentidadEmisor, type RegistroInvitacion,
} from "./invitacion.js";
import { verificarRevelacion, calcularCodigo, normalizarCodigo, nuevoReto, type EstadoReceptor } from "./codigo.js";
import { concatenar, descifrar, firmar, hkdf, hpkeAbrir, hpkeSellar, sha256, verificar, type Bytes } from "./primitivas.js";

/** `aprobado` es A de la especificacion (137 bytes). */
export interface Entrega { version: 1; aprobado: Bytes; firma: Bytes; enc: Bytes; ct: Bytes }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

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

/** Borra k_aprob (acuse, vencimiento o 5.o fallo): sin ella nadie deriva K. Cierra tambien la solicitud activa. */
export function olvidarAprobacion(guardado: GuardadoEmisor): void {
  guardado.kAprob.fill(0);
  guardado.kAprob = new Uint8Array(0);
  guardado.destruida = true;
  cerrarSolicitud(guardado);
}

function cerrarSolicitud(guardado: GuardadoEmisor): void {
  guardado.solicitudActiva?.nE.fill(0);
  guardado.solicitudActiva = null;
}

// Un fallo cierra la solicitud activa: R debe empezar de cero con un pk_R nuevo (spec 5).
function contarFallo(guardado: GuardadoEmisor): void {
  cerrarSolicitud(guardado);
  guardado.fallos += 1;
  if (guardado.fallos >= MAX_INTENTOS) {
    olvidarAprobacion(guardado);
    guardado.agotada = true;
  }
}

/** Rechazo manual de E (rechazado-por-emisor): cuenta un fallo y cierra la solicitud; al 5.o destruye k_aprob. */
export function rechazar(guardado: GuardadoEmisor): void {
  if (!guardado.destruida) contarFallo(guardado);
}

/** E descarta la solicitud activa (por ejemplo, la sospechosa tras «posiblemente filtrada») y limpia el aviso. No cuenta fallo. */
export function liberarSolicitud(guardado: GuardadoEmisor): void {
  cerrarSolicitud(guardado);
  guardado.posiblementeFiltrada = false;
}

function solicitudVencida(guardado: GuardadoEmisor, ahora: number): boolean {
  const s = guardado.solicitudActiva;
  return s !== null && ahora - s.desde >= VIGENCIA_SOLICITUD_MS;
}

// Comprobaciones comunes de E antes de atender una solicitud: invitacion viva y no aprobada.
function exigirAbierta(guardado: GuardadoEmisor, ahora: number): void {
  if (guardado.destruida || guardado.kAprob.length !== 32) throw new ErrorCodigo(guardado.agotada ? "agotada" : "cerrada");
  if (ahora / 1000 >= guardado.vence) {
    olvidarAprobacion(guardado);
    throw new ErrorServidor("vencida");
  }
  // Una sola aprobacion por invitacion (spec 7): no cuenta fallo. Tampoco se reenvia a la misma pk_R;
  // R que reintenta empieza de cero con un pk_R nuevo (spec 5).
  if (guardado.aprobadaPara !== null) throw new ErrorCodigo("ya-aprobada");
}

/**
 * Paso 2 de E. `ahora` en ms. Recibe C y SOLO ENTONCES genera n_E con azar(); guarda los dos como solicitud activa
 * y devuelve una copia de n_E para el `reto`. Con otra activa de menos de 24 h no genera nada: marca
 * posiblementeFiltrada y lanza ErrorCodigo('posiblemente-filtrada'). Una activa de 24 h o mas caduca y se reemplaza.
 */
export function recibirSolicitud(guardado: GuardadoEmisor, compromiso: Bytes, ahora: number): Bytes {
  exigirAbierta(guardado, ahora);
  if (compromiso.length !== 32) throw new ErrorCodigo("compromiso");
  if (solicitudVencida(guardado, ahora)) cerrarSolicitud(guardado);
  if (guardado.solicitudActiva !== null) {
    guardado.posiblementeFiltrada = true;
    throw new ErrorCodigo("posiblemente-filtrada");
  }
  const nE = nuevoReto();
  guardado.solicitudActiva = { compromiso: compromiso.slice(), nE, desde: ahora };
  return nE.slice();
}

const igualesBytes = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function igualesCT(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Pasos 3 a 5 de E. `ahora` en ms. C y n_E NO son parametros: salen de guardado.solicitudActiva (recibirSolicitud).
 * Sin solicitud activa, o con una de 24 h o mas, lanza ErrorCodigo('sin-solicitud') sin contar fallo.
 * Fallos que cuentan (y cierran la solicitud): compromiso incorrecto y codigo que no coincide.
 * Mapeo al cable: ErrorCodigo('compromiso') y ErrorCodigo('no-coincide') se envian ambos como rechazo motivo "codigo".
 * ErrorCodigo('invalido') (formato) no cuenta, no rechaza y deja la solicitud activa.
 */
export async function aprobar(p: {
  emisor: IdentidadEmisor; guardado: GuardadoEmisor; registro: RegistroInvitacion;
  publicaR: Bytes; nR: Bytes; codigoEscrito: string; ahora: number;
}): Promise<Entrega> {
  const { A, firma, enc, ct } = await aprobarCon(
    { ...p, emisorPublica: p.emisor.publica },
    (a) => firmar(p.emisor.privada, concatenar(utf8(ETIQUETA_APROBACION), a)),
    (a, kAprob) => hpkeSellar(p.publicaR, concatenar(utf8(ETIQUETA_ENTREGA), idCrudo(p.registro.id)), a, kAprob),
  );
  return { version: 1, aprobado: A, firma, enc, ct };
}

/**
 * @internal Los pasos 3 a 5 tal cual, con la firma y el sellado puestos por quien llama: `aprobar` (E) y la
 * aprobacion de un respaldo (respaldo.ts) comparten asi las mismas comprobaciones, el mismo contador y la misma
 * reserva. `emisorPublica` es el IK_E de la invitacion (para un respaldo, el de la delegacion).
 */
export async function aprobarCon(
  p: {
    emisorPublica: Bytes; guardado: GuardadoEmisor; registro: RegistroInvitacion;
    publicaR: Bytes; nR: Bytes; codigoEscrito: string; ahora: number;
  },
  firmarA: (A: Bytes) => Bytes,
  sellar: (A: Bytes, kAprob: Bytes) => Promise<{ enc: Bytes; ct: Bytes }>,
): Promise<{ A: Bytes; firma: Bytes; enc: Bytes; ct: Bytes }> {
  const { guardado, registro } = p;
  if (guardado.destruida || guardado.kAprob.length !== 32) throw new ErrorCodigo(guardado.agotada ? "agotada" : "cerrada");
  // El registro viene de S (no confiable): debe coincidir con lo guardado por E.
  if (
    guardado.id !== registro.id || !igualesBytes(registro.emisorPublica, p.emisorPublica) ||
    registro.vence !== guardado.vence || !igualesBytes(sha256(registro.nonce, registro.cifrado), guardado.hashCifrado)
  ) {
    throw new ErrorAprobacion("registro-ajeno");
  }
  exigirAbierta(guardado, p.ahora);
  if (solicitudVencida(guardado, p.ahora)) cerrarSolicitud(guardado);
  const solicitud = guardado.solicitudActiva;
  if (solicitud === null) throw new ErrorCodigo("sin-solicitud");
  if (!verificarRevelacion(solicitud.compromiso, p.publicaR, p.nR)) {
    contarFallo(guardado);
    throw new ErrorCodigo("compromiso");
  }
  const escrito = normalizarCodigo(p.codigoEscrito);
  if (escrito === null) throw new ErrorCodigo("invalido");
  const esperado = calcularCodigo(registro.id, registro.emisorPublica, p.publicaR, solicitud.nE, p.nR);
  if (!igualesCT(escrito, esperado)) {
    contarFallo(guardado);
    throw new ErrorCodigo("no-coincide");
  }
  const A = construirA(registro, p.publicaR);
  const firma = firmarA(A);
  // Reserva sincrona (sin await entre las comprobaciones y esta linea): dos llamadas concurrentes no pasan ambas.
  guardado.aprobadaPara = p.publicaR.slice();
  let enc: Bytes, ct: Bytes;
  try {
    ({ enc, ct } = await sellar(A, guardado.kAprob));
  } catch (e) {
    guardado.aprobadaPara = null;
    throw e;
  }
  // Aprobada: la solicitud queda atendida. Si no sigue siendo la misma (p. ej. se olvido durante el await), no se toca.
  if (guardado.solicitudActiva === solicitud) cerrarSolicitud(guardado);
  return { A, firma, enc, ct };
}

/** Paso 6 de R. `ahora` en ms. Solo lanza ErrorAprobacion, ErrorCifrado o ErrorServidor('vencida'); nunca contenido parcial. */
export async function abrir(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega; ahora: number;
}): Promise<string> {
  return decodificarTexto(await abrirBytes(p));
}

/** @internal El secreto como texto. Un sobre de archivo no es UTF-8 y falla aqui: ErrorCifrado('utf8'). */
export function decodificarTexto(m: Bytes): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(m);
  } catch {
    throw new ErrorCifrado("utf8");
  }
}

/** @internal `abrir` sin decodificar; hacia afuera sale por abrirAprobadaBytes (respaldo.ts). */
export async function abrirBytes(p: {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: Entrega; ahora: number;
}): Promise<Bytes> {
  const { registro, entrega } = p;
  return abrirCon(p, {
    firmaValida: (A) => verificar(registro.emisorPublica, concatenar(utf8(ETIQUETA_APROBACION), A), entrega.firma),
    info: () => concatenar(utf8(ETIQUETA_ENTREGA), idCrudo(registro.id)),
    aad: (A) => A,
  });
}

/** @internal Que cambia entre la aprobacion de E y la de un respaldo: quien firma A y con que se sello k_aprob. */
export interface ModoApertura {
  /** Con la huella ya comprobada y A reconstruido e igual a `aprobado`. Puede lanzar ErrorAprobacion. */
  firmaValida: (A: Bytes) => boolean;
  info: () => Bytes;
  aad: (A: Bytes) => Bytes;
}
type EntregaSellada = { version: number; aprobado: Bytes; enc: Bytes; ct: Bytes };
type DatosApertura = {
  registro: RegistroInvitacion; fragmento: FragmentoEnlace; estado: EstadoReceptor; entrega: EntregaSellada; ahora: number;
};

/** @internal El paso 6 tal cual, con la firma y el sellado segun `modo`: lo comparten `abrir` y respaldo.ts. */
export async function abrirCon(p: DatosApertura, modo: ModoApertura): Promise<Bytes> {
  let kAprob: Bytes | null = null;
  let K: Bytes | null = null;
  try {
    return await abrirInterno(p, modo, (k) => { kAprob = k; }, (k) => { K = k; });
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
  p: DatosApertura,
  modo: ModoApertura,
  verK: (k: Bytes) => void,
  verKK: (k: Bytes) => void,
): Promise<Bytes> {
  const { registro, fragmento, estado, entrega } = p;
  const h = huella(registro.emisorPublica);
  if (!igualesBytes(h, fragmento.huellaEmisor)) throw new ErrorAprobacion("huella");
  const A = construirA(registro, estado.publica);
  if (
    entrega.version !== 1 || !igualesBytes(A, entrega.aprobado) || !modo.firmaValida(A)
  ) {
    throw new ErrorAprobacion("firma");
  }
  if (p.ahora / 1000 >= registro.vence) throw new ErrorServidor("vencida");
  if (entrega.enc.length !== 32 || entrega.ct.length !== 48) throw new ErrorAprobacion("otro-dispositivo");
  let kAprob: Bytes;
  try {
    kAprob = await hpkeAbrir(estado.par, entrega.enc, modo.info(), modo.aad(A), entrega.ct);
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
  return m;
}
