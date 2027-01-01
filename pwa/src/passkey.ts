// Passkey con la extension PRF (spec 11.3 y 11.6). Solo usa navigator.credentials (o lo que se le pase):
// la prueba de extremo a extremo la maneja con un autenticador virtual, sin otros avisos.
import { RP_ID } from '@santo-y-sena/nucleo/aprobacion-local';
import { azar, sha256, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { AVISO_SIN_PRF, type AsercionBytes } from './logica.js';

/** Lo que se usa de navigator.credentials. */
export interface Credenciales {
  create(o: CredentialCreationOptions): Promise<Credential | null>;
  get(o: CredentialRequestOptions): Promise<Credential | null>;
}

export const ENTRADA_PRF: Bytes = sha256(new TextEncoder().encode('SyS v1 prf'));

export class ErrorPasskey extends Error {
  readonly motivo: 'sin-prf' | 'cancelada' | 'formato';
  constructor(motivo: 'sin-prf' | 'cancelada' | 'formato', mensaje: string) {
    super(mensaje);
    this.name = 'ErrorPasskey';
    this.motivo = motivo;
  }
}

const CANCELADA = 'No se completó la huella. Vuelve a intentarlo.';
const ab = (b: Bytes): ArrayBuffer => b.slice().buffer as ArrayBuffer;
const bytes = (x: ArrayBuffer | ArrayBufferView): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x.slice(0)) : new Uint8Array(x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength));

type ResultadosPrf = { enabled?: boolean; results?: { first?: ArrayBuffer | ArrayBufferView } };

function prfDe(cred: { getClientExtensionResults(): unknown }): { enabled: boolean; first: Bytes | null } {
  const r = (cred.getClientExtensionResults() as { prf?: ResultadosPrf }).prf;
  const first = r?.results?.first ? bytes(r.results.first) : null;
  return { enabled: r?.enabled === true, first: first && first.length === 32 ? first : null };
}

async function llamar<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof ErrorPasskey) throw e;
    throw new ErrorPasskey('cancelada', CANCELADA);
  }
}

function opcionesGet(credId: Bytes, challenge: Bytes): CredentialRequestOptions {
  return {
    publicKey: {
      rpId: RP_ID,
      challenge: ab(challenge),
      allowCredentials: [{ type: 'public-key', id: ab(credId) }],
      userVerification: 'required',
      timeout: 120_000,
      extensions: { prf: { eval: { first: ab(ENTRADA_PRF) } } } as AuthenticationExtensionsClientInputs,
    },
  };
}

interface RespuestaAsercion {
  authenticatorData: ArrayBuffer;
  clientDataJSON: ArrayBuffer;
  signature: ArrayBuffer;
}

/** Aserción con PRF (una huella). `prf` es null si el autenticador no lo dio. */
export async function afirmar(c: Credenciales, credId: Bytes, challenge: Bytes): Promise<{ asercion: AsercionBytes; prf: Bytes | null }> {
  const cred = await llamar(() => c.get(opcionesGet(credId, challenge)));
  if (!cred) throw new ErrorPasskey('cancelada', CANCELADA);
  const pk = cred as unknown as { rawId: ArrayBuffer; response: RespuestaAsercion; getClientExtensionResults(): unknown };
  const r = pk.response;
  return {
    asercion: {
      credId: bytes(pk.rawId),
      authenticatorData: bytes(r.authenticatorData),
      clientDataJSON: bytes(r.clientDataJSON),
      firma: bytes(r.signature),
    },
    prf: prfDe(pk).first,
  };
}

export type PasskeyNueva = { credId: Bytes; spki: Bytes; prf: Bytes };

/**
 * Crea la passkey (11.3). Si el telefono no da PRF, se detiene con AVISO_SIN_PRF.
 * Si `create` no trae el resultado de la PRF, hace un `get` inmediato para obtenerlo.
 */
