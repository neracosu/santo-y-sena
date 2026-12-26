// Creacion de la invitacion (E) y formato del enlace. Ver protocolo/ESPECIFICACION.md secciones 3.2 y 4.
import { VERSION, ETIQUETA_SECRETO, MAX_SECRETO, VIGENCIA_INVITACION_MS, VIGENCIA_MAXIMA_MS } from "./constantes.js";
import { ErrorEnlace, ErrorSecreto, ErrorVigencia } from "./errores.js";
import { azar, b64u, deB64u, cifrar, hkdf, sha256, type Bytes } from "./primitivas.js";

export interface IdentidadEmisor { publica: Bytes; privada: Bytes }

/** Lo que se sube al servidor. creada/vence son segundos Unix (spec seccion 3). */
export interface RegistroInvitacion {
  version: 1;
  id: string; // 22 caracteres base64url (16 bytes)
  cifrado: Bytes;
  nonce: Bytes;
  emisorPublica: Bytes;
  creada: number;
  vence: number;
}

export interface FragmentoEnlace { kEnlace: Bytes; huellaEmisor: Bytes } // huella = 16 bytes
/** kAprob queda vacio (largo 0) cuando se olvida; fallos cuenta los intentos fallidos (spec seccion 7). */
export interface GuardadoEmisor {
  id: string;
  kAprob: Bytes;
  fallos: number;
  destruida: boolean;
  agotada: boolean; // true si la destruccion fue por el tope de fallos (si no, por acuse o vencimiento)
  vence: number; // segundos Unix, del guardado propio de E: S no puede alargarlo
  aprobadaPara: Bytes | null; // pk_R ya aprobada: una sola aprobacion por invitacion
  hashCifrado: Bytes; // SHA-256(nonce || c) del cifrado que creo E: el registro de S debe coincidir
  // Una sola solicitud activa por invitacion (spec seccion 7). n_E nace en recibirSolicitud, despues de C.
  solicitudActiva: SolicitudActiva | null;
  posiblementeFiltrada: boolean; // llego una 2.a solicitud con otra activa: avisar al usuario; liberarSolicitud lo limpia
}

/** C recibido, n_E generado por E al recibirlo y `desde` (ms) para la caducidad de 24 h. */
export interface SolicitudActiva { compromiso: Bytes; nE: Bytes; desde: number }

const LARGO_ID = 16;
const LARGO_CLAVE = 32;
const LARGO_HUELLA = 16;
const CHARS_ID = 22;
const CHARS_K = 43;
const CHARS_HUELLA = 22;

export function idCrudo(id: string): Bytes {
  let b: Bytes;
  try {
    b = deB64u(id);
  } catch {
    throw new Error("id invalido");
  }
  if (id.length !== CHARS_ID || b.length !== LARGO_ID) throw new Error("id invalido");
  return b;
}

/** cabecera = uint8(version) || id (16 crudos) || IK_E (32): 49 bytes. */
export function cabecera(version: number, id: string, emisorPublica: Bytes): Bytes {
  if (!Number.isInteger(version) || version < 0 || version > 255) throw new Error("version invalida");
  if (emisorPublica.length !== LARGO_CLAVE) throw new Error("clave publica invalida");
  const out = new Uint8Array(1 + LARGO_ID + LARGO_CLAVE);
  out[0] = version;
  out.set(idCrudo(id), 1);
  out.set(emisorPublica, 1 + LARGO_ID);
  return out;
}

/** SHA-256(IK_E)[0..16]. */
export function huella(publica: Bytes): Bytes {
  return sha256(publica).slice(0, LARGO_HUELLA);
}

/** `ahora` en milisegundos (Date.now()); el registro guarda segundos Unix. */
export function crearInvitacion(
  secreto: string,
  emisor: IdentidadEmisor,
  ahora: number,
  vigenciaMs: number = VIGENCIA_INVITACION_MS,
): { registro: RegistroInvitacion; fragmento: FragmentoEnlace; guardado: GuardadoEmisor } {
  return crearInvitacionBytes(new TextEncoder().encode(secreto), emisor, ahora, vigenciaMs);
}

