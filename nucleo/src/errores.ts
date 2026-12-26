// Errores del protocolo. Cada uno lleva `motivo` (estable, para el codigo) y un mensaje
// en espanol (Venezuela) apto para mostrar al usuario. Ningun mensaje revela si una invitacion existio.

export class ErrorProtocolo extends Error {
  readonly motivo: string;
  constructor(nombre: string, motivo: string, mensaje: string) {
    super(mensaje);
    this.name = nombre;
    this.motivo = motivo;
  }
}

export class ErrorCifrado extends ErrorProtocolo {
  constructor(motivo = "descifrado") {
    super("ErrorCifrado", motivo, "No se pudo abrir el secreto.");
  }
}

const MENSAJES_SECRETO: Record<string, string> = {
  vacio: "El secreto no puede estar vacío.",
  "muy-grande": "El secreto es demasiado grande (máximo 64 KiB).",
};
export class ErrorSecreto extends ErrorProtocolo {
  constructor(motivo: "vacio" | "muy-grande") {
    super("ErrorSecreto", motivo, MENSAJES_SECRETO[motivo]!);
  }
}

const MENSAJES_ARCHIVO = {
  vacio: "El archivo está vacío.",
  sobre: "Los datos del archivo no son válidos.",
  nombre: "El nombre del archivo no es válido (máximo 255 bytes).",
  tipo: "El tipo del archivo no es válido.",
  nota: "La nota es demasiado larga (máximo 4096 bytes).",
  trozo: "El archivo llegó incompleto o dañado.",
  tamano: "El tamaño del archivo no es válido.",
  relleno: "El archivo llegó incompleto o dañado.",
  hash: "El archivo llegó incompleto o dañado.",
};
export class ErrorArchivo extends ErrorProtocolo {
  declare readonly motivo: keyof typeof MENSAJES_ARCHIVO;
  constructor(motivo: keyof typeof MENSAJES_ARCHIVO) {
    super("ErrorArchivo", motivo, MENSAJES_ARCHIVO[motivo]);
  }
}

export class ErrorVigencia extends ErrorProtocolo {
  constructor(motivo = "excede-maximo") {
    super("ErrorVigencia", motivo, "La vigencia de la invitación no es válida (máximo 7 días).");
  }
}

export class ErrorEnlace extends ErrorProtocolo {
  constructor(motivo: "incompleto" | string = "incompleto") {
    super("ErrorEnlace", motivo, "El enlace está incompleto o dañado. Pídele a quien te lo envió que lo mande de nuevo.");
  }
}

const MENSAJES_CODIGO: Record<string, string> = {
  invalido: "El código debe tener 4 dígitos.",
  "no-coincide": "El código no coincide.",
  compromiso: "La solicitud no es válida. Pídele a la otra persona que empiece de nuevo.",
  agotada: "Se agotaron los intentos. Esta invitación ya no puede aprobarse.",
  cerrada: "Esta invitación ya no puede aprobarse.",
  "ya-aprobada": "Esta invitación ya fue aprobada para otro dispositivo.",
  "posiblemente-filtrada": "Llegó otra solicitud mientras había una abierta: posiblemente alguien más tiene el enlace.",
  "sin-solicitud": "No hay una solicitud abierta. Pídele a la otra persona que empiece de nuevo.",
};
export class ErrorCodigo extends ErrorProtocolo {
  constructor(motivo: string) {
    super("ErrorCodigo", motivo, MENSAJES_CODIGO[motivo] ?? "El código no es válido.");
  }
}

export class ErrorAprobacion extends ErrorProtocolo {
  constructor(motivo: string = "no-concedida") {
    super("ErrorAprobacion", motivo, "La aprobación no fue concedida.");
  }
}

// `vencida` y `usada` comparten mensaje a proposito: no se revela si la invitacion existio.
export class ErrorServidor extends ErrorProtocolo {
  constructor(motivo: string = "no-disponible") {
    const noDisponible = motivo === "vencida" || motivo === "usada";
    super(
      "ErrorServidor",
      motivo,
      noDisponible ? "Esta invitación ya no está disponible." : "No se pudo completar la operación con el servidor. Intenta de nuevo más tarde.",
    );
  }
}

// Un mensaje de los enlaces (spec seccion 6) mal formado. `motivo` es '<mensaje>:<campo>'; nunca lleva el contenido.
export class ErrorMensaje extends ErrorProtocolo {
  constructor(motivo: string) {
    super("ErrorMensaje", motivo, "El mensaje recibido no es válido.");
  }
}

const MENSAJES_LOCAL: Record<string, string> = {
  solicitud: "La solicitud no es válida.",
  emparejar: "Los datos del emparejamiento no son válidos.",
  puerta: "Los datos de la puerta no son válidos.",
};
// Aprobacion local (spec seccion 11): solicitud o emparejamiento mal formados.
export class ErrorLocal extends ErrorProtocolo {
  constructor(motivo: "solicitud" | "emparejar" | "puerta", detalle?: string) {
    super("ErrorLocal", detalle ? `${motivo}:${detalle}` : motivo, MENSAJES_LOCAL[motivo]!);
  }
}
