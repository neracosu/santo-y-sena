// Texto del aviso push segun la carga que manda el relevo: {"t":"hay-algo"} (una solicitud) o
// {"t":"generada"} (llego una clave generada). Nada mas: el relevo no sabe que se pide.

export const AVISO_SOLICITUD = 'Hay algo que aprobar';
export const AVISO_GENERADA = 'Llegó una clave generada';

export function textoAviso(carga: string | null): string {
  try {
    const j: unknown = JSON.parse(carga ?? '');
    if (typeof j === 'object' && j !== null && (j as { t?: unknown }).t === 'generada') return AVISO_GENERADA;
  } catch {
    // carga ilegible: se avisa como una solicitud
  }
  return AVISO_SOLICITUD;
}
