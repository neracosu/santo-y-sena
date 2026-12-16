import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { validarArgsMysql, ejecutarMysql, ErrorUso } from '../src/usos/mysql.js';
import type { Entrada, PlantillaMysql } from '../src/boveda.js';
import type { FlujoUso } from '../src/agente.js';

const FALSO = fileURLToPath(new URL('./fijos/mysql-falso.mjs', import.meta.url));
const CLAVE = 'clave-mysql-inventada-4321';

const P: PlantillaMysql = { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda', 'otra'], permiteDump: false };
const PD: PlantillaMysql = { ...P, permiteDump: true };
const ent = (p: PlantillaMysql = P, secreto = CLAVE): Entrada => ({ alias: 'bd', tipo: 'mysql', secreto, plantilla: p });

function flujo(entrada: Uint8Array[] = [], senal: AbortSignal = new AbortController().signal) {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const f: FlujoUso = {
    entrada: (async function* () { for (const b of entrada) yield b; })(),
    salida: (b) => out.push(Buffer.from(b)),
    error: (b) => err.push(Buffer.from(b)),
    senal,
  };
  return { f, out: () => Buffer.concat(out).toString('utf8'), err: () => Buffer.concat(err).toString('utf8') };
}

describe('validarArgsMysql', () => {
  it('acepta la lista blanca', () => {
    expect(validarArgsMysql(P, ['-N', '-B', '-t', '-v', '--table', '--batch', '--skip-column-names', '-e', 'select 1', 'tienda'], false))
      .toEqual(['-N', '-B', '-t', '-v', '--table', '--batch', '--skip-column-names', '-e', 'select 1', 'tienda']);
  });
  it('acepta --execute=sql y lo normaliza', () => {
    expect(validarArgsMysql(P, ['--execute=select 2'], false)).toEqual(['-e', 'select 2']);
  });
  it('-e sin valor se rechaza', () => {
    expect(() => validarArgsMysql(P, ['-e'], false)).toThrow(ErrorUso);
  });
  it.each(['-hotro', '-h', '-pclave', '-p', '--host=x', '--defaults-file=x', '--no-defaults', '--print-defaults',
    '--defaults-extra-file=/etc/x', '--user=root', '-uroot', '--single-transaction', '--password=x', '--socket=x', '--port=1', '-P'])(
    'rechaza %s', (a) => {
      expect(() => validarArgsMysql(P, [a], false)).toThrow(ErrorUso);
    });
  it('rechaza base fuera de la lista y mas de una base', () => {
    expect(() => validarArgsMysql(P, ['mysql'], false)).toThrow(ErrorUso);
    expect(() => validarArgsMysql(P, ['tienda', 'otra'], false)).toThrow(ErrorUso);
  });
  it('mensajes en espanol', () => {
    try { validarArgsMysql(P, ['--host=x'], false); expect.unreachable(); } catch (e) { expect((e as Error).message).toMatch(/no está permitid|no permitid/i); }
  });
  it('dump sin permiteDump se rechaza', () => {
    expect(() => validarArgsMysql(P, ['tienda'], true)).toThrow(ErrorUso);
  });
  it('dump acepta --single-transaction y una base; exige base', () => {
    expect(validarArgsMysql(PD, ['--single-transaction', 'tienda'], true)).toEqual(['--single-transaction', 'tienda']);
    expect(() => validarArgsMysql(PD, ['--single-transaction'], true)).toThrow(ErrorUso);
    expect(() => validarArgsMysql(PD, ['-e', 'select 1', 'tienda'], true)).toThrow(ErrorUso);
    expect(() => validarArgsMysql(PD, ['-B', 'tienda'], true)).toThrow(ErrorUso);
  });
});

describe('ejecutarMysql', () => {
  it('arma argv, pasa la clave por fd 3 y retransmite stdin', async () => {
    const { f, out } = flujo([Buffer.from('select '), Buffer.from('1;\n')]);
    const code = await ejecutarMysql(ent(), ['-N', 'tienda'], f, { binario: FALSO });
    expect(code).toBe(0);
    const r = JSON.parse(out());
    expect(r.argv).toEqual(['--defaults-file=/dev/fd/3', '-N', 'tienda']);
    expect(JSON.stringify(r.argv)).not.toContain(CLAVE);
    expect(r.fd3).toBe(`[client]\nuser="lector"\npassword="${CLAVE}"\nhost="localhost"\nport=3306\n`);
    expect(r.stdin).toBe('select 1;\n');
  });
  it('usa socket cuando hay socket', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ socket: '/var/lib/mysql/mysql.sock', usuario: 'u', bases: [], permiteDump: false }), [], f, { binario: FALSO });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/var/lib/mysql/mysql.sock"\n`);
  });
  it('sin host ni socket usa el socket por defecto del servidor', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ usuario: 'u', bases: [], permiteDump: false }), [], f, { binario: FALSO });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/run/mysqld/mysqld.sock"\n`);
  });
  it('escapa comillas, barras y saltos de linea en fd 3', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent(P, 'a"b\\c\nd#e'), [], f, { binario: FALSO });
    const r = JSON.parse(out());
    expect(r.fd3).toContain('password="a\\"b\\\\c\\nd#e"\n');
    expect(r.fd3.split('\n').length).toBe(6);
  });
  it('rechaza valores con NUL', async () => {
    const { f } = flujo();
    await expect(ejecutarMysql(ent(P, 'a\0b'), [], f, { binario: FALSO })).rejects.toThrow(ErrorUso);
  });
  it('lanza ErrorUso antes de lanzar el proceso', async () => {
    const { f } = flujo();
    await expect(ejecutarMysql(ent(), ['--host=x'], f, { binario: FALSO })).rejects.toThrow(ErrorUso);
  });
  it('devuelve el codigo de salida del cliente', async () => {
    process.env.FALSO_SALIDA = '3';
    try {
      const { f } = flujo();
      expect(await ejecutarMysql(ent(), [], f, { binario: FALSO })).toBe(3);
    } finally { delete process.env.FALSO_SALIDA; }
  });
  it('al abortar la senal mata el proceso con SIGTERM', async () => {
    const ac = new AbortController();
    const { f } = flujo([], ac.signal);
    f.entrada = (async function* () { await new Promise(() => {}); })();
    const p = ejecutarMysql(ent(), [], f, { binario: FALSO });
    setTimeout(() => ac.abort(), 200);
    expect(await p).toBe(143);
  });
  it('binario inexistente da 127 y mensaje', async () => {
    const { f, err } = flujo();
    expect(await ejecutarMysql(ent(), [], f, { binario: '/no/existe/mysql' })).toBe(127);
    expect(err()).toMatch(/No se pudo ejecutar/);
  });
});
