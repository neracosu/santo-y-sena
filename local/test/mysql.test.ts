import { readdirSync } from 'node:fs';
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
    expect(r.argv).toEqual(['--defaults-file=/dev/fd/3', '--sandbox', '-N', 'tienda']);
    expect(JSON.stringify(r.argv)).not.toContain(CLAVE);
    expect(r.fd3).toBe(`[client]\nuser="lector"\npassword="${CLAVE}"\nhost="localhost"\nport=3306\n[mysql]\nlocal-infile=0\n`);
    expect(r.stdin).toBe('select 1;\n');
  });
  it('usa socket cuando hay socket', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ socket: '/var/lib/mysql/mysql.sock', usuario: 'u', bases: [], permiteDump: false }), [], f, { binario: FALSO });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/var/lib/mysql/mysql.sock"\n[mysql]\nlocal-infile=0\n`);
  });
  it('sin host ni socket usa el socket por defecto del servidor', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ usuario: 'u', bases: [], permiteDump: false }), [], f, { binario: FALSO });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/run/mysqld/mysqld.sock"\n[mysql]\nlocal-infile=0\n`);
  });
  it('escapa comillas, barras y saltos de linea en fd 3', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent(P, 'a"b\\c\nd#e'), [], f, { binario: FALSO });
    const r = JSON.parse(out());
    expect(r.fd3).toContain('password="a\\"b\\\\c\\nd#e"\n');
    expect(r.fd3.split('\n').length).toBe(8);
  });
  it('puerto invalido se rechaza', async () => {
    for (const puerto of [0, 70000, 1.5, -1]) {
      await expect(ejecutarMysql(ent({ ...P, puerto }), [], flujo().f, { binario: FALSO })).rejects.toThrow(ErrorUso);
    }
  });
  it('entorno minimo: sin MYSQL_PWD aunque el padre lo tenga', async () => {
    process.env.MYSQL_PWD = 'del-padre';
    try {
      const { f, out } = flujo();
      await ejecutarMysql(ent(), [], f, { binario: FALSO });
      const env = JSON.parse(out()).env;
      expect(env.MYSQL_PWD).toBeUndefined();
      expect(env.PATH).toBe('/usr/bin:/bin');
    } finally { delete process.env.MYSQL_PWD; }
  });
  it('dump: sin --sandbox y con --single-transaction', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent(PD), ['--single-transaction', 'tienda'], f, { binario: FALSO, dump: true });
    const r = JSON.parse(out());
    expect(r.argv).toEqual(['--defaults-file=/dev/fd/3', '--single-transaction', 'tienda']);
    expect(r.fd3).toContain('[mysql]\nlocal-infile=0\n');
  });
  it('mysql: --sandbox va segundo', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent(), ['-e', 'select 1'], f, { binario: FALSO });
    expect(JSON.parse(out()).argv.slice(0, 2)).toEqual(['--defaults-file=/dev/fd/3', '--sandbox']);
  });
  it('no deja archivos .santo-* en /dev/shm', async () => {
    const { f } = flujo();
    await ejecutarMysql(ent(), [], f, { binario: FALSO });
    expect(readdirSync('/dev/shm').filter((n) => n.startsWith('.santo-'))).toEqual([]);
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
    const { f } = flujo();
    expect(await ejecutarMysql(ent(), ['-e', 'salir:3'], f, { binario: FALSO })).toBe(3);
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
