// Cifrado del telefono con WebCrypto (AES-256-GCM, ECDSA P-256) y las llaves X25519 de HPKE.
// Sirve igual en el navegador y en Node (pruebas).
import { azar, hkdf, hpkeNuevoDesde, type Bytes } from '@santo-y-sena/nucleo/primitivas';

const sutil = (): SubtleCrypto => globalThis.crypto.subtle;
const ab = (b: Bytes): ArrayBuffer => b.slice().buffer as ArrayBuffer;

/** Un cifrado guardado: nonce de 12 bytes al azar y texto cifrado con la etiqueta de GCM (aad vacio). */
export type Cifrado = { n: Bytes; c: Bytes };

/** Llave AES-GCM nueva, no exportable (la "llave del aparato", vive en IndexedDB). */
export function aesNueva(): Promise<CryptoKey> {
  return sutil().generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as Promise<CryptoKey>;
}

/** Importa 32 bytes como llave AES-GCM no exportable y pone los bytes en cero. */
export async function aesDesde(bytes: Bytes): Promise<CryptoKey> {
  try {
    return await sutil().importKey('raw', ab(bytes), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    bytes.fill(0);
  }
}

export async function cifrarAes(k: CryptoKey, texto: Bytes): Promise<Cifrado> {
  const n = azar(12);
  const c = new Uint8Array(await sutil().encrypt({ name: 'AES-GCM', iv: ab(n) }, k, ab(texto)));
  return { n, c };
}

export async function descifrarAes(k: CryptoKey, x: Cifrado): Promise<Bytes> {
  return new Uint8Array(await sutil().decrypt({ name: 'AES-GCM', iv: ab(x.n) }, k, ab(x.c)));
}

/** llavePrf = HKDF-SHA256(prf, salt vacio, "SyS v1 ktel", 32), como llave AES-GCM no exportable (11.3). */
export async function llavePrfDe(prf: Bytes): Promise<CryptoKey> {
  if (prf.length !== 32) throw new Error('prf no valido');
  return aesDesde(hkdf(prf, new Uint8Array(0), 'SyS v1 ktel', 32));
}

/** Par ECDSA P-256 no exportable (la llave de lectura que firma ante el relevo). */
export function p256Nueva(): Promise<CryptoKeyPair> {
  return sutil().generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as Promise<CryptoKeyPair>;
}

/** Punto sin comprimir (65 bytes) de la publica P-256. */
export async function publicaP256(k: CryptoKey): Promise<Bytes> {
  return new Uint8Array(await sutil().exportKey('raw', k));
}

/** ECDSA P-256 con SHA-256, firma IEEE P1363 (r ‖ s, 64 bytes). */
export async function firmarP256(k: CryptoKey, mensaje: Bytes): Promise<Bytes> {
  return new Uint8Array(await sutil().sign({ name: 'ECDSA', hash: 'SHA-256' }, k, ab(mensaje)));
}

/**
 * Par X25519 de HPKE. @hpke no acepta un CryptoKey X25519 de WebCrypto, asi que el par se deriva
 * (DeriveKeyPair de RFC 9180) de 32 bytes al azar; lo que se guarda, cifrado, son esos 32 bytes.
 */
export async function x25519Nueva(): Promise<{ ikm: Bytes; publica: Bytes }> {
  const ikm = azar(32);
  const { publica } = await hpkeNuevoDesde(ikm);
  return { ikm, publica };
}

export async function parX25519(ikm: Bytes): Promise<CryptoKeyPair> {
  return (await hpkeNuevoDesde(ikm)).par;
}
