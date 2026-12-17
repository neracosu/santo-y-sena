import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Entrada } from './boveda.js';

export const TOPE_LINEA = 1024 * 1024;

/** Lo que ven la CLI (en stderr) y el MCP mientras el agente espera la aprobacion del telefono. */
export const ESPERANDO_TELEFONO = 'Esperando tu aprobación en el teléfono…';

export type UsoTipo = 'ssh' | 'ssh-envoltura' | 'mysql' | 'mysqldump' | 'http';

export type Pedido =
  | { op: 'estado' }
  | { op: 'lista' }
  | { op: 'registro'; ultimos: number }
  | { op: 'bloquear' }
  | { op: 'iniciar'; frase: string }
  // sin frase: lo aprueba el telefono (11.7)
  | { op: 'desbloquear'; frase?: string }
  | { op: 'agregar'; frase?: string; entrada: Entrada }
  // generar un usuario MySQL por cPanel: lo aprueba el telefono y la clave solo va al telefono (11.7);
  // `nuevo` es el alias de la credencial nueva (por defecto, el `usuario` tal como se escribio, sin prefijo)
  | { op: 'generar'; tipo: 'mysql'; admin: string; nuevo?: string; usuario: string; base: string; soloLectura: boolean; origen: 'cli' | 'mcp' }
  | { op: 'quitar'; frase: string; alias: string }
  | { op: 'permitir'; frase: string; alias: string; minutos?: number }
  | { op: 'revocar'; alias: string }
  // emparejar abre un dialogo en la misma conexion: ver MensajeEmparejar
  | { op: 'emparejar'; frase: string; nombre: string }
  | { op: 'dispositivos'; frase: string }
  | { op: 'olvidar'; frase: string; id: string }
  | {
      op: 'usar';
      alias: string;
      uso: UsoTipo;
      args: string[];
      origen: 'cli' | 'mcp';
      limiteMs?: number;
    };

/**
 * `motivo` (opcional) dice por que no se obtuvo la aprobacion del telefono: la CLI lo usa para ofrecer
 * la frase como respaldo (relevo, pausa, freno, sin-telefono).
 */
export type Respuesta =
  | { t: 'respuesta'; ok: true; datos?: unknown }
  | { t: 'respuesta'; ok: false; mensaje: string; motivo?: string };

export type Mensaje =
  | { t: 'entrada'; d: string }
  | { t: 'fin-entrada' }
  | { t: 'salida'; d: string }
  | { t: 'error'; d: string }
  | { t: 'codigo'; n: number }
  // el agente espera la aprobacion del telefono (no final)
  | { t: 'esperando' }
  | MensajeEmparejar
  | Respuesta;

/**
 * Dialogo de emparejar (11.4), todo en la conexion que presento la frase:
 * agente -> cliente: `enlace` (para el QR), `aviso` (un mensaje del telefono descartado),
 * `codigo-pedido` (pedir los 6 digitos; con `d` si hay que repetirlo) y al final la `respuesta`
 * (ok con `{ id, nombre }`). cliente -> agente: `{ t: 'codigo', codigo }`.
 */
export type MensajeEmparejar =
  | { t: 'enlace'; enlace: string; vence: string }
  | { t: 'aviso'; d: string }
  | { t: 'codigo-pedido'; d?: string };

export type CodigoEmparejar = { t: 'codigo'; codigo: string };

// Lee JSON por lineas. Si una linea pasa de TOPE_LINEA, destruye el socket y lanza error.
// Una linea que no es JSON lanza SyntaxError sin cerrar el socket: quien llama puede responder
// y debe cerrarlo el mismo (salir del bucle tampoco lo cierra).
export async function* lineas(socket: Duplex): AsyncIterable<unknown> {
  let pendiente = Buffer.alloc(0);
  for await (const trozo of socket.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer | string>) {
    pendiente = Buffer.concat([pendiente, typeof trozo === 'string' ? Buffer.from(trozo) : trozo]);
    let i: number;
    while ((i = pendiente.indexOf(0x0a)) >= 0) {
      const linea = pendiente.subarray(0, i);
      pendiente = pendiente.subarray(i + 1);
      if (linea.length > TOPE_LINEA) return excede(socket);
      if (linea.length === 0) continue;
      yield JSON.parse(linea.toString('utf8'));
    }
    if (pendiente.length > TOPE_LINEA) return excede(socket);
  }
  if (pendiente.length > 0) yield JSON.parse(pendiente.toString('utf8'));
}

function excede(socket: Duplex): never {
  socket.destroy();
  throw new Error('linea demasiado larga (tope 1 MiB)');
}

export function enviar(socket: Duplex, msg: object): void {
  socket.write(JSON.stringify(msg) + '\n');
}

function conectar(rutaSocket: string): Promise<Socket> {
  return new Promise((res, rej) => {
    const s = connect(rutaSocket);
    s.once('connect', () => {
      s.removeListener('error', rej);
      res(s);
    });
    s.once('error', rej);
  });
}

// Una conexion por pedido; devuelve la primera respuesta. Lo que llegue antes (p. ej. `esperando`) va a `alOtro`.
export async function pedir(rutaSocket: string, p: Pedido, alOtro?: (m: Mensaje) => void): Promise<Respuesta> {
  const s = await conectar(rutaSocket);
  try {
    enviar(s, p);
    for await (const m of lineas(s)) {
      if (m && typeof m === 'object' && (m as { t?: unknown }).t === 'respuesta') return m as Respuesta;
      if (m && typeof m === 'object') alOtro?.(m as Mensaje);
    }
    throw new Error('el agente cerro la conexion sin responder');
  } finally {
    s.destroy();
  }
}

/** Abre una conexion, manda el pedido y la deja abierta para un dialogo (emparejar). */
export async function abrirDialogo(rutaSocket: string, p: Pedido): Promise<Socket> {
  const s = await conectar(rutaSocket);
  enviar(s, p);
  return s;
}

export async function abrirUso(rutaSocket: string, p: Pedido & { op: 'usar' }): Promise<Duplex> {
  const s = await conectar(rutaSocket);
  enviar(s, p);
  return s;
}
