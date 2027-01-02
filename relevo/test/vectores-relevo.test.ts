// Lo que se firma ante el relevo, segun lo publicado en protocolo/vectores-relevo.json.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { describe, expect, it } from 'vitest';
import guardados from '../../protocolo/vectores-relevo.json';
import { bytesFirmados } from '../src/auth.js';
import { relevoEn } from './ayuda.js';

const deHex = (h: string): string => b64u(new Uint8Array(Buffer.from(h, 'hex')));

describe('vectores del relevo: bytes firmados', () => {
  it.each(guardados.firmados)('$nombre', ({ metodo, ruta, ts, cuerpo, bytes_hex }) => {
    const bytes = bytesFirmados(metodo, ruta, ts, new TextEncoder().encode(cuerpo));
    expect(Buffer.from(bytes).toString('hex')).toBe(bytes_hex);
  });
});

describe('vectores del relevo: el relevo los acepta tal cual', () => {
  it('acuse, respaldo y deposito', async () => {
    const de = (nombre: string) => guardados.firmados.find((f) => f.nombre === nombre)!;
    const idAgente = de('deposito').cabeceras['x-santo-de']!;
    const idTel = guardados.id_buzon.id;
    const publicaAgente = deHex(guardados.registro.publica_ed25519);
    const t = de('acuse').ts;
    const { epoca } = JSON.parse(de('acuse').cuerpo) as { epoca: string };
    const buzon = { push: null, siguiente: 4, mensajes: [], leido: t };
    const dir = mkdtempSync(join(tmpdir(), 'vectores-relevo-'));
    try {
      writeFileSync(join(dir, 'buzones.json'), JSON.stringify({
        version: 2, alias: {},
        buzones: {
          [idAgente]: { ...buzon, tipo: 'ed25519', publica: publicaAgente, epoca: 'AAAAAAAAAAA' },
          [idTel]: {
            ...buzon, tipo: 'p256', publica: deHex(guardados.id_buzon.pk_lectura_p256), epoca, agente: idAgente,
            mensajes: [{ n: 3, cuerpo: 'x', creado: t, bytes: 3 }],
          },
        },
      }));
      writeFileSync(join(dir, 'agentes.json'), JSON.stringify({
        version: 1, gastadas: {},
        agentes: { [idAgente]: { ed25519: publicaAgente, desde: t, probado: true, telefonos: [], sesiones: [], respaldoTs: 0 } },
      }));
      const r = await relevoEn(dir, { t });
      try {
        const mandar = async (nombre: string) => {
          const { metodo, ruta, cuerpo, cabeceras } = de(nombre);
          const x = await fetch(r.base + ruta, { method: metodo, headers: { 'content-type': 'application/json', ...(cabeceras as Record<string, string>) }, body: cuerpo });
          return [x.status, await x.text()];
        };
        expect(await mandar('acuse')).toEqual([204, '']);
        // sin la lista el deposito no entra: la que publica el vector es la que lo habilita
        expect((await mandar('deposito'))[0]).toBe(403);
        expect(await mandar('respaldo')).toEqual([204, '']);
        expect(await mandar('deposito')).toEqual([202, '{"ok":true}']);
      } finally {
        await r.cerrar();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
