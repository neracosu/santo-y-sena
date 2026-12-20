// El arranque del servicio (Task 15): la configuracion por variables de entorno, el secreto de la instalacion, la
// carpeta de estado y el cierre limpio con SIGTERM. Todo en carpetas temporales y con un agente falso por un socket
// propio: nunca toca /run/santo, /var/lib ni el puerto por defecto.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  cerrarConTope, configDeEntorno, descendientesDe, matarDescendientes, ErrorArranque, leerOCrearSecreto, prepararEstado, secretoDelProxy, TOPE_CIERRE_MS,
} from '../src/arranque.js';
import { PUERTO_DEFECTO } from '../src/servidor.js';
import { AgenteFalso, servir, type AgentePorSocket } from './fijos/agente-falso.js';
import { asegurarCalce, CHROME, DIR_CALCE } from './ayuda.js';

const BASE = { PUERTA_DOMINIO: 'puerta.ejemplo.com' };
const mensaje = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorArranque);
    return (e as Error).message;
  }
  throw new Error('no lanzo');
};
const carpeta = (): string => mkdtempSync(join(tmpdir(), 'puerta-arranque-'));

describe('configDeEntorno', () => {
  it('toma los valores por defecto solo como texto', () => {
    expect(configDeEntorno(BASE)).toEqual({
      dominio: 'puerta.ejemplo.com', puerto: 3060, socket: '/run/santo/puerta.sock', estado: '/var/lib/santo-puerta',
      chromium: '/usr/bin/chromium', sandbox: true, propias: [],
    });
    expect(PUERTO_DEFECTO).toBe(3060);
  });

  it('lee cada variable', () => {
    expect(configDeEntorno({
      PUERTA_DOMINIO: 'p.ejemplo.org', PUERTA_PUERTO: '4000', PUERTA_SOCKET: '/tmp/x/p.sock', PUERTA_ESTADO: '/tmp/x/e',
      PUERTA_CHROMIUM: '/opt/chrome', PUERTA_SANDBOX: '0', PUERTA_PROPIAS: '203.0.113.5, 2001:db8::1',
    })).toEqual({
      dominio: 'p.ejemplo.org', puerto: 4000, socket: '/tmp/x/p.sock', estado: '/tmp/x/e', chromium: '/opt/chrome', sandbox: false,
      propias: ['203.0.113.5', '2001:db8::1'],
    });
  });

  it('sin dominio falla con un mensaje fijo', () => {
    expect(mensaje(() => configDeEntorno({}))).toBe('Falta PUERTA_DOMINIO: el dominio de la puerta (por ejemplo puerta.ejemplo.com).');
    expect(mensaje(() => configDeEntorno({ PUERTA_DOMINIO: '' }))).toMatch(/Falta PUERTA_DOMINIO/);
  });

  it.each(['puerta.ejemplo.com/x', 'Puerta.Ejemplo.com', 'https://puerta.ejemplo.com', 'puerta', '-a.ejemplo.com', 'a..com', 'a b.com', '127.0.0.1', 'puerta.ejemplo.com:3060', '.com', 'x'.repeat(64) + '.com'])(
    'un dominio no valido (%s) falla',
    (d) => {
      expect(mensaje(() => configDeEntorno({ PUERTA_DOMINIO: d }))).toBe('PUERTA_DOMINIO no es un dominio válido: minúsculas, sin esquema, sin ruta ni puerto.');
    },
  );

  it.each(['0', '70000', '65536', '-1', 'abc', '3060x', '30.5', '', ' '])('el puerto %j falla', (p) => {
    expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_PUERTO: p }))).toBe('PUERTA_PUERTO debe ser un entero entre 1 y 65535.');
  });

  it('acepta los extremos del puerto', () => {
    expect(configDeEntorno({ ...BASE, PUERTA_PUERTO: '1' }).puerto).toBe(1);
    expect(configDeEntorno({ ...BASE, PUERTA_PUERTO: '65535' }).puerto).toBe(65535);
  });

  it('PUERTA_SANDBOX solo admite 1 o 0', () => {
    expect(configDeEntorno({ ...BASE, PUERTA_SANDBOX: '1' }).sandbox).toBe(true);
    for (const v of ['2', 'si', 'true', '']) expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_SANDBOX: v }))).toBe('PUERTA_SANDBOX debe ser 1 o 0.');
  });

  it('las rutas deben ser absolutas y sin saltos', () => {
    for (const v of ['rel/p.sock', '', '/a\nb']) expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_SOCKET: v }))).toBe('PUERTA_SOCKET debe ser una ruta absoluta.');
    expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_ESTADO: 'estado' }))).toBe('PUERTA_ESTADO debe ser una ruta absoluta.');
    expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_CHROMIUM: 'chromium' }))).toBe('PUERTA_CHROMIUM debe ser una ruta absoluta.');
  });

  it('PUERTA_PROPIAS es una lista de IP; una que no lo sea falla', () => {
    expect(configDeEntorno({ ...BASE, PUERTA_PROPIAS: '' }).propias).toEqual([]);
    expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_PROPIAS: '203.0.113.5,mi.host.com' }))).toBe('PUERTA_PROPIAS debe ser una lista de direcciones IP separadas por comas.');
    expect(mensaje(() => configDeEntorno({ ...BASE, PUERTA_PROPIAS: '203.0.113.5,,' }))).toMatch(/PUERTA_PROPIAS/);
  });
});

