// La subida del archivo de un enlace a S: declararlo, cifrar y mandar los trozos de uno en uno, y retomar donde iba
// si la red falla. Sin DOM y sin estado guardado: quien llama (Emisor) firma las peticiones, y si esto lanza cancela
// el enlace.
import type { Bytes } from '@santo-y-sena/nucleo/primitivas';
import { cifrarTrozo, trozoClaro, type PlanTrozos } from '@santo-y-sena/nucleo/enlaces';
import { neutralizar } from './logica.js';
import { ErrorRelevo } from './relevo.js';

export interface Avance { hechos: number; total: number }

/** La subida no va a terminar. El mensaje es para la persona. */
export class FalloSubida extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'FalloSubida';
  }
}

export const TEXTO_FALLO_SUBIDA = 'No se pudo subir el archivo. Inténtalo de nuevo.';
export const TEXTO_SUBIDA_CANCELADA = 'Subida detenida.';
export const TEXTO_TOPE_ARCHIVOS = 'Llegaste al tope de archivos por ahora. Anula alguno o espera un rato.';

/** Rondas seguidas sin que llegue ningun trozo nuevo antes de rendirse. */
const RONDAS = 5;
/** La pausa se duplica en cada ronda hasta 8 veces la primera (1, 2, 4, 8 y 8 s). */
const MAX_DUPLICADO = 8;
/** Una peticion colgada cuenta como caida: 256 KiB caben en este plazo hasta por una red muy lenta. S espera mas (PLAZO_PETICION_MS). */
export const PLAZO_SUBIDA_MS = 120_000;
const MAX_TEXTO_S = 200;

export interface OpcionesSubida {
  /** Una peticion a S firmada con IK_E; lanza si no hay red. */
  pedir: (metodo: string, ruta: string, cuerpo: object | Bytes | undefined, senal: AbortSignal) => Promise<Response>;
  id: string;
  datos: Bytes;
  kArchivo: Bytes;
  plan: PlanTrozos;
  pausaMs: number;
  /** Lo que se espera por cada peticion, con su respuesta. */
  plazoMs: number;
  alAvanzar?: ((a: Avance) => void) | undefined;
  senal?: AbortSignal | undefined;
}

/**
 * Corre `f` con una senal que se corta al pasar `ms` o al abortarse `senal`, hasta que `f` termina (con la respuesta ya
 * leida, si la lee ahi). Hecho a mano: AbortSignal.any y AbortSignal.timeout faltan en navegadores que aun se usan.
 * Pasado el plazo lanza ErrorRelevo(0), como cualquier fallo de red.
 */
