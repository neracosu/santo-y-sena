// Constantes del protocolo v1 (ver protocolo/ESPECIFICACION.md).
export const VERSION = 1;

export const ETIQUETA_SECRETO = "SyS v1 secreto";
export const ETIQUETA_COMPROMISO = "SyS v1 compromiso";
export const ETIQUETA_CODIGO = "SyS v1 codigo";
export const ETIQUETA_APROBACION = "SyS v1 aprobacion";
export const ETIQUETA_ENTREGA = "SyS v1 entrega";
export const ETIQUETA_ARCHIVO = "SyS v1 archivo";

export const MAX_SECRETO = 65536;
export const MAX_INTENTOS = 5;
export const VIGENCIA_INVITACION_MS = 72 * 3600e3;
export const VIGENCIA_MAXIMA_MS = 7 * 24 * 3600e3;
export const VIGENCIA_SOLICITUD_MS = 24 * 3600e3;

// ---------- Aprobacion local v1 (fase 1b, spec seccion 11) ----------
export const ETIQUETA_APROBAR_LOCAL = "SyS v1 aprobar-local";
export const ETIQUETA_DESBLOQUEO = "SyS v1 desbloqueo";
export const ETIQUETA_EMPAREJAR = "SyS v1 emparejar";
export const ETIQUETA_PRF = "SyS v1 prf";
export const ETIQUETA_KTEL = "SyS v1 ktel";
export const ETIQUETA_RANURA = "SyS v1 ranura";
export const ETIQUETA_RELEVO = "SyS v1 relevo";
export const ETIQUETA_BUZON = "SyS v1 buzon";
export const ETIQUETA_ALTA = "SyS v1 alta";

export const RP_ID = "app.santoysena.app";
export const ORIGEN = "https://app.santoysena.app";
export const VIGENCIA_LOCAL_MS = 300_000;

// ---------- La puerta, entrega 2 (spec seccion 13) ----------
export const ETIQUETA_ENTRAR = "SyS v1 entrar";
export const ETIQUETA_VALE = "SyS v1 vale";
export const ETIQUETA_MIEMBRO = "SyS v1 miembro";
export const VIGENCIA_ENTRADA_MS = 120_000;
export const VIGENCIA_VALE_MS = 60_000;
