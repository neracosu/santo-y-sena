// Error de uso: argumentos o plantilla que no se aceptan. El agente lo convierte en un mensaje
// por la salida de errores y el codigo 2 (como «mal escrito» en la ayuda).
export class ErrorUso extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ErrorUso';
  }
}
