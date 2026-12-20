// Entrada del paquete para los equipos (fase 3): nomina, alta de un miembro, pase de plan, bitacora (auditoria) y
// aprobadores de respaldo.
// Lo demas del flujo de un respaldo (recibirSolicitud, rechazar, olvidarAprobacion, codigoReceptor...) es lo
// mismo de los enlaces y sale por @santo-y-sena/nucleo/enlaces.
export { ErrorEquipo } from "./errores-equipos.js";
export * from "./nomina.js";
export * from "./alta.js";
export * from "./pase.js";
export * from "./bitacora.js";
export * from "./respaldo.js";
