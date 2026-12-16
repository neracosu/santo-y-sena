// Constantes del protocolo v1 (ver protocolo/ESPECIFICACION.md).
export const VERSION = 1;

export const ETIQUETA_SECRETO = "SyS v1 secreto";
export const ETIQUETA_COMPROMISO = "SyS v1 compromiso";
export const ETIQUETA_CODIGO = "SyS v1 codigo";
export const ETIQUETA_APROBACION = "SyS v1 aprobacion";
export const ETIQUETA_ENTREGA = "SyS v1 entrega";

export const MAX_SECRETO = 65536;
export const MAX_INTENTOS = 5;
export const VIGENCIA_INVITACION_MS = 72 * 3600e3;
export const VIGENCIA_MAXIMA_MS = 7 * 24 * 3600e3;
export const VIGENCIA_SOLICITUD_MS = 24 * 3600e3;
