// Contrato del cable (13.7): todo pedido que el cliente de la puerta (src/agente.ts) puede mandar pasa el esquema
// real del agente (zPedidoPuerta de local/src/puerta/socket.ts). Si el agente cambia un campo, esto falla aqui y
// no en produccion con un «Pedido inválido».
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { zPedidoPuerta, CLASES_AVISO } from '../../local/src/puerta/socket.js';
import { autoridadPorSocket, type ClaseAviso } from '../src/agente.js';
import { AgenteFalso, idPersonaAlAzar, servir } from './fijos/agente-falso.js';

const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const b64 = (n: number): string => 'A'.repeat(n);

describe('contrato puerta → agente', () => {
  it('cada pedido del cliente, en todas sus formas, lo acepta zPedidoPuerta', async () => {
    const vistos: unknown[] = [];
    const a = new AgenteFalso();
    const s = await servir(a, join(mkdtempSync(join(tmpdir(), 'puerta-contrato-')), 'p.sock'), (m) => vistos.push(m));
    try {
      const au = autoridadPorSocket(s.ruta);
      const persona = idPersonaAlAzar();
      const id = b64(22);
      const asercion = { credId: b64(22), authenticatorData: b64(50), clientDataJSON: b64(100), firma: b64(96) };
      const nada = (p: Promise<unknown>) => p.catch(() => undefined);
      await nada(au.hola('puerta.ejemplo.test'));
      await nada(au.sistemas());
      await nada(au.vigentes());
      await nada(au.clave('uno', persona));
      await nada(au.claveDePrueba('uno', b64(16)));
      await nada(au.ruta(persona, 'uno', 'POST', '/admin/borrar?x=1', 'sensible'));
      await nada(au.ruta(persona, 'uno', 'GET', '/descargar', 'descarga'));
      await nada(au.entrada.crear({ modo: 'qr', idSistema: 'uno', ip: '203.0.113.7', navegador: 'Chrome en Windows' }));
      await nada(au.entrada.crear({ modo: 'telefono', idSistema: null, ip: '2001:db8::1', navegador: 'Firefox en Linux' }));
      await nada(au.entrada.abrir(id, b64(64)));
      await nada(au.entrada.aprobar(id, asercion, 42));
      await nada(au.entrada.aprobar(id, asercion, null, 'a-x.puerta.ejemplo.test', '203.0.113.7'));
      await nada(au.alta({ inv: id, enc: b64(43), ct: b64(400) }));
      await nada(au.altaEstado(id));
      await nada(au.vale(id, 'uno', 'puerta.ejemplo.test', '203.0.113.7'));
      await nada(au.vale(id, null, 'puerta.ejemplo.test', '203.0.113.7'));
      await nada(au.resultado(b64(16), { ok: true, campos: ['usuario'] }));
      for (const clase of CLASES_AVISO as readonly ClaseAviso[]) au.aviso(clase, persona, 'uno');
      au.aviso('salud');
      const e = au.escuchar(() => undefined);
      const total = 23;
      for (let i = 0; i < 100 && vistos.length < total; i++) await espera(20);
      e.cerrar();
      expect(vistos.length).toBe(total);
      const ops = new Set<string>();
      for (const v of vistos) {
        const r = zPedidoPuerta.safeParse(v);
        expect(r.success, JSON.stringify(v)).toBe(true);
        ops.add((v as { op: string }).op);
      }
      // todas las operaciones del esquema salen del cliente
      const delEsquema = zPedidoPuerta.options.map((o) => o.shape.op.value);
      expect([...ops].sort()).toEqual([...delEsquema].sort());
    } finally {
      await s.cerrar();
    }
  });
});
