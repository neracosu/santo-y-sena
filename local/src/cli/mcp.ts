import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { crearServidorMcp } from '../mcp.js';
import { rutaSocket, type Io } from './comun.js';

/** santo mcp: conecta el servidor MCP a la entrada y salida estandar hasta que la entrada se cierre. */
export async function correrMcp(io: Io): Promise<number> {
  const servidor = crearServidorMcp(rutaSocket());
  const transporte = new StdioServerTransport(io.entrada as never, io.salida as never);
  const cerrado = new Promise<void>((r) => {
    transporte.onclose = r;
    io.entrada.once('end', () => void transporte.close());
    io.entrada.once('close', () => void transporte.close());
  });
  await servidor.connect(transporte);
  await cerrado;
  return 0;
}
