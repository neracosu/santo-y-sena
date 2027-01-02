// Los agentes admitidos (agentes.json) y la decision de quien entra.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agentes, type RegistroAgente } from '../src/agentes.js';
import { decidirAltaAgente } from '../src/autorizar.js';
import { GRACIA_MS } from '../src/buzones.js';
import { duenoEd } from './ayuda.js';

const T0 = 1_800_000_000_000;
const HORA = 3_600_000;
const llave = (): string => duenoEd().publica;
const codigo = (x: string, creado = T0) => ({ huella: `huella-${x}`, creado, vence: creado + HORA });
const sinArchivo = () => join(mkdtempSync(join(tmpdir(), 'ag-')), 'agentes.json');
// la lista vacia de un relevo que ya arranco antes
const nueva = () => {
  const ruta = sinArchivo();
  writeFileSync(ruta, '{"version":1,"agentes":{},"gastadas":{}}', { mode: 0o600 });
  return ruta;
};
type Archivo = { version: number; agentes: Record<string, RegistroAgente>; gastadas: Record<string, number>; apartado?: number };
const leer = (ruta: string) => JSON.parse(readFileSync(ruta, 'utf8')) as Archivo;

let errores: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('decidirAltaAgente', () => {
  const A = 'llave-a';
  const registro = (mas: Partial<RegistroAgente> = {}): RegistroAgente => ({ ed25519: A, desde: T0, probado: true, telefonos: [], sesiones: [], respaldoTs: 0, ...mas });
  const nuevo = { registro: undefined, existe: false, ed25519: A, prueba: 'buena', alta: 'buena' } as const;

  it('un admitido con su llave y su prueba entra sin codigo, o con uno malo', () => {
    for (const alta of ['falta', 'mala', 'buena'] as const) {
      for (const existe of [true, false]) expect(decidirAltaAgente({ ...nuevo, registro: registro(), existe, alta })).toBe('ok');
    }
  });

  it('un admitido con otra llave es otra-llave, traiga lo que traiga', () => {
    for (const prueba of ['buena', 'mala', 'falta'] as const) {
      expect(decidirAltaAgente({ ...nuevo, registro: registro({ ed25519: 'otra' }), prueba })).toBe('otra-llave');
    }
  });

  it('uno nuevo entra con prueba y codigo buenos; sin codigo o con uno malo, alta-cerrada', () => {
    expect(decidirAltaAgente(nuevo)).toBe('ok');
    for (const alta of ['falta', 'mala'] as const) expect(decidirAltaAgente({ ...nuevo, alta })).toBe('alta-cerrada');
  });

  it('sin prueba o con una mala es prueba, antes de mirar el codigo', () => {
    for (const prueba of ['mala', 'falta'] as const) {
      for (const alta of ['buena', 'mala', 'falta'] as const) expect(decidirAltaAgente({ ...nuevo, prueba, alta })).toBe('prueba');
    }
  });

  it('quien reconfirma un buzon que ya existe entra sin prueba, pero no con una mala', () => {
    for (const probado of [true, false]) {
      const x = { ...nuevo, registro: registro({ probado }), existe: true, alta: 'falta' } as const;
      expect(decidirAltaAgente({ ...x, prueba: 'falta' })).toBe('ok');
      expect(decidirAltaAgente({ ...x, prueba: 'mala' })).toBe('prueba');
    }
  });

  it('un adoptado que tiene que crear su buzon necesita ademas el codigo', () => {
    const x = { ...nuevo, registro: registro({ probado: false }) } as const;
    for (const alta of ['falta', 'mala'] as const) expect(decidirAltaAgente({ ...x, alta })).toBe('alta-cerrada');
    expect(decidirAltaAgente({ ...x, alta: 'buena' })).toBe('ok');
    // el que lo reconfirma, no
    expect(decidirAltaAgente({ ...x, existe: true, alta: 'falta' })).toBe('ok');
  });

  it('un admitido que tiene que crear su buzon otra vez necesita la prueba', () => {
    for (const probado of [true, false]) {
      expect(decidirAltaAgente({ ...nuevo, registro: registro({ probado }), prueba: 'falta', alta: 'falta' })).toBe('prueba');
    }
  });
});

