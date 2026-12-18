import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Registro, rutaParaRegistro } from '../src/registro.js';

const linea = { t: '2026-12-17T00:00:00.000Z', persona: 'prueba', sistema: 'panel', metodo: 'GET', ruta: '/x', estado: 200, bytes: 5, ms: 3 };

describe('rutaParaRegistro', () => {
  it('quita la consulta y recorta los segmentos que parecen secretos', () => {
    expect(rutaParaRegistro('/sess1234567890/frontend/x.html?a=1')).toBe('/sess…/frontend/x.html');
    expect(rutaParaRegistro('/a/b?token=1')).toBe('/a/b');
    expect(rutaParaRegistro('/u/12345678')).toBe('/u/…');
    expect(rutaParaRegistro('/u/1234567')).toBe('/u/1234567');
    expect(rutaParaRegistro('/r/abcdefghijklmnopqrstuvwx/y')).toBe('/r/…/y');
    expect(rutaParaRegistro('/r/x.abcdefghijklmnopqrstuvw_-.css')).toBe('/r/x.…');
    expect(rutaParaRegistro('/r/abcdefghijklmnopqrstuvw')).toBe('/r/abcdefghijklmnopqrstuvw');
    expect(rutaParaRegistro('/')).toBe('/');
    expect(rutaParaRegistro('/a#b')).toBe('/a');
  });

  it('tope de largo', () => {
    expect(rutaParaRegistro('/' + 'a/'.repeat(1000)).length).toBeLessThanOrEqual(513);
  });
});

describe('Registro', () => {
  it('crea el archivo con modo 600 y agrega una linea JSON por llamada', async () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    const r = new Registro(ruta);
    r.anotar(linea);
    r.anotar({ ...linea, ruta: '/y' });
    await r.cerrar();
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const lineas = readFileSync(ruta, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as typeof linea);
    expect(lineas).toEqual([linea, { ...linea, ruta: '/y' }]);
  });

  it('un archivo previo con otro modo queda en 600 y se agrega al final', async () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    writeFileSync(ruta, '{"previo":1}\n');
    chmodSync(ruta, 0o644);
    const r = new Registro(ruta);
    r.anotar(linea);
    await r.cerrar();
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(readFileSync(ruta, 'utf8').split('\n')[0]).toBe('{"previo":1}');
  });

  it('solo guarda los campos conocidos', async () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    const r = new Registro(ruta);
    r.anotar({ ...linea, cookie: 'sesion=1' } as typeof linea);
    await r.cerrar();
    expect(Object.keys(JSON.parse(readFileSync(ruta, 'utf8')) as object)).toEqual(['t', 'persona', 'sistema', 'metodo', 'ruta', 'estado', 'bytes', 'ms']);
  });

  it('las lineas de evento (ws, canje, entrada, salida) guardan evento y motivo de su lista fija; nada mas', async () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    const r = new Registro(ruta);
    r.anotar({ ...linea, evento: 'entrada', motivo: 'rechazada' });
    r.anotar({ ...linea, evento: 'ws-cierra' });
    r.anotar({ ...linea, evento: 'otra', motivo: 'la clave es x' } as never);
    await r.cerrar();
    const l = readFileSync(ruta, 'utf8').trim().split('\n').map((x) => JSON.parse(x) as Record<string, unknown>);
    expect(l[0]).toEqual({ ...linea, evento: 'entrada', motivo: 'rechazada' });
    expect(l[1]).toEqual({ ...linea, evento: 'ws-cierra' });
    expect(l[2]).toEqual(linea);
  });

  it('anotar despues de cerrar no falla', async () => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    const r = new Registro(ruta);
    await r.cerrar();
    expect(() => r.anotar(linea)).not.toThrow();
  });
});
