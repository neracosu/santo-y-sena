// Lo que decide la navegacion de app.ts mientras sube un archivo o se lee el resultado de aprobar, y cuando se puede
// repintar. Aparte, para poder probarlo.
import { trasLaHoja } from './dom.js';
import type { Retroceso } from './navegacion.js';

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

/** Las acciones de una pantalla que estan en marcha (la huella, el envio): lo que repinta por su cuenta las espera. */
export class AccionesEnMarcha {
  private enMarcha = 0;
  private pendiente: ((fallo?: unknown) => void) | null = null;

  get ocupado(): boolean {
    return this.enMarcha > 0;
  }

  async correr<R>(f: () => Promise<R>): Promise<R> {
    this.enMarcha++;
    let fallo: unknown;
    try {
      return await f();
    } catch (e) {
      fallo = e;
      throw e;
    } finally {
      if (--this.enMarcha === 0) {
        const p = this.pendiente;
        this.pendiente = null;
        p?.(fallo);
      }
    }
  }

  /** Corre `f` ahora, o al terminar la ultima accion; ahi recibe el error si fallo. */
  alQuedarLibre(f: (fallo?: unknown) => void): void {
    if (this.ocupado) this.pendiente = f;
    else f();
  }
}

/** Las acciones en marcha de cada pantalla (`v`, su vista): la de una que ya se dejo no frena a la siguiente. */
export class AccionesPorVista {
  private readonly acciones = new WeakMap<object, AccionesEnMarcha>();

  private de(v: object): AccionesEnMarcha {
    let a = this.acciones.get(v);
    if (!a) this.acciones.set(v, (a = new AccionesEnMarcha()));
    return a;
  }

  ocupada(v: object): boolean {
    return this.de(v).ocupado;
  }

  correr<R>(v: object, f: () => Promise<R>): Promise<R> {
    return this.de(v).correr(f);
  }

  /**
   * Volver a la app repinta la pantalla; con una accion en marcha (el cuadro de la huella tambien oculta la app), al
   * terminar. Si la accion falla no se repinta: se llevaria el motivo.
   */
  alVolver(v: object, repintar: () => void): void {
    this.de(v).alQuedarLibre((fallo) => {
      if (fallo === undefined) repintar();
    });
  }
}

/**
 * Pantallas que nada de afuera interrumpe: la de una subida (salir la cortaria) y las del resultado de aprobar una
 * solicitud o de entregar un enlace (se quedan hasta «Listo»).
 */
export function noSeInterrumpe(v: ConVista): boolean {
  return v.v === 'subiendo' || v.v === 'resultado' || v.v === 'entregado';
}

/** Las pantallas que se abren solas (nadie las pidio) esperan mientras la que esta a la vista no se interrumpe. */
export class NavegacionAplazada<V> {
  private pendiente: V | null = null;

  /** true si hay que esperar: `nueva` queda guardada (y reemplaza a la anterior). */
  aplazar(actual: ConVista, nueva: V): boolean {
    if (!noSeInterrumpe(actual)) return false;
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
 * El resultado de aprobar y «Entregado» se quedan como estan hasta «Listo».
 */
export function repintadoLibre(o: { vista: () => string; editado: () => boolean; pintar: () => void }): () => void {
  const repintar = (): void => {
    // el selector de archivos del telefono tapa la app: al volver, otro formulario perderia lo elegido
    if (['enviar', 'enlace-creado', 'invitacion-equipo', 'resultado', 'entregado'].includes(o.vista())) return;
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

/**
 * El atras del telefono. Con una hoja a la vista, o en una pantalla que protege su salida, no se navega: se repone la
 * entrada y se cierra la hoja o se abre la pregunta. `resultado` es una funcion porque pedirlo ya mueve el recorrido.
 */
export function retroceder<V>(o: {
  resultado: () => Retroceso<V>;
  /** true si este atras saco la entrada que apoyaba una hoja: no hay que reponer nada */
  entradaDeHoja: () => boolean;
  /** cierra la hoja que esta a la vista; null si no hay ninguna */
  hoja: (() => void) | null;
  guardia: { click(): void } | null;
  quedarse: () => void;
  mostrar: (v: V) => void;
  reiniciar: () => void;
}): void {
  if (o.entradaDeHoja()) {
    o.hoja?.();
    return;
  }
  if (o.hoja || o.guardia) {
    // primero se repone: al cerrar la hoja corre lo que esperaba, y eso puede navegar
    o.quedarse();
    if (o.hoja) o.hoja();
    else o.guardia?.click();
    return;
  }
  const r = o.resultado();
  if (r.t === 'vista') o.mostrar(r.v);
  else if (r.t === 'desconocida') o.reiniciar();
}

interface EventoDeSalida {
  preventDefault(): void;
  returnValue?: unknown;
}

interface VentanaQueAvisa {
  addEventListener(t: 'beforeunload', f: (e: EventoDeSalida) => void): void;
  removeEventListener(t: 'beforeunload', f: (e: EventoDeSalida) => void): void;
}

/**
 * Segunda red para una subida: si el atras (o cerrar, o recargar) se lleva la app, el navegador pregunta. Devuelve como
 * quitarlo al terminar o fallar; al detenerla (`senal`) se quita solo.
 */
export function avisarMientrasSube(ventana: VentanaQueAvisa, senal: AbortSignal): () => void {
  const preguntar = (e: EventoDeSalida): void => {
    e.preventDefault();
    // los Chromium viejos solo preguntan con esto
    e.returnValue = '';
  };
  const quitar = (): void => ventana.removeEventListener('beforeunload', preguntar);
  ventana.addEventListener('beforeunload', preguntar);
  senal.addEventListener('abort', quitar);
  return quitar;
}

export type Freno = 'cerrada' | 'cambio' | 'dos-aparatos';

/** Lo que se avisa al frenar. Con dos aparatos no hace falta: al redibujar sale su propia pantalla. */
export const AVISO_DEL_FRENO: Partial<Record<Freno, string>> = {
  cerrada: 'Esa solicitud ya se cerró. Pídele que abra el enlace de nuevo.',
  cambio: 'La solicitud cambió. Revísala antes de seguir.',
};

/**
 * Antes de mandar lo que la persona decidio sobre un enlace. La pantalla puede estar atrasada (con el codigo a medio
 * escribir no se repinta): si la solicitud ya no esta o es otra, o al aprobar aparecio un segundo aparato por el que
 * no se ha preguntado, no se manda nada.
 */
export function frenoAntesDeEnviar(
  enPantalla: { desde: number },
  ahora: { desde: number; filtrada: boolean } | undefined,
  o: { aprobar: boolean; sigue?: number },
): Freno | null {
  if (!ahora) return 'cerrada';
  if (ahora.desde !== enPantalla.desde) return 'cambio';
  return o.aprobar && ahora.filtrada && o.sigue !== ahora.desde ? 'dos-aparatos' : null;
}
