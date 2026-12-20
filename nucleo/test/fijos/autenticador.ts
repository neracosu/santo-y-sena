// Autenticador WebAuthn de software (ES256 sobre P-256) SOLO PARA PRUEBAS.
// Arma authenticatorData, clientDataJSON y la firma DER como lo haria un telefono.
import { p256 } from "@noble/curves/nist.js";
import { b64u, concatenar, sha256, type Bytes } from "../../src/primitivas.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

// Prefijo SPKI DER fijo de una clave P-256 sin comprimir (26 bytes; el punto de 65 sigue).
export const PREFIJO_SPKI_P256_PRUEBA = Uint8Array.from([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce,
  0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

export type OpcionesAsercion = {
  reto: Bytes;
  rpId?: string;
  origen?: string;
  tipo?: string;
  marcas?: number;
  contador?: number;
  /** Campos extra o reemplazos en clientDataJSON (por ejemplo crossOrigin o topOrigin). */
  extraCliente?: Record<string, unknown>;
  /** Bytes crudos de clientDataJSON a firmar tal cual (ignora tipo, origen, reto y extraCliente). */
  clienteCrudo?: Bytes;
  /** Fuerza una firma con S alto (como las que dan muchos autenticadores). */
  sAlto?: boolean;
};

export type Autenticador = {
  privada: Bytes;
  spki: Bytes;
  credId: Bytes;
  firmar(o: OpcionesAsercion): { credId: Bytes; authenticatorData: Bytes; clientDataJSON: Bytes; firma: Bytes };
};

export function autenticadorNuevo(privada: Bytes = p256.utils.randomSecretKey()): Autenticador {
  const punto = p256.getPublicKey(privada, false);
  const spki = concatenar(PREFIJO_SPKI_P256_PRUEBA, punto);
  const credId = sha256(punto).slice(0, 16);
  return {
    privada,
    spki,
    credId,
    firmar(o) {
      const cont = new Uint8Array(4);
      new DataView(cont.buffer).setUint32(0, o.contador ?? 0, false);
      const authenticatorData = concatenar(
        sha256(utf8(o.rpId ?? "app.santoysena.app")),
        Uint8Array.of(o.marcas ?? 0x05),
        cont,
      );
      const cliente: Record<string, unknown> = {
        type: o.tipo ?? "webauthn.get",
        challenge: b64u(o.reto),
        origin: o.origen ?? "https://app.santoysena.app",
        crossOrigin: false,
        ...o.extraCliente,
      };
      const clientDataJSON = o.clienteCrudo ?? utf8(JSON.stringify(cliente));
      const mensaje = sha256(authenticatorData, sha256(clientDataJSON));
      let sig = p256.Signature.fromBytes(p256.sign(mensaje, privada, { prehash: false, lowS: true }), "compact");
      if (o.sAlto) sig = new p256.Signature(sig.r, p256.Point.CURVE().n - sig.s);
      return { credId, authenticatorData, clientDataJSON, firma: sig.toBytes("der") };
    },
  };
}
