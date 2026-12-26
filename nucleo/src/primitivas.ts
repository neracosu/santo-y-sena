// Primitivas del protocolo: envolturas finas sobre librerias estandar.
// Ninguna primitiva propia. Parametros segun protocolo/ESPECIFICACION.md seccion 3.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 as sha256Noble } from "@noble/hashes/sha2.js";
import { hkdf as hkdfNoble } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { CipherSuite } from "@hpke/core";
import { DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/dhkem-x25519";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";

import { ErrorCifrado } from "./errores.js";
import { fuenteFijada } from "./azar-interno.js";

export type Bytes = Uint8Array;

// ---------- azar ----------

/** n bytes del CSPRNG del sistema (o de la fuente fijada en pruebas). */
export function azar(n: number): Bytes {
  const fijada = fuenteFijada();
  if (fijada) {
    const r = fijada(n);
    if (r.length !== n) throw new Error("fuente de azar devolvio largo incorrecto");
    return r;
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) {
    globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  }
  return out;
}

// ---------- hash y derivacion ----------

/** Concatenacion de bytes, sin separadores (spec seccion 3, `||`). */
export function concatenar(...partes: Bytes[]): Bytes {
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** SHA-256 de la concatenacion de las partes. */
export function sha256(...partes: Bytes[]): Bytes {
  return sha256Noble(concatenar(...partes));
}

/** HKDF-SHA256 (RFC 5869). `info` cadena se codifica en UTF-8; tambien acepta bytes crudos (vectores RFC). */
export function hkdf(ikm: Bytes, salt: Bytes, info: string | Bytes, largo: number): Bytes {
  const infoBytes = typeof info === "string" ? new TextEncoder().encode(info) : info;
  return hkdfNoble(sha256Noble, ikm, salt, infoBytes, largo);
}

/** HMAC-SHA256 (RFC 2104). */
export function hmacSha256(k: Bytes, m: Bytes): Bytes {
  return hmac(sha256Noble, k, m);
}

// ---------- AEAD del secreto: XChaCha20-Poly1305 ----------

export { ErrorCifrado };

export function cifrar(k: Bytes, texto: Bytes, aad: Bytes): { nonce: Bytes; cifrado: Bytes } {
  const nonce = azar(24);
  return { nonce, cifrado: cifrarConNonce(k, nonce, texto, aad) };
}

/** Con el nonce (24 bytes) puesto por quien llama, que responde de no repetirlo nunca con la misma llave. */
export function cifrarConNonce(k: Bytes, nonce: Bytes, texto: Bytes, aad: Bytes): Bytes {
  return xchacha20poly1305(k, nonce, aad).encrypt(texto);
}

export function descifrar(k: Bytes, nonce: Bytes, cifrado: Bytes, aad: Bytes): Bytes {
  return descifrarConNonce(k, nonce, cifrado, aad);
}

export function descifrarConNonce(k: Bytes, nonce: Bytes, cifrado: Bytes, aad: Bytes): Bytes {
  try {
    return xchacha20poly1305(k, nonce, aad).decrypt(cifrado);
  } catch {
    throw new ErrorCifrado();
  }
}

// ---------- firmas: Ed25519 puro, verificacion estricta ----------

export function firmaNueva(): { publica: Bytes; privada: Bytes } {
  const privada = azar(32);
  return { publica: ed25519.getPublicKey(privada), privada };
}

export function firmar(privada: Bytes, mensaje: Bytes): Bytes {
  return ed25519.sign(mensaje, privada);
}

/** Estricta: rechaza S >= L, codificaciones no canonicas y claves de orden pequeno. Nunca lanza. */
export function verificar(publica: Bytes, mensaje: Bytes, firma: Bytes): boolean {
  try {
    if (publica.length !== 32 || firma.length !== 64) return false;
    if (ed25519.Point.fromBytes(publica, false).isSmallOrder()) return false;
    return ed25519.verify(firma, mensaje, publica, { zip215: false });
  } catch {
    return false;
  }
}

// ---------- HPKE (RFC 9180, modo base): 0x0020 / 0x0001 / 0x0003 ----------

function suite(): CipherSuite {
  return new CipherSuite({
    kem: new DhkemX25519HkdfSha256(),
    kdf: new HkdfSha256(),
    aead: new Chacha20Poly1305(),
  });
}

async function parAPublica(s: CipherSuite, par: CryptoKeyPair): Promise<{ publica: Bytes; par: CryptoKeyPair }> {
  return { publica: new Uint8Array(await s.kem.serializePublicKey(par.publicKey)), par };
}

export async function hpkeNuevo(): Promise<{ publica: Bytes; par: CryptoKeyPair }> {
  const s = suite();
  return parAPublica(s, await s.kem.generateKeyPair());
}

/** Par determinista a partir de ikm (KEM DeriveKeyPair); para vectores de prueba. */
export async function hpkeNuevoDesde(ikm: Bytes): Promise<{ publica: Bytes; par: CryptoKeyPair }> {
  const s = suite();
  return parAPublica(s, await s.kem.deriveKeyPair(ikm));
}

export async function hpkeSellar(pk: Bytes, info: Bytes, aad: Bytes, texto: Bytes): Promise<{ enc: Bytes; ct: Bytes }> {
  const s = suite();
  const recipientPublicKey = await s.kem.deserializePublicKey(pk);
  const r = await s.seal({ recipientPublicKey, info }, texto, aad);
  return { enc: new Uint8Array(r.enc), ct: new Uint8Array(r.ct) };
}

export async function hpkeAbrir(par: CryptoKeyPair, enc: Bytes, info: Bytes, aad: Bytes, ct: Bytes): Promise<Bytes> {
  const s = suite();
  return new Uint8Array(await s.open({ recipientKey: par, enc, info }, ct, aad));
}

// ---------- HPKE modo auth (0x02, RFC 9180 seccion 5.1.3), misma suite (spec seccion 11.2) ----------

export async function hpkeSellarAuth(
  pk: Bytes, parEmisor: CryptoKeyPair, info: Bytes, aad: Bytes, texto: Bytes,
): Promise<{ enc: Bytes; ct: Bytes }> {
  const s = suite();
  const recipientPublicKey = await s.kem.deserializePublicKey(pk);
  const r = await s.seal({ recipientPublicKey, senderKey: parEmisor, info }, texto, aad);
  return { enc: new Uint8Array(r.enc), ct: new Uint8Array(r.ct) };
}

export async function hpkeAbrirAuth(
  par: CryptoKeyPair, pkEmisor: Bytes, enc: Bytes, info: Bytes, aad: Bytes, ct: Bytes,
): Promise<Bytes> {
  const s = suite();
  const senderPublicKey = await s.kem.deserializePublicKey(pkEmisor);
  return new Uint8Array(await s.open({ recipientKey: par, enc, info, senderPublicKey }, ct, aad));
}

// ---------- base64url sin relleno, canonico ----------

const ALFABETO: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function b64u(b: Bytes): string {
  let s = "";
  let i = 0;
  for (; i + 3 <= b.length; i += 3) {
    const v = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    s += ALFABETO.charAt(v >> 18) + ALFABETO.charAt((v >> 12) & 63) + ALFABETO.charAt((v >> 6) & 63) + ALFABETO.charAt(v & 63);
  }
  const resto = b.length - i;
  if (resto === 1) {
    const v = b[i]! << 16;
    s += ALFABETO.charAt(v >> 18) + ALFABETO.charAt((v >> 12) & 63);
  } else if (resto === 2) {
    const v = (b[i]! << 16) | (b[i + 1]! << 8);
    s += ALFABETO.charAt(v >> 18) + ALFABETO.charAt((v >> 12) & 63) + ALFABETO.charAt((v >> 6) & 63);
  }
  return s;
}

/** Rechaza '=', caracteres fuera del alfabeto, longitud imposible (mod 4 == 1) y bits sobrantes distintos de cero. */
export function deB64u(s: string): Bytes {
  if (s.length % 4 === 1) throw new Error("base64url: longitud invalida");
  const vals: number[] = [];
  for (const c of s) {
    const v = ALFABETO.indexOf(c);
    if (v < 0) throw new Error("base64url: caracter invalido");
    vals.push(v);
  }
  const out: number[] = [];
  let i = 0;
  for (; i + 4 <= vals.length; i += 4) {
    const v = (vals[i]! << 18) | (vals[i + 1]! << 12) | (vals[i + 2]! << 6) | vals[i + 3]!;
    out.push(v >> 16, (v >> 8) & 255, v & 255);
  }
  const resto = vals.length - i;
  if (resto === 2) {
    const v = (vals[i]! << 18) | (vals[i + 1]! << 12);
    if (vals[i + 1]! & 15) throw new Error("base64url: bits finales no canonicos");
    out.push(v >> 16);
  } else if (resto === 3) {
    const v = (vals[i]! << 18) | (vals[i + 1]! << 12) | (vals[i + 2]! << 6);
    if (vals[i + 2]! & 3) throw new Error("base64url: bits finales no canonicos");
    out.push(v >> 16, (v >> 8) & 255);
  }
  return Uint8Array.from(out);
}
