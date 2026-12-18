import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';

// Registro de peticiones reenviadas y de eventos: una linea JSON por cada uno, en un archivo con modo 600.
// Nunca lleva consulta, cabeceras ni cuerpos: solo quien, a que sistema, que ruta (recortada), cuanto y, si una
// regla intervino, cual.

// Lineas que no son una peticion reenviada: WebSocket (al abrir, o al rechazarlo ya autenticado, y al cerrar),
// canje de un vale, entrada al sistema real, salida y corte (el agente corto a la persona o quito el sistema).
// Sin `evento`, la linea es una peticion.
export type EventoRegistro = 'ws-abre' | 'ws-cierra' | 'canje' | 'entrada' | 'salida' | 'corte';
// Motivos fijos (nunca una clave, una cookie ni el texto de un error): el de la entrada o el del canje.
export type MotivoRegistro = 'ok' | 'sin-campos' | 'rechazada' | 'tiempo' | 'navegador' | 'claves' | 'cerrada' | 'vale-invalido';

// La regla que intervino (reglas.ts): un bloqueo, o una ruta que espero o tenia la aprobacion del dueño.
// `ficha`: un envio con una ficha del escalon 4 que no pasa (usada, vencida, ajena, mal puesta o hacia otro origen).
export type ReglaRegistro = 'clave' | 'sensible' | 'descarga' | 'ritmo' | 'ruta' | 'metodo' | 'ficha';

const EVENTOS = new Set<string>(['ws-abre', 'ws-cierra', 'canje', 'entrada', 'salida', 'corte']);
const MOTIVOS = new Set<string>(['ok', 'sin-campos', 'rechazada', 'tiempo', 'navegador', 'claves', 'cerrada', 'vale-invalido']);
const REGLAS = new Set<string>(['clave', 'sensible', 'descarga', 'ritmo', 'ruta', 'metodo', 'ficha']);

export interface LineaRegistro {
  t: string;
  persona: string;
  sistema: string;
  metodo: string;
  ruta: string;
  estado: number;
  bytes: number;
  ms: number;
  evento?: EventoRegistro;
  motivo?: MotivoRegistro;
  regla?: ReglaRegistro;
}

const TOPE_RUTA = 512;
// 8 o mas digitos seguidos, o 24 o mas caracteres de [A-Za-z0-9_-]: tokens de sesion, ids, firmas
const SECRETO = /\d{8,}|[A-Za-z0-9_-]{24,}/;

// Ruta sin consulta ni fragmento; cada segmento se corta donde empieza algo que parece un token.
export function rutaParaRegistro(ruta: string): string {
  const camino = ruta.split(/[?#]/, 1)[0]!;
  const salida = camino
    .split('/')
    .map((seg) => {
      const m = SECRETO.exec(seg);
      return m ? `${seg.slice(0, m.index)}…` : seg;
    })
    .join('/');
  return salida.length > TOPE_RUTA ? `${salida.slice(0, TOPE_RUTA)}…` : salida;
}

export class Registro {
  private fd: number | null;

  constructor(readonly ruta: string) {
    this.fd = openSync(ruta, 'a', 0o600);
    fchmodSync(this.fd, 0o600); // si ya existia con otro modo
  }

  // Escritura sincrona de una linea corta: el orden queda fijo y nada se pierde al cerrar.
  // Un fallo de disco no tumba la puerta.
  anotar(l: LineaRegistro): void {
    if (this.fd === null) return;
    const limpia: LineaRegistro = {
      t: l.t,
      persona: l.persona,
      sistema: l.sistema,
      metodo: l.metodo,
      ruta: l.ruta,
      estado: l.estado,
      bytes: l.bytes,
      ms: l.ms,
    };
    if (l.evento !== undefined && EVENTOS.has(l.evento)) limpia.evento = l.evento;
    if (l.motivo !== undefined && MOTIVOS.has(l.motivo)) limpia.motivo = l.motivo;
    if (l.regla !== undefined && REGLAS.has(l.regla)) limpia.regla = l.regla;
    try {
      writeSync(this.fd, JSON.stringify(limpia) + '\n');
    } catch {
      // sin registro antes que sin servicio
    }
  }

  async cerrar(): Promise<void> {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    closeSync(fd);
  }
}