describe('Agentes', () => {
  it('sin archivo se crea en el acto con la hora: borrarlo no revive un codigo usado', () => {
    const ruta = sinArchivo();
    new Agentes(ruta, () => T0);
    expect(leer(ruta)).toEqual({ version: 1, agentes: {}, gastadas: {}, apartado: T0 });
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(errores).not.toHaveBeenCalled();
    const { ino } = statSync(ruta);
    const a = new Agentes(ruta, () => T0 + 2);
    expect(statSync(ruta).ino).toBe(ino);
    expect(a.admitir('a1', llave(), codigo('1', T0 + 1))).toBe('ok');
    rmSync(ruta);
    const b = new Agentes(ruta, () => T0 + 10);
    expect(b.admitir('a2', llave(), codigo('1', T0 + 1))).toBe('gastada');
    expect(b.admitir('a2', llave(), codigo('2', T0 + 10))).toBe('gastada');
    expect(b.admitir('a2', llave(), codigo('3', T0 + 11))).toBe('ok');
  });

  it('a un adoptado, admitir le exige el codigo y lo gasta; no cuenta otra vez para el tope', () => {
    const ruta = nueva();
    let t = T0;
    const a = new Agentes(ruta, () => t, 1);
    const ed = llave();
    a.adoptar('a1', ed);
    a.respaldar('a1', ['tel'], [], T0);
    t++;
    expect(a.admitir('a1', ed, null)).toBe('gastada');
    expect(a.obtener('a1')!.probado).toBe(false);
    expect(a.admitir('a1', ed, codigo('1'))).toBe('ok');
    expect(a.gastada('huella-1')).toBe(true);
    expect(leer(ruta).agentes.a1).toEqual({ ed25519: ed, desde: T0, probado: true, telefonos: ['tel'], sesiones: [], respaldoTs: T0 });
  });

  it('admitir y gastar el codigo van en una sola escritura', () => {
    const ruta = nueva();
    const a = new Agentes(ruta, () => T0);
    const ed = llave();
    // el temporal ocupado por una carpeta: no se puede escribir, y no queda ni lo uno ni lo otro
    const tmp = join(dirname(ruta), `.${basename(ruta)}.tmp`);
    mkdirSync(tmp);
    expect(() => a.admitir('a1', ed, codigo('1'))).toThrow();
    expect(a.obtener('a1')).toBeUndefined();
    expect(a.gastada('huella-1')).toBe(false);
    rmdirSync(tmp);
    expect(a.admitir('a1', ed, codigo('1'))).toBe('ok');
    expect(leer(ruta)).toEqual({
      version: 1,
      agentes: { a1: { ed25519: ed, desde: T0, probado: true, telefonos: [], sesiones: [], respaldoTs: 0 } },
      gastadas: { 'huella-1': T0 + HORA },
    });
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const b = new Agentes(ruta, () => T0);
    expect(b.obtener('a1')).toEqual(a.obtener('a1'));
    expect(b.gastada('huella-1')).toBe(true);
  });

  it('el mismo codigo no admite a un segundo agente', () => {
    const ruta = nueva();
    const a = new Agentes(ruta, () => T0);
    expect(a.admitir('a1', llave(), codigo('1'))).toBe('ok');
    expect(a.admitir('a2', llave(), codigo('1'))).toBe('gastada');
    expect(new Agentes(ruta, () => T0).admitir('a2', llave(), codigo('1'))).toBe('gastada');
    expect(a.obtener('a2')).toBeUndefined();
  });

  it('uno nuevo sin codigo no entra', () => {
    const a = new Agentes(nueva(), () => T0);
    expect(a.admitir('a1', llave(), null)).toBe('gastada');
    expect(a.obtener('a1')).toBeUndefined();
  });

  it('un admitido vuelve sin gastar el codigo, y con otra llave no entra', () => {
    const a = new Agentes(nueva(), () => T0);
    const ed = llave();
    a.admitir('a1', ed, codigo('1'));
    expect(a.admitir('a1', ed, codigo('2'))).toBe('ok');
    expect(a.admitir('a1', ed, null)).toBe('ok');
    expect(a.gastada('huella-2')).toBe(false);
    expect(a.admitir('a1', llave(), codigo('2'))).toBe('otra-llave');
  });

  it('el 33 da tope y no gasta su codigo; adoptar no tiene tope', () => {
    const a = new Agentes(nueva(), () => T0);
    for (let i = 0; i < 32; i++) {
      expect(a.hayLugar()).toBe(true);
      expect(a.admitir(`a${i}`, llave(), codigo(String(i)))).toBe('ok');
    }
    expect(a.hayLugar()).toBe(false);
    expect(a.admitir('a32', llave(), codigo('32'))).toBe('tope');
    expect(a.gastada('huella-32')).toBe(false);
    a.adoptar('a33', llave());
    expect(a.obtener('a33')?.probado).toBe(false);
  });

  it('un archivo dañado se aparta y se empieza vacio', () => {
    const ed = llave();
    const bueno = { ed25519: ed, desde: T0, probado: true, telefonos: [], sesiones: [], respaldoTs: 0 };
    for (const malo of [
      '{"version":1,"agentes":{', 'null', '{}', '{"version":1,"agentes":{}}', '{"version":1,"agentes":{},"gastadas":{"h":"x"}}',
      JSON.stringify({ version: 1, agentes: { a: { ...bueno, ed25519: 'corta' } }, gastadas: {} }),
      JSON.stringify({ version: 1, agentes: { a: { ...bueno, telefonos: [7] } }, gastadas: {} }),
    ]) {
      const ruta = nueva();
      writeFileSync(ruta, malo);
      const a = new Agentes(ruta, () => T0);
      expect(a.obtener('a')).toBeUndefined();
      const apartado = join(dirname(ruta), `agentes.json.malo-${T0}`);
      expect(readFileSync(apartado, 'utf8')).toBe(malo);
      expect(statSync(apartado).mode & 0o777).toBe(0o600);
      expect(leer(ruta)).toEqual({ version: 1, agentes: {}, gastadas: {}, apartado: T0 });
      expect(a.admitir('a1', ed, codigo('1', T0 + 1))).toBe('ok');
    }
  });

  it('tras apartar el archivo no vale ningun codigo creado hasta ese instante, tampoco al reiniciar', () => {
    const ruta = nueva();
    new Agentes(ruta, () => T0 - 10).admitir('a1', llave(), codigo('1', T0 - 20));
    writeFileSync(ruta, readFileSync(ruta, 'utf8').slice(0, 40));
    new Agentes(ruta, () => T0);
    const a = new Agentes(ruta, () => T0 + 5);
    expect(a.admitir('a2', llave(), codigo('1', T0 - 20))).toBe('gastada');
    expect(a.admitir('a2', llave(), codigo('2', T0))).toBe('gastada');
    expect(a.admitir('a2', llave(), codigo('3', T0 + 1))).toBe('ok');
    // la marca sigue despues de otras escrituras
    expect(leer(ruta).apartado).toBe(T0);
  });

  it('si no se puede guardar el instante, no arranca y el archivo dañado sigue en su sitio', () => {
    const ruta = nueva();
    writeFileSync(ruta, 'roto');
    mkdirSync(join(dirname(ruta), '.agentes.json.tmp'));
    expect(() => new Agentes(ruta, () => T0)).toThrow(/archivo de agentes.*El relevo no arranca/);
    expect(readFileSync(ruta, 'utf8')).toBe('roto');
    expect(readdirSync(dirname(ruta)).sort()).toEqual(['.agentes.json.tmp', 'agentes.json']);
  });

  it('un archivo que no se puede leer no se toma por vacio: lanza', () => {
    const ruta = sinArchivo();
    mkdirSync(ruta);
    expect(() => new Agentes(ruta, () => T0)).toThrow(/No se pudo leer el archivo de agentes.*EISDIR/);
  });

  it('un adoptado sin probar sale a los 14 dias; probado, se queda', () => {
    const ruta = nueva();
    let t = T0;
    const a = new Agentes(ruta, () => t);
    a.adoptar('sin', llave());
    a.adoptar('con', llave());
    t += 1000;
    a.probar('con');
    // volver a adoptarlo no le da mas plazo ni le quita la prueba
    a.adoptar('sin', a.obtener('sin')!.ed25519);
    a.adoptar('con', a.obtener('con')!.ed25519);
    t = T0 + GRACIA_MS - 1;
    expect(a.purgar()).toEqual([]);
    t++;
    expect(a.purgar()).toEqual(['sin']);
    expect(Object.keys(leer(ruta).agentes)).toEqual(['con']);
    expect(a.obtener('con')).toMatchObject({ probado: true, desde: T0 });
  });

  it('si quitar su buzon falla, el agente sigue en la lista y se reintenta', () => {
    let t = T0;
    const a = new Agentes(nueva(), () => t);
    a.adoptar('sin', llave());
    t += GRACIA_MS;
    expect(() => a.purgar(() => { throw new Error('disco'); })).toThrow('disco');
    expect(a.obtener('sin')).toBeDefined();
    const vistos: string[] = [];
    expect(a.purgar((id) => vistos.push(id))).toEqual(['sin']);
    expect(vistos).toEqual(['sin']);
  });

  it('purgar olvida las huellas vencidas, y sin cambios no escribe', () => {
    const ruta = nueva();
    let t = T0;
    const a = new Agentes(ruta, () => t);
    a.admitir('a1', llave(), codigo('1'));
    const { ino } = statSync(ruta);
    t += HORA - 1;
    a.purgar();
    expect(a.gastada('huella-1')).toBe(true);
    expect(statSync(ruta).ino).toBe(ino);
    t++;
    a.purgar();
    expect(leer(ruta).gastadas).toEqual({});
  });

  it('al migrar de nuevo, los que no han probado cuentan su plazo desde ahora', () => {
    const ruta = nueva();
    let t = T0;
    const a = new Agentes(ruta, () => t);
    const [x, y] = [llave(), llave()];
    a.adoptar('sin', x);
    a.admitir('con', y, codigo('1'));
    t += 20 * 86_400_000;
    a.adoptarTodos([{ id: 'sin', publica: x }, { id: 'con', publica: y }, { id: 'mala', publica: 'corta' }], true);
    expect(a.obtener('sin')).toMatchObject({ desde: t, probado: false });
    expect(a.obtener('con')).toMatchObject({ desde: T0, probado: true });
    // una llave que no vale no se adopta
    expect(a.obtener('mala')).toBeUndefined();
    expect(a.purgar()).toEqual([]);
  });

  it('un id que es nombre de algo de JavaScript es un id mas', () => {
    const ruta = nueva();
    const a = new Agentes(ruta, () => T0);
    expect(a.obtener('constructor')).toBeUndefined();
    a.adoptar('__proto__', llave());
    expect(new Agentes(ruta, () => T0).obtener('__proto__')).toEqual(a.obtener('__proto__'));
    expect(errores).not.toHaveBeenCalled();
  });
});
