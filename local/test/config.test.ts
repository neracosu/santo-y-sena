import { describe, it, expect, afterEach } from 'vitest';
import { rutas, esInstalado, fijarEntrada } from '../src/config.js';

// I2: instalado en /opt/santo, la CLI y el MCP no aceptan rutas del entorno
describe('rutas', () => {
  const antes = { e: process.env.SANTO_ESTADO, s: process.env.SANTO_SOCKET, r: process.env.SANTO_RELEVO };
  afterEach(() => {
    fijarEntrada(undefined);
    for (const [k, v] of [['SANTO_ESTADO', antes.e], ['SANTO_SOCKET', antes.s], ['SANTO_RELEVO', antes.r]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('fuera de /opt/santo usa SANTO_ESTADO, SANTO_SOCKET y SANTO_RELEVO (las pruebas)', () => {
    process.env.SANTO_ESTADO = '/tmp/x';
    process.env.SANTO_SOCKET = '/tmp/x/a.sock';
    process.env.SANTO_RELEVO = 'http://127.0.0.1:41234';
    expect(rutas()).toEqual({
      estado: '/tmp/x',
      boveda: '/tmp/x/boveda.syb',
      registro: '/tmp/x/registro.jsonl',
      socket: '/tmp/x/a.sock',
      dispositivo: '/tmp/x/dispositivo.json',
      telefonos: '/tmp/x/telefonos.json',
      relevo: 'http://127.0.0.1:41234',
      // fuera de /opt/santo el socket de la puerta va junto al del agente: las pruebas nunca tocan /run/santo
      socketPuerta: '/tmp/x/puerta.sock',
      firmaPuerta: '/tmp/x/firma-puerta.json',
      cortadas: '/tmp/x/cortadas.json',
      programas: '/tmp/x/programas.syp',
      llaveProgramas: '/tmp/x/programas.llave',
      horarios: '/tmp/x/horarios.json',
      alta: '/tmp/x/alta.codigo',
    });
  });

  it('SANTO_SOCKET_PUERTA cambia el socket de la puerta fuera de /opt/santo, y no dentro', () => {
    const antes = process.env.SANTO_SOCKET_PUERTA;
    try {
      process.env.SANTO_SOCKET_PUERTA = '/tmp/y/p.sock';
      expect(rutas().socketPuerta).toBe('/tmp/y/p.sock');
      fijarEntrada('file:///opt/santo/local/bin/santo.mjs');
      expect(rutas().socketPuerta).toBe('/run/santo/puerta.sock');
    } finally {
      if (antes === undefined) delete process.env.SANTO_SOCKET_PUERTA;
      else process.env.SANTO_SOCKET_PUERTA = antes;
    }
  });

  it('sin SANTO_RELEVO, el relevo es el del servidor', () => {
    delete process.env.SANTO_RELEVO;
    expect(rutas().relevo).toBe('http://127.0.0.1:3050');
  });

  it('desde /opt/santo ignora el entorno', () => {
    process.env.SANTO_ESTADO = '/home/micuenta/.x';
    process.env.SANTO_SOCKET = '/home/micuenta/.x.sock';
    process.env.SANTO_RELEVO = 'http://127.0.0.1:9999';
    fijarEntrada('file:///opt/santo/local/bin/santo.mjs');
    expect(rutas()).toEqual({
      estado: '/var/lib/santo',
      boveda: '/var/lib/santo/boveda.syb',
      registro: '/var/lib/santo/registro.jsonl',
      socket: '/run/santo/agente.sock',
      dispositivo: '/var/lib/santo/dispositivo.json',
      telefonos: '/var/lib/santo/telefonos.json',
      relevo: 'http://127.0.0.1:3050',
      socketPuerta: '/run/santo/puerta.sock',
      firmaPuerta: '/var/lib/santo/firma-puerta.json',
      cortadas: '/var/lib/santo/cortadas.json',
      programas: '/var/lib/santo/programas.syp',
      llaveProgramas: '/var/lib/santo/programas.llave',
      horarios: '/var/lib/santo/horarios.json',
      alta: '/var/lib/santo/alta.codigo',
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
