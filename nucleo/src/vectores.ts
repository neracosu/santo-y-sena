// Vectores de prueba v1 (spec seccion 10). Determinista: el azar se sustituye por un generador derivado
// de la semilla SOLO mientras corre generarVectores, y se restaura en un finally.
// HPKE: la clave efimera de Seal viene de WebCrypto y no se puede fijar sin tocar la biblioteca; por eso
// enc y ct quedan fuera del JSON (ver campo "notas"). Todo lo demas es reproducible byte a byte.
import { ETIQUETA_APROBACION, ETIQUETA_COMPROMISO, ETIQUETA_ENTREGA, VERSION } from "./constantes.js";
import { calcularCodigo } from "./codigo.js";
import { aprobar, derivarK } from "./aprobacion.js";
import { cabecera, crearInvitacion, formatearEnlace, huella, idCrudo } from "./invitacion.js";
import { azar, fijarAzar, hpkeNuevoDesde, sha256, type Bytes } from "./primitivas.js";
import { ed25519 } from "@noble/curves/ed25519.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const hex = (b: Bytes): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function concatenar(...partes: Bytes[]): Bytes {
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) { out.set(p, o); o += p.length; }
  return out;
}

/** Generador SHA-256 en modo contador: bloque i = SHA-256(semilla || uint32_be(i)). Flujo continuo entre llamadas. */
export function generadorDesdeSemilla(semilla: Bytes): (n: number) => Bytes {
  let contador = 0;
  let sobrante: Bytes = new Uint8Array(0);
  return (n: number): Bytes => {
    const out = new Uint8Array(n);
    let o = 0;
    while (o < n) {
      if (sobrante.length === 0) {
        const c = new Uint8Array(4);
        new DataView(c.buffer).setUint32(0, contador++, false);
        sobrante = sha256(semilla, c);
      }
      const t = Math.min(n - o, sobrante.length);
      out.set(sobrante.subarray(0, t), o);
      sobrante = sobrante.subarray(t);
      o += t;
    }
    return out;
  };
}

export const SEMILLA_V1: Bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
export const SECRETO_VECTORES = "secreto de prueba (no es real)";
export const AHORA_VECTORES = 1_800_000_000_000; // ms

// No admite llamadas solapadas: fijarAzar es global; esperar (await) cada llamada antes de otra.
export async function generarVectores(semilla: Bytes): Promise<Record<string, unknown>> {
  fijarAzar(generadorDesdeSemilla(semilla));
  try {
    const privadaE = azar(32);
    const emisor = { publica: ed25519.getPublicKey(privadaE), privada: privadaE };
    const { registro, fragmento, guardado } = crearInvitacion(SECRETO_VECTORES, emisor, AHORA_VECTORES);
    const kEnlace = fragmento.kEnlace.slice();
    const kAprob = guardado.kAprob.slice();

    const ikmR = azar(32);
    const R = await hpkeNuevoDesde(ikmR);
    const nR = azar(32);
    const compromiso = sha256(utf8(ETIQUETA_COMPROMISO), R.publica, nR);
    const nE = azar(32);
    const codigo = calcularCodigo(registro.id, emisor.publica, R.publica, nE, nR);

    const entrega = await aprobar({
      emisor, guardado, registro, publicaR: R.publica, nE, nR, compromiso, codigoEscrito: codigo, ahora: AHORA_VECTORES,
    });
    const K = derivarK(kEnlace, kAprob, registro.id);
    const A = entrega.aprobado;
    const infoEntrega = concatenar(utf8(ETIQUETA_ENTREGA), idCrudo(registro.id));

    return {
      version: VERSION,
      notas:
        "Vectores deterministas de Santo y Sena v1. Todo es hex salvo donde se indica. El azar se deriva de la semilla " +
        "(bloque i = SHA-256(semilla || uint32_be(i)), flujo continuo) en este orden: sk_E (32), id (16), k_enlace (32), " +
        "k_aprob (32), nonce (24), ikm_R (32), n_R (32), n_E (32). pk_R = DeriveKeyPair(ikm_R) de HPKE (RFC 9180, 0x0020). " +
        "enc y ct de HPKE NO se incluyen: la clave efimera de Seal sale de WebCrypto y no se puede fijar sin alterar la " +
        "biblioteca. En su lugar van pk_R, info y aad de la entrega y plano (k_aprob): una implementacion conforme debe " +
        "poder sellar y abrir con ellos (la prueba flujo.test.ts lo comprueba). A termina con vence como uint64 big-endian. A y la firma no dependen de enc ni ct. " +
        "Datos de prueba: ninguna clave ni secreto es real.",
      semilla: hex(semilla),
      secreto_texto: SECRETO_VECTORES,
      ahora_ms: AHORA_VECTORES,
      id: registro.id,
      id_hex: hex(idCrudo(registro.id)),
      k_enlace: hex(kEnlace),
      k_aprob: hex(kAprob),
      sk_E: hex(emisor.privada),
      IK_E: hex(emisor.publica),
      huella_E: hex(huella(emisor.publica)),
      cabecera: hex(cabecera(VERSION, registro.id, emisor.publica)),
      nonce: hex(registro.nonce),
      c: hex(registro.cifrado),
      K: hex(K),
      creada: registro.creada,
      vence: registro.vence,
      enlace: formatearEnlace("https://example.org", registro.id, { kEnlace, huellaEmisor: huella(emisor.publica) }),
      ikm_R: hex(ikmR),
      pk_R: hex(R.publica),
      n_R: hex(nR),
      C: hex(compromiso),
      n_E: hex(nE),
      code: codigo,
      A: hex(A),
      mensaje_firmado: hex(concatenar(utf8(ETIQUETA_APROBACION), A)),
      signature: hex(entrega.firma),
      hpke_info: hex(infoEntrega),
      hpke_aad: hex(A),
      hpke_plano: hex(kAprob),
    };
  } finally {
    fijarAzar(null);
  }
}
