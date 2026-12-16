import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { lineas, enviar, pedir, abrirUso, TOPE_LINEA } from '../src/protocolo.js';

let dir: string;
let ruta: string;
let servidor: Server | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'santo-proto-'));
  ruta = join(dir, 's.sock');
});
afterEach(async () => {
  if (servidor) await new Promise((r) => servidor!.close(() => r(null)));
  servidor = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function escuchar(f: (s: Socket) => void): Promise<void> {
  servidor = createServer(f);
  return new Promise((r) => servidor!.listen(ruta, () => r()));
}
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('lineas', () => {
  it('une una linea partida en dos write', async () => {
    const recibidos: unknown[] = [];
    await escuchar(async (s) => {
      for await (const m of lineas(s)) recibidos.push(m);
    });
    const c = connect(ruta);
    await new Promise((r) => c.once('connect', () => r(null)));
    c.write('{"a":');
    await pausa(30);
    c.write('1}\n');
    await pausa(30);
    c.end();
    await pausa(50);
    expect(recibidos).toEqual([{ a: 1 }]);
  });

  it('dos mensajes en un write salen como dos', async () => {
    const recibidos: unknown[] = [];
    await escuchar(async (s) => {
      for await (const m of lineas(s)) recibidos.push(m);
    });
    const c = connect(ruta);
    await new Promise((r) => c.once('connect', () => r(null)));
    c.write('{"a":1}\n{"b":2}\n');
    await pausa(30);
    c.end();
    await pausa(50);
    expect(recibidos).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('una linea de mas de 1 MiB cierra la conexion', async () => {
    let error: unknown;
    await escuchar(async (s) => {
      try {
        for await (const _ of lineas(s)) { /* nada */ }
      } catch (e) {
        error = e;
      }
    });
    const c = connect(ruta);
    await new Promise((r) => c.once('connect', () => r(null)));
    const cerrado = new Promise((r) => c.once('close', () => r(null)));
    c.on('error', () => {});
    c.write('x'.repeat(TOPE_LINEA + 10));
    await cerrado;
    expect(error).toBeInstanceOf(Error);
  });
});

describe('pedir / abrirUso', () => {
  it('pedir devuelve la respuesta del servidor', async () => {
    await escuchar(async (s) => {
      for await (const m of lineas(s)) {
        enviar(s, { t: 'respuesta', ok: true, datos: { eco: m } });
      }
    });
    const r = await pedir(ruta, { op: 'estado' });
    expect(r).toEqual({ t: 'respuesta', ok: true, datos: { eco: { op: 'estado' } } });
  });

  it('abrirUso devuelve el socket para retransmitir', async () => {
    await escuchar(async (s) => {
      for await (const m of lineas(s)) {
        if ((m as { op?: string }).op === 'usar') enviar(s, { t: 'salida', d: 'aG9sYQ==' });
      }
    });
    const sock = await abrirUso(ruta, { op: 'usar', alias: 'a', uso: 'ssh', args: [], origen: 'cli' });
    const it = lineas(sock)[Symbol.asyncIterator]();
    expect((await it.next()).value).toEqual({ t: 'salida', d: 'aG9sYQ==' });
    sock.destroy();
  });
});
