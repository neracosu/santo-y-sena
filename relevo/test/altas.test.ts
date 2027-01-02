import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { huellaAlta } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buscarAlta, ejecutarAltas, type Alta } from '../src/altas.js';

const HORA = 3_600_000;
const T0 = Date.UTC(2027, 0, 1, 12, 0, 0);

let dir: string;
let ruta: string;
let ahora: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'altas-'));
  ruta = join(dir, 'altas.json');
  ahora = T0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function orden(...argv: string[]) {
  const dicho: string[] = [];
  const errores: string[] = [];
  const salida = ejecutarAltas(argv, { dir, ahora: () => ahora, decir: (s) => dicho.push(s), error: (s) => errores.push(s) });
  return { salida, dicho, errores };
}
const crear = (...opciones: string[]): string => {
  const r = orden('crear', '--solo-codigo', ...opciones);
  expect(r.errores).toEqual([]);
  expect(r.salida).toBe(0);
  return r.dicho[0]!;
};
const guardados = (): Alta[] => (JSON.parse(readFileSync(ruta, 'utf8')) as { codigos: Alta[] }).codigos;
const gastar = (...codigos: string[]): void =>
  writeFileSync(join(dir, 'agentes.json'), JSON.stringify({ version: 1, gastadas: Object.fromEntries(codigos.map((c) => [huellaAlta(c), ahora + HORA])) }));
const idDe = (codigo: string): string => huellaAlta(codigo).slice(0, 8);

