// La orden del operador (bin/archivos.mjs), sin proceso: cada orden con lo que dice y el vetos.json que deja.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ejecutar } from '../src/operador.js';
import { Denuncias, type ArchivoVetos } from '../src/vetos.js';

const T0 = Date.UTC(2027, 0, 15, 8, 0, 0);
const DIA = 86_400_000;
const LLAVE = 'K'.repeat(43);
const RED = 'R'.repeat(22);
const ID = 'I'.repeat(22);
const VACIO: ArchivoVetos = { version: 1, llaves: {}, redes: {}, cuentas: {}, borrar: {} };

function banco() {
  const dir = mkdtempSync(join(tmpdir(), 'op-'));
  const reloj = { t: T0 };
  const ruta = join(dir, 'vetos.json');
  return {
    dir, reloj, ruta,
    correr(...argv: string[]) {
      const dicho: string[] = [];
      const errores: string[] = [];
      const codigo = ejecutar(argv, { dir, ahora: () => reloj.t, decir: (x) => dicho.push(x), error: (x) => errores.push(x) });
      return { codigo, dicho: dicho.join('\n'), errores: errores.join('\n') };
    },
    vetos: () => JSON.parse(readFileSync(ruta, 'utf8')) as ArchivoVetos,
    denunciar(...ids: string[]) {
      const d = new Denuncias(join(dir, 'denuncias.json'), () => reloj.t);
      for (const id of ids) {
        d.anotar({ id, ik_e: LLAVE, cuenta: ids.indexOf(id) === 1 ? 'equipo:x' : null, red: RED, motivo: id === ID ? 'es una estafa' : '' });
        reloj.t += 60_000;
      }
      reloj.t = T0;
    },
  };
}

