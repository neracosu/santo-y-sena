import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';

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

// ---- lectura para el panel del dueño (evento `registro`, 13.7) ----

/** Tope de filas que el panel recibe. */
export const TOPE_FILAS_PANEL = 50;
// de atras hacia adelante, en trozos de 256 KiB, y sin pasar de 8 MiB leidos
const TROZO = 256 * 1024;
const TOPE_LEIDO = 8 * 1024 * 1024;

const esTexto = (x: unknown): x is string => typeof x === 'string';
const esNumero = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

// Una fila del archivo, copiada campo a campo (solo los de LineaRegistro): nada mas pasa al panel.
function filaValida(x: unknown): LineaRegistro | null {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const o = x as Record<string, unknown>;
  if (!esTexto(o.t) || !esTexto(o.persona) || !esTexto(o.sistema) || !esTexto(o.metodo) || !esTexto(o.ruta)) return null;
  if (!esNumero(o.estado) || !esNumero(o.bytes) || !esNumero(o.ms)) return null;
  const f: LineaRegistro = { t: o.t, persona: o.persona, sistema: o.sistema, metodo: o.metodo, ruta: o.ruta, estado: o.estado, bytes: o.bytes, ms: o.ms };
  if (esTexto(o.evento) && EVENTOS.has(o.evento)) f.evento = o.evento as EventoRegistro;
  if (esTexto(o.motivo) && MOTIVOS.has(o.motivo)) f.motivo = o.motivo as MotivoRegistro;
  if (esTexto(o.regla) && REGLAS.has(o.regla)) f.regla = o.regla as ReglaRegistro;
  return f;
}

/**
 * Las ultimas filas del registro (hasta 50), las mas nuevas primero, de una persona y/o de un sistema. Un filtro mal
 * formado da una lista vacia (falla cerrada); un archivo que no se puede leer, `ok: false` y lista vacia.
 */
export async function leerFilasDeRegistro(ruta: string, filtro: unknown): Promise<{ ok: boolean; filas: LineaRegistro[] }> {
  const f = typeof filtro === 'object' && filtro !== null && !Array.isArray(filtro) ? (filtro as Record<string, unknown>) : null;
  if (!f || !Number.isInteger(f.limite) || (f.limite as number) < 1) return { ok: true, filas: [] };
  if ((f.persona !== undefined && !esTexto(f.persona)) || (f.sistema !== undefined && !esTexto(f.sistema))) return { ok: true, filas: [] };
  const limite = Math.min(f.limite as number, TOPE_FILAS_PANEL);
  const persona = f.persona as string | undefined;
  const sistema = f.sistema as string | undefined;
  const filas: LineaRegistro[] = [];
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(ruta, 'r');
    const { size } = await fh.stat();
    let fin = size;
    let leido = 0;
    let resto = Buffer.alloc(0); // el comienzo (sin completar) de la linea que cruza el trozo
    while (fin > 0 && filas.length < limite && leido < TOPE_LEIDO) {
      const largo = Math.min(TROZO, fin);
      const buf = Buffer.alloc(largo);
      const { bytesRead } = await fh.read(buf, 0, largo, fin - largo);
      fin -= largo;
      leido += largo;
      const junto = Buffer.concat([buf.subarray(0, bytesRead), resto]);
      let fino = junto.length;
      // las lineas completas de este trozo, de la ultima a la primera; lo anterior al primer salto queda de resto
      for (let i = junto.lastIndexOf(0x0a, fino - 1); i >= 0 && filas.length < limite; i = junto.lastIndexOf(0x0a, fino - 1)) {
        agregar(junto.subarray(i + 1, fino));
        fino = i;
        if (fino === 0) break;
      }
      resto = junto.subarray(0, fino);
      if (fin === 0 && filas.length < limite) agregar(resto);
    }
    return { ok: true, filas };
  } catch {
    return { ok: false, filas: [] };
  } finally {
    await fh?.close().catch(() => undefined);
  }

  function agregar(linea: Buffer): void {
    if (linea.length === 0 || filas.length >= limite) return;
    let v: unknown;
    try {
      v = JSON.parse(linea.toString('utf8'));
    } catch {
      return;
    }
    const fila = filaValida(v);
    if (!fila) return;
    if (persona !== undefined && fila.persona !== persona) return;
    if (sistema !== undefined && fila.sistema !== sistema) return;
    filas.push(fila);
  }
}
