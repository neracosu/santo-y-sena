// La puerta como oyente: una conexion puerta.escuchar (13.7) que anota los eventos que el agente le manda.
import { connect, type Socket } from 'node:net';
import { enviar, lineas } from '../../src/protocolo.js';

export type EventoRecibido = { t: string; n?: string; [k: string]: unknown };

export async function escuchar(ruta: string): Promise<{ s: Socket; eventos: EventoRecibido[]; cerrada: Promise<void> }> {
  const s = await new Promise<Socket>((res, rej) => {
    const c = connect(ruta);
    c.once('connect', () => res(c));
    c.once('error', rej);
  });
  s.on('error', () => {});
  const eventos: EventoRecibido[] = [];
  const cerrada = new Promise<void>((res) => s.once('close', () => res()));
  enviar(s, { op: 'puerta.escuchar' });
  void (async () => {
    try {
      for await (const m of lineas(s)) eventos.push(m as EventoRecibido);
    } catch {
      // cerrada
    }
  })();
  return { s, eventos, cerrada };
}
