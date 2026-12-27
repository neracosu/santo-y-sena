// Texto del aviso push segun la carga que manda el relevo: {"t":"hay-algo"} (una solicitud), {"t":"generada"} (llego una
// clave generada), {"t":"aviso"} (un aviso de la puerta, 13.3) o {"t":"enlace"} (alguien abrio un enlace tuyo, 14.3).
// Nada mas: el relevo no sabe que se pide.

export const AVISO_SOLICITUD = 'Hay algo que aprobar';
export const AVISO_GENERADA = 'Llegó una clave generada';
export const AVISO_PUERTA = 'Hay un aviso de la puerta';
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

/** Los avisos de la puerta y los de los enlaces no pisan a una solicitud sin leer: cada clase tiene su propia notificacion. */
export function etiquetaAviso(carga: string | null): string {
  const t = tipoDe(carga);
  return t === 'aviso' ? 'santo-aviso' : t === 'enlace' ? 'santo-enlace' : 'santo-aprobar';
}

/** Opciones de la notificacion. Con renotify, la segunda de una misma etiqueta reemplaza a la primera y vuelve a sonar. */
export function opcionesAviso(carga: string | null): { body: string; tag: string; renotify: true; icon: string } {
  return { body: textoAviso(carga), tag: etiquetaAviso(carga), renotify: true, icon: 'icono-192.png' };
}
