// La puerta, entrega 2: entradas de miembros, vales firmados y alta de miembros.
// Formatos de bytes segun protocolo/ESPECIFICACION.md seccion 13 (13.1, 13.3, 13.4, 13.5 y 13.6).
import {
  ETIQUETA_ENTRAR, ETIQUETA_MIEMBRO, ETIQUETA_RELEVO, ETIQUETA_VALE, VIGENCIA_ENTRADA_MS, VIGENCIA_VALE_MS,
} from "./constantes.js";
import { ErrorLocal } from "./errores.js";
import {
  b64u, concatenar, deB64u, firmar, hkdf, hmacSha256, hpkeAbrir, hpkeSellar, sha256, verificar, type Bytes,
} from "./primitivas.js";

export {
  ETIQUETA_ENTRAR, ETIQUETA_MIEMBRO, ETIQUETA_VALE, VIGENCIA_ENTRADA_MS, VIGENCIA_VALE_MS,
};

// ---------- Tipos compartidos de la boveda (spec 13.1); los validadores viven en otro paquete ----------

/** dias 0 = domingo .. 6; "HH:MM" en la hora del servidor. */
export type Horario = { dias: number[]; desde: string; hasta: string };
export type Persona = {
  id: string; nombre: string; credId: string; spki: string; contador: number;
  sistemas: string[]; horario: Horario | null; maxMinutos: number | null /* 15..480 */; creada: string;
};
export type Reglas = {
  sensibles: string[]; descargas: "permitir" | "pedir" | "bloquear"; ritmoPorMin: number; salir: string | null;
};
/** Selectores CSS. */
export type RecetaEnsenada = { usuario: string; clave: string; boton: string; totp: string | null };
export type SistemaGuardado = {
  id: string; nombre: string; inicio: string; alias: string; permitidos: string[];
  plantilla: "cpanel" | "whm" | "wordpress" | null; entrada: "puerta" | "persona";
  reglas: Reglas; receta: RecetaEnsenada | null;
};

// ---------- ayudas de codificacion ----------

const codificador = new TextEncoder();
const utf8 = (s: string): Bytes => codificador.encode(s);
const decodificar = (b: Bytes): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

const mala = (detalle: string): ErrorLocal => new ErrorLocal("puerta", detalle);

