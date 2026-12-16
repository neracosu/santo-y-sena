import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crearBoveda, abrirBoveda, guardarBoveda, ErrorFrase, opcionesArgon, type Contenido } from '../src/boveda.js';
import { rutas } from '../src/config.js';

const FRASE = 'frase de prueba larga';
const SECRETO = 'tok-secreto-inventado-98765';
let dir: string;
let ruta: string;

function contenido(secreto = SECRETO): Contenido {
  return {
    entradas: [
      { alias: 'api', tipo: 'http', secreto, plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } } },
    ],
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boveda-'));
  ruta = join(dir, 'boveda.syb');
  opcionesArgon.m = 1024;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('boveda', () => {
  it('crea, abre y guarda', async () => {
    await crearBoveda(ruta, FRASE);
    expect((await abrirBoveda(ruta, FRASE)).entradas).toEqual([]);
    await guardarBoveda(ruta, FRASE, contenido());
    expect(await abrirBoveda(ruta, FRASE)).toEqual(contenido());
  });

  it('crear falla si existe', async () => {
    await crearBoveda(ruta, FRASE);
    await expect(crearBoveda(ruta, FRASE)).rejects.toThrow();
  });

  it('frase mala lanza ErrorFrase', async () => {
    await crearBoveda(ruta, FRASE);
    await expect(abrirBoveda(ruta, 'otra frase distinta')).rejects.toBeInstanceOf(ErrorFrase);
  });

  it('archivo con permisos 600', async () => {
    await crearBoveda(ruta, FRASE);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    await guardarBoveda(ruta, FRASE, contenido());
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
  });

  it('guardar deja .bak con la version anterior y sin temporales', async () => {
    await crearBoveda(ruta, FRASE);
    await guardarBoveda(ruta, FRASE, contenido('primero-1234'));
    await guardarBoveda(ruta, FRASE, contenido('segundo-5678'));
    expect(existsSync(ruta + '.bak')).toBe(true);
    expect(statSync(ruta + '.bak').mode & 0o777).toBe(0o600);
    expect((await abrirBoveda(ruta + '.bak', FRASE)).entradas[0]?.secreto).toBe('primero-1234');
    expect((await abrirBoveda(ruta, FRASE)).entradas[0]?.secreto).toBe('segundo-5678');
    expect(readdirSync(dir).sort()).toEqual(['boveda.syb', 'boveda.syb.bak']);
  });

  it('cabecera alterada no abre', async () => {
    await crearBoveda(ruta, FRASE);
    const b = readFileSync(ruta);
    b[5 + 4 + 4 + 1] = (b[5 + 4 + 4 + 1] ?? 0) ^ 1; // primer byte de la sal
    writeFileSync(ruta, b);
    await expect(abrirBoveda(ruta, FRASE)).rejects.toBeInstanceOf(ErrorFrase);
  });

  it('el archivo no contiene el secreto en claro', async () => {
    await crearBoveda(ruta, FRASE);
    await guardarBoveda(ruta, FRASE, contenido());
    const b = readFileSync(ruta);
    expect(b.includes(Buffer.from(SECRETO))).toBe(false);
    expect(b.subarray(0, 5).toString()).toBe('SYSB1');
    expect(b.readUInt32BE(5)).toBe(1024);
  });
});

describe('config', () => {
  it('rutas por defecto y por entorno', () => {
    const e = { ...process.env };
    delete process.env.SANTO_ESTADO;
    delete process.env.SANTO_SOCKET;
    expect(rutas()).toEqual({
      estado: '/var/lib/santo',
      boveda: '/var/lib/santo/boveda.syb',
      registro: '/var/lib/santo/registro.jsonl',
      socket: '/run/santo/agente.sock',
    });
    process.env.SANTO_ESTADO = '/x';
    process.env.SANTO_SOCKET = '/y/s.sock';
    expect(rutas()).toMatchObject({ estado: '/x', boveda: '/x/boveda.syb', socket: '/y/s.sock' });
    process.env = e;
  });
});
