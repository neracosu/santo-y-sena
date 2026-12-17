import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';

// Registro de peticiones reenviadas: una linea JSON por peticion, en un archivo con modo 600.
// Nunca lleva consulta, cabeceras ni cuerpos: solo quien, a que sistema, que ruta (recortada) y cuanto.

export interface LineaRegistro {
  t: string;
  persona: string;
  sistema: string;
  metodo: string;
  ruta: string;
  estado: number;
  bytes: number;
  ms: number;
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