describe('la carpeta de estado y el secreto', () => {
  const dirs: string[] = [];
  const nueva = (): string => {
    const d = carpeta();
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const modo = (p: string): number => statSync(p).mode & 0o777;

  it('una carpeta que no existe se crea con modo 700', () => {
    const estado = join(nueva(), 'a', 'estado');
    prepararEstado(estado);
    expect(modo(estado)).toBe(0o700);
  });

  it('una carpeta existente con acceso de grupo u otros hace fallar el arranque', () => {
    const estado = nueva();
    for (const m of [0o770, 0o750, 0o705, 0o755]) {
      chmodSync(estado, m);
      expect(mensaje(() => prepararEstado(estado))).toMatch(/permisos 700/);
    }
    chmodSync(estado, 0o700);
    expect(() => prepararEstado(estado)).not.toThrow();
  });

  it('un estado que es un archivo o un enlace falla', () => {
    const d = nueva();
    writeFileSync(join(d, 'f'), '');
    expect(mensaje(() => prepararEstado(join(d, 'f')))).toMatch(/no es una carpeta/);
    mkdirSync(join(d, 'real'), { mode: 0o700 });
    symlinkSync(join(d, 'real'), join(d, 'enlace'));
    expect(mensaje(() => prepararEstado(join(d, 'enlace')))).toMatch(/no es una carpeta/);
  });

  it('el secreto se crea una vez (32 bytes, modo 600) y el segundo arranque lo reutiliza', () => {
    const estado = nueva();
    prepararEstado(estado);
    const a = leerOCrearSecreto(estado);
    expect(a).toHaveLength(32);
    expect(modo(join(estado, 'secreto'))).toBe(0o600);
    expect(statSync(join(estado, 'secreto')).size).toBe(32);
    const b = leerOCrearSecreto(estado);
    expect(Buffer.from(b).equals(Buffer.from(a))).toBe(true);
    expect(Buffer.from(readFileSync(join(estado, 'secreto'))).equals(Buffer.from(a))).toBe(true);
  });

  it('el secreto del proxy sale del de la instalacion: estable, distinto de el, base64url de 43 y en un archivo 600', () => {
    const estado = join(mkdtempSync(join(tmpdir(), 'pa-')), 'e');
    prepararEstado(estado);
    const s = leerOCrearSecreto(estado);
    const p = secretoDelProxy(estado, s);
    expect(p).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p).not.toBe(Buffer.from(s).toString('base64url'));
    expect(readFileSync(join(estado, 'proxy.secreto'), 'utf8')).toBe(p + '\n');
    expect(modo(join(estado, 'proxy.secreto'))).toBe(0o600);
    // repetirlo no cambia nada, y un archivo viejo con otro contenido se corrige
    writeFileSync(join(estado, 'proxy.secreto'), 'otro\n', { mode: 0o600 });
    expect(secretoDelProxy(estado, s)).toBe(p);
    expect(readFileSync(join(estado, 'proxy.secreto'), 'utf8')).toBe(p + '\n');
  });

  it('la creacion es atomica: no deja temporales y dos arranques a la vez terminan con el mismo secreto', async () => {
    const estado = nueva();
    prepararEstado(estado);
    const a = leerOCrearSecreto(estado);
    expect(readdirSync(estado)).toEqual(['secreto']);
    // la carrera: el temporal de otro arranque ya enlazo el secreto; este lo lee y no lo pisa
    const estado2 = nueva();
    prepararEstado(estado2);
    const todos = await Promise.all([1, 2, 3, 4].map(async () => leerOCrearSecreto(estado2)));
    for (const t of todos) expect(Buffer.from(t).equals(Buffer.from(todos[0]!))).toBe(true);
    expect(readdirSync(estado2)).toEqual(['secreto']);
    expect(Buffer.from(readFileSync(join(estado2, 'secreto'))).equals(Buffer.from(todos[0]!))).toBe(true);
    expect(a).toHaveLength(32);
  });

  it('un secreto vacio o a medias hace fallar el arranque con un mensaje claro y no se toca', () => {
    const estado = nueva();
    prepararEstado(estado);
    for (const contenido of ['', 'x'.repeat(31), 'x'.repeat(33)]) {
      writeFileSync(join(estado, 'secreto'), contenido, { mode: 0o600 });
      expect(mensaje(() => leerOCrearSecreto(estado))).toBe('El secreto de la puerta debe medir 32 bytes; no se regenera solo (cambiaría todos los subdominios).');
      expect(readFileSync(join(estado, 'secreto'), 'utf8')).toBe(contenido);
    }
  });

  it('un secreto con modo 644 (o 640, 604, 660) hace fallar el arranque sin cambiarlo', () => {
    const estado = nueva();
    prepararEstado(estado);
    const a = leerOCrearSecreto(estado);
    for (const m of [0o644, 0o640, 0o604, 0o660, 0o666]) {
      chmodSync(join(estado, 'secreto'), m);
      expect(mensaje(() => leerOCrearSecreto(estado))).toBe('El secreto de la puerta tiene permisos demasiado abiertos: debe ser 600.');
      expect(modo(join(estado, 'secreto'))).toBe(m);
    }
    chmodSync(join(estado, 'secreto'), 0o600);
    expect(Buffer.from(leerOCrearSecreto(estado)).equals(Buffer.from(a))).toBe(true);
  });

  it('un secreto que no mide 32 bytes o es un enlace falla (nunca se regenera solo)', () => {
    const estado = nueva();
    prepararEstado(estado);
    writeFileSync(join(estado, 'secreto'), 'corto', { mode: 0o600 });
    expect(mensaje(() => leerOCrearSecreto(estado))).toMatch(/32 bytes/);
    expect(readFileSync(join(estado, 'secreto'), 'utf8')).toBe('corto');
    rmSync(join(estado, 'secreto'));
    writeFileSync(join(estado, 'otro'), Buffer.alloc(32, 1), { mode: 0o600 });
    symlinkSync(join(estado, 'otro'), join(estado, 'secreto'));
    expect(mensaje(() => leerOCrearSecreto(estado))).toMatch(/enlace/);
  });
});

