// Pruebas contra el MariaDB real del servidor con el usuario de prueba de solo lectura
// (<cuenta>_santolee: SELECT sobre <cuenta>_santoprueba). Se saltan si no esta su archivo.
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { ejecutarMysql, conectarMysql2, type ConectarSql } from '../src/usos/mysql.js';
import type { Entrada, PlantillaMysql } from '../src/boveda.js';
import type { FlujoUso } from '../src/agente.js';

const CNF = join(homedir(), '.config/santo-prueba/my.cnf');
const hay = existsSync(CNF);

function leerCnf(): { usuario: string; clave: string } {
  const t = readFileSync(CNF, 'utf8');
  const v = (k: string) => {
    const m = new RegExp(`^\\s*${k}\\s*=\\s*(.*?)\\s*$`, 'm').exec(t);
    if (!m) throw new Error(`falta ${k} en el archivo de prueba`);
    return m[1]!.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  };
  return { usuario: v('user'), clave: v('password') };
}

// la base de prueba lleva el mismo prefijo de cuenta que el usuario del archivo (<cuenta>_santoprueba)
const BASE = hay ? `${leerCnf().usuario.replace(/_[^_]*$/, '')}_santoprueba` : 'cuenta_santoprueba';

describe.skipIf(!hay)('mysql contra MariaDB real (solo lectura)', () => {
  const { usuario, clave } = hay ? leerCnf() : { usuario: '', clave: '' };
  const P: PlantillaMysql = { usuario, bases: [BASE], permiteDump: false };
  const ent = (p: PlantillaMysql = P, secreto = clave): Entrada => ({ alias: 'prueba', tipo: 'mysql', secreto, plantilla: p });
  const impreso: string[] = [];

  // cuenta las conexiones: ningun SQL debe abrir otra
  let conexiones = 0;
  const contando: ConectarSql = (c) => {
    conexiones++;
    return conectarMysql2(c);
  };

  async function correr(args: string[], entrada = '', o: { senal?: AbortSignal; ent?: Entrada } = {}) {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const f: FlujoUso = {
      entrada: (async function* () {
        if (entrada) yield new TextEncoder().encode(entrada);
      })(),
      salida: (x) => out.push(Buffer.from(x)),
      error: (x) => err.push(Buffer.from(x)),
      senal: o.senal ?? new AbortController().signal,
    };
    const codigo = await ejecutarMysql(o.ent ?? ent(), args, f, { conectar: contando, binario: '/no/existe' });
    const r = { codigo, salida: Buffer.concat(out).toString('utf8'), error: Buffer.concat(err).toString('utf8') };
    impreso.push(r.salida, r.error);
    return r;
  }

  afterAll(() => {
    // la clave nunca sale por la salida ni por los errores
    for (const t of impreso) expect(t).not.toContain(clave);
  });

  it('-e por lotes con cabecera', async () => {
    const r = await correr(['-e', 'select id, texto from saludo', BASE]);
    expect(r).toEqual({ codigo: 0, salida: 'id\ttexto\n1\thola desde santo\n', error: '' });
  });

  it('host localhost tambien va por el socket local', async () => {
    const r = await correr(['-N', '-e', 'select texto from saludo', BASE], '', { ent: ent({ ...P, host: 'localhost' }) });
    expect(r.salida).toBe('hola desde santo\n');
  });

  it('script por la entrada: varias sentencias, -N, NULL y escapes', async () => {
    const r = await correr(['-N', BASE], "select 1;\nselect null, 'a\\tb\\nc';\nset @x = 1;\nselect @x;\n");
    expect(r).toEqual({ codigo: 0, salida: '1\nNULL\ta\\tb\\nc\n1\n', error: '' });
  });

  it('-t tabla y -v con Query OK', async () => {
    const t = await correr(['-t', '-e', 'select id, texto from saludo', BASE]);
    expect(t.salida).toBe('+----+------------------+\n| id | texto            |\n+----+------------------+\n|  1 | hola desde santo |\n+----+------------------+\n');
    const v = await correr(['-v', '-e', 'set @y = 2', BASE]);
    expect(v.salida).toBe('Query OK, 0 rows affected\n');
  });

  it('sin base: current_user es el de la plantilla', async () => {
    const r = await correr(['-N', '-e', 'select current_user()']);
    expect(r.salida).toMatch(new RegExp(`^${usuario}@`));
  });

  it('\\r, connect, \\e y \\! llegan como SQL: error de sintaxis, una sola conexion, nada se ejecuta', async () => {
    const dir = mkdtempSync(fileURLToPath(new URL('./fijos/.mysql-real-', import.meta.url)));
    try {
      const marca = join(dir, 'marca');
      const editor = join(dir, 'editor.sh');
      writeFileSync(editor, `#!/bin/sh\ntouch ${marca}\n`, { mode: 0o700 });
      const antes = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
      process.env.EDITOR = process.env.VISUAL = editor;
      try {
        for (const sql of [
          `select 1;\n\\r ${BASE} 127.0.0.2\nselect 2;\n`,
          `connect ${BASE} 127.0.0.2;\n`,
          'select 1;\n\\e\n',
          `select 1;\n\\! touch ${marca}\n`,
          `system touch ${marca};\n`,
        ]) {
          conexiones = 0;
          const r = await correr(['-N', BASE], sql);
          expect(r.codigo).toBe(1);
          expect(r.error).toMatch(/^ERROR 1064 \(42000\): You have an error in your SQL syntax/);
          expect(conexiones).toBe(1);
        }
      } finally {
        for (const [k, v] of Object.entries(antes)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
      expect(existsSync(marca)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LOAD DATA LOCAL falla', async () => {
    const r = await correr(['-e', "load data local infile '/etc/hostname' into table saludo", BASE]);
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/^ERROR \d+ \([0-9A-Z]{5}\): /);
    const s = await correr(['-N', '-e', 'select count(*) from saludo', BASE]);
    expect(s.salida).toBe('1\n');
  });

  it('INSERT sin permiso: el limite real son los GRANT', async () => {
    const r = await correr(['-e', "insert into saludo values (2, 'no')", BASE]);
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/^ERROR 1142 \(42000\): /);
  });

  it('clave mala: ERROR 1045 y ninguna de las dos claves en el texto', async () => {
    const mala = 'clave-mala-inventada-0000';
    const r = await correr(['-e', 'select 1'], '', { ent: ent(P, mala) });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/^ERROR 1045 \(28000\): Access denied for user/);
    expect(r.error).not.toContain(mala);
  });

  it('abortar corta una consulta larga con 143', async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 200);
    const r = await correr(['-e', 'select sleep(20)', BASE], '', { senal: ac.signal });
    expect(r.codigo).toBe(143);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