export async function conPlazo<T>(ms: number, senal: AbortSignal | undefined, f: (senal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const cortar = (): void => ctl.abort();
  let vencio = false;
  const t = setTimeout(() => {
    vencio = true;
    cortar();
  }, ms);
  if (senal?.aborted) cortar();
  senal?.addEventListener('abort', cortar);
  try {
    return await f(ctl.signal);
  } catch (e) {
    throw vencio ? new ErrorRelevo(0) : e;
  } finally {
    clearTimeout(t);
    senal?.removeEventListener('abort', cortar);
  }
}

/** Lo que se le dice a la persona cuando S contesta algo que no es un exito. */
async function textoDe(r: Response): Promise<string> {
  let j: { codigo?: unknown; error?: unknown } | null | undefined;
  try {
    j = (await r.json()) as { codigo?: unknown; error?: unknown } | null;
  } catch {
    // sin cuerpo que entender
  }
  if (j?.codigo === 'limite') return TEXTO_TOPE_ARCHIVOS;
  if (j?.codigo === 'lleno') return 'El servidor no tiene espacio para más archivos por ahora.';
  if (j?.codigo === 'vetado' && typeof j.error === 'string' && j.error !== '') return neutralizar(j.error).slice(0, MAX_TEXTO_S);
  return TEXTO_FALLO_SUBIDA;
}

/** Espera `ms`, o menos si se aborta. */
function pausa(ms: number, senal?: AbortSignal): Promise<void> {
  return new Promise((ok) => {
    if (senal?.aborted) return ok();
    const fin = (): void => {
      clearTimeout(t);
      senal?.removeEventListener('abort', fin);
      ok();
    };
    const t = setTimeout(fin, ms);
    senal?.addEventListener('abort', fin);
  });
}

/** Vuelve cuando S confirma que tiene el archivo entero. Si no puede (o se aborta), lanza FalloSubida. */
export async function subirArchivo(o: OpcionesSubida): Promise<void> {
  const { id, plan, senal } = o;
  const total = plan.trozos;
  const ruta = `/api/enlaces/${id}/archivo`;
  let motivo = TEXTO_FALLO_SUBIDA;

  /** Una peticion y la lectura de su respuesta (`leer`), con un solo plazo para las dos. */
  const pedir = async <T>(metodo: string, r: string, cuerpo: object | Bytes | undefined, leer: (res: Response) => Promise<T>): Promise<T> => {
    if (senal?.aborted) throw new FalloSubida(TEXTO_SUBIDA_CANCELADA);
    return conPlazo(o.plazoMs, senal, async (s) => leer(await o.pedir(metodo, r, cuerpo, s)));
  };

  /** El JSON de un 200; null si fallo de un modo que se puede reintentar (red, 5xx, 408 o 429). Con lo demas, lanza. */
  const intentar = async (metodo: string, r: string, cuerpo?: Bytes): Promise<Record<string, unknown> | null> => {
    motivo = TEXTO_FALLO_SUBIDA;
    try {
      return await pedir(metodo, r, cuerpo, async (res) => {
        if (res.status === 200) return (await res.json()) as Record<string, unknown> | null;
        motivo = await textoDe(res);
        if (res.status < 500 && res.status !== 408 && res.status !== 429) throw new FalloSubida(motivo);
        return null;
      });
    } catch (e) {
      if (e instanceof FalloSubida) throw e;
      return null;
    }
  };

  await pedir('POST', ruta, { version: 1, id, trozos: total, bytes: plan.bytesCifrados }, async (res) => {
    if (res.status !== 201) throw new FalloSubida(await textoDe(res));
  });

  let hechos = new Set<number>();
  let avisados = -1;
  const avisar = (): void => {
    if (hechos.size === avisados) return;
    avisados = hechos.size;
    o.alAvanzar?.({ hechos: avisados, total });
  };

  /** Manda esos trozos en orden, cada uno cifrado justo antes. true si con el ultimo S ya no espera mas. */
  const mandar = async (indices: number[]): Promise<boolean> => {
    let faltan: unknown;
    for (const n of indices) {
      const j = await intentar('PUT', `${ruta}/${n}`, cifrarTrozo(o.kArchivo, id, n, total, trozoClaro(o.datos, plan, n)));
      if (!j) return false;
      faltan = j.faltan;
      hechos.add(n);
      avisar();
    }
    return faltan === 0;
  };

  /** Los trozos que hay que mandar segun S (ninguno: ya esta completo), o null si no se pudo saber. */
  const consultar = async (): Promise<number[] | null> => {
    const j = await intentar('GET', ruta);
    if (!j || !Array.isArray(j.tiene)) return null;
    const todos = Array.from({ length: total }, (_, n) => n);
    const tiene = j.completo === true ? todos : todos.filter((n) => (j.tiene as unknown[]).includes(n));
    hechos = new Set(tiene);
    avisar();
    if (j.completo === true) return [];
    const faltan = todos.filter((n) => !hechos.has(n));
    // los tiene todos y no lo dio por completo (no pudo guardarlo): repetir el ultimo lo cierra
    return faltan.length > 0 ? faltan : [total - 1];
  };

  avisar();
  let pendientes: number[] | null = Array.from({ length: total }, (_, n) => n);
  let mejor = 0;
  let ronda = 0;
  for (;;) {
    if (pendientes?.length === 0 || (pendientes && (await mandar(pendientes)))) return;
    // cada trozo nuevo que llega renueva las rondas: un archivo grande no se pierde por cortes sueltos
    if (hechos.size > mejor) {
      mejor = hechos.size;
      ronda = 0;
    }
    if (ronda === RONDAS) throw new FalloSubida(motivo);
    await pausa(o.pausaMs * Math.min(2 ** ronda, MAX_DUPLICADO), senal);
    ronda++;
    pendientes = await consultar();
  }
}
