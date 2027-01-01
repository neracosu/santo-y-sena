// Que espera respuesta en el inicio, y en que orden.
import { describe, expect, it } from 'vitest';
import type { Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import type { EnlaceVisto } from '../src/enlaces.js';
import { esperas } from '../src/inicio.js';
import type { SolicitudRespaldo } from '../src/respaldos.js';
import type { Pendiente } from '../src/telefono.js';

const AHORA = 1_000_000;

const pendiente = (id: string, vence: number, quien = 'mcp@vps1'): Pendiente => ({
  id,
  canonica: new Uint8Array(),
  recibida: 0,
  solicitud: { tipo: 'desbloquear', detalle: '{}', quien, creada: 0, vence } as unknown as Solicitud,
});
const enlace = (id: string, estado: EnlaceVisto['estado'], nota = ''): EnlaceVisto => ({ id, estado, nota }) as unknown as EnlaceVisto;
const respaldo = (id: string, estado: SolicitudRespaldo['estado'], de = 'Ana'): SolicitudRespaldo => ({ id, estado, de }) as unknown as SolicitudRespaldo;
const vacio = { pendientes: [], enlaces: [], respaldos: [], altas: 0, ahora: AHORA };

describe('esperas', () => {
  it('ordena: vivas por vencimiento, enlaces, respaldos, altas y vencidas al final', () => {
    const r = esperas({
      pendientes: [pendiente('vencida', AHORA - 1), pendiente('tarde', AHORA + 300_000), pendiente('pronto', AHORA + 60_000, 'cli@oficina')],
      enlaces: [enlace('usado', 'usada'), enlace('e1', 'pendiente', 'para Luis')],
      respaldos: [respaldo('r-otro', 'de-otro'), respaldo('r1', 'por-atender')],
      altas: 2,
      ahora: AHORA,
    });
    expect(r).toEqual([
      { t: 'solicitud', id: 'pronto', titulo: 'Abrir la bóveda', linea: 'Dice ser tu servidor (oficina) · vence en menos de 1 minuto', viva: true },
      { t: 'solicitud', id: 'tarde', titulo: 'Abrir la bóveda', linea: 'Dice ser la IA (vps1) · vence en 5 minutos', viva: true },
      { t: 'enlace', id: 'e1', titulo: 'Alguien abrió tu enlace', linea: '«para Luis»' },
      { t: 'respaldo', id: 'r1', titulo: 'Un enlace de Ana espera aprobación', linea: 'Te eligió como compañero de respaldo' },
      { t: 'altas', n: 2 },
      { t: 'solicitud', id: 'vencida', titulo: 'Abrir la bóveda', linea: 'Dice ser la IA (vps1) · venció', viva: false },
    ]);
  });

  it('un respaldo que este telefono ya atiende tambien sale', () => {
    expect(esperas({ ...vacio, respaldos: [respaldo('r', 'mia')] }).map((e) => e.t)).toEqual(['respaldo']);
  });

  it('un enlace filtrado lo dice en su linea', () => {
    expect(esperas({ ...vacio, enlaces: [enlace('a', 'filtrada'), enlace('b', 'filtrada', 'wifi'), enlace('c', 'pendiente')] })).toEqual([
      { t: 'enlace', id: 'a', titulo: 'Alguien abrió tu enlace', linea: 'Sin mensaje · puede haberse filtrado' },
      { t: 'enlace', id: 'b', titulo: 'Alguien abrió tu enlace', linea: '«wifi» · puede haberse filtrado' },
      { t: 'enlace', id: 'c', titulo: 'Alguien abrió tu enlace', linea: 'Sin mensaje' },
    ]);
  });

  it('un uso vence al minuto: asi se dice y asi se ordena', () => {
    const uso = pendiente('uso', AHORA + 290_000);
    Object.assign(uso.solicitud, { tipo: 'uso', detalle: '{"alias":"x","tipo":"t","destino":"d"}', creada: AHORA - 10_000 });
    const r = esperas({ ...vacio, pendientes: [pendiente('otra', AHORA + 120_000), uso] });
    expect(r.map((e) => e.t === 'solicitud' && e.id)).toEqual(['uso', 'otra']);
    expect(r[0]).toMatchObject({ linea: 'Dice ser la IA (vps1) · vence en menos de 1 minuto', viva: true });
  });

  it('sin nada devuelve []', () => {
    expect(esperas(vacio)).toEqual([]);
  });
});