/** Igual, con el secreto en bytes: un texto UTF-8 o el sobre de un archivo (archivo.ts). */
export function crearInvitacionBytes(
  m: Bytes,
  emisor: IdentidadEmisor,
  ahora: number,
  vigenciaMs: number = VIGENCIA_INVITACION_MS,
): { registro: RegistroInvitacion; fragmento: FragmentoEnlace; guardado: GuardadoEmisor } {
  if (m.length === 0) throw new ErrorSecreto("vacio");
  if (m.length > MAX_SECRETO) throw new ErrorSecreto("muy-grande");
  if (!Number.isFinite(vigenciaMs) || vigenciaMs <= 0) throw new ErrorVigencia("no-positiva");
  if (vigenciaMs > VIGENCIA_MAXIMA_MS) throw new ErrorVigencia("excede-maximo");

  const idBytes = azar(LARGO_ID);
  const kEnlace = azar(LARGO_CLAVE);
  const kAprob = azar(LARGO_CLAVE);
  const id = b64u(idBytes);

  const ikm = new Uint8Array(2 * LARGO_CLAVE);
  ikm.set(kEnlace, 0);
  ikm.set(kAprob, LARGO_CLAVE);
  const K = hkdf(ikm, idBytes, ETIQUETA_SECRETO, 32);
  const { nonce, cifrado } = cifrar(K, m, cabecera(VERSION, id, emisor.publica));

  const creada = Math.floor(ahora / 1000);
  const vence = creada + Math.floor(vigenciaMs / 1000);
  return {
    registro: { version: 1, id, cifrado, nonce, emisorPublica: emisor.publica, creada, vence },
    fragmento: { kEnlace, huellaEmisor: huella(emisor.publica) },
    guardado: {
      id, kAprob, fallos: 0, destruida: false, agotada: false, vence, aprobadaPara: null,
      hashCifrado: sha256(nonce, cifrado), solicitudActiva: null, posiblementeFiltrada: false,
    },
  };
}

/** <base>/i/<id>#<b64url(k_enlace)>.<b64url(huella)>; base sin barra final ni ruta. */
export function formatearEnlace(base: string, id: string, f: FragmentoEnlace): string {
  if (!/^https?:\/\/[^/?#\s]+$/.test(base)) throw new Error("base invalida: debe ser el origen, sin barra final");
  idCrudo(id);
  if (f.kEnlace.length !== LARGO_CLAVE || f.huellaEmisor.length !== LARGO_HUELLA) throw new Error("fragmento invalido");
  return `${base}/i/${id}#${b64u(f.kEnlace)}.${b64u(f.huellaEmisor)}`;
}

const RE_ENLACE = /^(https?:\/\/[^/?#\s]+)\/i\/([A-Za-z0-9_-]+)#([^#]*)$/;

/** Lectura estricta; cualquier desviacion lanza ErrorEnlace('incompleto'). */
export function leerEnlace(url: string): { id: string; fragmento: FragmentoEnlace } {
  try {
    const m = RE_ENLACE.exec(url);
    if (!m) throw new Error("forma");
    const [, , id, frag] = m as unknown as [string, string, string, string];
    const partes = frag.split(".");
    if (partes.length !== 2) throw new Error("punto");
    const [k, h] = partes as [string, string];
    if (id.length !== CHARS_ID || k.length !== CHARS_K || h.length !== CHARS_HUELLA) throw new Error("largo");
    idCrudo(id);
    const kEnlace = deB64u(k);
    const huellaEmisor = deB64u(h);
    if (kEnlace.length !== LARGO_CLAVE || huellaEmisor.length !== LARGO_HUELLA) throw new Error("largo");
    return { id, fragmento: { kEnlace, huellaEmisor } };
  } catch {
    throw new ErrorEnlace("incompleto");
  }
}
