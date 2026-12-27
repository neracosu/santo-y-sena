// Lo que decide la navegacion de app.ts mientras sube un archivo, y cuando se puede repintar. Aparte, para poder probarlo.
import { trasLaHoja } from './dom.js';

interface ConVista {
  v: string;
  subida?: { ctl: AbortController };
  formulario?: object;
}

export const TEXTO_YA_SUBIDA = 'La subida ya había terminado.';

/** «Si, detener» en la lista: si ya no habia nada que cortar, se dice en vez de cerrar la hoja sin mas. */
export async function detenerOAvisar(cortar: () => Promise<boolean>, avisar: (texto: string) => void): Promise<void> {
  if (!(await cortar())) avisar(TEXTO_YA_SUBIDA);
}

export const TEXTO_SIGUE_SIN_COINCIDIR = 'Lo comprobé de nuevo: sigue sin coincidir.';

/** «Volver a comprobar» la auditoria: la pantalla queda igual si sigue mal, asi que se contesta. Gasta la bandera. */
export function responderReintento(v: { reintento?: boolean }, sigueMal: boolean, avisar: (texto: string) => void): void {
  if (v.reintento && sigueMal) avisar(TEXTO_SIGUE_SIN_COINCIDIR);
  v.reintento = false;
}

/** Salir de una subida, a otra pantalla o a otra subida, la cancela. Si ya habia terminado, no hace nada. */
export function cortarSubidaAlSalir(antes: ConVista, despues: ConVista): void {
  if (antes.subida !== despues.subida) antes.subida?.ctl.abort();
}

export function sigueEnFormulario(actual: ConVista, formulario: object): boolean {
  return actual.v === 'enviar' && actual.formulario === formulario;
}

/** Las pantallas que se abren solas (nadie las pidio) esperan mientras sube un archivo: abrirlas lo cortaria. */
export class NavegacionAplazada<V> {
  private pendiente: V | null = null;

  /** true si hay que esperar: `nueva` queda guardada (y reemplaza a la anterior). */
  aplazar(actual: ConVista, nueva: V): boolean {
    if (actual.v !== 'subiendo') return false;
    this.pendiente = nueva;
    return true;
  }

  /** La que esperaba, una sola vez. */
  tomar(): V | null {
    const p = this.pendiente;
    this.pendiente = null;
    return p;
  }
}

/**
 * El repintado que nadie pidio (un evento, el fin de una operacion, o el que espero a que se cerrara una hoja): no toca
 * el formulario de enviar ni uno a medio escribir, y con una pregunta a la vista espera a que se cierre. El enlace recien
 * creado tampoco: nada de afuera lo cambia, y al volver de mandarlo por otra app olvidaria que ya se copio o compartio.
 */
export function repintadoLibre(o: { vista: () => string; editado: () => boolean; pintar: () => void }): () => void {
  const repintar = (): void => {
    // el selector de archivos del telefono tapa la app: al volver, otro formulario perderia lo elegido
    if (['enviar', 'enlace-creado', 'invitacion-equipo'].includes(o.vista())) return;
    if (trasLaHoja(repintar)) return;
    if (!o.editado()) o.pintar();
  };
  return repintar;
}

/**
 * El repintado que sigue a algo que la persona confirmo: se hace aunque haya algo a medio escribir, porque si no la
 * lista quedaria vieja. `pintar` no toca la pantalla con una hoja a la vista y llama a `alEsperar` cuando se cierra.
 */
export function repintadoPropio(pintar: (alEsperar: () => void) => Promise<void>): () => Promise<void> {
  const repintar = (): Promise<void> => pintar(alEsperar);
  const alEsperar = (): void => void repintar();
  return repintar;
}