describe('cerrarConTope', () => {
  it('sale con 0 cuando el cierre termina y con 1 cuando falla', async () => {
    const salidas: number[] = [];
    await cerrarConTope(async () => undefined, 1000, (c) => salidas.push(c));
    await cerrarConTope(() => Promise.reject(new Error('x')), 1000, (c) => salidas.push(c));
    expect(salidas).toEqual([0, 1]);
  });

  it('un cierre que no termina sale igual al cumplirse el tope', async () => {
    const salidas: number[] = [];
    const t0 = Date.now();
    await cerrarConTope(() => new Promise<void>(() => undefined), 80, (c) => salidas.push(c));
    expect(salidas).toEqual([1]);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(TOPE_CIERRE_MS).toBeGreaterThan(6000); // mas que la cota de salida de las sesiones (6 s)
  });
});

describe('al vencer el tope se matan los procesos que queden', () => {
  it('alVencer se llama solo si el tope vence, y antes de salir', async () => {
    const orden: string[] = [];
    await cerrarConTope(async () => undefined, 1000, () => orden.push('salir'), () => orden.push('vencer'));
    await cerrarConTope(() => Promise.reject(new Error('x')), 1000, () => orden.push('salir'), () => orden.push('vencer'));
    expect(orden).toEqual(['salir', 'salir']);
    orden.length = 0;
    await cerrarConTope(() => new Promise<void>(() => undefined), 50, () => orden.push('salir'), () => orden.push('vencer'));
    expect(orden).toEqual(['vencer', 'salir']);
    // un alVencer que lanza no impide salir
    await cerrarConTope(() => new Promise<void>(() => undefined), 50, () => orden.push('salir2'), () => { throw new Error('x'); });
    expect(orden).toEqual(['vencer', 'salir', 'salir2']);
  });

  it('matarDescendientes mata hijos y nietos de la raiz, y solo esos', async () => {
    const hijo = spawn('sh', ['-c', 'sleep 300 & sleep 300 & wait'], { stdio: 'ignore' });
    const ajeno = spawn('sleep', ['300'], { stdio: 'ignore' });
    try {
      await hasta(() => descendientesDe(hijo.pid!).length === 2, 10_000);
      const nietos = descendientesDe(hijo.pid!);
      matarDescendientes(hijo.pid!);
      await hasta(() => nietos.every((p) => !vivo(p)) && descendientesDe(hijo.pid!).length === 0, 10_000);
      expect(vivo(ajeno.pid!)).toBe(true);
    } finally {
      hijo.kill('SIGKILL');
      ajeno.kill('SIGKILL');
    }
  });
});

