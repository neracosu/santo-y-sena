// Emparejamiento del lado del agente (ESPECIFICACION.md 11.4): enlace, lectura del mensaje del telefono,
// codigo y sobre de K_tel. Sin estado ni E/S: lo usa agente.ts.
import {
  b64u, concatenar, deB64u, hpkeAbrir, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import {
  codigoEmparejar, igualesTiempoConstante, macEmparejar, PREFIJO_SPKI_P256, spkiP256Valido, transcripcionEmparejar,
} from '@santo-y-sena/nucleo/aprobacion-local';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const vacio = new Uint8Array(0);

export const ORIGEN_ENLACE = 'https://app.santoysena.app/app/';

export function enlaceEmparejar(idSesion: Bytes, pkAgente: Bytes, secreto: Bytes): string {
  return `${ORIGEN_ENLACE}#p=${b64u(idSesion)}.${b64u(pkAgente)}.${b64u(secreto)}`;
}

/** info de HPKE entre buzones: "SyS v1 relevo" ‖ ASCII(t) [‖ extra] (11.8). */
export function infoRelevo(t: string, extra: Bytes = vacio): Bytes {
  return concatenar(utf8('SyS v1 relevo'), utf8(t), extra);
}

export type MensajeEmparejar = {
  sesion: Bytes;
  spki: Bytes;
  credId: Bytes;
  pkLecturaX25519: Bytes;
  pkLecturaP256: Bytes;
  pkEntregaX25519: Bytes;
  buzonTel: string;
  mac: Bytes;
};

const CLAVES = ['t', 'sesion', 'spki', 'credId', 'pkLecturaX25519', 'pkLecturaP256', 'pkEntregaX25519', 'buzonTel', 'mac'];

function b(x: unknown, min: number, max: number): Bytes | null {
  if (typeof x !== 'string' || x.length > 2 * max) return null;
  try {
    const r = deB64u(x);
    return r.length >= min && r.length <= max ? r : null;
  } catch {
    return null;
  }
}

/** Valida el JSON interior de un `emparejar`: claves exactas y largos. null si no tiene la forma. */
export function leerMensajeEmparejar(j: unknown): MensajeEmparejar | null {
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null;
  const m = j as Record<string, unknown>;
  const claves = Object.keys(m);
  if (claves.length !== CLAVES.length || !CLAVES.every((k) => k in m) || m.t !== 'emparejar') return null;
  const sesion = b(m.sesion, 16, 16);
  const spki = b(m.spki, 91, 91);
  const credId = b(m.credId, 1, 1023);
  const pkLecturaX25519 = b(m.pkLecturaX25519, 32, 32);
  const pkLecturaP256 = b(m.pkLecturaP256, 65, 65);
  const pkEntregaX25519 = b(m.pkEntregaX25519, 32, 32);
  const mac = b(m.mac, 32, 32);
  const buzonTel = m.buzonTel;
  if (!sesion || !spki || !credId || !pkLecturaX25519 || !pkLecturaP256 || !pkEntregaX25519 || !mac) return null;
  // spki P-256 con el prefijo fijo y punto en la curva; la llave de lectura P-256 tambien en la curva
  if (!spkiP256Valido(spki) || !spkiP256Valido(concatenar(PREFIJO_SPKI_P256, pkLecturaP256))) return null;
  // el buzon sale de la llave, que va en la transcripcion: nadie en el medio lo cambia por otro
  if (typeof buzonTel !== 'string' || buzonTel !== idBuzonTelefono(pkLecturaP256)) return null;
  return { sesion, spki, credId, pkLecturaX25519, pkLecturaP256, pkEntregaX25519, buzonTel, mac };
}

/** Abre un `{t:'emparejar', enc, ct}` del buzon del agente. null si no abre o no tiene la forma. */
export async function abrirEmparejar(par: CryptoKeyPair, cuerpo: Record<string, unknown>): Promise<MensajeEmparejar | null> {
  const enc = b(cuerpo.enc, 32, 32);
  const ct = b(cuerpo.ct, 16, 65536);
  if (!enc || !ct) return null;
  let texto: string;
  try {
    const pt = await hpkeAbrir(par, enc, infoRelevo('emparejar'), vacio, ct);
    texto = new TextDecoder('utf-8', { fatal: true }).decode(pt);
  } catch {
    return null;
  }
  try {
    return leerMensajeEmparejar(JSON.parse(texto));
  } catch {
    return null;
  }
}

/**
 * Comprueba el mac con el secreto de la sesion y devuelve el codigo de 6 digitos, o null si el mac no
 * coincide (comparacion en tiempo constante).
 */
export function comprobarEmparejar(m: MensajeEmparejar, pkAgente: Bytes, secreto: Bytes): string | null {
  let transcripcion: Bytes;
  try {
    transcripcion = transcripcionEmparejar({
      idSesion: m.sesion,
      pkAgente,
      spki: m.spki,
      credId: m.credId,
      pkLecturaX25519: m.pkLecturaX25519,
      pkLecturaP256: m.pkLecturaP256,
      pkEntregaX25519: m.pkEntregaX25519,
    });
  } catch {
    return null;
  }
  if (!igualesTiempoConstante(macEmparejar(secreto, transcripcion), m.mac)) return null;
  return codigoEmparejar(secreto, transcripcion);
}

/** Quita espacios y guiones; devuelve los 6 digitos o null. */
export function normalizarCodigo(c: string): string | null {
  const s = c.replace(/[\s-]/g, '');
  return /^[0-9]{6}$/.test(s) ? s : null;
}

export function codigosIguales(a: string, b: string): boolean {
  return igualesTiempoConstante(utf8(a), utf8(b));
}

/**
 * Sobre de K_tel para el telefono (11.4 paso 4): SealAuth para pkEntregaX25519 desde skAgente, con
 * info = "SyS v1 relevo" ‖ "ktel" ‖ idSesion ‖ ASCII(idTel). idTel va en el info: un relevo que lo cambie
 * en el mensaje hace que no abra.
 */
export async function sobreKtel(
  pkEntrega: Bytes, parAgente: CryptoKeyPair, idSesion: Bytes, idTel: string, ktel: Bytes,
): Promise<{ t: 'ktel'; sesion: string; idTel: string; enc: string; ct: string }> {
  const s = await hpkeSellarAuth(pkEntrega, parAgente, infoRelevo('ktel', concatenar(idSesion, utf8(idTel))), vacio, ktel);
  return { t: 'ktel', sesion: b64u(idSesion), idTel, enc: b64u(s.enc), ct: b64u(s.ct) };
}