function u64(n: number): Bytes {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function campo(x: Bytes): Bytes {
  if (x.length > 0xffff) throw mala("campo");
  return concatenar(Uint8Array.of(x.length >> 8, x.length & 255), x);
}

/** Lector estricto de campos `uint16_be(largo) ‖ bytes`. */
function lector(b: Bytes): { campo(): Bytes; fin(): boolean } {
  let o = 0;
  return {
    campo(): Bytes {
      if (o + 2 > b.length) throw mala("corto");
      const n = (b[o]! << 8) | b[o + 1]!;
      o += 2;
      if (o + n > b.length) throw mala("corto");
      const x = b.slice(o, o + n);
      o += n;
      return x;
    },
    fin: () => o === b.length,
  };
}

function leerU64(x: Bytes): number {
  if (x.length !== 8) throw mala("tiempo");
  const v = new DataView(x.buffer, x.byteOffset, 8).getBigUint64(0, false);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw mala("tiempo");
  return Number(v);
}

function tiempo(n: number, nombre: string): Bytes {
  if (!Number.isSafeInteger(n) || n < 0) throw mala(nombre);
  return u64(n);
}

/** UTF-8 que vuelve igual (rechaza sustitutos sueltos). */
function utf8Exacto(s: string, nombre: string, max: number, min = 0): Bytes {
  const b = utf8(s);
  let ida: string;
  try {
    ida = decodificar(b);
  } catch {
    throw mala(nombre);
  }
  if (ida !== s || b.length < min || b.length > max) throw mala(nombre);
  return b;
}

function exigirLargo(x: unknown, n: number, nombre: string): Bytes {
  if (!(x instanceof Uint8Array) || x.length !== n) throw mala(nombre);
  return x;
}

const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_DOMINIO = /^[a-z0-9.-]{1,253}$/;
const RE_IP = /^[0-9A-Fa-f:.]{2,45}$/;
const LARGO_SPKI = 91;

function validarCredId(x: unknown): Bytes {
  if (!(x instanceof Uint8Array) || x.length < 1 || x.length > 1023) throw mala("credId");
  return x;
}

// ---------- Entrada de un miembro (13.5) ----------

export type EntradaPuerta = {
  id: Bytes; // 16
  credId: Bytes; // 1 a 1023
  idSistema: string; // "" = portal
  desde: string; // hasta 255 bytes UTF-8
  elegido: number | null; // 10..99
  creada: number;
  vence: number; // creada + 120000
};

/** entradaCanonica = campo(idEntrada) ‖ campo(credId) ‖ campo(idSistema) ‖ campo(desde) ‖ campo(elegido) ‖ campo(creada) ‖ campo(vence). */
export function codificarEntrada(e: EntradaPuerta): Bytes {
  exigirLargo(e.id, 16, "id");
  validarCredId(e.credId);
  if (e.idSistema !== "" && (!RE_ID_SISTEMA.test(e.idSistema) || e.idSistema === "portal")) throw mala("idSistema");
  const desde = utf8Exacto(e.desde, "desde", 255, 1);
  let elegido: Bytes;
  if (e.elegido === null) elegido = new Uint8Array(0);
  else if (!Number.isInteger(e.elegido) || e.elegido < 10 || e.elegido > 99) throw mala("elegido");
  else elegido = Uint8Array.of(e.elegido);
  const creada = tiempo(e.creada, "creada");
  if (!Number.isSafeInteger(e.vence) || e.vence !== e.creada + VIGENCIA_ENTRADA_MS) throw mala("vence");
  return concatenar(
    ...[e.id, e.credId, utf8(e.idSistema), desde, elegido, creada, u64(e.vence)].map(campo),
  );
}

/** reto = SHA-256("SyS v1 entrar" ‖ entradaCanonica): el `challenge` que firma la passkey del miembro. */
export function retoEntrada(e: EntradaPuerta): Bytes {
  return sha256(utf8(ETIQUETA_ENTRAR), codificarEntrada(e));
}

// ---------- Vale firmado (13.6) ----------

export type Vale = {
  id: Bytes; // 16
  host: string;
  idPersona: string;
  idSistema: string; // "" = portal
  ip: string;
  vence: number;
  tope: number;
};

function codificarVale(v: Vale): Bytes {
  exigirLargo(v.id, 16, "id");
  if (!RE_DOMINIO.test(v.host)) throw mala("host");
  if (!RE_ID_PERSONA.test(v.idPersona)) throw mala("idPersona");
  if (v.idSistema !== "" && (!RE_ID_SISTEMA.test(v.idSistema) || v.idSistema === "portal")) throw mala("idSistema");
  if (!RE_IP.test(v.ip)) throw mala("ip");
  const vence = tiempo(v.vence, "vence");
  const tope = tiempo(v.tope, "tope");
  return concatenar(...[v.id, utf8(v.host), utf8(v.idPersona), utf8(v.idSistema), utf8(v.ip), vence, tope].map(campo));
}

/** vf = base64url(valeCanonico) ‖ "." ‖ base64url(Ed25519(privada, "SyS v1 vale" ‖ valeCanonico)). */
export function firmarVale(privada: Bytes, v: Vale): string {
  const canonico = codificarVale(v);
  return `${b64u(canonico)}.${b64u(firmar(privada, concatenar(utf8(ETIQUETA_VALE), canonico)))}`;
}

/** Devuelve el vale si la forma es canonica y la firma verifica; null en cualquier otro caso. Nunca lanza. */
export function abrirVale(publica: Bytes, vf: string): Vale | null {
  try {
    if (typeof vf !== "string") return null;
    const partes = vf.split(".");
    if (partes.length !== 2) return null;
    const canonico = deB64u(partes[0]!);
    const firma = deB64u(partes[1]!);
    if (!verificar(publica, concatenar(utf8(ETIQUETA_VALE), canonico), firma)) return null;
    const l = lector(canonico);
    const id = l.campo();
    const host = decodificar(l.campo());
    const idPersona = decodificar(l.campo());
    const idSistema = decodificar(l.campo());
    const ip = decodificar(l.campo());
    const vence = leerU64(l.campo());
    const tope = leerU64(l.campo());
    if (!l.fin()) return null;
    const v: Vale = { id, host, idPersona, idSistema, ip, vence, tope };
    // la forma canonica es unica: lo que no vuelve igual a sus bytes no es un vale
    const otra = codificarVale(v);
    if (otra.length !== canonico.length || otra.some((x, i) => x !== canonico[i])) return null;
    return v;
  } catch {
    return null;
  }
}

// ---------- Alta de un miembro (13.4) ----------

function transcripcionAlta(idInv: Bytes, spki: Bytes, credId: Bytes): Bytes {
  exigirLargo(idInv, 16, "idInv");
  exigirLargo(spki, LARGO_SPKI, "spki");
  validarCredId(credId);
  return concatenar(idInv, spki, credId);
}

/** mac = HMAC-SHA256(secreto, "SyS v1 miembro" ‖ idInv ‖ spki ‖ credId). */
export function macAlta(secreto: Bytes, idInv: Bytes, spki: Bytes, credId: Bytes): Bytes {
  exigirLargo(secreto, 32, "secreto");
  return hmacSha256(secreto, concatenar(utf8(ETIQUETA_MIEMBRO), transcripcionAlta(idInv, spki, credId)));
}

/** codigo = uint32_be(HKDF(secreto, SHA-256(transcripcion), "SyS v1 miembro", 4)) mod 10^6, con 6 digitos. */
export function codigoAlta(secreto: Bytes, idInv: Bytes, spki: Bytes, credId: Bytes): string {
  exigirLargo(secreto, 32, "secreto");
  const t = transcripcionAlta(idInv, spki, credId);
  const h = hkdf(secreto, sha256(t), ETIQUETA_MIEMBRO, 4);
  const n = new DataView(h.buffer, h.byteOffset, 4).getUint32(0, false);
  return String(n % 1_000_000).padStart(6, "0");
}

/** https://app.santoysena.app/app/#m=<idInv>.<secreto>.<pkAgente>.<dominio> */
export function enlaceMiembro(idInv: Bytes, secreto: Bytes, pkAgente: Bytes, dominio: string): string {
  exigirLargo(idInv, 16, "idInv");
  exigirLargo(secreto, 32, "secreto");
  exigirLargo(pkAgente, 32, "pkAgente");
  if (!RE_DOMINIO.test(dominio)) throw mala("dominio");
  return `https://app.santoysena.app/app/#m=${b64u(idInv)}.${b64u(secreto)}.${b64u(pkAgente)}.${dominio}`;
}

/**
 * Lee el fragmento `#m=...` o la URL completa. Estricto: exactamente un `#`, `m=`, los tres base64url canonicos
 * (22, 43 y 43 caracteres) y un dominio en minusculas. Cualquier desviacion es null.
 */
export function leerEnlaceMiembro(
  hash: string,
): { idInv: Bytes; secreto: Bytes; pkAgente: Bytes; dominio: string } | null {
  try {
    if (typeof hash !== "string") return null;
    const partes = hash.split("#");
    if (partes.length !== 2) return null;
    const antes = partes[0]!;
    if (antes !== "" && antes !== "https://app.santoysena.app/app/") return null;
    const frag = partes[1]!;
    if (!frag.startsWith("m=")) return null;
    const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})\.([a-z0-9.-]{1,253})$/.exec(frag.slice(2));
    if (!m) return null;
    const idInv = deB64u(m[1]!);
    const secreto = deB64u(m[2]!);
    const pkAgente = deB64u(m[3]!);
    if (idInv.length !== 16 || secreto.length !== 32 || pkAgente.length !== 32) return null;
    return { idInv, secreto, pkAgente, dominio: m[4]! };
  } catch {
    return null;
  }
}

