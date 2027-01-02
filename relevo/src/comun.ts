// Piezas comunes de las rutas del relevo: ritmo por clave, lectura del cuerpo con tope y JSON de objeto.
import type { IncomingMessage } from 'node:http';

/** Cuenta eventos por clave en una ventana movil. */
export class Ritmo {
  private readonly m = new Map<string, number[]>();
  constructor(
    private readonly tope: number,
    private readonly ventanaMs: number,
  ) {}

  /** true si la clave todavia puede (sin contarlo). */
  puede(k: string, ahora: number): boolean {
    // una marca por delante del reloj es de antes de que lo atrasaran: no cuenta
    const marcas = (this.m.get(k) ?? []).filter((t) => t <= ahora && t > ahora - this.ventanaMs);
    if (marcas.length === 0) this.m.delete(k);
    else this.m.set(k, marcas);
    return marcas.length < this.tope;
  }

  contar(k: string, ahora: number): void {
    const marcas = this.m.get(k) ?? [];
    marcas.push(ahora);
    this.m.set(k, marcas);
  }

  olvidar(k: string): void {
    this.m.delete(k);
  }

  limpiar(ahora: number): void {
    for (const [k, marcas] of this.m) if (!marcas.some((t) => t <= ahora && t > ahora - this.ventanaMs)) this.m.delete(k);
  }
}

/** El cuerpo paso del tope. */
export class Excede extends Error {}

export function leerCuerpo(req: IncomingMessage, tope: number): Promise<Buffer> {
  return new Promise((ok, mal) => {
    const trozos: Buffer[] = [];
    let n = 0;
    let excedido = false;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (excedido) {
        if (n > 1_048_576) req.destroy();
        return;
      }
      if (n > tope) {
        excedido = true;
        mal(new Excede());
        return;
      }
      trozos.push(c);
    });
    req.on('end', () => {
      if (!excedido) ok(Buffer.concat(trozos));
    });
    req.on('error', (e) => mal(e));
    req.on('aborted', () => mal(new Error('abortado')));
  });
}

/** El cuerpo como objeto JSON; lanza si no es JSON o no es un objeto (null, un numero, una lista). */
export function objetoJson(cuerpo: Buffer): Record<string, unknown> {
  const j: unknown = JSON.parse(cuerpo.toString('utf8'));
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new Error('no es un objeto');
  return j as Record<string, unknown>;
}