describe('operador', () => {
  it('denuncias: la mas nueva primero, una por linea', () => {
    const b = banco();
    expect(b.correr('denuncias')).toEqual({ codigo: 0, dicho: 'No hay denuncias.', errores: '' });
    b.denunciar(ID, 'J'.repeat(22));
    const r = b.correr('denuncias');
    expect(r.codigo).toBe(0);
    const lineas = r.dicho.split('\n');
    expect(lineas).toHaveLength(2);
    expect(lineas[0]).toMatch(/^2 .*2027-01-15 08:01:00 UTC.*JJJJ.*equipo:x/);
    for (const x of ['2027-01-15 08:00:00 UTC', ID, LLAVE, RED, 'sin cuenta', '«es una estafa»']) expect(lineas[1]).toContain(x);
    expect(existsSync(b.ruta)).toBe(false);
  });

  it('denuncias: si el disco no deja leer el archivo, lo dice y es 1 (no «No hay denuncias.»)', () => {
    const b = banco();
    mkdirSync(join(b.dir, 'denuncias.json'));
    expect(b.correr('denuncias')).toEqual({ codigo: 1, dicho: '', errores: 'No se pudo leer denuncias.json (EISDIR); no se cambió nada.' });
  });

  it('vetar emisor: su llave sin vencimiento y su red por 30 dias', () => {
    const b = banco();
    b.denunciar(ID);
    const r = b.correr('vetar', 'emisor', '1');
    expect(r).toMatchObject({ codigo: 0, errores: '' });
    expect(r.dicho).toContain(LLAVE);
    expect(b.vetos()).toEqual({ ...VACIO, llaves: { [LLAVE]: T0 }, redes: { [RED]: T0 + 30 * DIA } });
    expect(statSync(b.ruta).mode & 0o777).toBe(0o600);
  });

  it('vetar emisor de una denuncia que no existe, o con otra cosa que un numero, es 1 y no escribe', () => {
    const b = banco();
    b.denunciar(ID);
    for (const n of ['99', '0', '-1', '1.0', 'x', '']) {
      const r = b.correr('vetar', 'emisor', n);
      expect([n, r.codigo, r.dicho]).toEqual([n, 1, '']);
      expect(r.errores).not.toBe('');
    }
    expect(existsSync(b.ruta)).toBe(false);
  });

  it('vetar equipo y quitar-veto de cada clase', () => {
    const b = banco();
    b.denunciar(ID);
    b.correr('vetar', 'emisor', '1');
    expect(b.correr('vetar', 'equipo', 'equipo:x').codigo).toBe(0);
    expect(b.vetos().cuentas).toEqual({ 'equipo:x': T0 });
    for (const [clase, valor, campo] of [['llave', LLAVE, 'llaves'], ['red', RED, 'redes'], ['equipo', 'equipo:x', 'cuentas']] as const) {
      expect(b.correr('quitar-veto', clase, valor).codigo).toBe(0);
      expect(b.vetos()[campo]).toEqual({});
      const otra = b.correr('quitar-veto', clase, valor);
      expect([otra.codigo, otra.errores]).toEqual([1, 'Ese veto no existe.']);
    }
    expect(b.vetos()).toEqual(VACIO);
  });

  it('borrar apunta el id para la proxima purga del relevo; con otra forma es 1', () => {
    const b = banco();
    expect(b.correr('borrar', ID).codigo).toBe(0);
    expect(b.vetos()).toEqual({ ...VACIO, borrar: { [ID]: T0 } });
    expect(b.correr('borrar', 'corto').codigo).toBe(1);
    expect(b.vetos().borrar).toEqual({ [ID]: T0 });
  });

  it('al escribir descarta redes vencidas y borrados de mas de 8 dias', () => {
    const b = banco();
    const viejo: ArchivoVetos = {
      version: 1, llaves: { a: 1 }, cuentas: { c: 1 }, redes: { vencida: T0, viva: T0 + 1 },
      borrar: { viejo: T0 - 8 * DIA - 1, justo: T0 - 8 * DIA },
    };
    writeFileSync(b.ruta, JSON.stringify(viejo));
    expect(b.correr('vetar', 'equipo', 'd').codigo).toBe(0);
    expect(b.vetos()).toEqual({ version: 1, llaves: { a: 1 }, cuentas: { c: 1, d: T0 }, redes: { viva: T0 + 1 }, borrar: { justo: T0 - 8 * DIA } });
  });

  it('vetos: lista lo que hay, sin escribir', () => {
    const b = banco();
    expect(b.correr('vetos')).toEqual({ codigo: 0, dicho: 'No hay vetos.', errores: '' });
    writeFileSync(b.ruta, JSON.stringify({ ...VACIO, llaves: { [LLAVE]: T0 }, redes: { [RED]: T0 + DIA, vieja: T0 }, cuentas: { 'equipo:x': T0 }, borrar: { [ID]: T0 } }));
    const antes = readFileSync(b.ruta, 'utf8');
    const { codigo, dicho } = b.correr('vetos');
    expect(codigo).toBe(0);
    expect(dicho.split('\n')).toEqual([
      `llave   ${LLAVE}  desde 2027-01-15 08:00:00 UTC`,
      `red     ${RED}  hasta 2027-01-16 08:00:00 UTC`,
      'equipo  equipo:x  desde 2027-01-15 08:00:00 UTC',
      `borrar  ${ID}  pedido 2027-01-15 08:00:00 UTC`,
    ]);
    expect(readFileSync(b.ruta, 'utf8')).toBe(antes);
  });

  it('un vetos.json dañado no se pisa: es 1 y queda como estaba', () => {
    const b = banco();
    writeFileSync(b.ruta, '{');
    for (const argv of [['vetar', 'equipo', 'x'], ['vetos'], ['borrar', ID], ['quitar-veto', 'red', RED]]) {
      const r = b.correr(...argv);
      expect(r.codigo).toBe(1);
      expect(r.errores).toContain('vetos.json');
    }
    expect(readFileSync(b.ruta, 'utf8')).toBe('{');
  });

  it('lo que no es una orden es 1 y enseña el uso', () => {
    const b = banco();
    for (const argv of [[], ['otra'], ['vetar'], ['vetar', 'emisor'], ['vetar', 'red', 'x'], ['vetar', 'equipo', ''], ['quitar-veto', 'llave'], ['quitar-veto', 'x', 'y'], ['borrar'], ['denuncias', 'x'], ['vetos', 'x']]) {
      const r = b.correr(...argv);
      expect([argv, r.codigo, r.dicho]).toEqual([argv, 1, '']);
      expect(r.errores).toContain('Uso:');
    }
    expect(existsSync(b.ruta)).toBe(false);
  });
});