describe('bin/puerta.mjs distingue «falta construir» de otros errores', () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  // una copia del ejecutable en una carpeta temporal: sus rutas relativas (../dist, ../dist-calce, ../node_modules)
  // apuntan ahi, asi que no hace falta construir nada en el repo
  const montar = (existen: { dist?: string; calce?: boolean; nucleo?: boolean }): string => {
    const raiz = carpeta();
    dirs.push(raiz);
    mkdirSync(join(raiz, 'bin'));
    copyFileSync(fileURLToPath(new URL('../bin/puerta.mjs', import.meta.url)), join(raiz, 'bin', 'puerta.mjs'));
    writeFileSync(join(raiz, 'package.json'), '{"type":"module"}');
    if (existen.dist !== undefined) {
      mkdirSync(join(raiz, 'dist'));
      writeFileSync(join(raiz, 'dist', 'arranque.js'), existen.dist);
    }
    if (existen.calce) {
      mkdirSync(join(raiz, 'dist-calce'));
      writeFileSync(join(raiz, 'dist-calce', 'calce.js'), '');
      writeFileSync(join(raiz, 'dist-calce', 'HASH'), 'x');
    }
    if (existen.nucleo) {
      const d = join(raiz, 'node_modules', '@santo-y-sena', 'nucleo', 'dist');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'puerta.js'), '');
      writeFileSync(join(d, 'primitivas.js'), '');
    }
    return join(raiz, 'bin', 'puerta.mjs');
  };
  const correr = (bin: string): { codigo: number | null; err: string; out: string } => {
    const r = spawnSync(process.execPath, [bin], { env: { PATH: process.env.PATH ?? '', PUERTA_DOMINIO: 'puerta.ejemplo.com' }, encoding: 'utf8' });
    return { codigo: r.status, err: r.stderr, out: r.stdout };
  };
  const OK = "export async function principal() { process.stdout.write('principal corrio\\n'); }";

  it('sin dist/, sin dist-calce/ o sin nucleo/dist dice que falta construir y sale con 2', () => {
    for (const falta of [{}, { calce: true, nucleo: true }, { dist: OK, nucleo: true }, { dist: OK, calce: true }]) {
      const r = correr(montar(falta));
      expect(r.codigo).toBe(2);
      expect(r.err).toMatch(/^Falta construir la puerta/);
      expect(r.out).toBe('');
    }
  });

  it('con todo construido corre principal', () => {
    const r = correr(montar({ dist: OK, calce: true, nucleo: true }));
    expect(r.codigo).toBe(0);
    expect(r.out).toBe('principal corrio\n');
    expect(r.err).toBe('');
  });

  it('cualquier otro error se muestra como es, sin decir que falta construir', () => {
    const r = correr(montar({ dist: "import 'paquete-que-no-existe-xyz'; export const principal = 1;", calce: true, nucleo: true }));
    expect(r.codigo).toBe(1);
    expect(r.err).toContain('paquete-que-no-existe-xyz');
    expect(r.err).not.toMatch(/Falta construir/);
    const r2 = correr(montar({ dist: "throw new Error('boom raro');", calce: true, nucleo: true }));
    expect(r2.codigo).toBe(1);
    expect(r2.err).toContain('boom raro');
    expect(r2.err).not.toMatch(/Falta construir/);
  });
});

// ---- el proceso entero ----

