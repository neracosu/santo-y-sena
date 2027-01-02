// Quien puede que en el relevo. Decisiones puras: aqui no se lee ningun archivo.
import type { RegistroAgente } from './agentes.js';

/** TEMPORAL: se borra al encender la exigencia. No es una opcion: nada la cambia desde fuera. */
export const SIN_EXIGIR: boolean = true;

/**
 * Si un agente puede registrar su buzon. Para crearlo hace falta la prueba, y un codigo si no esta admitido; para
 * reconfirmar uno que ya `existe` con su misma llave, no (el agente de antes, durante la gracia). Una prueba mala no pasa nunca.
 */
export function decidirAltaAgente(x: {
  registro: RegistroAgente | undefined;
  /** el buzon ya existe, con esta misma llave */
  existe: boolean;
  ed25519: string;
  prueba: 'buena' | 'mala' | 'falta';
  alta: 'buena' | 'mala' | 'falta';
}): 'ok' | 'otra-llave' | 'prueba' | 'alta-cerrada' {
  if (x.registro && x.registro.ed25519 !== x.ed25519) return 'otra-llave';
  if (x.prueba === 'mala') return 'prueba';
  if (x.existe) return 'ok';
  if (x.prueba === 'falta') return 'prueba';
  return x.registro || x.alta === 'buena' ? 'ok' : 'alta-cerrada';
}
