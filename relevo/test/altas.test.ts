import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { huellaAlta } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buscarAlta, ejecutarAltas, rechazoDueno, type Alta } from '../src/altas.js';

// para meterse en mitad de una orden (al leer un archivo) y para ver que se sincroniza a disco
const gancho = vi.hoisted(() => ({
  alLeer: undefined as ((ruta: string) => void) | undefined,
  alSincronizar: undefined as ((fd: number) => void) | undefined,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...a: Parameters<typeof fs.readFileSync>) => {
      gancho.alLeer?.(String(a[0]));
      return fs.readFileSync(...a);
    },
    fsyncSync: (fd: number) => {
      gancho.alSincronizar?.(fd);
      fs.fsyncSync(fd);
    },
  };
});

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
afterEach(() => {
  gancho.alLeer = undefined;
  gancho.alSincronizar = undefined;
  rmSync(dir, { recursive: true, force: true });
});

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
    [['crear', '--nota', 'dos\nlineas']],
    [['crear', '--nota', 'color \u001b[31m']],
    [['crear', '--nota', 'x'.repeat(81)]],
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

describe('nota', () => {
  it('80 caracteres valen, y el uso lo dice', () => {
    crear('--nota', 'ñ'.repeat(80));
    expect(orden('otra').errores[0]).toContain('80');
  });
});

describe('una orden a la vez', () => {
  const cerrojo = (): string => join(dir, '.altas.lock');

  it('anular en mitad de un crear no se pierde: o se niega, o el codigo queda anulado', () => {
    const codigo = crear();
    let enMedio: ReturnType<typeof orden> | undefined;
    gancho.alLeer = (leida) => {
      if (!leida.endsWith('agentes.json')) return;
      gancho.alLeer = undefined;
      enMedio = orden('anular', idDe(codigo));
    };
    crear();
    expect(enMedio!.salida).toBe(1);
    expect(enMedio!.dicho).toEqual([]);
    expect(enMedio!.errores[0]).toContain('en curso');
    // repetida despues, anula y el codigo no vuelve
    expect(orden('anular', idDe(codigo)).salida).toBe(0);
    expect(buscarAlta(ruta, codigo, T0)).toBeNull();
    expect(existsSync(cerrojo())).toBe(false);
  });

  it('con el cerrojo puesto, crear y anular fallan sin tocar nada; lista sigue', () => {
    const codigo = crear();
    const antes = readFileSync(ruta, 'utf8');
    writeFileSync(cerrojo(), '');
    for (const argv of [['crear'], ['crear', '--solo-codigo'], ['anular', idDe(codigo)]]) {
      const r = orden(...argv);
      expect(r.salida).toBe(1);
      expect(r.dicho).toEqual([]);
      expect(r.errores[0]).toContain(cerrojo());
    }
    expect(readFileSync(ruta, 'utf8')).toBe(antes);
    // no se roba
    expect(existsSync(cerrojo())).toBe(true);
    expect(orden('lista').salida).toBe(0);
  });

  it('el cerrojo no queda cuando la orden falla', () => {
    const codigo = crear();
    const tmp = join(dir, '.altas.json.tmp');
    mkdirSync(tmp);
    for (const argv of [['crear'], ['anular', idDe(codigo)]]) {
      const r = orden(...argv);
      expect(r.salida).toBe(1);
      expect(r.errores[0]).toContain('No se pudo escribir altas.json');
      expect(existsSync(cerrojo())).toBe(false);
    }
    rmSync(tmp, { recursive: true });
    expect(orden('anular', 'AAAAAAAA').salida).toBe(1);
    writeFileSync(ruta, '{roto');
    expect(orden('crear').salida).toBe(1);
    expect(existsSync(cerrojo())).toBe(false);
  });

  it('la carpeta se sincroniza despues de escribir', () => {
    let carpetas = 0;
    gancho.alSincronizar = (fd) => {
      if (fstatSync(fd).isDirectory()) carpetas++;
    };
    crear();
    expect(carpetas).toBe(1);
  });
});

describe('codigos de antes de que el relevo perdiera agentes.json', () => {
  const apartar = (): void => writeFileSync(join(dir, 'agentes.json'), JSON.stringify({ version: 1, agentes: {}, gastadas: {}, apartado: ahora }));

  it('lista dice que ya no sirven, y no cuentan para el tope', () => {
    const muertos = Array.from({ length: 32 }, () => crear());
    apartar();
    // en el mismo ms de la marca: el que se entrega sirve
    const vivo = crear();
    const filas = orden('lista').dicho;
    for (const c of muertos) expect(filas.find((l) => l.startsWith(idDe(c)))).toContain('ya no sirve');
    expect(filas.find((l) => l.startsWith(idDe(vivo)))).toContain('sin usar');
    expect(buscarAlta(ruta, vivo, ahora)!.creado).toBeGreaterThan(ahora);
  });

  it('una marca que no es una hora cuenta como archivo dañado', () => {
    writeFileSync(join(dir, 'agentes.json'), '{"gastadas":{},"apartado":"ayer"}');
    expect(orden('lista').errores[0]).toContain('agentes.json');
  });
});

describe('anular un codigo ya usado', () => {
  it('lo anula y dice que el servidor que entro sigue admitido', () => {
    const codigo = crear();
    gastar(codigo);
    const r = orden('anular', idDe(codigo));
    expect(r.salida).toBe(0);
    expect(r.dicho.join('\n')).toContain('el servidor que entró con él sigue admitido');
    expect(guardados()).toEqual([]);
  });

  it('uno sin usar no dice nada de eso', () => {
    const r = orden('anular', idDe(crear()));
    expect(r.dicho).toEqual(['Anulado: ese código ya no sirve.']);
  });

  it('con agentes.json dañado anula igual y dice que no pudo comprobar', () => {
    const codigo = crear();
    writeFileSync(join(dir, 'agentes.json'), '{roto');
    const r = orden('anular', idDe(codigo));
    expect(r.salida).toBe(0);
    expect(r.dicho.join('\n')).toContain('No se pudo comprobar');
    expect(guardados()).toEqual([]);
  });
});

describe('avisos', () => {
  it('buscarAlta avisa si altas.json esta dañado, sin el codigo, y calla en lo demas', () => {
    const codigo = crear();
    const avisos: string[] = [];
    const avisar = (t: string): number => avisos.push(t);
    expect(buscarAlta(ruta, codigo, T0, avisar)).not.toBeNull();
    expect(buscarAlta(ruta, 'mal formado', T0, avisar)).toBeNull();
    expect(buscarAlta(join(dir, 'no-esta.json'), codigo, T0, avisar)).toBeNull();
    expect(avisos).toEqual([]);
    for (const malo of [`{"codigo":"${codigo}`, '{"version":2}']) {
      writeFileSync(ruta, malo);
      expect(buscarAlta(ruta, codigo, T0, avisar)).toBeNull();
    }
    expect(avisos).toHaveLength(2);
    for (const a of avisos) {
      expect(a).toContain('altas.json');
      expect(a).not.toContain(codigo);
    }
  });

  it('a root se le dice la linea exacta para correrlo como el usuario del servicio', () => {
    const guion = '/opt/santo/relevo/bin/altas.mjs';
    const comoRoot = rechazoDueno('/var/lib/santo-relevo', 0, guion);
    expect(comoRoot).toContain(`cd / && runuser -u santo-relevo -- /usr/bin/node ${guion} crear`);
    const otro = rechazoDueno('/var/lib/santo-relevo', 1000, guion);
    expect(otro).toContain('/var/lib/santo-relevo');
    expect(otro).not.toContain('runuser');
  });
});
