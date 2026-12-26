// El registro de denuncias que escribe el relevo y el archivo de vetos que solo lee.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Denuncias, leerVetos, Vetos } from '../src/vetos.js';

const T0 = 1_800_000_000_000;
const DIA = 86_400_000;
const carpeta = () => mkdtempSync(join(tmpdir(), 've-'));
let avisos: MockInstance<typeof console.error>;
beforeEach(() => {
  avisos = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => avisos.mockRestore());

describe('Denuncias', () => {
  const una = (id: string) => ({ id, ik_e: 'k', cuenta: null, red: 'r', motivo: 'm' });

  it('numera, pone la hora, guarda con modo 600 y se vuelve a leer', () => {
    const ruta = join(carpeta(), 'denuncias.json');
    const reloj = { t: T0 };
    const d = new Denuncias(ruta, () => reloj.t);
    expect(d.lista()).toEqual([]);
    expect(existsSync(ruta)).toBe(false);
    expect(d.anotar(una('a'))).toEqual({ n: 1, hora: T0, ...una('a') });
    reloj.t += 5;
    expect(d.anotar({ ...una('b'), cuenta: 'equipo:x' })).toMatchObject({ n: 2, hora: T0 + 5, cuenta: 'equipo:x' });
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const otra = new Denuncias(ruta, () => reloj.t);
    expect(otra.lista()).toEqual(d.lista());
    expect(otra.anotar(una('c'))?.n).toBe(3);
  });

  it('se guardan 90 dias', () => {
    const ruta = join(carpeta(), 'denuncias.json');
    const reloj = { t: T0 };
    const d = new Denuncias(ruta, () => reloj.t);
    d.anotar(una('a'));
    reloj.t += DIA;
    d.anotar(una('b'));
    reloj.t = T0 + 90 * DIA - 1;
    d.purgar();
    expect(d.lista()).toHaveLength(2);
    reloj.t = T0 + 90 * DIA;
    d.purgar();
    expect(d.lista().map((x) => [x.n, x.id])).toEqual([[2, 'b']]);
    expect((JSON.parse(readFileSync(ruta, 'utf8')) as { denuncias: unknown[] }).denuncias).toHaveLength(1);
    expect(d.anotar(una('c'))?.n).toBe(3);
  });

  it('si no se puede escribir lanza y no la da por anotada', () => {
    const d = new Denuncias(join(carpeta(), 'no', 'denuncias.json'), () => T0);
    expect(() => d.anotar(una('a'))).toThrow();
    expect(d.lista()).toEqual([]);
  });

  it('un archivo dañado se aparta y no impide arrancar', () => {
    for (const malo of ['{', '[]', 'null', '{"version":1}', '{"version":1,"denuncias":[{"n":1}]}', '{"version":1,"siguiente":0,"denuncias":[]}']) {
      const dir = carpeta();
      const ruta = join(dir, 'denuncias.json');
      writeFileSync(ruta, malo);
      const d = new Denuncias(ruta, () => T0);
      expect(d.lista()).toEqual([]);
      expect(readdirSync(dir).filter((x) => x !== 'denuncias.json')).toEqual([`denuncias.json.malo-${T0}`]);
      // los numeros de antes no se repiten, tampoco si se reinicia antes de la primera denuncia
      expect(new Denuncias(ruta, () => T0 + 5000).anotar(una('a'))?.n).toBe(T0 / 1000);
    }
    expect(avisos).toHaveBeenCalledTimes(6);
  });

  it('si es el disco el que no deja leerlo, arranca sin denuncias y no toca el archivo; al volver a arrancar sigue todo', () => {
    const dir = carpeta();
    const ruta = join(dir, 'denuncias.json');
    const reloj = { t: T0 };
    new Denuncias(ruta, () => reloj.t).anotar(una('a'));
    const antes = readFileSync(ruta);
    for (const [i, code] of ['EIO', 'EACCES', 'EMFILE'].entries()) {
      const d = new Denuncias(ruta, () => reloj.t, undefined, () => { throw Object.assign(new Error('x'), { code }); });
      expect([d.anotar(una('b')), d.anotar(una('c')), d.lista()], code).toEqual([null, null, []]);
      reloj.t += 91 * DIA;
      d.purgar();
      expect(avisos, code).toHaveBeenCalledTimes(i + 1);
      expect(avisos.mock.lastCall?.[0]).toContain(code);
      reloj.t = T0;
    }
    expect(readdirSync(dir)).toEqual(['denuncias.json']);
    expect(readFileSync(ruta).equals(antes)).toBe(true);
    const otra = new Denuncias(ruta, () => reloj.t);
    expect(otra.lista().map((x) => x.id)).toEqual(['a']);
    expect(otra.anotar(una('d'))?.n).toBe(2);
  });

  it('un error de lectura de verdad (hay una carpeta en su lugar), o uno dañado que no se puede apartar, tampoco impide arrancar', () => {
    const ruta = join(carpeta(), 'denuncias.json');
    mkdirSync(ruta);
    expect(new Denuncias(ruta, () => T0).anotar(una('a'))).toBeNull();
    expect(statSync(ruta).isDirectory()).toBe(true);

    const dir = carpeta();
    const mala = join(dir, 'denuncias.json');
    writeFileSync(mala, '{');
    // renombrar un archivo sobre una carpeta falla
    mkdirSync(`${mala}.malo-${T0}`);
    expect(new Denuncias(mala, () => T0).anotar(una('a'))).toBeNull();
    expect(readFileSync(mala, 'utf8')).toBe('{');
  });

  it('un numero no se repite aunque se purguen todas, ni tras reiniciar', () => {
    const ruta = join(carpeta(), 'denuncias.json');
    const reloj = { t: T0 };
    const d = new Denuncias(ruta, () => reloj.t);
    d.anotar(una('a'));
    d.anotar(una('b'));
    reloj.t += 90 * DIA;
    d.purgar();
    expect(d.lista()).toEqual([]);
    expect(new Denuncias(ruta, () => reloj.t).anotar(una('c'))?.n).toBe(3);
  });

  it('con el tope alcanzado no anota, y lo avisa una vez por hora', () => {
    const reloj = { t: T0 };
    const d = new Denuncias(join(carpeta(), 'denuncias.json'), () => reloj.t, 2);
    d.anotar(una('a'));
    reloj.t += DIA;
    d.anotar(una('b'));
    expect([d.anotar(una('c')), d.anotar(una('c'))]).toEqual([null, null]);
    expect(avisos).toHaveBeenCalledTimes(1);
    reloj.t += 3_600_000;
    expect(d.anotar(una('c'))).toBeNull();
    expect(avisos).toHaveBeenCalledTimes(2);
    expect(d.lista().map((x) => x.id)).toEqual(['a', 'b']);
    reloj.t = T0 + 90 * DIA;
    d.purgar();
    expect(d.anotar(una('d'))?.n).toBe(3);
  });
});

describe('Vetos', () => {
  const lleno = { version: 1, llaves: { k: T0 }, redes: { r: T0 + DIA }, cuentas: { 'equipo:x': T0 }, borrar: { i1: T0, i2: T0 } };
  // como el operador: otro archivo con el mismo nombre (la hora del disco no distingue dos escrituras seguidas)
  const poner = (ruta: string, texto: string) => {
    writeFileSync(`${ruta}.nuevo`, texto);
    renameSync(`${ruta}.nuevo`, ruta);
  };
  const nadie = { ikE: 'z', red: 'z', cuenta: null };

  it('sin archivo no veta a nadie ni avisa', () => {
    const v = new Vetos(join(carpeta(), 'vetos.json'), () => T0);
    v.recargar();
    expect(v.vetado({ ikE: 'k', red: 'r', cuenta: 'equipo:x' })).toBe(false);
    expect(v.porBorrar()).toEqual([]);
    expect(avisos).not.toHaveBeenCalled();
  });

  it('veta por llave, por red hasta su fecha y por cuenta', () => {
    const ruta = join(carpeta(), 'vetos.json');
    writeFileSync(ruta, JSON.stringify(lleno));
    const reloj = { t: T0 };
    const v = new Vetos(ruta, () => reloj.t);
    v.recargar();
    expect(v.vetado(nadie)).toBe(false);
    expect(v.vetado({ ...nadie, ikE: 'toString' })).toBe(false);
    expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(true);
    expect(v.vetado({ ...nadie, cuenta: 'equipo:x' })).toBe(true);
    expect(v.vetado({ ...nadie, red: 'r' })).toBe(true);
    expect(v.porBorrar()).toEqual(['i1', 'i2']);
    reloj.t = T0 + DIA;
    expect(v.vetado({ ...nadie, red: 'r' })).toBe(false);
    expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(true);
  });

  it('recarga cuando el archivo cambia', () => {
    const ruta = join(carpeta(), 'vetos.json');
    const v = new Vetos(ruta, () => T0);
    v.recargar();
    poner(ruta, JSON.stringify(lleno));
    expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(false);
    v.recargar();
    expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(true);
    poner(ruta, JSON.stringify({ ...lleno, llaves: {} }));
    v.recargar();
    expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(false);
  });

  it('si el disco no deja leerlo siguen los vetos de antes, y se reintenta aunque el archivo no cambie', () => {
    const ruta = join(carpeta(), 'vetos.json');
    let falla = false;
    const v = new Vetos(ruta, () => T0, (r) => {
      if (falla) throw Object.assign(new Error('x'), { code: 'EMFILE' });
      return leerVetos(r);
    });
    poner(ruta, JSON.stringify(lleno));
    v.recargar();
    poner(ruta, JSON.stringify({ ...lleno, llaves: { otra: T0 } }));
    falla = true;
    v.recargar();
    v.recargar();
    expect([v.vetado({ ...nadie, ikE: 'k' }), v.vetado({ ...nadie, ikE: 'otra' }), v.porBorrar()]).toEqual([true, false, ['i1', 'i2']]);
    expect(avisos).toHaveBeenCalledTimes(1);
    falla = false;
    v.recargar();
    expect([v.vetado({ ...nadie, ikE: 'k' }), v.vetado({ ...nadie, ikE: 'otra' })]).toEqual([false, true]);
  });

  it('dañado se ignora entero, con un solo aviso por cada version del archivo', () => {
    const ruta = join(carpeta(), 'vetos.json');
    const v = new Vetos(ruta, () => T0);
    const malos = [
      '{', 'null', '[]', '{}', JSON.stringify({ ...lleno, version: 2 }), JSON.stringify({ ...lleno, redes: { r: 'siempre' } }),
      JSON.stringify({ ...lleno, cuentas: [] }), JSON.stringify({ ...lleno, borrar: undefined }),
    ];
    for (const [i, malo] of malos.entries()) {
      poner(ruta, JSON.stringify(lleno));
      v.recargar();
      expect(v.vetado({ ...nadie, ikE: 'k' })).toBe(true);
      poner(ruta, malo);
      v.recargar();
      v.recargar();
      expect([malo, v.vetado({ ikE: 'k', red: 'r', cuenta: 'equipo:x' }), v.porBorrar()]).toEqual([malo, false, []]);
      expect(avisos).toHaveBeenCalledTimes(i + 1);
    }
    expect(readFileSync(ruta, 'utf8')).toBe(malos.at(-1)); // solo lee
  });
});
