// Lo que el relevo, el agente y la app comparten sobre los buzones: el id del buzon del telefono, la huella del codigo
// de alta y la prueba de alta del agente.
import { ETIQUETA_ALTA, ETIQUETA_BUZON, ETIQUETA_RELEVO } from "./constantes.js";
import { b64u, concatenar, deB64u, hpkeAbrirAuth, hpkeSellarAuth, sha256, type Bytes } from "./primitivas.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

/** info de HPKE de la prueba de alta: "SyS v1 relevo" ‖ "registro", como los demas mensajes del relevo. */
const infoRegistro = (): Bytes => concatenar(utf8(ETIQUETA_RELEVO), utf8("registro"));

/** Id del buzon de un telefono, atado a su llave de lectura P-256 (SEC1 sin comprimir, 65 bytes). */
export function idBuzonTelefono(pkLecturaP256: Bytes): string {
  if (pkLecturaP256.length !== 65 || pkLecturaP256[0] !== 4) throw new Error("llave P-256 no valida");
  return b64u(sha256(utf8(ETIQUETA_BUZON), pkLecturaP256));
}

/** Huella de un codigo de alta (16 bytes en base64url canonico): es lo unico que guarda el relevo. */
export function huellaAlta(codigo: string): string {
  // deB64u rechaza caracteres fuera del alfabeto y bits sobrantes
  if (codigo.length !== 22 || deB64u(codigo).length !== 16) throw new Error("codigo de alta no valido");
  return b64u(sha256(utf8(ETIQUETA_ALTA), utf8(codigo)));
}

/** Prueba de alta: el agente sella su llave Ed25519 hacia el relevo desde su llave X25519 (HPKE modo auth). Lanza si no mide 32 bytes. */
export async function sellarRegistro(
  pkRelevo: Bytes, parAgente: CryptoKeyPair, publicaEd: Bytes,
): Promise<{ enc: Bytes; ct: Bytes }> {
  if (publicaEd.length !== 32) throw new Error("la llave Ed25519 no mide 32 bytes");
  return hpkeSellarAuth(pkRelevo, parAgente, infoRegistro(), new Uint8Array(0), publicaEd);
}

/** La Ed25519 de la prueba de alta. Lanza si no la sello `pkAgente` para este relevo o si no mide 32 bytes. */
export async function abrirRegistro(
  parRelevo: CryptoKeyPair, pkAgente: Bytes, sobre: { enc: Bytes; ct: Bytes },
): Promise<Bytes> {
  const publicaEd = await hpkeAbrirAuth(parRelevo, pkAgente, sobre.enc, infoRegistro(), new Uint8Array(0), sobre.ct);
  if (publicaEd.length !== 32) throw new Error("la prueba de alta no trae una llave de 32 bytes");
  return publicaEd;
}
