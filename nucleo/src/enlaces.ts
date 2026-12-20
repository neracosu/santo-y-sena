// Entrada del paquete para los enlaces persona a persona (spec secciones 1 a 10): lo que usan S, E y R.
export {
  VERSION, MAX_SECRETO, MAX_INTENTOS, VIGENCIA_INVITACION_MS, VIGENCIA_MAXIMA_MS, VIGENCIA_SOLICITUD_MS,
} from "./constantes.js";
export {
  ErrorProtocolo, ErrorAprobacion, ErrorCifrado, ErrorCodigo, ErrorEnlace, ErrorMensaje, ErrorSecreto, ErrorServidor, ErrorVigencia,
} from "./errores.js";
export {
  crearInvitacion, formatearEnlace, leerEnlace, huella,
  type FragmentoEnlace, type GuardadoEmisor, type IdentidadEmisor, type RegistroInvitacion, type SolicitudActiva,
} from "./invitacion.js";
export {
  iniciarApertura, verificarRevelacion, calcularCodigo, codigoReceptor, normalizarCodigo, type EstadoReceptor,
} from "./codigo.js";
export {
  recibirSolicitud, aprobar, abrir, rechazar, liberarSolicitud, olvidarAprobacion, type Entrega,
} from "./aprobacion.js";
export * from "./mensajes-enlace.js";
