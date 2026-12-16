import { createHash, createPrivateKey, randomBytes, type webcrypto } from 'node:crypto';
import ssh2 from 'ssh2';
import type { ParsedKey } from 'ssh2';
import { ErrorCli } from './comun.js';

const { utils } = ssh2;

/** Huella como la imprime ssh-keygen -l: SHA256 del blob de la llave publica, base64 sin relleno. */
export function huellaSha256(blobBase64: string): string {
  const h = createHash('sha256').update(Buffer.from(blobBase64, 'base64')).digest('base64');
  return 'SHA256:' + h.replace(/=+$/, '');
}

export type LineaHost = { linea: string; tipo: string; huella: string };

/** Lineas utiles de la salida de ssh-keyscan («host tipo base64»); ignora comentarios. */
export function lineasKeyscan(salida: string): LineaHost[] {
  const r: LineaHost[] = [];
  for (const l of salida.split('\n')) {
    const t = l.trim();
    if (t === '' || t.startsWith('#') || t.startsWith('@')) continue;
    const c = t.split(/\s+/);
    if (c.length < 3 || !/^[A-Za-z0-9+/]+={0,2}$/.test(c[2]!)) continue;
    r.push({ linea: `${c[0]} ${c[1]} ${c[2]}`, tipo: c[1]!, huella: huellaSha256(c[2]!) });
  }
  return r;
}

// ---- llave privada ----

function cadena(b: Buffer): Buffer {
  const l = Buffer.alloc(4);
  l.writeUInt32BE(b.length);
  return Buffer.concat([l, b]);
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

// mpint de SSH: entero sin signo big-endian, sin ceros a la izquierda y con un 0 si el bit alto esta puesto
function mpint(b64url: string | undefined): Buffer {
  if (b64url === undefined) throw new ErrorCli('La llave RSA está incompleta.');
  let b = Buffer.from(b64url, 'base64url');
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  if (b.length > 0 && (b[0]! & 0x80) !== 0) b = Buffer.concat([Buffer.from([0]), b]);
  return cadena(b);
}

/** Serializa una llave privada Ed25519 o RSA al formato «OPENSSH PRIVATE KEY» sin cifrar. */
export function aOpenSsh(k: ParsedKey): string {
  const jwk: webcrypto.JsonWebKey = createPrivateKey(k.getPrivatePEM()).export({ format: 'jwk' });
  const tipo = Buffer.from(k.type);
  let cuerpo: Buffer;
  if (k.type === 'ssh-ed25519') {
    const semilla = Buffer.from(jwk.d ?? '', 'base64url');
    const pub = Buffer.from(jwk.x ?? '', 'base64url');
    if (semilla.length !== 32 || pub.length !== 32) throw new ErrorCli('La llave Ed25519 está incompleta.');
    cuerpo = Buffer.concat([cadena(tipo), cadena(pub), cadena(Buffer.concat([semilla, pub]))]);
  } else if (k.type === 'ssh-rsa') {
    // orden de OpenSSH: n, e, d, iqmp (q^-1 mod p = qi de JWK), p, q
    cuerpo = Buffer.concat([cadena(tipo), mpint(jwk.n), mpint(jwk.e), mpint(jwk.d), mpint(jwk.qi), mpint(jwk.p), mpint(jwk.q)]);
  } else {
    throw new ErrorCli(`Tipo de llave no soportado (${k.type}); usa Ed25519 o RSA.`);
  }
  const chequeo = randomBytes(4);
  let privada = Buffer.concat([chequeo, chequeo, cuerpo, cadena(Buffer.alloc(0))]);
  const relleno: number[] = [];
  for (let i = 1; (privada.length + relleno.length) % 8 !== 0; i++) relleno.push(i);
  privada = Buffer.concat([privada, Buffer.from(relleno)]);
  const ninguno = cadena(Buffer.from('none'));
  const bin = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    ninguno,
    ninguno,
    cadena(Buffer.alloc(0)),
    u32(1),
    cadena(k.getPublicSSH()),
    cadena(privada),
  ]);
  const b64 = bin.toString('base64').replace(/.{1,70}/g, '$&\n');
  privada.fill(0);
  bin.fill(0);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}-----END OPENSSH PRIVATE KEY-----\n`;
}

function unaLlave(k: ParsedKey | ParsedKey[]): ParsedKey {
  if (Array.isArray(k)) {
    if (k.length !== 1) throw new ErrorCli('El texto trae más de una llave; pasa solo una.');
    return k[0]!;
  }
  return k;
}

/**
 * Lee la llave privada; si tiene frase propia la pide y la descifra. Devuelve la llave ya
 * descifrada en formato OpenSSH. Acepta Ed25519 y RSA; rechaza ECDSA con un mensaje claro.
 */
export async function prepararLlave(texto: string, pedirFrase: () => Promise<string>): Promise<string> {
  let k = utils.parseKey(texto);
  if (k instanceof Error && /passphrase/i.test(k.message)) {
    const frase = await pedirFrase();
    k = utils.parseKey(texto, frase);
    if (k instanceof Error) throw new ErrorCli('La frase de la llave no la abre.');
  }
  if (k instanceof Error) throw new ErrorCli('No se pudo leer la llave privada (formato no reconocido).');
  const llave = unaLlave(k);
  if (!llave.isPrivateKey()) throw new ErrorCli('Eso no es una llave privada.');
  if (llave.type.startsWith('ecdsa-'))
    throw new ErrorCli('Las llaves ECDSA no están soportadas. Usa una Ed25519 (ssh-keygen -t ed25519) o RSA.');
  if (llave.type !== 'ssh-ed25519' && llave.type !== 'ssh-rsa')
    throw new ErrorCli(`Tipo de llave no soportado (${llave.type}); usa Ed25519 o RSA.`);
  return aOpenSsh(llave);
}
