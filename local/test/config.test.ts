import { describe, it, expect, afterEach } from 'vitest';
import { rutas, esInstalado, fijarEntrada } from '../src/config.js';

// I2: instalado en /opt/santo, la CLI y el MCP no aceptan rutas del entorno
describe('rutas', () => {
  const antes = { e: process.env.SANTO_ESTADO, s: process.env.SANTO_SOCKET };
  afterEach(() => {
    fijarEntrada(undefined);
    for (const [k, v] of [['SANTO_ESTADO', antes.e], ['SANTO_SOCKET', antes.s]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('fuera de /opt/santo usa SANTO_ESTADO y SANTO_SOCKET (las pruebas)', () => {
    process.env.SANTO_ESTADO = '/tmp/x';
    process.env.SANTO_SOCKET = '/tmp/x/a.sock';
    expect(rutas()).toEqual({ estado: '/tmp/x', boveda: '/tmp/x/boveda.syb', registro: '/tmp/x/registro.jsonl', socket: '/tmp/x/a.sock' });
  });

  it('desde /opt/santo ignora el entorno', () => {
    process.env.SANTO_ESTADO = '/home/micuenta/.x';
    process.env.SANTO_SOCKET = '/home/micuenta/.x.sock';
    fijarEntrada('file:///opt/santo/local/bin/santo.mjs');
    expect(rutas()).toEqual({
      estado: '/var/lib/santo',
      boveda: '/var/lib/santo/boveda.syb',
      registro: '/var/lib/santo/registro.jsonl',
      socket: '/run/santo/agente.sock',
    });
  });

  it('esInstalado solo para rutas bajo /opt/santo/', () => {
    expect(esInstalado('file:///opt/santo/local/bin/santo.mjs')).toBe(true);
    expect(esInstalado('file:///opt/santo/local/dist/config.js')).toBe(true);
    expect(esInstalado('file:///opt/santo.nuevo/local/bin/santo.mjs')).toBe(false);
    expect(esInstalado('file:///opt/santox/bin/santo.mjs')).toBe(false);
    expect(esInstalado('file:///home/micuenta/santo-y-sena/local/bin/santo.mjs')).toBe(false);
    expect(esInstalado('file:///opt/santo/../../home/x.mjs')).toBe(false);
    expect(esInstalado('no es una url')).toBe(false);
    expect(esInstalado(undefined)).toBe(false);
  });
});
