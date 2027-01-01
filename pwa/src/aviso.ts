// Texto del aviso push segun la carga que manda el relevo: {"t":"hay-algo"} (una solicitud), {"t":"generada"} (llego una
// clave nueva), {"t":"aviso"} (un aviso de la puerta, 13.3) o {"t":"enlace"} (alguien abrio un enlace tuyo, 14.3).
// Nada mas: el relevo no sabe que se pide.

export const AVISO_SOLICITUD = 'Hay algo que aprobar';
export const AVISO_GENERADA = 'Llegó una clave nueva';
export const AVISO_PUERTA = 'Hay un aviso de tu negocio';
export const AVISO_ENLACE = 'Alguien abrió tu enlace';

function tipoDe(carga: string | null): string | null {
  try {
    const j: unknown = JSON.parse(carga ?? '');
    if (typeof j === 'object' && j !== null && typeof (j as { t?: unknown }).t === 'string') return (j as { t: string }).t;
  } catch {
    // carga ilegible: se avisa como una solicitud
  }
  return null;
}

export function textoAviso(carga: string | null): string {
  const t = tipoDe(carga);
  if (t === 'generada') return AVISO_GENERADA;
  if (t === 'aviso') return AVISO_PUERTA;
  if (t === 'enlace') return AVISO_ENLACE;
  return AVISO_SOLICITUD;
}

const ETIQUETA_DE: Record<string, string> = { generada: 'santo-clave', aviso: 'santo-aviso', enlace: 'santo-enlace' };
const ETIQUETA_SOLICITUD = 'santo-aprobar';

/**
 * Cada clase tiene su propia notificacion: ninguna pisa a una solicitud sin leer, y tocar la de una clave nueva no abre
 * una solicitud. La elige el telefono, con el `t` que el relevo ya manda.
 */
export function etiquetaAviso(carga: string | null): string {
  const t = tipoDe(carga);
  return t !== null && Object.hasOwn(ETIQUETA_DE, t) ? ETIQUETA_DE[t]! : ETIQUETA_SOLICITUD;
}

/** Opciones de la notificacion. Con renotify, la segunda de una misma etiqueta reemplaza a la primera y vuelve a sonar. */
export function opcionesAviso(carga: string | null): { body: string; tag: string; renotify: true; icon: string } {
  return { body: textoAviso(carga), tag: etiquetaAviso(carga), renotify: true, icon: 'icono-192.png' };
}

// ---------- tocar un aviso ----------
// Del service worker a la app solo viaja la etiqueta: por mensaje si la app esta abierta, o en el fragmento si no.

const ETIQUETAS = [ETIQUETA_SOLICITUD, ...Object.values(ETIQUETA_DE)];
const TOCADO = 'aviso-tocado';
export const FRAGMENTO_AVISO = '#aviso=';

export interface VentanaApp {
  url: string;
  postMessage(m: unknown): void;
  focus(): Promise<unknown>;
}

/** Con la app abierta se le avisa y se enfoca; si no hay ninguna, se abre. La pagina de recibir no cuenta. */
export function atenderToque(etiqueta: string, ventanas: readonly VentanaApp[], abrir: (url: string) => Promise<unknown>): Promise<unknown> {
  const abierta = ventanas.find((v) => new URL(v.url).pathname.startsWith('/app/'));
  if (!abierta) return abrir(`/app/${FRAGMENTO_AVISO}${etiqueta}`);
  abierta.postMessage({ t: TOCADO, etiqueta });
  return abierta.focus();
}

const conocida = (e: unknown): string | null => (typeof e === 'string' && ETIQUETAS.includes(e) ? e : null);

export function etiquetaDeHash(hash: string): string | null {
  return hash.startsWith(FRAGMENTO_AVISO) ? conocida(hash.slice(FRAGMENTO_AVISO.length)) : null;
}

export function etiquetaDeMensaje(datos: unknown): string | null {
  const m = datos as { t?: unknown; etiqueta?: unknown } | null | undefined;
  return m?.t === TOCADO ? conocida(m.etiqueta) : null;
}
