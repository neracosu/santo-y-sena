import { readdirSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { validarArgsMysql, ejecutarMysql, enlazarConsulta, ErrorUso, textoErrorMysql, configConexion, entornoMinimo } from '../src/usos/mysql.js';
import { FormatoMysql, escaparLote, type EventoSql, type OpcionesFormato } from '../src/usos/formato-mysql.js';
import { conexionFalsa } from './fijos/conexion-falsa.js';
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


describe('mysqldump (binario con la clave por fd 3)', () => {
  it('arma argv sin --sandbox, pasa la clave por fd 3 y nunca por argv', async () => {
    const { f, out } = flujo();
    const code = await ejecutarMysql(ent(PD), ['--single-transaction', 'tienda'], f, { binario: FALSO, dump: true });
    expect(code).toBe(0);
    const r = JSON.parse(out());
    expect(r.argv).toEqual(['--defaults-file=/dev/fd/3', '--single-transaction', 'tienda']);
    expect(JSON.stringify(r.argv)).not.toContain(CLAVE);
    expect(r.fd3).toBe(`[client]\nuser="lector"\npassword="${CLAVE}"\nhost="localhost"\nport=3306\n[mysql]\nlocal-infile=0\n`);
  });
  it('hacia un servidor que no es de esta maquina exige TLS verificado (MariaDB y MySQL); en local no', async () => {
    const { f, out } = flujo();
    expect(await ejecutarMysql(ent({ ...PD, host: 'db.ejemplo.test' }), ['tienda'], f, { binario: FALSO, dump: true })).toBe(0);
    const fd3 = JSON.parse(out()).fd3 as string;
    expect(fd3).toContain('host="db.ejemplo.test"\n');
    expect(fd3).toContain('loose-ssl-verify-server-cert\n');
    expect(fd3).toContain('loose-ssl-mode=VERIFY_IDENTITY\n');
    // las dos van en [client], antes de [mysql]
    expect(fd3.indexOf('loose-ssl-mode')).toBeLessThan(fd3.indexOf('[mysql]'));
    const l = flujo();
    expect(await ejecutarMysql(ent({ ...PD, host: '127.0.0.1' }), ['tienda'], l.f, { binario: FALSO, dump: true })).toBe(0);
    expect(JSON.parse(l.out()).fd3).not.toContain('ssl');
  });
  it('usa socket cuando hay socket', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ socket: '/var/lib/mysql/mysql.sock', usuario: 'u', bases: ['t'], permiteDump: true }), ['t'], f, { binario: FALSO, dump: true });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/var/lib/mysql/mysql.sock"\n[mysql]\nlocal-infile=0\n`);
  });
  it('sin host ni socket usa el socket por defecto del servidor', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent({ usuario: 'u', bases: ['t'], permiteDump: true }), ['t'], f, { binario: FALSO, dump: true });
    expect(JSON.parse(out()).fd3).toBe(`[client]\nuser="u"\npassword="${CLAVE}"\nsocket="/run/mysqld/mysqld.sock"\n[mysql]\nlocal-infile=0\n`);
  });
  it('escapa comillas, barras y saltos de linea en fd 3', async () => {
    const { f, out } = flujo();
    await ejecutarMysql(ent(PD, 'a"b\\c\nd#e'), ['tienda'], f, { binario: FALSO, dump: true });
    const r = JSON.parse(out());
    expect(r.fd3).toContain('password="a\\"b\\\\c\\nd#e"\n');
    expect(r.fd3.split('\n').length).toBe(8);
  });
  it('puerto invalido se rechaza', async () => {
    for (const puerto of [0, 70000, 1.5, -1]) {
      await expect(ejecutarMysql(ent({ ...PD, puerto }), ['tienda'], flujo().f, { binario: FALSO, dump: true })).rejects.toThrow(ErrorUso);
    }
  });
  it('entorno minimo: sin MYSQL_PWD aunque el padre lo tenga; EDITOR y VISUAL a /bin/false', async () => {
    process.env.MYSQL_PWD = 'del-padre';
    process.env.EDITOR = '/usr/bin/vi';
    try {
      const { f, out } = flujo();
      await ejecutarMysql(ent(PD), ['tienda'], f, { binario: FALSO, dump: true });
      const env = JSON.parse(out()).env;
      expect(env.MYSQL_PWD).toBeUndefined();
      expect(env.PATH).toBe('/usr/bin:/bin');
      expect(env.EDITOR).toBe('/bin/false');
      expect(env.VISUAL).toBe('/bin/false');
    } finally {
      delete process.env.MYSQL_PWD;
      delete process.env.EDITOR;
    }
    expect(entornoMinimo()).toMatchObject({ EDITOR: '/bin/false', VISUAL: '/bin/false' });
  });
  it('no deja archivos .santo-* en /dev/shm', async () => {
    const { f } = flujo();
    await ejecutarMysql(ent(PD), ['tienda'], f, { binario: FALSO, dump: true });
    expect(readdirSync('/dev/shm').filter((n) => n.startsWith('.santo-'))).toEqual([]);
  });
  it('rechaza valores con NUL', async () => {
    await expect(ejecutarMysql(ent(PD, 'a\0b'), ['tienda'], flujo().f, { binario: FALSO, dump: true })).rejects.toThrow(ErrorUso);
  });
  it('devuelve el codigo de salida del cliente', async () => {
    // el falso sale con el numero de «salir_N»; aqui va como nombre de base permitida
    const p: PlantillaMysql = { ...PD, bases: ['salir_3'] };
    expect(await ejecutarMysql(ent(p), ['salir_3'], flujo().f, { binario: FALSO, dump: true })).toBe(3);
  });
  it('al abortar la senal mata el proceso con SIGTERM', async () => {
    const ac = new AbortController();
    const { f } = flujo([], ac.signal);
    f.entrada = (async function* () { await new Promise(() => {}); })();
    const p = ejecutarMysql(ent(PD), ['tienda'], f, { binario: FALSO, dump: true });
    setTimeout(() => ac.abort(), 200);
    expect(await p).toBe(143);
  });
  it('binario inexistente da 127 y mensaje', async () => {
    const { f, err } = flujo();
    expect(await ejecutarMysql(ent(PD), ['tienda'], f, { binario: '/no/existe/mysqldump', dump: true })).toBe(127);
    expect(err()).toMatch(/No se pudo ejecutar el cliente mysqldump/);
  });
});

