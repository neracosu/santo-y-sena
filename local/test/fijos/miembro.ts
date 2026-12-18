// Passkey de software de un miembro de la puerta (13.5), sin PRF: solo prueba quien es. SOLO PARA PRUEBAS.
import { b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import type { Asercion } from '@santo-y-sena/nucleo/aprobacion-local';
import { autenticadorNuevo, type OpcionesAsercion } from '../../../nucleo/test/fijos/autenticador.js';
import type { AsercionPuerta } from '../../src/protocolo.js';

export type Miembro = {
  credId: Bytes;
  spki: Bytes;
  /** firma `reto` como challenge de navigator.credentials.get; `o` cambia el resto (contador, origen...) */
  afirmar(reto: Bytes, o?: Omit<OpcionesAsercion, 'reto'>): Asercion;
};

export function miembroNuevo(): Miembro {
  const aut = autenticadorNuevo();
  return {
    credId: aut.credId,
    spki: aut.spki,
    afirmar: (reto, o = {}) => aut.firmar({ ...o, reto }),
  };
}

/** La asercion como viaja por el socket de la puerta (base64url). */
export function asercionTexto(a: Asercion): AsercionPuerta {
  return { credId: b64u(a.credId), authenticatorData: b64u(a.authenticatorData), clientDataJSON: b64u(a.clientDataJSON), firma: b64u(a.firma) };
}
