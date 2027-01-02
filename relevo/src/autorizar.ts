// Quien puede que en el relevo. Decisiones puras: aqui no se lee ningun archivo.
import type { RegistroAgente } from './agentes.js';

/** TEMPORAL: se borra al encender la exigencia. No es una opcion: nada la cambia desde fuera. */
export const SIN_EXIGIR: boolean = true;

/**
 * Si un agente puede registrar su buzon. Para crearlo hace falta la prueba, y un codigo si no consta ya como probado (a un
 * adoptado tambien se le pide); para reconfirmar uno que ya `existe` con su misma llave, no (el agente de antes, durante la gracia). Una prueba mala no pasa nunca.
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
  return x.registro?.probado || x.alta === 'buena' ? 'ok' : 'alta-cerrada';
}

/** Buzones provisionales vivos a la vez por sesion de emparejar. */
export const PROVISIONALES_POR_SESION = 3;

/**
 * Si un telefono puede registrar su buzon: el suyo de siempre, uno que su agente tiene en la lista, o uno provisional
 * mientras viva la sesion de emparejar que su agente anuncio. `actualizar`: pide un id que no sale de su llave.
 */
export function decidirAltaTelefono(
  x: { existeConEsaLlave: boolean; idDerivado: boolean; enLista: boolean; sesionViva: boolean; provisionalesVivos: number },
  tope = PROVISIONALES_POR_SESION,
): 'ok' | 'provisional' | 'sin-respaldo' | 'cupo' | 'actualizar' {
  if (x.existeConEsaLlave) return 'ok';
  if (!x.idDerivado) return 'actualizar';
  if (x.enLista) return 'ok';
  if (!x.sesionViva) return 'sin-respaldo';
  return x.provisionalesVivos < tope ? 'provisional' : 'cupo';
}
