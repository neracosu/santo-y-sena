// Vectores de prueba v1 (spec seccion 10). Determinista: el azar se sustituye por un generador derivado
// de la semilla SOLO mientras corre generarVectores, y se restaura en un finally.
// HPKE: la clave efimera de Seal viene de WebCrypto y no se puede fijar sin tocar la biblioteca; por eso
// enc y ct quedan fuera del JSON (ver campo "notas"). Todo lo demas es reproducible byte a byte.
import {
  ETIQUETA_APROBACION, ETIQUETA_APROBAR_LOCAL, ETIQUETA_COMPROMISO, ETIQUETA_ENTREGA, ORIGEN, RP_ID, VERSION,
  VIGENCIA_LOCAL_MS,
} from "../../src/constantes.js";
import { calcularCodigo } from "../../src/codigo.js";
import { aprobar, derivarK, recibirSolicitud } from "../../src/aprobacion.js";
import { cabecera, crearInvitacion, formatearEnlace, huella, idCrudo } from "../../src/invitacion.js";
import { azar, b64u, concatenar, hpkeNuevoDesde, sha256, type Bytes } from "../../src/primitivas.js";
import { fijarAzar } from "../../src/azar-interno.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import {
  codificarSolicitud, codigoEmparejar, macEmparejar, PREFIJO_SPKI_P256, retoDe, transcripcionEmparejar,
  type Solicitud,
} from "../../src/aprobacion-local.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const hex = (b: Bytes): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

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
  const v1a = await generarVectoresApertura(semilla);
  return { ...v1a, aprobacion_local: await generarVectoresLocales(semilla) };
}

async function generarVectoresApertura(semilla: Bytes): Promise<Record<string, unknown>> {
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
    // n_E lo genera E al recibir C (recibirSolicitud): mismo lugar en el flujo de azar que antes.
    const nE = recibirSolicitud(guardado, compromiso, AHORA_VECTORES);
    const codigo = calcularCodigo(registro.id, emisor.publica, R.publica, nE, nR);

    const entrega = await aprobar({
      emisor, guardado, registro, publicaR: R.publica, nR, codigoEscrito: codigo, ahora: AHORA_VECTORES,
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

// Vectores de la aprobacion local (spec seccion 11). Flujo de azar propio, separado del de la apertura:
// semilla_local = SHA-256("SyS v1 aprobar-local" || semilla).
async function generarVectoresLocales(semilla: Bytes): Promise<Record<string, unknown>> {
  const semillaLocal = sha256(utf8(ETIQUETA_APROBAR_LOCAL), semilla);
  fijarAzar(generadorDesdeSemilla(semillaLocal));
  try {
    const id = azar(16);
    const ikmEfimera = azar(32);
    const idSesion = azar(16);
    const secreto = azar(32);
    const ikmAgente = azar(32);
    const skPasskey = azar(32);
    const credId = azar(16);
    const ikmLectura = azar(32);
    const skLecturaP256 = azar(32);
    const ikmEntrega = azar(32);

    const efimera = await hpkeNuevoDesde(ikmEfimera);
    const agente = await hpkeNuevoDesde(ikmAgente);
    const lectura = await hpkeNuevoDesde(ikmLectura);
    const entrega = await hpkeNuevoDesde(ikmEntrega);
    if (!p256.utils.isValidSecretKey(skPasskey) || !p256.utils.isValidSecretKey(skLecturaP256)) {
      throw new Error("semilla de vectores da una privada P-256 invalida");
    }
    const spki = concatenar(PREFIJO_SPKI_P256, p256.getPublicKey(skPasskey, false));
    const pkLecturaP256 = p256.getPublicKey(skLecturaP256, false);

    const solicitud: Solicitud = {
      id,
      tipo: "desbloquear",
      detalle: '{"alias":"bd-prod"}',
      quien: "cli@servidor",
      pkEfimera: efimera.publica,
      creada: AHORA_VECTORES,
      vence: AHORA_VECTORES + VIGENCIA_LOCAL_MS,
    };
    const canonica = codificarSolicitud(solicitud);
    const challenge = retoDe(solicitud);

    const transcripcion = transcripcionEmparejar({
      idSesion, pkAgente: agente.publica, spki, credId,
      pkLecturaX25519: lectura.publica, pkLecturaP256, pkEntregaX25519: entrega.publica,
    });

    // Asercion de software: UP|UV, contador 0, firma ECDSA determinista (RFC 6979), DER.
    const authenticatorData = concatenar(sha256(utf8(RP_ID)), Uint8Array.of(0x05), new Uint8Array(4));
    const clientDataJSON = utf8(
      JSON.stringify({ type: "webauthn.get", challenge: b64u(challenge), origin: ORIGEN, crossOrigin: false }),
    );
    const firma = p256.sign(sha256(authenticatorData, sha256(clientDataJSON)), skPasskey, {
      prehash: false, format: "der",
    });

    return {
      notas:
        "Aprobacion local v1 (spec seccion 11). Hex salvo donde se indica. Azar: flujo propio con semilla_local = " +
        "SHA-256('SyS v1 aprobar-local' || semilla), mismo generador, en este orden: id (16), ikm_efimera (32), " +
        "idSesion (16), secreto (32), ikm_agente (32), sk_passkey (32), credId (16), ikm_lectura_x25519 (32), " +
        "sk_lectura_p256 (32), ikm_entrega (32). Las X25519 salen de DeriveKeyPair de HPKE. La firma de la asercion es " +
        "ECDSA P-256 determinista (RFC 6979), en DER. Datos de prueba: ninguna clave es real.",
      semilla_local: hex(semillaLocal),
      solicitud: {
        id: hex(id),
        tipo: solicitud.tipo,
        detalle: solicitud.detalle,
        quien: solicitud.quien,
        ikm_efimera: hex(ikmEfimera),
        pk_efimera: hex(efimera.publica),
        creada: solicitud.creada,
        vence: solicitud.vence,
      },
      solicitud_canonica: hex(canonica),
      challenge: hex(challenge),
      idSesion: hex(idSesion),
      secreto: hex(secreto),
      ikm_agente: hex(ikmAgente),
      pkAgente: hex(agente.publica),
      sk_passkey: hex(skPasskey),
      spki: hex(spki),
      credId: hex(credId),
      ikm_lectura_x25519: hex(ikmLectura),
      pkLecturaX25519: hex(lectura.publica),
      sk_lectura_p256: hex(skLecturaP256),
      pkLecturaP256: hex(pkLecturaP256),
      ikm_entrega: hex(ikmEntrega),
      pkEntregaX25519: hex(entrega.publica),
      transcripcion: hex(transcripcion),
      mac: hex(macEmparejar(secreto, transcripcion)),
      codigo: codigoEmparejar(secreto, transcripcion),
      asercion: {
        credId: hex(credId),
        authenticatorData: hex(authenticatorData),
        clientDataJSON: hex(clientDataJSON),
        firma: hex(firma),
      },
    };
  } finally {
    fijarAzar(null);
  }
}
