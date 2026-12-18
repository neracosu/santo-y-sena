import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Registro, leerFilasDeRegistro, rutaParaRegistro } from '../src/registro.js';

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

describe('leerFilasDeRegistro', () => {
  const fila = (i: number, persona = 'ana', sistema = 'a') => ({ ...linea, t: `2026-12-17T00:00:${String(i % 60).padStart(2, '0')}.000Z`, persona, sistema, ruta: `/r${i}` });
  const nuevo = async (filas: Array<ReturnType<typeof fila>>, extra = '') => {
    const ruta = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.jsonl');
    const r = new Registro(ruta);
    for (const f of filas) r.anotar(f);
    await r.cerrar();
    if (extra) writeFileSync(ruta, readFileSync(ruta, 'utf8') + extra);
    return ruta;
  };

  it('devuelve las ultimas filas, las mas nuevas primero, y el tope de 50 manda sobre el limite', async () => {
    const ruta = await nuevo(Array.from({ length: 120 }, (_, i) => fila(i)));
    const r = await leerFilasDeRegistro(ruta, { limite: 200 });
    expect(r.ok).toBe(true);
    expect(r.filas).toHaveLength(50);
    expect(r.filas[0]!.ruta).toBe('/r119');
    expect(r.filas[49]!.ruta).toBe('/r70');
    expect((await leerFilasDeRegistro(ruta, { limite: 3 })).filas.map((f) => f.ruta)).toEqual(['/r119', '/r118', '/r117']);
  });

  it('filtra por persona y por sistema (y por los dos)', async () => {
    const ruta = await nuevo([fila(0, 'ana', 'a'), fila(1, 'beto', 'a'), fila(2, 'ana', 'b'), fila(3, 'beto', 'b')]);
    expect((await leerFilasDeRegistro(ruta, { limite: 50, persona: 'ana' })).filas.map((f) => f.ruta)).toEqual(['/r2', '/r0']);
    expect((await leerFilasDeRegistro(ruta, { limite: 50, sistema: 'b' })).filas.map((f) => f.ruta)).toEqual(['/r3', '/r2']);
    expect((await leerFilasDeRegistro(ruta, { limite: 50, persona: 'ana', sistema: 'b' })).filas.map((f) => f.ruta)).toEqual(['/r2']);
    expect((await leerFilasDeRegistro(ruta, { limite: 50, persona: 'nadie' })).filas).toEqual([]);
  });

  it('un filtro mal formado da una lista vacia (falla cerrada)', async () => {
    const ruta = await nuevo([fila(0)]);
    for (const filtro of [{ limite: 5, persona: 7 }, { limite: 5, sistema: {} }, { limite: 'x' }, { limite: 0 }, { limite: -1 }, null, 'x']) {
      const r = await leerFilasDeRegistro(ruta, filtro as never);
      expect(r.filas).toEqual([]);
    }
  });

  it('salta lineas rotas y no pasa campos fuera de la lista', async () => {
    const ruta = await nuevo([fila(0)], 'esto no es json\n{"t":"x","persona":"ana","sistema":"a","metodo":"GET","ruta":"/z","estado":200,"bytes":1,"ms":1,"clave":"SECRETO"}\n{"persona":3}\n');
    const r = await leerFilasDeRegistro(ruta, { limite: 50 });
    expect(r.filas.map((f) => f.ruta)).toEqual(['/z', '/r0']);
    expect(JSON.stringify(r.filas)).not.toContain('SECRETO');
  });

  it('lee desde el final de un archivo grande sin cargarlo entero', async () => {
    const ruta = await nuevo(Array.from({ length: 4000 }, (_, i) => fila(i, i % 2 ? 'ana' : 'beto')));
    const r = await leerFilasDeRegistro(ruta, { limite: 50, persona: 'beto' });
    expect(r.filas).toHaveLength(50);
    expect(r.filas[0]!.ruta).toBe('/r3998');
  });

  it('un archivo que no se puede leer da ok:false y lista vacia', async () => {
    const ruta = await nuevo([fila(0)]);
    chmodSync(ruta, 0o000);
    try {
      expect(await leerFilasDeRegistro(ruta, { limite: 5 })).toEqual({ ok: false, filas: [] });
    } finally {
      chmodSync(ruta, 0o600);
    }
    expect(await leerFilasDeRegistro(join(tmpdir(), 'no-existe-registro.jsonl'), { limite: 5 })).toEqual({ ok: false, filas: [] });
  });
});