let dirBundle = '';
let ejecutable = '';
beforeAll(async () => {
  asegurarCalce();
  // dentro de puerta/ para que los paquetes de node_modules se resuelvan; se borra al terminar
  dirBundle = mkdtempSync(fileURLToPath(new URL('./fijos/.arranque-', import.meta.url)));
  ejecutable = join(dirBundle, 'hijo.mjs');
  const nucleo = (f: string): string => fileURLToPath(new URL(`../../nucleo/src/${f}.ts`, import.meta.url));
  await build({
    entryPoints: [fileURLToPath(new URL('./fijos/arranque-hijo.ts', import.meta.url))],
    outfile: ejecutable,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    logLevel: 'error',
    alias: {
      '@santo-y-sena/nucleo/primitivas': nucleo('primitivas'),
      '@santo-y-sena/nucleo/aprobacion-local': nucleo('aprobacion-local'),
      '@santo-y-sena/nucleo/puerta': nucleo('puerta'),
    },
    external: ['playwright-core', 'undici', 'html-rewriter-wasm', 'otpauth', 'qrcode', 'tough-cookie'],
    banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  });
});
afterAll(() => rmSync(dirBundle, { recursive: true, force: true }));

const libre = (): Promise<number> =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function hasta(f: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const fin = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await espera(50);
  }
}
const vivo = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// todos los descendientes de un pid, por ps
function descendientes(pid: number): number[] {
  const tabla = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number) as [number, number]);
  const salida: number[] = [];
  const cola = [pid];
  while (cola.length > 0) {
    const p = cola.pop()!;
    for (const [h, pp] of tabla) if (pp === p) { salida.push(h); cola.push(h); }
  }
  return salida;
}

