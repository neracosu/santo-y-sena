// El registro del agente: una linea JSON por hecho, rotacion por tamano y lectura solo de la cola.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync, existsSync, appendFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anotar, leerRegistro, TOPE_REGISTRO, type FilaRegistro } from '../src/registro.js';

let dir: string;
let ruta: string;

const fila = (n: number, extra: Partial<FilaRegistro> = {}): FilaRegistro => ({
  hora: new Date(Date.parse('2026-12-20T12:00:00.000Z') + n * 1000).toISOString(), alias: `a${n}`, uso: 'entregar', destino: '-', codigo: null, origen: 'socket', resultado: 'ok', ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'santo-registro-'));
  ruta = join(dir, 'registro.jsonl');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('anotar', () => {
  it('agrega una linea JSON con modo 600; `veces` solo va si se dio', () => {
    anotar(ruta, fila(1));
    anotar(ruta, fila(2, { veces: 41 }));
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const lineas = readFileSync(ruta, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lineas).toEqual([fila(1), fila(2, { veces: 41 })]);
    expect('veces' in lineas[0]!).toBe(false);
  });

  it('el tope por defecto es 5 MiB', () => {
    expect(TOPE_REGISTRO).toBe(5 * 1024 * 1024);
  });

  it('al pasar del tope, el archivo pasa a .1 (600) y se empieza uno nuevo; se conserva una sola generacion', () => {
    const tope = 1000;
    let n = 0;
    // con tope: si no rota, la prueba falla en vez de llenar el disco
    while (!existsSync(ruta + '.1') && n < 500) anotar(ruta, fila(n++), tope);
    expect(existsSync(ruta + '.1')).toBe(true);
    // la linea que provoco la rotacion quedo en el archivo nuevo, entera
    expect(readFileSync(ruta, 'utf8')).toBe(JSON.stringify(fila(n - 1)) + '\n');
    const viejo = readFileSync(ruta + '.1', 'utf8');
    expect(viejo.length).toBeGreaterThanOrEqual(tope);
    expect(viejo.endsWith(JSON.stringify(fila(n - 2)) + '\n')).toBe(true);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(statSync(ruta + '.1').mode & 0o777).toBe(0o600);
    // segunda rotacion: .1 se reemplaza, no aparece .2 ni temporales
    for (let i = 0; i < 40; i++) anotar(ruta, fila(n++), tope);
    expect(readdirSync(dir).sort()).toEqual(['registro.jsonl', 'registro.jsonl.1']);
    expect(readFileSync(ruta + '.1', 'utf8')).not.toContain(`"a0"`);
    expect(readFileSync(ruta + '.1', 'utf8') + readFileSync(ruta, 'utf8')).toContain(`"a${n - 1}"`);
    // el archivo vivo nunca pasa mucho del tope
    expect(statSync(ruta).size).toBeLessThan(tope + 300);
  });
});

describe('leerRegistro', () => {
  it('sin archivo o con ultimos <= 0: vacio', () => {
    expect(leerRegistro(ruta, 10)).toEqual([]);
    anotar(ruta, fila(1));
    expect(leerRegistro(ruta, 0)).toEqual([]);
  });

  it('devuelve las ultimas n filas en orden e ignora las lineas rotas', () => {
    for (let i = 0; i < 10; i++) anotar(ruta, fila(i));
    appendFileSync(ruta, '{rota\n\n');
    anotar(ruta, fila(10));
    expect(leerRegistro(ruta, 3)).toEqual([fila(8), fila(9), fila(10)]);
    expect(leerRegistro(ruta, 100)).toEqual(Array.from({ length: 11 }, (_, i) => fila(i)));
  });

  it('un archivo grande: las ultimas filas salen bien aunque crucen trozos de lectura', () => {
    const lineas: string[] = [];
    // filas con texto multibyte, para que un corte de trozo caiga dentro de un caracter
    for (let i = 0; i < 6000; i++) lineas.push(JSON.stringify(fila(i, { destino: 'ñandú€'.repeat(1 + (i % 7)) })));
    writeFileSync(ruta, lineas.join('\n') + '\n', { mode: 0o600 });
    expect(statSync(ruta).size).toBeGreaterThan(600 * 1024);
    const r = leerRegistro(ruta, 2500);
    expect(r.length).toBe(2500);
    expect(r[0]).toEqual(fila(3500, { destino: 'ñandú€'.repeat(1 + (3500 % 7)) }));
    expect(r[2499]).toEqual(fila(5999, { destino: 'ñandú€'.repeat(1 + (5999 % 7)) }));
  });

  it('lee solo la cola: con un tope de bytes no pasa de ahi, y la linea cortada por el tope no cuenta', () => {
    for (let i = 0; i < 200; i++) anotar(ruta, fila(i));
    const largo = Buffer.byteLength(JSON.stringify(fila(199)) + '\n');
    // caben 3 lineas enteras y un pedazo de la anterior
    const r = leerRegistro(ruta, 100, largo * 3 + 10);
    expect(r).toEqual([fila(197), fila(198), fila(199)]);
  });

  it('si el archivo vivo no alcanza, completa con la generacion anterior (.1)', () => {
    for (let i = 0; i < 5; i++) anotar(ruta + '.1', fila(i));
    for (let i = 5; i < 8; i++) anotar(ruta, fila(i));
    expect(leerRegistro(ruta, 2)).toEqual([fila(6), fila(7)]);
    expect(leerRegistro(ruta, 5)).toEqual([fila(3), fila(4), fila(5), fila(6), fila(7)]);
    expect(leerRegistro(ruta, 100)).toEqual(Array.from({ length: 8 }, (_, i) => fila(i)));
    // recien rotado: el vivo todavia no existe
    rmSync(ruta);
    expect(leerRegistro(ruta, 2)).toEqual([fila(3), fila(4)]);
  });
});