const cod = new TextEncoder();
const b = (s: string) => cod.encode(s);

describe('mysql con mysql2 (conexion falsa)', () => {
  it('nunca lanza un binario: la conexion sale solo de la plantilla y la base elegida', async () => {
    const { conectar, registro } = conexionFalsa();
    const { f } = flujo();
    expect(await ejecutarMysql(ent({ host: 'db.ejemplo.test', puerto: 3307, usuario: 'lector', bases: ['tienda'], permiteDump: false }), ['-e', 'select 1', 'tienda'], f, { conectar, binario: '/no/existe' })).toBe(0);
    expect(registro.configs).toEqual([{ usuario: 'lector', clave: CLAVE, base: 'tienda', host: 'db.ejemplo.test', puerto: 3307, ssl: { rejectUnauthorized: true } }]);
    expect(registro.cerrada).toBe(true);
  });
  it('sin base en los argumentos usa la primera base de la plantilla (la base por defecto)', async () => {
    const { conectar, registro } = conexionFalsa();
    expect(await ejecutarMysql(ent(), ['-e', 'select 1'], flujo().f, { conectar })).toBe(0);
    expect(await ejecutarMysql(ent(), ['-e', 'select 1', 'otra'], flujo().f, { conectar })).toBe(0);
    expect(registro.configs.map((c) => c.base)).toEqual(['tienda', 'otra']);
  });
  it('host localhost o sin host va por el socket (como el cliente mysql); socket de la plantilla si hay', () => {
    const e = (p: PlantillaMysql) => ent(p) as Entrada & { tipo: 'mysql' };
    expect(configConexion(e(P), 'tienda')).toEqual({ usuario: 'lector', clave: CLAVE, base: 'tienda', socket: '/run/mysqld/mysqld.sock' });
    expect(configConexion(e({ usuario: 'u', bases: [], permiteDump: false }), undefined)).toEqual({ usuario: 'u', clave: CLAVE, socket: '/run/mysqld/mysqld.sock' });
    expect(configConexion(e({ socket: '/var/lib/mysql/mysql.sock', usuario: 'u', bases: [], permiteDump: false }), undefined).socket).toBe('/var/lib/mysql/mysql.sock');
  });
  it('host, puerto y socket de los argumentos o del SQL no se aceptan', async () => {
    const { conectar, registro } = conexionFalsa();
    for (const a of [['--host=otro'], ['-h', 'otro'], ['--port=1'], ['--socket=/tmp/x'], ['-S', '/tmp/x'], ['--protocol=tcp']]) {
      await expect(ejecutarMysql(ent(), a, flujo().f, { conectar })).rejects.toThrow(ErrorUso);
    }
    expect(registro.configs).toEqual([]);
  });
  it('el SQL sale de -e (el ultimo) o de toda la entrada', async () => {
    const { conectar, registro } = conexionFalsa();
    await ejecutarMysql(ent(), ['-e', 'select 1', '--execute=select 2'], flujo([b('ignorada')]).f, { conectar });
    await ejecutarMysql(ent(), ['tienda'], flujo([b('select '), b('1;\nselect 2;\n')]).f, { conectar });
    expect(registro.sqls).toEqual(['select 2', 'select 1;\nselect 2;\n']);
  });
  it('comandos del cliente (\\r, connect, \\e, \\!) llegan al servidor como SQL, sin reconectar ni abrir nada', async () => {
    const { conectar, registro } = conexionFalsa();
    const sql = 'select 1;\n\\r micuenta_x 127.0.0.2\nconnect x 10.0.0.1\n\\e\n\\! id\n';
    const { f } = flujo([b(sql)]);
    await ejecutarMysql(ent(), [], f, { conectar });
    expect(registro.configs).toHaveLength(1);
    expect(registro.sqls).toEqual([sql]);
  });
  it('conexion fallida: ERROR al estilo del cliente, codigo 1, sin la clave', async () => {
    const err = Object.assign(new Error(`Access denied for user 'lector'@'localhost' (using password: YES) ${CLAVE}`), { errno: 1045, sqlState: '28000' });
    const { conectar } = conexionFalsa({ errorConectar: err });
    const { f, out, err: e } = flujo();
    expect(await ejecutarMysql(ent(), ['-e', 'select 1'], f, { conectar })).toBe(1);
    expect(out()).toBe('');
    expect(e()).toBe("ERROR 1045 (28000): Access denied for user 'lector'@'localhost' (using password: YES) ****\n");
  });
  it('error de red sin errno del servidor: 2002 al conectar, 2013 despues', () => {
    expect(textoErrorMysql(Object.assign(new Error('connect ECONNREFUSED /x'), { code: 'ECONNREFUSED', errno: -111 }), CLAVE, true))
      .toBe('ERROR 2002 (HY000): No se pudo conectar con el servidor MySQL (ECONNREFUSED).\n');
    expect(textoErrorMysql({ code: 'PROTOCOL_CONNECTION_LOST' }, CLAVE, false))
      .toBe('ERROR 2013 (HY000): Se perdió la conexión con el servidor MySQL (PROTOCOL_CONNECTION_LOST).\n');
    expect(textoErrorMysql({ message: `x ${CLAVE}`, code: `mal ${CLAVE}` }, CLAVE, true)).not.toContain(CLAVE);
  });
  it('error de SQL: imprime lo anterior, luego ERROR y codigo 1', async () => {
    const err = Object.assign(new Error("You have an error in your SQL syntax; near 'x'"), { errno: 1064, sqlState: '42000' });
    const { conectar, registro } = conexionFalsa({
      eventos: [{ t: 'campos', columnas: [{ nombre: 'a', numerica: true }] }, { t: 'fila', valores: [b('1')] }],
      errorConsulta: err,
    });
    const { f, out, err: e } = flujo();
    expect(await ejecutarMysql(ent(), ['-e', 'select 1; x'], f, { conectar })).toBe(1);
    expect(out()).toBe('a\n1\n');
    expect(e()).toBe("ERROR 1064 (42000): You have an error in your SQL syntax; near 'x'\n");
    expect(registro.destruida).toBe(true);
  });
  it('SQL vacio: conecta y sale con 0 sin consultar', async () => {
    const { conectar, registro } = conexionFalsa();
    expect(await ejecutarMysql(ent(), [], flujo([b(' \n')]).f, { conectar })).toBe(0);
    expect(registro.sqls).toEqual([]);
  });
  it('al abortar mientras consulta destruye la conexion y devuelve 143', async () => {
    const { conectar, registro } = conexionFalsa({ colgar: true });
    const ac = new AbortController();
    const p = ejecutarMysql(ent(), ['-e', 'select sleep(100)'], flujo([], ac.signal).f, { conectar });
    setTimeout(() => ac.abort(), 50);
    expect(await p).toBe(143);
    expect(registro.destruida).toBe(true);
  });
  it('al abortar mientras consulta emite KILL QUERY por otra conexion antes de destruir', async () => {
    const { conectar, registro } = conexionFalsa({ colgar: true });
    const ac = new AbortController();
    const p = ejecutarMysql(ent(), ['-e', 'select sleep(100)'], flujo([], ac.signal).f, { conectar });
    setTimeout(() => ac.abort(), 50);
    expect(await p).toBe(143);
    expect(registro.matadas).toBe(1);
  });
  it('al abortar mientras espera la entrada devuelve 143 sin conectar', async () => {
    const { conectar, registro } = conexionFalsa();
    const ac = new AbortController();
    const { f } = flujo([], ac.signal);
    f.entrada = (async function* () { await new Promise(() => {}); })();
    const p = ejecutarMysql(ent(), [], f, { conectar });
    setTimeout(() => ac.abort(), 50);
    expect(await p).toBe(143);
    expect(registro.configs).toEqual([]);
  });
  it('senal ya abortada: 143 de una', async () => {
    const { conectar } = conexionFalsa();
    const ac = new AbortController();
    ac.abort();
    expect(await ejecutarMysql(ent(), ['-e', 'select 1'], flujo([], ac.signal).f, { conectar })).toBe(143);
  });
  it('puerto invalido se rechaza', async () => {
    const { conectar } = conexionFalsa();
    await expect(ejecutarMysql(ent({ ...P, host: 'db', puerto: 0 }), [], flujo().f, { conectar })).rejects.toThrow(ErrorUso);
  });
});

