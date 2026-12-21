// Aprobacion local v1 (fase 1b): solicitud, codigo de emparejamiento y verificacion de la asercion WebAuthn.
// Formatos de bytes segun protocolo/ESPECIFICACION.md seccion 11 (11.4, 11.5 y 11.7).
import { p256 } from "@noble/curves/nist.js";
import {
  ETIQUETA_APROBAR_LOCAL, ETIQUETA_EMPAREJAR, ORIGEN, RP_ID, VIGENCIA_LOCAL_MS,
} from "./constantes.js";
import { ErrorLocal } from "./errores.js";
import { concatenar, deB64u, hkdf, hmacSha256, sha256, type Bytes } from "./primitivas.js";

export { ORIGEN, RP_ID, VIGENCIA_LOCAL_MS };

const codificador = new TextEncoder();
const utf8 = (s: string): Bytes => codificador.encode(s);
// fatal: rechaza UTF-8 invalido; ignoreBOM: no come un BOM inicial (los bytes deben volver iguales)
const decodificar = (b: Bytes): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

/** Comparacion en tiempo constante (para largos iguales; largos distintos dan false). */
export function igualesTiempoConstante(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

// ---------- Solicitud (spec 11.5) ----------

export type TipoSolicitud =
  | "desbloquear" | "permiso" | "agregar" | "generar" | "persona" | "sistema" | "jornada" | "ruta-web"
  | "politica" | "tope" | "uso";
const TIPOS: readonly TipoSolicitud[] = [
  "desbloquear", "permiso", "agregar", "generar", "persona", "sistema", "jornada", "ruta-web",
  "politica", "tope", "uso",
];

export type Solicitud = {
  id: Bytes; // 16
  tipo: TipoSolicitud;
  detalle: string; // objeto JSON
  quien: string;
  pkEfimera: Bytes; // 32 en desbloquear, 0 en los demas
  creada: number; // ms Unix
  vence: number; // ms Unix, creada + 300000
};

const malaSolicitud = (detalle: string): ErrorLocal => new ErrorLocal("solicitud", detalle);

function u16(n: number): Bytes {
  return Uint8Array.of(n >> 8, n & 255);
}

function u64(n: number): Bytes {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function campo(x: Bytes): Bytes {
  return concatenar(u16(x.length), x);
}

/** Texto que vuelve igual tras UTF-8 (rechaza sustitutos sueltos, que TextEncoder cambiaria). */
function utf8Exacto(s: string, nombre: string): Bytes {
  const b = utf8(s);
  if (decodificar(b) !== s) throw malaSolicitud(nombre);
  return b;
}

function validarDetalle(texto: string): void {
  let v: unknown;
  try {
    v = JSON.parse(texto);
  } catch {
    throw malaSolicitud("detalle");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw malaSolicitud("detalle");
}

function validarTiempos(creada: number, vence: number): void {
  if (!Number.isSafeInteger(creada) || creada < 0) throw malaSolicitud("creada");
  if (!Number.isSafeInteger(vence) || vence !== creada + VIGENCIA_LOCAL_MS) throw malaSolicitud("vence");
}

/** Valida todo lo que exige la tabla de 11.5. Devuelve los bytes de cada campo. */
function validar(s: Solicitud): Bytes[] {
  if (!(s.id instanceof Uint8Array) || s.id.length !== 16) throw malaSolicitud("id");
  if (!TIPOS.includes(s.tipo)) throw malaSolicitud("tipo");
  const detalle = utf8Exacto(s.detalle, "detalle");
  if (detalle.length < 2 || detalle.length > 4096) throw malaSolicitud("detalle");
  validarDetalle(s.detalle);
  const quien = utf8Exacto(s.quien, "quien");
  if (quien.length < 1 || quien.length > 255) throw malaSolicitud("quien");
  const largoPk = s.tipo === "desbloquear" ? 32 : 0;
  if (!(s.pkEfimera instanceof Uint8Array) || s.pkEfimera.length !== largoPk) throw malaSolicitud("pk_efimera");
  validarTiempos(s.creada, s.vence);
  return [s.id, utf8(s.tipo), detalle, quien, s.pkEfimera, u64(s.creada), u64(s.vence)];
}

/** solicitudCanonica = campo(id) ‖ campo(tipo) ‖ campo(detalle) ‖ campo(quien) ‖ campo(pk_efimera) ‖ campo(creada) ‖ campo(vence). */
export function codificarSolicitud(s: Solicitud): Bytes {
  return concatenar(...validar(s).map(campo));
}

/** Lee una solicitud canonica. Lanza ErrorLocal si sobra, falta o no cumple la tabla de 11.5. */
export function decodificarSolicitud(b: Bytes): Solicitud {
  let o = 0;
  const leer = (nombre: string): Bytes => {
    if (o + 2 > b.length) throw malaSolicitud(nombre);
    const n = (b[o]! << 8) | b[o + 1]!;
    o += 2;
    if (o + n > b.length) throw malaSolicitud(nombre);
    const x = b.slice(o, o + n);
    o += n;
    return x;
  };
  const id = leer("id");
  const tipoB = leer("tipo");
  const detalleB = leer("detalle");
  const quienB = leer("quien");
  const pkEfimera = leer("pk_efimera");
  const creadaB = leer("creada");
  const venceB = leer("vence");
  if (o !== b.length) throw malaSolicitud("sobrante");
  if (creadaB.length !== 8 || venceB.length !== 8) throw malaSolicitud("tiempos");

  let tipo: string, detalle: string, quien: string;
  try {
    tipo = decodificar(tipoB);
    detalle = decodificar(detalleB);
    quien = decodificar(quienB);
  } catch {
    throw malaSolicitud("utf8");
  }
  const leerU64 = (x: Bytes, nombre: string): number => {
    const v = new DataView(x.buffer, x.byteOffset, 8).getBigUint64(0, false);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw malaSolicitud(nombre);
    return Number(v);
  };
  const s: Solicitud = {
    id,
    tipo: tipo as TipoSolicitud,
    detalle,
    quien,
    pkEfimera,
    creada: leerU64(creadaB, "creada"),
    vence: leerU64(venceB, "vence"),
  };
  validar(s);
  return s;
}

/** challenge = SHA-256("SyS v1 aprobar-local" ‖ solicitudCanonica), sobre los bytes tal cual. */
export function retoDeCanonica(canonica: Bytes): Bytes {
  return sha256(utf8(ETIQUETA_APROBAR_LOCAL), canonica);
}

export function retoDe(s: Solicitud): Bytes {
  return retoDeCanonica(codificarSolicitud(s));
}

// ---------- Emparejamiento (spec 11.4) ----------

/** Prefijo SPKI DER fijo de una clave P-256 sin comprimir (26 bytes; luego el punto de 65). */
export const PREFIJO_SPKI_P256 = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce,
  0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);
export const LARGO_SPKI_P256 = 91;

/** Punto sin comprimir (65 bytes) de un SPKI P-256, o null si el formato no es exactamente ese. No valida la curva. */
export function puntoDeSpki(spki: Bytes): Bytes | null {
  if (spki.length !== LARGO_SPKI_P256) return null;
  if (!igualesTiempoConstante(spki.subarray(0, PREFIJO_SPKI_P256.length), PREFIJO_SPKI_P256)) return null;
  const punto = spki.slice(PREFIJO_SPKI_P256.length);
  return punto[0] === 0x04 ? punto : null;
}

/** SPKI P-256 con el formato exacto y un punto que esta en la curva (una passkey usable). */
export function spkiP256Valido(spki: Bytes): boolean {
  const punto = puntoDeSpki(spki);
  if (!punto) return false;
  try {
    p256.Point.fromBytes(punto).assertValidity();
    return true;
  } catch {
    return false;
  }
}

export type PartesEmparejar = {
  idSesion: Bytes; // 16
  pkAgente: Bytes; // 32
  spki: Bytes; // 91
  credId: Bytes; // 1 a 1023
  pkLecturaX25519: Bytes; // 32
  pkLecturaP256: Bytes; // 65
  pkEntregaX25519: Bytes; // 32
};

/** transcripcion = idSesion ‖ pkAgente ‖ spkiPasskey ‖ credId ‖ pkLecturaX25519 ‖ pkLecturaP256 ‖ pkEntregaX25519. */
export function transcripcionEmparejar(p: PartesEmparejar): Bytes {
  const largos: [Bytes, number, string][] = [
    [p.idSesion, 16, "sesion"],
    [p.pkAgente, 32, "pkAgente"],
    [p.pkLecturaX25519, 32, "pkLecturaX25519"],
    [p.pkLecturaP256, 65, "pkLecturaP256"],
    [p.pkEntregaX25519, 32, "pkEntregaX25519"],
  ];
  for (const [x, n, nombre] of largos) if (x.length !== n) throw new ErrorLocal("emparejar", nombre);
  if (p.credId.length < 1 || p.credId.length > 1023) throw new ErrorLocal("emparejar", "credId");
  if (!spkiP256Valido(p.spki)) throw new ErrorLocal("emparejar", "spki");
  return concatenar(p.idSesion, p.pkAgente, p.spki, p.credId, p.pkLecturaX25519, p.pkLecturaP256, p.pkEntregaX25519);
}

/** mac = HMAC-SHA256(clave = secreto, mensaje = transcripcion). Comparar con igualesTiempoConstante. */
export function macEmparejar(secreto: Bytes, transcripcion: Bytes): Bytes {
  if (secreto.length !== 32) throw new ErrorLocal("emparejar", "secreto");
  return hmacSha256(secreto, transcripcion);
}

/** h = HKDF-SHA256(secreto, SHA-256(transcripcion), "SyS v1 emparejar", 4); codigo = uint32_be(h) mod 10^6, 6 digitos. */
export function codigoEmparejar(secreto: Bytes, transcripcion: Bytes): string {
  if (secreto.length !== 32) throw new ErrorLocal("emparejar", "secreto");
  const h = hkdf(secreto, sha256(transcripcion), ETIQUETA_EMPAREJAR, 4);
  const n = new DataView(h.buffer, h.byteOffset, 4).getUint32(0, false);
  return String(n % 1_000_000).padStart(6, "0");
}

// ---------- Asercion WebAuthn (spec 11.7, reglas 2 a 5) ----------

export type Asercion = { credId: Bytes; authenticatorData: Bytes; clientDataJSON: Bytes; firma: Bytes /* DER */ };

export type MotivoAsercion = "firma" | "rp" | "marcas" | "tipo" | "origen" | "reto" | "contador";

/**
 * Verifica una asercion contra la passkey guardada (spki) y el challenge esperado.
 * No comprueba credId (eso es del agente: buscar el telefono por credId y pasar su spki).
 * En ok, `contador` es el valor a guardar: el recibido, o el previo si el recibido es 0.
 */
export function verificarAsercion(
  a: Asercion,
  o: { spki: Bytes; reto: Bytes; rpId: string; origen: string; contadorPrevio: number },
): { ok: true; contador: number } | { ok: false; motivo: MotivoAsercion } {
  const ad = a.authenticatorData;
  if (ad.length < 37) return { ok: false, motivo: "rp" };

  // regla 2: firma ES256 (DER tal cual; se admite S alto, como lo dan los autenticadores)
  const punto = puntoDeSpki(o.spki);
  if (!punto) return { ok: false, motivo: "firma" };
  let firmaOk = false;
  try {
    const mensaje = sha256(ad, sha256(a.clientDataJSON));
    firmaOk = p256.verify(a.firma, mensaje, punto, { format: "der", prehash: false, lowS: false });
  } catch {
    firmaOk = false;
  }
  if (!firmaOk) return { ok: false, motivo: "firma" };

  // regla 3: rpIdHash y marcas UP (0x01) y UV (0x04)
  if (!igualesTiempoConstante(ad.subarray(0, 32), sha256(utf8(o.rpId)))) return { ok: false, motivo: "rp" };
  const marcas = ad[32]!;
  if ((marcas & 0x01) === 0 || (marcas & 0x04) === 0) return { ok: false, motivo: "marcas" };

  // regla 4: clientDataJSON
  let cliente: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(decodificar(a.clientDataJSON));
    if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, motivo: "tipo" };
    cliente = v as Record<string, unknown>;
  } catch {
    return { ok: false, motivo: "tipo" };
  }
  if (cliente.type !== "webauthn.get") return { ok: false, motivo: "tipo" };
  if (cliente.origin !== o.origen) return { ok: false, motivo: "origen" };
  if ("crossOrigin" in cliente && cliente.crossOrigin !== false) return { ok: false, motivo: "origen" };
  if ("topOrigin" in cliente) return { ok: false, motivo: "origen" };
  if (typeof cliente.challenge !== "string") return { ok: false, motivo: "reto" };
  let reto: Bytes;
  try {
    reto = deB64u(cliente.challenge);
  } catch {
    return { ok: false, motivo: "reto" };
  }
  if (!igualesTiempoConstante(reto, o.reto)) return { ok: false, motivo: "reto" };

  // regla 5: contador
  const contador = new DataView(ad.buffer, ad.byteOffset + 33, 4).getUint32(0, false);
  if (contador === 0) return { ok: true, contador: o.contadorPrevio };
  if (contador <= o.contadorPrevio) return { ok: false, motivo: "contador" };
  return { ok: true, contador };
}

// ---------- textos que ve la persona ----------

/**
 * Caracteres que en pantalla podrian dar vuelta o esconder parte de un texto: marcas de direccion (U+061C,
 * U+200E, U+200F, U+202A-202E, U+2066-2069), invisibles de ancho cero (U+200B-200D, U+FEFF), separadores de
 * linea y parrafo (U+2028, U+2029) y controles C0, DEL y C1. Una sola lista para el agente, la CLI y la PWA.
 */
export const CARACTERES_ENGANOSOS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

export function tieneEnganosos(t: string): boolean {
  return CARACTERES_ENGANOSOS.test(t);
}
