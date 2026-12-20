// Errores de los equipos (fase 3): nomina, nombres y pase de plan. Igual que en errores.ts: `motivo` estable
// para el codigo ('<cosa>:<detalle>') y un mensaje en espanol (Venezuela) apto para mostrar.
import { ErrorProtocolo } from "./errores.js";

const MENSAJES_EQUIPO: Record<string, string> = {
  nomina: "La lista del equipo no es válida.",
  nombre: "El nombre no es válido (máximo 64 bytes).",
  alta: "La solicitud para unirse al equipo no es válida.",
  baja: "La salida del equipo no es válida.",
  invitacion: "La invitación al equipo no es válida o está incompleta.",
  "invitacion:version": "Esta invitación al equipo es de una versión que esta app no entiende.",
  bitacora: "El registro de auditoría no es válido.",
  "bitacora:cabeza": "El registro que da el servidor no coincide con el que ya habías visto.",
  "bitacora:actor": "El registro trae la firma de alguien que nunca fue del equipo.",
  pase: "El pase del plan no es válido.",
  "pase:vencido": "El pase del plan está vencido.",
  "pase:aun-no-vigente": "El pase del plan todavía no está vigente.",
};

export class ErrorEquipo extends ErrorProtocolo {
  constructor(motivo: string) {
    const cosa = motivo.split(":")[0]!;
    super("ErrorEquipo", motivo, MENSAJES_EQUIPO[motivo] ?? MENSAJES_EQUIPO[cosa] ?? "Los datos del equipo no son válidos.");
  }
}