describe('formato de salida', () => {
  const correr = (o: Partial<OpcionesFormato>, evs: EventoSql[]) => {
    const partes: Buffer[] = [];
    const fmt = new FormatoMysql({ tabla: false, sinCabecera: false, detallado: false, ...o }, (x) => partes.push(Buffer.from(x)));
    for (const e of evs) fmt.evento(e);
    fmt.terminar();
    return Buffer.concat(partes).toString('utf8');
  };
  const cols = (...n: [string, boolean][]): EventoSql => ({ t: 'campos', columnas: n.map(([nombre, numerica]) => ({ nombre, numerica })) });
  const fila = (...v: (string | null)[]): EventoSql => ({ t: 'fila', valores: v.map((x) => (x === null ? null : b(x))) });

  it('por lotes: cabecera, tabuladores y NULL', () => {
    expect(correr({}, [cols(['id', true], ['texto', false]), fila('1', 'hola'), fila('2', null)])).toBe('id\ttexto\n1\thola\n2\tNULL\n');
  });
  it('-N sin cabecera', () => {
    expect(correr({ sinCabecera: true }, [cols(['id', true]), fila('1')])).toBe('1\n');
  });
  it('escapa tab, salto, barra y NUL como mysql -B', () => {
    expect(correr({}, [cols(['v', false]), fila('a\tb\nc\\d\0e')])).toBe('v\na\\tb\\nc\\\\d\\0e\n');
    expect(Buffer.from(escaparLote(b('sin nada'))).toString()).toBe('sin nada');
  });
  it('varios conjuntos en orden; los vacios no imprimen nada', () => {
    expect(correr({}, [cols(['a', true]), fila('1'), cols(['b', false]), cols(['c', false]), fila('x')])).toBe('a\n1\nc\nx\n');
  });
  it('sentencias sin resultados: nada, o Query OK con -v', () => {
    const evs: EventoSql[] = [{ t: 'ok', afectadas: 0 }, { t: 'ok', afectadas: 1 }, { t: 'ok', afectadas: 3 }];
    expect(correr({}, evs)).toBe('');
    expect(correr({ detallado: true }, evs)).toBe('Query OK, 0 rows affected\nQuery OK, 1 row affected\nQuery OK, 3 rows affected\n');
  });
  it('-t tabla ASCII; numeros a la derecha', () => {
    expect(correr({ tabla: true }, [cols(['id', true], ['texto', false]), fila('1', 'hola desde santo'), fila('10', null)])).toBe(
      '+----+------------------+\n' +
        '| id | texto            |\n' +
        '+----+------------------+\n' +
        '|  1 | hola desde santo |\n' +
        '| 10 | NULL             |\n' +
        '+----+------------------+\n',
    );
  });
  it('-t -N tabla sin cabecera; caracteres de varios bytes cuentan como uno', () => {
    expect(correr({ tabla: true, sinCabecera: true }, [cols(['nombre_largo', false]), fila('ñandú')])).toBe('+-------+\n| ñandú |\n+-------+\n');
  });
  it('-t con varios conjuntos imprime una tabla por conjunto', () => {
    const t = correr({ tabla: true }, [cols(['a', true]), fila('1'), { t: 'ok', afectadas: 1 }, cols(['b', true]), fila('2')]);
    expect(t).toBe('+---+\n| a |\n+---+\n| 1 |\n+---+\n+---+\n| b |\n+---+\n| 2 |\n+---+\n');
  });
});

