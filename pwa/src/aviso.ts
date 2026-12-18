// Texto del aviso push segun la carga que manda el relevo: {"t":"hay-algo"} (una solicitud), {"t":"generada"} (llego una
// clave generada) o {"t":"aviso"} (un aviso de la puerta, 13.3). Nada mas: el relevo no sabe que se pide.

export const AVISO_SOLICITUD = 'Hay algo que aprobar';
export const AVISO_GENERADA = 'Llegó una clave generada';
export const AVISO_PUERTA = 'Hay un aviso de la puerta';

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
  return AVISO_SOLICITUD;
}

/** Los avisos de la puerta no pisan a una solicitud sin leer: cada clase tiene su propia notificacion. */
export function etiquetaAviso(carga: string | null): string {
  return tipoDe(carga) === 'aviso' ? 'santo-aviso' : 'santo-aprobar';
}