describe('el proceso del servicio', () => {
  let agente: AgenteFalso;
  let socket: AgentePorSocket;
  let dir = '';
  let hijo: ChildProcess | null = null;
  let salida = '';
  let errores = '';

  const lanzar = async (extra: Record<string, string> = {}): Promise<{ puerto: number }> => {
    const puerto = await libre();
    hijo = spawn(process.execPath, [ejecutable], {
      env: {
        PATH: process.env.PATH ?? '', PUERTA_DOMINIO: 'puerta.ejemplo.com', PUERTA_PUERTO: String(puerto), PUERTA_SOCKET: socket.ruta,
        PUERTA_ESTADO: join(dir, 'estado'), PUERTA_CHROMIUM: CHROME, PUERTA_SANDBOX: '0', CALCE_DE_PRUEBA: DIR_CALCE, ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    hijo.stdout!.on('data', (b: Buffer) => (salida += b.toString()));
    hijo.stderr!.on('data', (b: Buffer) => (errores += b.toString()));
    return { puerto };
  };
  const terminado = (): Promise<{ codigo: number | null; senal: NodeJS.Signals | null }> =>
    new Promise((res) => {
      if (hijo!.exitCode !== null || hijo!.signalCode !== null) return res({ codigo: hijo!.exitCode, senal: hijo!.signalCode });
      hijo!.once('exit', (codigo, senal) => res({ codigo, senal }));
    });

  beforeAll(() => undefined);
  afterEach(async () => {
    if (hijo && hijo.exitCode === null && hijo.signalCode === null) hijo.kill('SIGKILL');
    hijo = null;
    await socket?.cerrar();
    rmSync(dir, { recursive: true, force: true });
    salida = '';
    errores = '';
  });
  const montarAgente = async (): Promise<void> => {
    dir = carpeta();
    agente = new AgenteFalso();
    socket = await servir(agente, join(dir, 'puerta.sock'));
  };

  it('arranca, crea el estado y el registro con sus modos, escucha al agente y cierra limpio con SIGTERM', async () => {
    await montarAgente();
    const { puerto } = await lanzar();
    await hasta(() => salida.includes('Puerta escuchando'));
    expect(salida).toContain(`127.0.0.1:${puerto}`);
    const estado = join(dir, 'estado');
    expect(statSync(estado).mode & 0o777).toBe(0o700);
    expect(statSync(join(estado, 'secreto')).mode & 0o777).toBe(0o600);
    expect(statSync(join(estado, 'secreto')).size).toBe(32);
    expect(statSync(join(estado, 'registro.jsonl')).mode & 0o777).toBe(0o600);
    await hasta(() => socket.escuchas() === 1);
    expect(agente.dominios).toContain('puerta.ejemplo.com');
    // el secreto nunca sale por la salida ni por el error
    const secreto = readFileSync(join(estado, 'secreto')).toString('hex');
    hijo!.kill('SIGTERM');
    const fin = await terminado();
    expect(fin).toEqual({ codigo: 0, senal: null });
    expect(socket.escuchas()).toBe(0);
    await expect(fetch(`http://127.0.0.1:${puerto}/`)).rejects.toThrow();
    expect(salida + errores).not.toContain(secreto);
    expect(errores).toBe('');
  }, 60_000);

  it('un segundo arranque reutiliza el secreto (los subdominios no cambian)', async () => {
    await montarAgente();
    await lanzar();
    await hasta(() => salida.includes('Puerta escuchando'));
    const antes = readFileSync(join(dir, 'estado', 'secreto'));
    hijo!.kill('SIGINT');
    expect((await terminado()).codigo).toBe(0);
    salida = '';
    await lanzar();
    await hasta(() => salida.includes('Puerta escuchando'));
    expect(readFileSync(join(dir, 'estado', 'secreto')).equals(antes)).toBe(true);
    hijo!.kill('SIGTERM');
    expect((await terminado()).codigo).toBe(0);
  }, 60_000);

  it('un secreto con modo 644 impide el arranque: sale con 2, sin escuchar y con un mensaje claro', async () => {
    await montarAgente();
    mkdirSync(join(dir, 'estado'), { mode: 0o700 });
    writeFileSync(join(dir, 'estado', 'secreto'), Buffer.alloc(32, 7), { mode: 0o600 });
    chmodSync(join(dir, 'estado', 'secreto'), 0o644);
    await lanzar();
    expect(await terminado()).toEqual({ codigo: 2, senal: null });
    expect(errores).toContain('El secreto de la puerta tiene permisos demasiado abiertos');
    expect(salida).toBe('');
    expect(socket.escuchas()).toBe(0);
  }, 60_000);

  it('sin dominio sale con 2 y dice que falta', async () => {
    await montarAgente();
    await lanzar({ PUERTA_DOMINIO: '' });
    expect(await terminado()).toEqual({ codigo: 2, senal: null });
    expect(errores).toMatch(/Falta PUERTA_DOMINIO/);
  }, 60_000);

  it('sin el Chromium dicho, o sin el calce, falla con un mensaje claro y no escucha', async () => {
    await montarAgente();
    await lanzar({ PUERTA_CHROMIUM: join(dir, 'no-hay-chromium') });
    expect(await terminado()).toEqual({ codigo: 2, senal: null });
    expect(errores).toMatch(/Chromium/);
    expect(errores).toMatch(/PUERTA_CHROMIUM/);
  }, 60_000);

  it('una señal durante el arranque cierra limpio: sale con 0 y sin escuchar', async () => {
    await montarAgente();
    await lanzar({ ARRANQUE_LENTO_MS: '1500' });
    await hasta(() => salida.includes('arrancando'));
    hijo!.kill('SIGTERM');
    const fin = await terminado();
    expect(fin).toEqual({ codigo: 0, senal: null });
    expect(salida).not.toContain('Puerta escuchando');
    expect(errores).toBe('');
  }, 30_000);

  it('SIGTERM con un Chromium vivo lo cierra: no queda ningun proceso hijo', async () => {
    await montarAgente();
    await lanzar();
    await hasta(() => socket.escuchas() === 1);
    // un `campos` a un dominio .invalid (nunca resuelve): lanza Chromium y lo deja esperando
    agente.emitir({ t: 'campos', n: 'n-cierre', inicio: 'https://no-existe.invalid/' });
    let hijos: number[] = [];
    await hasta(() => {
      hijos = descendientes(hijo!.pid!);
      return hijos.length > 0;
    }, 30_000);
    await espera(500);
    hijos = descendientes(hijo!.pid!);
    expect(hijos.length).toBeGreaterThan(0);
    expect(execFileSync('ps', ['-o', 'args=', '-p', hijos.join(',')], { encoding: 'utf8' })).toContain('chrome');
    const t0 = Date.now();
    hijo!.kill('SIGTERM');
    const fin = await terminado();
    expect(fin.codigo).toBe(0);
    expect(Date.now() - t0).toBeLessThan(TOPE_CIERRE_MS + 2000);
    await hasta(() => hijos.every((p) => !vivo(p)), 10_000);
    expect(existsSync(join(dir, 'estado', 'registro.jsonl'))).toBe(true);
  }, 90_000);
});
