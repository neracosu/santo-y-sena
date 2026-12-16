import { join } from 'node:path';

export function rutas(): { estado: string; boveda: string; registro: string; socket: string } {
  const estado = process.env.SANTO_ESTADO || '/var/lib/santo';
  const socket = process.env.SANTO_SOCKET || '/run/santo/agente.sock';
  return {
    estado,
    boveda: join(estado, 'boveda.syb'),
    registro: join(estado, 'registro.jsonl'),
    socket,
  };
}