const infoAlta = (idInv: Bytes): Bytes => concatenar(utf8(ETIQUETA_MIEMBRO), idInv);

/** HPKE.SealBase(pkAgente, info = "SyS v1 miembro" ‖ idInv, aad vacio, campo(spki) ‖ campo(credId) ‖ campo(mac) ‖ campo(dominio)). */
export async function sellarAlta(
  pkAgente: Bytes,
  a: { idInv: Bytes; spki: Bytes; credId: Bytes; mac: Bytes; dominio: string },
): Promise<{ enc: Bytes; ct: Bytes }> {
  exigirLargo(a.idInv, 16, "idInv");
  exigirLargo(a.spki, LARGO_SPKI, "spki");
  validarCredId(a.credId);
  exigirLargo(a.mac, 32, "mac");
  if (!RE_DOMINIO.test(a.dominio)) throw mala("dominio");
  const texto = concatenar(...[a.spki, a.credId, a.mac, utf8(a.dominio)].map(campo));
  return hpkeSellar(pkAgente, infoAlta(a.idInv), new Uint8Array(0), texto);
}

/** Abre el alta con el `idInv` de la invitacion. null si no abre o la forma falla (sin bytes de mas). Nunca lanza. */
export async function abrirAlta(
  parAgente: CryptoKeyPair, idInv: Bytes, enc: Bytes, ct: Bytes,
): Promise<{ spki: Bytes; credId: Bytes; mac: Bytes; dominio: string } | null> {
  try {
    if (!(idInv instanceof Uint8Array) || idInv.length !== 16) return null;
    const texto = await hpkeAbrir(parAgente, enc, infoAlta(idInv), new Uint8Array(0), ct);
    const l = lector(texto);
    const spki = l.campo();
    const credId = l.campo();
    const mac = l.campo();
    const dominio = decodificar(l.campo());
    if (!l.fin()) return null;
    if (spki.length !== LARGO_SPKI || credId.length < 1 || credId.length > 1023 || mac.length !== 32) return null;
    if (!RE_DOMINIO.test(dominio)) return null;
    return { spki, credId, mac, dominio };
  } catch {
    return null;
  }
}

// ---------- Panel del dueno (13.3) ----------

/** bytesPanel = "SyS v1 relevo" ‖ uint64_be(ts) ‖ campo("panel") ‖ campo(UTF-8(cuerpo)): lo que firma la llave de lectura. */
export function bytesPanel(ts: number, cuerpo: string): Bytes {
  return concatenar(utf8(ETIQUETA_RELEVO), tiempo(ts, "ts"), campo(utf8("panel")), campo(utf8Exacto(cuerpo, "cuerpo", 0xffff)));
}