describe('crear', () => {
  it('crear dice el codigo una vez y guarda solo su huella', () => {
    const r = orden('crear');
    expect(r.salida).toBe(0);
    const texto = r.dicho.join('\n');
    const codigos = texto.match(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g)!;
    expect(codigos).toHaveLength(1);
    const codigo = codigos[0]!;
    expect(readFileSync(ruta, 'utf8')).not.toContain(codigo);
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(ruta, 'utf8'))).toEqual({
      version: 1,
      codigos: [{ huella: huellaAlta(codigo), creado: T0, vence: T0 + 24 * HORA, nota: '' }],
    });
    expect(texto).toContain('2027-01-02 12:00:00 UTC');
    expect(texto).toContain(idDe(codigo));
    expect(readdirSync(dir)).toEqual(['altas.json']);
  });

  it('con --solo-codigo dice el codigo y nada mas', () => {
    const r = orden('crear', '--horas', '2', '--nota', 'Equipo de pruebas', '--solo-codigo');
    expect(r.salida).toBe(0);
    expect(r.errores).toEqual([]);
    expect(r.dicho).toHaveLength(1);
    expect(r.dicho[0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(guardados()).toEqual([{ huella: huellaAlta(r.dicho[0]!), creado: T0, vence: T0 + 2 * HORA, nota: 'Equipo de pruebas' }]);
  });

  it('cada codigo es distinto, y 1 y 168 horas valen', () => {
    const a = crear('--horas', '1');
    const b = crear('--horas', '168');
    expect(a).not.toBe(b);
    expect(guardados().map((x) => x.vence - x.creado)).toEqual([HORA, 168 * HORA]);
  });

  it.each([
    [['crear', '--horas', '0']],
    [['crear', '--horas', '169']],
    [['crear', '--horas', '1.5']],
    [['crear', '--horas', '1e2']],
    [['crear', '--horas', '-3']],
    [['crear', '--horas']],
    [['crear', '--nota']],
    [['crear', '--nota', '--solo-codigo']],
    [['crear', '--nota', '']],
    [['crear', '--horas', '2', '--horas', '3']],
    [['crear', '--otra']],
    [['crear', 'suelto']],
    [['crear', '']],
    [['lista', 'sobra']],
    [['anular']],
    [['otra']],
    [[]],
  ])('%j: 1 y no escribe', (argv) => {
    const r = orden(...argv);
    expect(r.salida).toBe(1);
    expect(r.dicho).toEqual([]);
    expect(r.errores).toHaveLength(1);
    expect(existsSync(ruta)).toBe(false);
  });

  it('crear quita los vencidos; como mucho 32 vigentes', () => {
    const corto = crear('--horas', '1');
    for (let i = 1; i < 32; i++) crear('--horas', '2');
    const antes = readFileSync(ruta, 'utf8');
    const lleno = orden('crear');
    expect(lleno.salida).toBe(1);
    expect(lleno.dicho).toEqual([]);
    expect(lleno.errores[0]).toContain('32');
    expect(readFileSync(ruta, 'utf8')).toBe(antes);

    ahora += HORA;
    crear();
    expect(guardados()).toHaveLength(32);
    expect(guardados().map((a) => a.huella)).not.toContain(huellaAlta(corto));
  });

  it('los codigos usados no cuentan para el tope y siguen guardados hasta vencer', () => {
    const codigos = Array.from({ length: 32 }, () => crear());
    gastar(codigos[0]!, codigos[1]!);
    crear();
    crear();
    expect(orden('crear').salida).toBe(1);
    expect(guardados()).toHaveLength(34);
    expect(orden('lista').dicho.filter((l) => l.includes('ya se usó'))).toHaveLength(2);
  });

  it('un altas.json o un agentes.json dañados no se pisan', () => {
    writeFileSync(ruta, '{roto');
    const r = orden('crear');
    expect(r.salida).toBe(1);
    expect(r.errores[0]).toContain('altas.json');
    expect(readFileSync(ruta, 'utf8')).toBe('{roto');

    rmSync(ruta);
    writeFileSync(join(dir, 'agentes.json'), '{"gastadas":[1]}');
    for (const argv of [['crear'], ['lista']]) {
      const s = orden(...argv);
      expect(s.salida).toBe(1);
      expect(s.errores[0]).toContain('agentes.json');
    }
    expect(existsSync(ruta)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('si no se puede escribir, no dice ningun codigo', () => {
    chmodSync(dir, 0o500);
    try {
      const r = orden('crear', '--solo-codigo');
      expect(r.salida).toBe(1);
      expect(r.dicho).toEqual([]);
      expect(r.errores[0]).toContain('altas.json');
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe('buscarAlta', () => {
  it('vale, y vence al milisegundo', () => {
    const codigo = crear('--horas', '1', '--nota', 'x');
    const alta = { huella: huellaAlta(codigo), creado: T0, vence: T0 + HORA, nota: 'x' };
    expect(buscarAlta(ruta, codigo, T0)).toEqual(alta);
    expect(buscarAlta(ruta, codigo, T0 + HORA - 1)).toEqual(alta);
    expect(buscarAlta(ruta, codigo, T0 + HORA)).toBeNull();
  });

  it('otro, la huella como codigo, uno anulado o mal formado no valen', () => {
    const codigo = crear();
    const otro = crear();
    expect(buscarAlta(ruta, b64u(azar(16)), T0)).toBeNull();
    expect(buscarAlta(ruta, huellaAlta(codigo), T0)).toBeNull();
    for (const malo of ['', 'corto', `${codigo}x`, `${codigo.slice(0, 21)}!`, `${codigo.slice(0, 21)}B`]) {
      expect(buscarAlta(ruta, malo, T0)).toBeNull();
    }
    expect(orden('anular', idDe(codigo)).salida).toBe(0);
    expect(buscarAlta(ruta, codigo, T0)).toBeNull();
    expect(buscarAlta(ruta, otro, T0)).not.toBeNull();
  });

  it('sin archivo o con el archivo dañado: null', () => {
    const codigo = crear();
    const bueno = guardados()[0]!;
    expect(buscarAlta(join(dir, 'no-esta.json'), codigo, T0)).toBeNull();
    for (const malo of [
      '{roto',
      'null',
      JSON.stringify({ version: 2, codigos: [bueno] }),
      JSON.stringify({ version: 1, codigos: {} }),
      JSON.stringify({ version: 1, codigos: [bueno, { ...bueno, vence: 'nunca' }] }),
    ]) {
      writeFileSync(ruta, malo);
      expect(buscarAlta(ruta, codigo, T0)).toBeNull();
    }
    rmSync(ruta);
    expect(buscarAlta(dir, codigo, T0)).toBeNull();
  });
});

describe('lista y anular', () => {
  it('lista dice id, hasta cuando vale, nota y si ya se uso, nunca el codigo', () => {
    expect(orden('lista').dicho).toEqual(['No hay códigos.']);
    const vence = crear('--horas', '1', '--nota', 'dura poco');
    const usado = crear('--nota', 'Mi servidor');
    const libre = crear();
    gastar(usado);
    ahora += HORA;
    const r = orden('lista');
    expect(r.salida).toBe(0);
    expect(r.dicho).toEqual([
      `${idDe(usado)}  vale hasta 2027-01-02 12:00:00 UTC  ya se usó  «Mi servidor»`,
      `${idDe(libre)}  vale hasta 2027-01-02 12:00:00 UTC  sin usar  sin nota`,
    ]);
    const todo = r.dicho.join('\n');
    for (const codigo of [vence, usado, libre]) expect(todo).not.toContain(codigo);
  });

  it('anular uno que no existe es 1, y el error no repite lo que se escribio', () => {
    const codigo = crear();
    const antes = readFileSync(ruta, 'utf8');
    for (const id of ['AAAAAAAA', codigo, idDe(codigo).slice(0, 7)]) {
      const r = orden('anular', id);
      expect(r.salida).toBe(1);
      expect(r.errores).toHaveLength(1);
      expect(r.errores[0]).not.toContain(id);
    }
    expect(readFileSync(ruta, 'utf8')).toBe(antes);

    expect(orden('anular', idDe(codigo)).salida).toBe(0);
    expect(guardados()).toEqual([]);
    expect(orden('anular', idDe(codigo)).salida).toBe(1);
  });

  it('uno vencido ya no se puede anular', () => {
    const codigo = crear('--horas', '1');
    ahora += HORA;
    expect(orden('anular', idDe(codigo)).salida).toBe(1);
  });
});