describe('<base> estricta', () => {
  const pb = (b: string): PlantillaMysql => ({ ...P, bases: [b] });
  it.each(['usuario@host', 'a b', 'x;y', 'a/b', 'x'.repeat(65), 'tiénda'])('rechaza %j como argumento', (b) => {
    expect(() => validarArgsMysql(pb(b), [b], false)).toThrow(ErrorUso);
  });
  it.each(['tienda', 'micuenta_db-1$', 'A'.repeat(64)])('acepta %j', (b) => {
    expect(validarArgsMysql(pb(b), [b], false)).toEqual([b]);
  });
});

describe('contrapresion en SELECT enormes', () => {
  function falso() {
    const q = new EventEmitter();
    const eventos: string[] = [];
    const pausa = { pause: () => eventos.push('pausa'), resume: () => eventos.push('sigue') };
    return { q, eventos, pausa };
  }
  it('pausa la lectura mientras el destino no drena y la reanuda al drenar', async () => {
    const { q, eventos, pausa } = falso();
    let soltar!: () => void;
    const lento = new Promise<void>((r) => (soltar = r));
    let n = 0;
    enlazarConsulta(q, pausa, () => {}, () => (++n === 1 ? lento : undefined), () => {});
    q.emit('result', [Buffer.from('a')]);
    expect(eventos).toEqual(['pausa']);
    soltar();
    await lento;
    await Promise.resolve();
    expect(eventos).toEqual(['pausa', 'sigue']);
    q.emit('result', [Buffer.from('b')]);
    expect(eventos).toEqual(['pausa', 'sigue']);
  });
  it('sin contrapresion no pausa', () => {
    const { q, eventos, pausa } = falso();
    enlazarConsulta(q, pausa, () => {}, undefined, () => {});
    q.emit('result', [Buffer.from('a')]);
    expect(eventos).toEqual([]);
  });
});

describe('TLS a MySQL remoto', () => {
  const cfg = (host: string | undefined, socket?: string) =>
    configConexion(ent({ ...P, host, ...(socket !== undefined ? { socket } : {}) }) as Entrada & { tipo: 'mysql' }, 'tienda');
  it.each(['db.ejemplo.com', '10.0.0.5', '192.168.1.9'])('host remoto %s exige TLS verificado', (h) => {
    expect(cfg(h).ssl).toEqual({ rejectUnauthorized: true });
  });
  it.each(['localhost', '127.0.0.1', '::1'])('host local %s no pide TLS', (h) => {
    expect(cfg(h).ssl).toBeUndefined();
  });
  it('socket no pide TLS', () => {
    expect(cfg(undefined, '/run/mysqld/mysqld.sock').ssl).toBeUndefined();
  });
});