export async function crearPasskey(c: Credenciales, o: { userId: Bytes; nombre: string; challenge: Bytes }): Promise<PasskeyNueva> {
  const opciones = {
    publicKey: {
      rp: { id: RP_ID, name: 'Santo y Seña' },
      user: { id: ab(o.userId), name: o.nombre, displayName: o.nombre },
      challenge: ab(o.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      hints: ['client-device'],
      attestation: 'none',
      timeout: 120_000,
      extensions: { prf: { eval: { first: ab(ENTRADA_PRF) } } },
    },
  } as unknown as CredentialCreationOptions;
  const cred = await llamar(() => c.create(opciones));
  if (!cred) throw new ErrorPasskey('cancelada', CANCELADA);
  const pk = cred as unknown as {
    rawId: ArrayBuffer;
    response: { getPublicKey(): ArrayBuffer | null; getPublicKeyAlgorithm(): number };
    getClientExtensionResults(): unknown;
  };
  const prf = prfDe(pk);
  if (!prf.enabled && !prf.first) throw new ErrorPasskey('sin-prf', AVISO_SIN_PRF);
  const credId = bytes(pk.rawId);
  const spkiAb = pk.response.getPublicKey();
  if (pk.response.getPublicKeyAlgorithm() !== -7 || !spkiAb || spkiAb.byteLength !== 91 || credId.length < 1 || credId.length > 1023) {
    throw new ErrorPasskey('formato', 'La llave que creó este teléfono no sirve. Prueba con otro teléfono o navegador.');
  }
  let primero = prf.first;
  if (!primero) {
    const r = await afirmar(c, credId, azar(32));
    primero = r.prf;
    if (!primero) throw new ErrorPasskey('sin-prf', AVISO_SIN_PRF);
  }
  return { credId, spki: bytes(spkiAb), prf: primero };
}

// ---------- passkey del miembro: sin PRF, solo prueba quien es (13.4 y 13.5) ----------

export type PasskeyMiembro = { credId: Bytes; spki: Bytes };

/** Crea la passkey del miembro con los parametros de 11.3 pero sin la extension PRF. */
export async function crearPasskeySinPrf(c: Credenciales, o: { userId: Bytes; nombre: string; challenge: Bytes }): Promise<PasskeyMiembro> {
  const opciones = {
    publicKey: {
      rp: { id: RP_ID, name: 'Santo y Seña' },
      user: { id: ab(o.userId), name: o.nombre, displayName: o.nombre },
      challenge: ab(o.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      hints: ['client-device'],
      attestation: 'none',
      timeout: 120_000,
    },
  } as unknown as CredentialCreationOptions;
  const cred = await llamar(() => c.create(opciones));
  if (!cred) throw new ErrorPasskey('cancelada', CANCELADA);
  const pk = cred as unknown as {
    rawId: ArrayBuffer;
    response: { getPublicKey(): ArrayBuffer | null; getPublicKeyAlgorithm(): number };
  };
  const credId = bytes(pk.rawId);
  const spkiAb = pk.response.getPublicKey();
  if (pk.response.getPublicKeyAlgorithm() !== -7 || !spkiAb || spkiAb.byteLength !== 91 || credId.length < 1 || credId.length > 1023) {
    throw new ErrorPasskey('formato', 'La llave que creó este teléfono no sirve. Prueba con otro teléfono o navegador.');
  }
  return { credId, spki: bytes(spkiAb) };
}

/** Aserción sin PRF: firma `challenge` con la passkey `credId` (una huella). */
export async function afirmarSinPrf(c: Credenciales, credId: Bytes, challenge: Bytes): Promise<AsercionBytes> {
  const cred = await llamar(() =>
    c.get({
      publicKey: {
        rpId: RP_ID,
        challenge: ab(challenge),
        allowCredentials: [{ type: 'public-key', id: ab(credId) }],
        userVerification: 'required',
        timeout: 120_000,
      },
    }),
  );
  if (!cred) throw new ErrorPasskey('cancelada', CANCELADA);
  const pk = cred as unknown as { rawId: ArrayBuffer; response: RespuestaAsercion };
  return {
    credId: bytes(pk.rawId),
    authenticatorData: bytes(pk.response.authenticatorData),
    clientDataJSON: bytes(pk.response.clientDataJSON),
    firma: bytes(pk.response.signature),
  };
}
