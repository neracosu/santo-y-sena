import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as crearHttp, type Server as ServidorHttp } from 'node:http';
import { PassThrough, Readable, Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { Agente, type Ejecutores, type FlujoUso } from '../src/agente.js';
import { abrirConFrase, opcionesArgon, type Entrada, type Contenido } from '../src/boveda.js';
import { pedir, pedirPuerta as pedirPuertaCli } from '../src/protocolo.js';
import { ejecutarHttp } from '../src/usos/http.js';
import { ejecutarMysql } from '../src/usos/mysql.js';
import { conexionFalsa } from './fijos/conexion-falsa.js';
import { ejecutarSsh, ejecutarSshEnvoltura } from '../src/usos/ssh.js';
import { principal, crearEjecutores, ErrorSinTerminal, ErrorCancelado, type Io } from '../src/cli.js';
import { duracionAMinutos } from '../src/cli/comun.js';
import { ajustarGrupoSocket } from '../src/cli/agente.js';
import { huellaSha256 } from '../src/cli/llave.js';
import { EditorLinea } from '../src/cli/terminal.js';
import { retransmiteStdin } from '../src/cli/uso.js';
import { escuchar } from './fijos/escucha.js';

const abrirBoveda = async (ruta: string, frase: string): Promise<Contenido> => (await abrirConFrase(ruta, frase)).contenido;

const { utils } = ssh2;
const FALSO_MYSQL = fileURLToPath(new URL('./fijos/mysql-falso.mjs', import.meta.url));
const FRASE = 'frase de prueba larga';
const CLAVE_HTTP = 'tok-secreto-cli-inventado-555';
const CLAVE_SQL = 'clave-sql-cli-inventada-777';
const FRASE_LLAVE = 'frase-de-llave-inventada';
const SIN_TERMINAL = 'Este comando necesita tu terminal; córrelo en una sesión SSH tuya, no dentro de la IA.';
const AVISO =
  'Nivel Blindado: tus claves viven en el usuario «santo» y nunca llegan a este usuario. Mientras un permiso esté vigente, cualquier programa que corra como este usuario (la IA o un sitio) puede usarlo.';

// ---- servidor http falso ----
let web: ServidorHttp;
let puertoWeb = 0;
let vistos: { metodo: string; url: string; auth: string | undefined; cuerpo: string }[] = [];

beforeAll(async () => {
  web = crearHttp((req, res) => {
    const trozos: Buffer[] = [];
    req.on('data', (b: Buffer) => trozos.push(b));
    req.on('end', () => {
      const cuerpo = Buffer.concat(trozos).toString('utf8');
      vistos.push({ metodo: req.method!, url: req.url!, auth: req.headers.authorization, cuerpo });
      res.writeHead(200, { 'content-type': 'text/plain' });
      if (req.url === '/api/eco') res.end(cuerpo);
      else if (req.url === '/api/auth') res.end(`auth=${req.headers.authorization}`);
      else if (req.url === '/api/binario') res.end(Buffer.from([0, 255, 10, 13, 128, 1]));
      else res.end('cuerpo-ok');
    });
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  puertoWeb = (web.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((r) => web.close(() => r()));
});

// ---- agente real en socket temporal ----
let dir: string;
let agente: Agente | undefined;
const todoLoImpreso: string[] = [];

// ssh falso: imprime el comando remoto (ultimo argumento). Va junto a los fijos: /tmp puede ser noexec.
const dirSshFalso = mkdtempSync(fileURLToPath(new URL('./fijos/.envoltura-', import.meta.url)));
const FALSO_SSH = join(dirSshFalso, 'ssh-eco.sh');
writeFileSync(FALSO_SSH, '#!/bin/sh\nfor a; do ultimo=$a; done\nprintf \'remoto:%s\\n\' "$ultimo"\n', { mode: 0o700 });
afterAll(() => rmSync(dirSshFalso, { recursive: true, force: true }));

// la CLI solo acepta bases https; el servidor falso no tiene TLS: el ejecutor de prueba pide por http
const aHttp = (e: Entrada): Entrada =>
  e.tipo === 'http' ? { ...e, plantilla: { ...e.plantilla, base: e.plantilla.base.replace(/^https:/, 'http:') } } : e;

// ejecutores reales, salvo http por http (servidor falso sin TLS), mysql con la conexion falsa (eco),
// mysqldump con el cliente falso y ssh con el eco
function ejecutoresPrueba(): Ejecutores {
  return {
    ...crearEjecutores(),
    http: (e: Entrada, a: string[], f: FlujoUso) => ejecutarHttp(aHttp(e), a, f, { permitirHttp: true }),
    ssh: (e: Entrada, a: string[], f: FlujoUso) => ejecutarSsh(e, a, f, { binario: FALSO_SSH }),
    'ssh-envoltura': (e: Entrada, a: string[], f: FlujoUso) => ejecutarSshEnvoltura(e, a, f, { binario: FALSO_SSH }),
    mysql: (e: Entrada, a: string[], f: FlujoUso) => ejecutarMysql(e, a, f, { conectar: conexionFalsa().conectar }),
    mysqldump: (e: Entrada, a: string[], f: FlujoUso) => ejecutarMysql(e, a, f, { binario: FALSO_MYSQL, dump: true }),
  };
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-cli-'));
  process.env.SANTO_ESTADO = dir;
  process.env.SANTO_SOCKET = join(dir, 'a.sock');
  vistos = [];
  agente = new Agente({
    rutas: { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'), dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' },
    ejecutores: ejecutoresPrueba(),
  });
  await agente.escuchar();
});

afterEach(async () => {
  if (agente) await agente.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
  // nada de lo que imprimio la CLI lleva un secreto ni la frase
  for (const t of todoLoImpreso) {
    for (const s of [CLAVE_HTTP, CLAVE_SQL, FRASE, FRASE_LLAVE]) expect(t).not.toContain(s);
    expect(t).not.toContain('PRIVATE KEY');
  }
  todoLoImpreso.length = 0;
});

// ---- io de prueba ----
class Recolector extends Writable {
  trozos: Buffer[] = [];
  override _write(c: Buffer, _e: BufferEncoding, cb: () => void) {
    this.trozos.push(Buffer.from(c));
    cb();
  }
  texto(): string {
    return Buffer.concat(this.trozos).toString('utf8');
  }
}

type OpcIo = {
  entrada?: Readable | string;
  ocultos?: string[];
  preguntas?: string[];
  tty?: boolean;
  escanear?: Io['escanear'];
  interrumpir?: AbortSignal;
  archivoGrupos?: string;
};

function crearIo(o: OpcIo = {}) {
  const ocultos = [...(o.ocultos ?? [])];
  const preguntas = [...(o.preguntas ?? [])];
  const hechas: string[] = [];
  let entrada: Readable;
  if (o.entrada instanceof Readable) entrada = o.entrada;
  else entrada = Readable.from(o.entrada !== undefined ? [Buffer.from(o.entrada)] : []);
  if (o.tty) (entrada as unknown as { isTTY: boolean }).isTTY = true;
  const salida = new Recolector();
  const error = new Recolector();
  const io: Io = {
    entrada,
    salida,
    error,
    leerOculto: async (p) => {
      hechas.push(`oculto:${p}`);
      const r = ocultos.shift();
      if (r === undefined) throw new Error(`sin respuesta oculta para: ${p}`);
      return r;
    },
    preguntar: async (p) => {
      hechas.push(`pregunta:${p}`);
      const r = preguntas.shift();
      if (r === undefined) throw new Error(`sin respuesta para: ${p}`);
      return r;
    },
    escanear: o.escanear ?? (async () => {
      throw new Error('no se esperaba ssh-keyscan');
    }),
    ...(o.interrumpir ? { interrumpir: o.interrumpir } : {}),
    ...(o.archivoGrupos ? { archivoGrupos: o.archivoGrupos } : {}),
  };
  return { io, salida, error, hechas, ocultos, preguntas };
}

async function correr(argv: string[], o: OpcIo = {}) {
  const x = crearIo(o);
  const codigo = await principal(argv, x.io);
  todoLoImpreso.push(x.salida.texto(), x.error.texto());
  return { codigo, salida: x.salida.texto(), error: x.error.texto(), hechas: x.hechas, ocultos: x.ocultos, preguntas: x.preguntas };
}

async function preparar(): Promise<void> {
  expect((await correr(['iniciar'], { ocultos: [FRASE, FRASE] })).codigo).toBe(0);
  expect((await correr(['desbloquear'], { ocultos: [FRASE] })).codigo).toBe(0);
}

async function agregarHttp(alias = 'api'): Promise<void> {
  const r = await correr(['agregar', 'http', alias], {
    preguntas: [`https://127.0.0.1:${puertoWeb}/api`, 'bearer'],
    ocultos: [CLAVE_HTTP, FRASE],
  });
  expect(r.error).toBe('');
  expect(r.codigo).toBe(0);
  // sin telefono emparejado: el uso necesita santo permitir
  expect(r.salida).toContain(`Credencial «${alias}» agregada. Para usarla: santo permitir ${alias} 2h`);
}

async function agregarMysql(alias = 'bd'): Promise<void> {
  const r = await correr(['agregar', 'mysql', alias], {
    preguntas: ['localhost', '3306', 'lector', 'tienda', 's'],
    ocultos: [CLAVE_SQL, FRASE],
  });
  expect(r.error).toBe('');
  expect(r.codigo).toBe(0);
}

async function permitir(alias: string): Promise<void> {
  const r = await correr(['permitir', alias, '2h'], { ocultos: [FRASE] });
  expect(r.error).toBe('');
  expect(r.codigo).toBe(0);
}

// ---- pruebas ----

describe('flujo completo', () => {
  it('iniciar → agregar http → permitir 2h → http GET imprime HTTP 200', async () => {
    await preparar();
    await agregarHttp();
    const p = await correr(['permitir', 'api', '2h'], { ocultos: [FRASE] });
    expect(p.codigo).toBe(0);
    expect(p.salida).toMatch(/api/);
    const r = await correr(['http', 'api', 'GET', '/api/x']);
    expect(r.error).toBe('');
    expect(r.salida).toBe('HTTP 200\ncuerpo-ok');
    expect(r.codigo).toBe(0);
    expect(vistos[0]!.auth).toBe(`Bearer ${CLAVE_HTTP}`);
  });

  it('iniciar pide la frase dos veces y rechaza si no coinciden', async () => {
    const r = await correr(['iniciar'], { ocultos: [FRASE, FRASE + 'x'] });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/no coinciden/);
    expect(existsSync(join(dir, 'boveda.syb'))).toBe(false);
  });

  it('un uso sin permiso termina con el mensaje del agente y codigo 1', async () => {
    await preparar();
    await agregarHttp();
    const r = await correr(['http', 'api', 'GET', '/api/x']);
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('santo permitir api 2h');
  });

  it('lista, revocar, quitar y bloquear', async () => {
    await preparar();
    await agregarHttp();
    await permitir('api');
    const l = await correr(['lista']);
    expect(l.codigo).toBe(0);
    expect(l.salida).toContain('api');
    expect(l.salida).toContain(`https://127.0.0.1:${puertoWeb}/api`);
    expect((await correr(['revocar', 'api'])).codigo).toBe(0);
    expect((await correr(['http', 'api', 'GET', '/api/x'])).codigo).toBe(1);
    expect((await correr(['quitar', 'api'], { ocultos: [FRASE] })).codigo).toBe(0);
    expect((await correr(['lista'])).salida).not.toContain('api ');
    expect((await correr(['bloquear'])).codigo).toBe(0);
    const b = await correr(['lista']);
    expect(b.codigo).toBe(1);
    expect(b.error).toContain('santo desbloquear');
  });

  it('registro muestra los usos sin valores', async () => {
    await preparar();
    await agregarHttp();
    await permitir('api');
    await correr(['http', 'api', 'GET', '/api/x']);
    const r = await correr(['registro', '5']);
    expect(r.codigo).toBe(0);
    expect(r.salida).toContain('api');
    expect(r.salida).toContain('http');
  });
});

describe('estado', () => {
  it('imprime el aviso del nivel exacto', async () => {
    await preparar();
    const r = await correr(['estado']);
    expect(r.codigo).toBe(0);
    expect(r.salida).toContain(AVISO);
    expect(r.salida).toMatch(/desbloqueada/i);
  });

  it('dice cuando se creo la boveda', async () => {
    await preparar();
    const r = await correr(['estado']);
    expect(r.salida).toMatch(/^Bóveda creada el .+\.$/m);
  });

  it('sin agente avisa y termina con 1', async () => {
    await agente!.cerrar();
    agente = undefined;
    const r = await correr(['estado']);
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/No se pudo conectar con el agente/);
  });
});

describe('puerta', () => {
  it('sin puerta conectada dice que esta apagada y no muestra personas', async () => {
    await preparar();
    const r = await correr(['puerta']);
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(r.salida).toMatch(/^Puerta: no conectada\.$/m);
    expect(r.salida).not.toMatch(/ersonas/);
    expect(r.salida).toMatch(/^Jornada: ninguna$/m);
  });

  it('con la puerta conectada muestra dominio y jornada, sin personas y sin pedir frase', async () => {
    await agente!.cerrar();
    agente = new Agente({
      rutas: {
        estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket: join(dir, 'a.sock'),
        dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9',
        socketPuerta: join(dir, 'puerta.sock'), firmaPuerta: join(dir, 'firma-puerta.json'), cortadas: join(dir, 'cortadas.json'),
      },
      ejecutores: ejecutoresPrueba(),
    });
    await agente.escuchar();
    await preparar();
    await pedirPuertaCli(join(dir, 'puerta.sock'), { op: 'puerta.hola', dominio: 'puerta.ejemplo.test' });
    const l = await escuchar(join(dir, 'puerta.sock'));
    try {
      for (let i = 0; i < 100 && !agente.estadoPuerta.conectada; i++) await new Promise((r) => setTimeout(r, 25));
      const r = await correr(['puerta']);
      expect(r.hechas).toEqual([]);
      expect(r.codigo).toBe(0);
      expect(r.salida).toMatch(/^Puerta: conectada en puerta\.ejemplo\.test\.$/m);
      expect(r.salida).not.toMatch(/ersonas/);
    } finally {
      l.s.destroy();
    }
  });

  it('el estado del agente trae puerta solo con dominio y conteo de jornada', async () => {
    await preparar();
    const e = (await pedir(join(dir, 'a.sock'), { op: 'estado' })) as { ok: true; datos: { puerta: Record<string, unknown> } };
    expect(Object.keys(e.datos.puerta).sort()).toEqual(['conectada', 'dominio', 'jornada']);
    expect(e.datos.puerta).toEqual({ conectada: false, dominio: null, jornada: 0 });
  });

  it('rechaza argumentos sobrantes', async () => {
    const r = await correr(['puerta', 'x']);
    expect(r.codigo).toBe(2);
    expect(r.error).toMatch(/Uso: santo puerta/);
  });

  it('la ayuda lo lista', async () => {
    const r = await correr(['ayuda']);
    expect(r.salida).toMatch(/santo puerta /);
  });
});

describe('permitir', () => {
  it('sin terminal: mensaje exacto y codigo 2', async () => {
    await preparar();
    await agregarHttp();
    const x = crearIo();
    x.io.leerOculto = async () => {
      throw new ErrorSinTerminal();
    };
    const codigo = await principal(['permitir', 'api', '2h'], x.io);
    todoLoImpreso.push(x.salida.texto(), x.error.texto());
    expect(codigo).toBe(2);
    expect(x.error.texto()).toBe(SIN_TERMINAL + '\n');
  });

  it('13h se rechaza sin pedir la frase', async () => {
    const r = await correr(['permitir', 'api', '13h']);
    expect(r.codigo).toBe(2);
    expect(r.error).toMatch(/12 h/);
    expect(r.hechas).toEqual([]);
  });

  it('duraciones', () => {
    expect(duracionAMinutos('30m')).toBe(30);
    expect(duracionAMinutos('2h')).toBe(120);
    expect(duracionAMinutos('90m')).toBe(90);
    expect(duracionAMinutos('12h')).toBe(720);
    expect(duracionAMinutos('720m')).toBe(720);
    for (const d of ['13h', '721m', '0m', '0h', 'abc', '2', '-1h', '1.5h', '2H', '']) expect(duracionAMinutos(d)).toBeUndefined();
  });

  it('sin duracion manda 2 h por defecto', async () => {
    await preparar();
    await agregarHttp();
    const antes = Date.now();
    const r = await correr(['permitir', 'api'], { ocultos: [FRASE] });
    expect(r.codigo).toBe(0);
    const est = await pedir(join(dir, 'a.sock'), { op: 'estado' });
    const vence = Date.parse((est as { datos: { permisos: { vence: string }[] } }).datos.permisos[0]!.vence);
    expect(vence - antes).toBeGreaterThanOrEqual(120 * 60_000 - 1000);
    expect(vence - antes).toBeLessThanOrEqual(120 * 60_000 + 5000);
  });
});

describe('usos: entrada y salida', () => {
  it('santo mysql x < archivo retransmite el archivo y tacha la clave', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const arch = join(dir, 'consulta.sql');
    const sql = 'select 1;\n'.repeat(20_000);
    writeFileSync(arch, sql);
    const r = await correr(['mysql', 'bd', 'tienda'], { entrada: createReadStream(arch) });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    // eco de la conexion falsa: sql, clave y base, por lotes (los saltos van escapados)
    const [cab, fila] = r.salida.split('\n');
    expect(cab).toBe('sql\tclave\tbase');
    const [s, clave, base] = fila!.split('\t');
    expect(s!.replaceAll('\\n', '\n')).toBe(sql);
    expect(base).toBe('tienda');
    expect(clave).toBe('****');
  });

  it('con stdin en terminal manda fin-entrada de una vez', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const tty = new PassThrough(); // nunca termina
    const r = await correr(['mysql', 'bd', '-N', '-e', 'select 1'], { entrada: tty, tty: true });
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('select 1\t****\ttienda\n');
  });

  it('el codigo de salida del uso se devuelve', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const r = await correr(['mysql', 'bd', '-e', 'x', 'tienda'], { entrada: '' });
    expect(r.codigo).toBe(0);
    // argumento rechazado por la lista blanca: mal escrito, codigo 2 (como dice la ayuda)
    const m = await correr(['mysql', 'bd', '--host=otro'], { entrada: '' });
    expect(m.codigo).toBe(2);
    expect(m.error).toMatch(/no está permitido/);
  });

  it('Ctrl+C corta la conexion, el agente aborta el uso y la CLI sale con 130', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const ac = new AbortController();
    const abierta = new PassThrough(); // stdin que no termina: el falso espera
    const p = correr(['mysql', 'bd', 'tienda'], { entrada: abierta, interrumpir: ac.signal });
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    const r = await p;
    expect(r.codigo).toBe(130);
    // el agente anota el uso abortado (143: el ejecutor vio la senal)
    const reg = join(dir, 'registro.jsonl');
    const leer = () => (existsSync(reg) ? readFileSync(reg, 'utf8') : '');
    for (let i = 0; i < 100 && !leer().includes('"codigo":143'); i++) await new Promise((x) => setTimeout(x, 50));
    expect(readFileSync(reg, 'utf8')).toContain('"codigo":143');
  });

  it('mysqldump no se tacha', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const r = await correr(['mysqldump', 'bd', 'tienda'], { entrada: '' });
    expect(r.codigo).toBe(0);
    // el falso imprime fd3: sin tachado la clave sale tal cual (no se guarda en todoLoImpreso)
    todoLoImpreso.pop();
    todoLoImpreso.pop();
    expect(r.salida).toContain(CLAVE_SQL);
  });
});

describe('http: --cuerpo y --salida', () => {
  beforeEach(async () => {
    await preparar();
    await agregarHttp();
    await permitir('api');
  });

  it('--cuerpo archivo: la CLI lee el archivo y lo manda como entrada', async () => {
    const arch = join(dir, 'cuerpo.json');
    writeFileSync(arch, '{"a":1}');
    const r = await correr(['http', 'api', 'POST', '/api/eco', '--cuerpo', arch]);
    expect(r.codigo).toBe(0);
    expect(vistos[0]!.cuerpo).toBe('{"a":1}');
    expect(r.salida).toBe('HTTP 200\n{"a":1}');
  });

  it('--cuerpo - lee la entrada estandar', async () => {
    const r = await correr(['http', 'api', 'PUT', '/api/eco', '--cuerpo', '-'], { entrada: 'desde stdin' });
    expect(r.codigo).toBe(0);
    expect(vistos[0]!.cuerpo).toBe('desde stdin');
  });

  it('--cuerpo con archivo inexistente falla sin hablar con el agente', async () => {
    const r = await correr(['http', 'api', 'POST', '/api/eco', '--cuerpo', join(dir, 'no-existe')]);
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/No se pudo leer/);
    expect(vistos).toEqual([]);
  });

  it('--salida archivo: el cuerpo va al archivo sin tachar y el estado a la salida', async () => {
    const arch = join(dir, 'resp.txt');
    const r = await correr(['http', 'api', 'GET', '/api/auth', '--salida', arch]);
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('HTTP 200\n');
    // el agente recibio el --salida desnudo y no tacho
    expect(readFileSync(arch, 'utf8')).toBe(`auth=Bearer ${CLAVE_HTTP}`);
    expect(statSync(arch).mode & 0o777).toBe(0o600);
  });

  it('--salida archivo conserva bytes binarios', async () => {
    const arch = join(dir, 'bin.dat');
    const r = await correr(['http', 'api', 'GET', '/api/binario', '--salida', arch]);
    expect(r.codigo).toBe(0);
    expect([...readFileSync(arch)]).toEqual([0, 255, 10, 13, 128, 1]);
  });

  it('sin --salida el secreto que devuelve el servidor sale tachado', async () => {
    const r = await correr(['http', 'api', 'GET', '/api/auth']);
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('HTTP 200\nauth=Bearer ****');
  });

  it('--cabecera se pasa al agente', async () => {
    const r = await correr(['http', 'api', 'GET', '/api/x', '--cabecera', 'X-Prueba: 1']);
    expect(r.codigo).toBe(0);
  });
});

describe('cableado real (crearEjecutores)', () => {
  const flujo = () => {
    const err: Buffer[] = [];
    const f: FlujoUso = {
      entrada: (async function* () {})(),
      salida: () => {},
      error: (b) => err.push(Buffer.from(b)),
      senal: new AbortController().signal,
    };
    return { f, err: () => Buffer.concat(err).toString('utf8') };
  };

  it('http rechaza una base http:', async () => {
    const e: Entrada = { alias: 'h', tipo: 'http', secreto: CLAVE_HTTP, plantilla: { base: `http://127.0.0.1:${puertoWeb}/api`, auth: { forma: 'bearer' } } };
    const fl = flujo();
    const c = await crearEjecutores().http(e, ['GET', '/api/x'], fl.f);
    expect(c).toBe(2);
    expect(fl.err()).toContain('https');
    expect(vistos).toEqual([]);
  });

  it('http rechaza una base http: tambien a traves de santo agente', async () => {
    // agente con el cableado real, sin permitirHttp
    await agente!.cerrar();
    const sock = join(dir, 'real.sock');
    process.env.SANTO_SOCKET = sock;
    const ac = new AbortController();
    const grupos = join(dir, 'group-sin');
    writeFileSync(grupos, 'root:x:0:\n');
    const x = crearIo({ interrumpir: ac.signal, archivoGrupos: grupos });
    const corriendo = principal(['agente'], x.io);
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 20));
    await preparar();
    // la CLI ya no deja agregar una base http:; se mete directo al agente, que la acepta
    const ag = await pedir(sock, {
      op: 'agregar',
      frase: FRASE,
      entrada: { alias: 'api', tipo: 'http', secreto: CLAVE_HTTP, plantilla: { base: `http://127.0.0.1:${puertoWeb}/api`, auth: { forma: 'bearer' } } },
    });
    expect(ag.ok).toBe(true);
    await permitir('api');
    const r = await correr(['http', 'api', 'GET', '/api/x']);
    expect(r.codigo).toBe(2);
    expect(r.error).toContain('https');
    expect(vistos).toEqual([]);
    ac.abort();
    expect(await corriendo).toBe(0);
    agente = undefined;
  });

  it('mysqldump va con dump: true', async () => {
    const e: Entrada = { alias: 'b', tipo: 'mysql', secreto: CLAVE_SQL, plantilla: { usuario: 'u', bases: ['t'], permiteDump: false } };
    await expect(crearEjecutores().mysqldump(e, ['t'], flujo().f)).rejects.toThrow(/volcados/);
  });

  it('ssh-envoltura analiza los argumentos de rsync y git', async () => {
    const e: Entrada = { alias: 's', tipo: 'ssh', secreto: 'x', plantilla: { host: 'h', puerto: 22, usuario: 'u', huellaHost: 'h ssh-ed25519 AAAA' } };
    await expect(crearEjecutores()['ssh-envoltura'](e, ['-p'], flujo().f)).rejects.toThrow(/necesita un valor/);
  });
});

describe('santo agente', () => {
  it('arranca, responde y se cierra con la senal', async () => {
    await agente!.cerrar();
    agente = undefined;
    const sock = join(dir, 'otro.sock');
    process.env.SANTO_SOCKET = sock;
    const ac = new AbortController();
    const grupos = join(dir, 'group-sin');
    writeFileSync(grupos, 'root:x:0:\nsanto-usos:x:4242:\n');
    const x = crearIo({ interrumpir: ac.signal, archivoGrupos: grupos });
    const corriendo = principal(['agente'], x.io);
    for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 20));
    const r = await pedir(sock, { op: 'estado' });
    expect(r.ok).toBe(true);
    // sin grupo santo-uso queda el modo que puso el agente
    expect(statSync(sock).mode & 0o777).toBe(0o660);
    ac.abort();
    expect(await corriendo).toBe(0);
  });

  it('santo agente con el grupo santo-uso en el archivo de grupos: chgrp y 660', async () => {
    await agente!.cerrar();
    agente = undefined;
    const sock = join(dir, 'grupo.sock');
    process.env.SANTO_SOCKET = sock;
    const gid = process.getgroups!().find((g) => g !== process.getegid!()) ?? process.getegid!();
    const grupos = join(dir, 'group-con');
    writeFileSync(grupos, `root:x:0:\nsanto-uso:x:${gid}:micuenta\n`);
    const ac = new AbortController();
    const x = crearIo({ interrumpir: ac.signal, archivoGrupos: grupos });
    const corriendo = principal(['agente'], x.io);
    for (let i = 0; i < 100 && !(existsSync(sock) && statSync(sock).gid === gid); i++) await new Promise((r) => setTimeout(r, 20));
    expect(statSync(sock).gid).toBe(gid);
    expect(statSync(sock).mode & 0o777).toBe(0o660);
    ac.abort();
    expect(await corriendo).toBe(0);
  });

  it('ajustarGrupoSocket: con el grupo hace chgrp y chmod 660', () => {
    const sock = join(dir, 'a.sock');
    chmodSync(sock, 0o600);
    const gid = process.getgroups!().find((g) => g !== process.getegid!()) ?? process.getegid!();
    const grupos = join(dir, 'group');
    writeFileSync(grupos, `root:x:0:\nsanto-uso:x:${gid}:micuenta\n`);
    ajustarGrupoSocket(sock, grupos);
    expect(statSync(sock).gid).toBe(gid);
    expect(statSync(sock).mode & 0o777).toBe(0o660);
  });

  it('ajustarGrupoSocket: sin el grupo no toca nada', () => {
    const sock = join(dir, 'a.sock');
    chmodSync(sock, 0o600);
    const grupos = join(dir, 'group');
    writeFileSync(grupos, 'root:x:0:\nsanto-usos:x:4242:\n');
    ajustarGrupoSocket(sock, grupos);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });
});

describe('agregar ssh', () => {
  const llaveHost = utils.generateKeyPairSync('ed25519');
  const otraHost = utils.generateKeyPairSync('rsa', { bits: 2048 });
  const pubHost = llaveHost.public.trim().split(/\s+/).slice(0, 2).join(' ');
  const pubOtra = otraHost.public.trim().split(/\s+/).slice(0, 2).join(' ');
  const escaneo = `[127.0.0.1]:2222 ${pubOtra}\n[127.0.0.1]:2222 ${pubHost}\n`;

  function huellaEsperada(pub: string): string {
    // lo que imprime ssh-keygen -l
    const linea = execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', '-'], { input: pub + '\n' }).toString();
    return linea.split(/\s+/)[1]!;
  }

  it('huellaSha256 coincide con ssh-keygen -l', () => {
    expect(huellaSha256(pubHost.split(' ')[1]!)).toBe(huellaEsperada(pubHost));
    expect(huellaSha256(pubOtra.split(' ')[1]!)).toBe(huellaEsperada(pubOtra));
  });

  it('con --archivo, llave con frase: la descifra, fija la huella elegida y ofrece borrar el original', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ed25519', { passphrase: FRASE_LLAVE, cipher: 'aes256-ctr', rounds: 4 });
    const arch = join(dir, 'id_prueba');
    writeFileSync(arch, cliente.private, { mode: 0o600 });
    let escaneado: [string, number] | undefined;
    const r = await correr(['agregar', 'ssh', 'prod', '--archivo', arch], {
      preguntas: ['127.0.0.1', '2222', 'despliegue', '2', 's', 's'],
      ocultos: [FRASE_LLAVE, FRASE],
      escanear: async (h, p) => {
        escaneado = [h, p];
        return escaneo;
      },
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(escaneado).toEqual(['127.0.0.1', 2222]);
    expect(r.salida).toContain(huellaEsperada(pubHost));
    expect(r.salida).toContain(huellaEsperada(pubOtra));
    expect(existsSync(arch)).toBe(false);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    const e = c.entradas.find((x) => x.alias === 'prod')!;
    expect(e.tipo).toBe('ssh');
    expect(e.plantilla).toEqual({ host: '127.0.0.1', puerto: 2222, usuario: 'despliegue', huellaHost: `[127.0.0.1]:2222 ${pubHost}` });
    expect(e.secreto.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe(true);
    const k = utils.parseKey(e.secreto);
    if (k instanceof Error || Array.isArray(k)) throw new Error('no se pudo leer la llave guardada');
    expect(k.isPrivateKey()).toBe(true);
    const orig = utils.parseKey(cliente.public);
    if (orig instanceof Error || Array.isArray(orig)) throw new Error('x');
    expect(k.getPublicSSH().equals(orig.getPublicSSH())).toBe(true);
  });

  it('llave pegada por leerOculto, sin frase propia, y se conserva el original si dice n', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('rsa', { bits: 2048 });
    const lineas = cliente.private.trim().split('\n');
    const r = await correr(['agregar', 'ssh', 'prod'], {
      preguntas: ['127.0.0.1', '', 'despliegue', '1', 's'],
      ocultos: [...lineas, FRASE],
      escanear: async (_h, p) => {
        expect(p).toBe(22);
        return `127.0.0.1 ${pubOtra}\n`;
      },
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    const e = c.entradas[0]!;
    expect(e.plantilla).toEqual({ host: '127.0.0.1', puerto: 22, usuario: 'despliegue', huellaHost: `127.0.0.1 ${pubOtra}` });
    const k = utils.parseKey(e.secreto);
    if (k instanceof Error || Array.isArray(k)) throw new Error('no se pudo leer la llave guardada');
    expect(k.type).toBe('ssh-rsa');
  });

  it('la llave guardada la lee ssh-keygen (formato OpenSSH valido)', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ed25519', { passphrase: FRASE_LLAVE, cipher: 'aes256-ctr', rounds: 4 });
    const arch = join(dir, 'id2');
    writeFileSync(arch, cliente.private, { mode: 0o600 });
    const r = await correr(['agregar', 'ssh', 'prod', '--archivo', arch], {
      preguntas: ['127.0.0.1', '22', 'despliegue', '1', 's', 'n'],
      ocultos: [FRASE_LLAVE, FRASE],
      escanear: async () => `127.0.0.1 ${pubHost}\n`,
    });
    expect(r.codigo).toBe(0);
    expect(existsSync(arch)).toBe(true);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    const guardada = join(dir, 'guardada');
    writeFileSync(guardada, c.entradas[0]!.secreto, { mode: 0o600 });
    const pub = execFileSync('ssh-keygen', ['-y', '-P', '', '-f', guardada]).toString().trim().split(/\s+/).slice(0, 2).join(' ');
    expect(pub).toBe(cliente.public.trim().split(/\s+/).slice(0, 2).join(' '));
  });

  it('si no confirma la huella no guarda nada', async () => {
    await preparar();
    const r = await correr(['agregar', 'ssh', 'prod'], {
      preguntas: ['127.0.0.1', '2222', 'despliegue', '2', 'n'],
      escanear: async () => escaneo,
    });
    expect(r.codigo).toBe(1);
    expect(r.hechas.some((h) => h.startsWith('oculto:'))).toBe(false);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas).toEqual([]);
  });

  it('rechaza llaves ECDSA con un mensaje claro', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ecdsa', { bits: 256 });
    const arch = join(dir, 'id_ecdsa');
    writeFileSync(arch, cliente.private, { mode: 0o600 });
    const r = await correr(['agregar', 'ssh', 'prod', '--archivo', arch], {
      preguntas: ['127.0.0.1', '22', 'despliegue', '1', 's'],
      escanear: async () => `127.0.0.1 ${pubHost}\n`,
    });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/ECDSA/);
    expect(existsSync(arch)).toBe(true);
  });

  it('frase de llave equivocada: rechazo sin guardar', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ed25519', { passphrase: FRASE_LLAVE, cipher: 'aes256-ctr', rounds: 4 });
    const arch = join(dir, 'id3');
    writeFileSync(arch, cliente.private, { mode: 0o600 });
    const r = await correr(['agregar', 'ssh', 'prod', '--archivo', arch], {
      preguntas: ['127.0.0.1', '22', 'despliegue', '1', 's'],
      ocultos: ['otra-frase-mala'],
      escanear: async () => `127.0.0.1 ${pubHost}\n`,
    });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/frase de la llave/i);
  });

  it('sin lineas en el escaneo avisa y no sigue', async () => {
    await preparar();
    const r = await correr(['agregar', 'ssh', 'prod'], {
      preguntas: ['127.0.0.1', '22', 'despliegue'],
      escanear: async () => '# 127.0.0.1:22 SSH-2.0-OpenSSH\n',
    });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/ssh-keyscan/);
  });
});

describe('agregar mysql y http', () => {
  it('mysql por socket con la clave desde --archivo', async () => {
    await preparar();
    const arch = join(dir, 'clave.txt');
    writeFileSync(arch, CLAVE_SQL + '\n');
    const r = await correr(['agregar', 'mysql', 'bd', '--archivo', arch], {
      preguntas: ['', '/var/lib/mysql/mysql.sock', 'lector', 'tienda, otra', 'n', 's'],
      ocultos: [FRASE],
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(existsSync(arch)).toBe(false);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]).toEqual({
      alias: 'bd',
      tipo: 'mysql',
      secreto: CLAVE_SQL,
      plantilla: { socket: '/var/lib/mysql/mysql.sock', usuario: 'lector', bases: ['tienda', 'otra'], permiteDump: false },
    });
  });

  it('http con cpanel pide el usuario', async () => {
    await preparar();
    const r = await correr(['agregar', 'http', 'cp'], {
      preguntas: ['https://servidor.ejemplo.test:2083/execute', 'cpanel', 'neri'],
      ocultos: [CLAVE_HTTP, FRASE],
    });
    expect(r.codigo).toBe(0);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]!.plantilla).toEqual({ base: 'https://servidor.ejemplo.test:2083/execute', auth: { forma: 'cpanel', usuario: 'neri' } });
  });

  it('web pide direccion, usuario, clave y semilla; lista muestra la direccion y ningun secreto', async () => {
    await preparar();
    const r = await correr(['agregar', 'web', 'panel'], {
      preguntas: ['https://panel.ejemplo.test/entrar', 'ana'],
      ocultos: ['clave-web-inventada-424', 'JBSWY3DPEHPK3PXP', FRASE],
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]).toEqual({
      alias: 'panel',
      tipo: 'web',
      secreto: JSON.stringify({ clave: 'clave-web-inventada-424', totp: 'JBSWY3DPEHPK3PXP' }),
      plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
    });
    const l = await correr(['lista']);
    expect(l.salida).toContain('panel  web  https://panel.ejemplo.test/entrar');
    for (const x of [l.salida, r.salida, r.error]) {
      expect(x).not.toContain('clave-web-inventada-424');
      expect(x).not.toContain('JBSWY3DP');
    }
  });

  it('web sin semilla guarda solo la clave y rechaza una direccion que no es https', async () => {
    await preparar();
    const r = await correr(['agregar', 'web', 'panel'], {
      preguntas: ['https://panel.ejemplo.test/', 'ana'],
      ocultos: ['clave-web-inventada-425', '', FRASE],
    });
    expect(r.codigo).toBe(0);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]!.secreto).toBe(JSON.stringify({ clave: 'clave-web-inventada-425' }));
    const m = await correr(['agregar', 'web', 'otro'], { preguntas: ['http://panel.ejemplo.test/'], ocultos: [] });
    expect(m.codigo).toBe(1);
    expect(m.error).toMatch(/https/);
  });

  it('santo http sobre un alias web responde el error de tipo', async () => {
    await preparar();
    await correr(['agregar', 'web', 'panel'], { preguntas: ['https://panel.ejemplo.test/', 'ana'], ocultos: ['clave-web-inventada-426', '', FRASE] });
    await permitir('panel');
    const r = await correr(['http', 'panel', 'GET', '/']);
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('es de tipo web; no sirve para http');
  });

  it('http con una base que no es https se rechaza al agregar', async () => {
    await preparar();
    const r = await correr(['agregar', 'http', 'api'], {
      preguntas: [`http://127.0.0.1:${puertoWeb}/api`, 'bearer'],
      ocultos: [CLAVE_HTTP, FRASE],
    });
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/https/);
    expect(r.hechas.some((h) => h.startsWith('oculto:'))).toBe(false);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas).toEqual([]);
  });

  it('tipo desconocido o alias invalido: uso incorrecto', async () => {
    expect((await correr(['agregar', 'ftp', 'x'])).codigo).toBe(2);
    expect((await correr(['agregar', 'http', '-mal'])).codigo).toBe(2);
  });

  it('agregar sin terminal: mensaje exacto', async () => {
    await preparar();
    const x = crearIo();
    x.io.preguntar = async () => {
      throw new ErrorSinTerminal();
    };
    const codigo = await principal(['agregar', 'http', 'api'], x.io);
    todoLoImpreso.push(x.salida.texto(), x.error.texto());
    expect(codigo).toBe(2);
    expect(x.error.texto()).toBe(SIN_TERMINAL + '\n');
  });
});

describe('ayuda', () => {
  it('documenta la envoltura para rsync y git y la ruta de http', async () => {
    const r = await correr(['ayuda']);
    expect(r.codigo).toBe(0);
    expect(r.salida).toContain('rsync -e "santo ssh-envoltura <alias>"');
    expect(r.salida).toContain('GIT_SSH_COMMAND="santo ssh-envoltura <alias>"');
    expect(r.salida).toContain('GIT_SSH_VARIANT=ssh');
    expect(r.salida).toMatch(/ruta.*completa.*prefijo/is);
  });

  it('mysql: las bases no son control de acceso (GRANT) y no hay comandos del cliente', async () => {
    const r = await correr(['ayuda']);
    expect(r.salida).toMatch(/GRANT/);
    expect(r.salida).toMatch(/un usuario MySQL por credencial/);
    expect(r.salida).toMatch(/connect.*no existen|no hay comandos del cliente/s);
  });

  it('la frase solo por /usr/local/bin/santo desde una sesion SSH nueva', async () => {
    const r = await correr(['ayuda']);
    expect(r.salida).toContain('/usr/local/bin/santo');
    expect(r.salida).toMatch(/sesión SSH nueva/);
  });

  it('sin comando muestra la ayuda; comando desconocido da 2', async () => {
    expect((await correr([])).salida).toContain('santo ssh-envoltura');
    const r = await correr(['volar']);
    expect(r.codigo).toBe(2);
    expect(r.error).toContain('santo ayuda');
  });
});

describe('hash de prueba', () => {
  it('sha256 base64 sin relleno', () => {
    const blob = Buffer.from('abc');
    expect(huellaSha256(blob.toString('base64'))).toBe('SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, ''));
  });
});

describe('terminal: edicion de linea', () => {
  it('Enter termina y lo que sobra queda pendiente', () => {
    const eco: string[] = [];
    const ed = new EditorLinea((t) => eco.push(t));
    expect(ed.alimentar('ab')).toBeUndefined();
    expect(ed.alimentar('c\r\nresto')).toEqual({ linea: 'abc', resto: 'resto' });
    expect(eco.join('')).toBe('abc');
  });
  it('borrar, Ctrl+U y controles ignorados', () => {
    const ed = new EditorLinea();
    expect(ed.alimentar('ab\u007fc\u001bd\n')).toEqual({ linea: 'acd', resto: '' });
    expect(ed.alimentar('xyz\u0015ok\r')).toEqual({ linea: 'ok', resto: '' });
    expect(ed.alimentar('ñandú\n')).toEqual({ linea: 'ñandú', resto: '' });
  });
  it('Ctrl+C cancela; Ctrl+D solo en linea vacia', () => {
    expect(() => new EditorLinea().alimentar('ab\u0003')).toThrow(ErrorCancelado);
    expect(() => new EditorLinea().alimentar('\u0004')).toThrow(ErrorCancelado);
    expect(new EditorLinea().alimentar('a\u0004b\n')).toEqual({ linea: 'ab', resto: '' });
  });
  it('lineas pegadas de una vez salen una por una', () => {
    const ed = new EditorLinea();
    const r1 = ed.alimentar('uno\ndos\ntres\n')!;
    expect(r1.linea).toBe('uno');
    const r2 = ed.alimentar(r1.resto)!;
    expect(r2.linea).toBe('dos');
    expect(ed.alimentar(r2.resto)).toEqual({ linea: 'tres', resto: '' });
  });
});

describe('retransmision de la entrada', () => {
  it('sin terminal siempre se retransmite', () => {
    expect(retransmiteStdin('mysql', [], false)).toBe(true);
    expect(retransmiteStdin('ssh', ['ls'], false)).toBe(true);
  });
  it('en terminal solo ssh sin comando remoto', () => {
    expect(retransmiteStdin('ssh', [], true)).toBe(true);
    expect(retransmiteStdin('ssh', ['ls'], true)).toBe(false);
    expect(retransmiteStdin('mysql', [], true)).toBe(false);
    expect(retransmiteStdin('ssh-envoltura', ['h', 'rsync'], true)).toBe(false);
  });
  it('si el agente se cae a mitad del uso, avisa y sale con 1', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const abierta = new PassThrough();
    const p = correr(['mysql', 'bd', 'tienda'], { entrada: abierta });
    await new Promise((r) => setTimeout(r, 300));
    await agente!.cerrar();
    agente = undefined;
    const r = await p;
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('Se perdió la conexión con el agente.');
  });
});

describe('--salida solo apaga el tachado en http', () => {
  async function conSsh(): Promise<void> {
    await preparar();
    await agregarHttp();
    const llave = utils.generateKeyPairSync('ed25519');
    const ag = await pedir(join(dir, 'a.sock'), {
      op: 'agregar',
      frase: FRASE,
      entrada: { alias: 'prod', tipo: 'ssh', secreto: llave.private, plantilla: { host: '127.0.0.1', puerto: 22, usuario: 'u', huellaHost: '127.0.0.1 ssh-ed25519 AAAA' } },
    });
    expect(ag.ok).toBe(true);
    await permitir('prod');
  }

  it('santo ssh x echo <secreto> --salida sigue tachado', async () => {
    await conSsh();
    const r = await correr(['ssh', 'prod', 'echo', CLAVE_HTTP, '--salida'], { entrada: '' });
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('remoto:echo **** --salida\n');
  });

  it('santo ssh-envoltura x host echo <secreto> --salida sigue tachado', async () => {
    await conSsh();
    const r = await correr(['ssh-envoltura', 'prod', 'cualquier-host', 'echo', CLAVE_HTTP, '--salida'], { entrada: '' });
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('remoto:echo **** --salida\n');
  });

  it('mysql con un argumento --salida sigue tachado', async () => {
    await preparar();
    await agregarMysql();
    await permitir('bd');
    const r = await correr(['mysql', 'bd', '-N', '-e', '--salida', 'tienda'], { entrada: '' });
    expect(r.codigo).toBe(0);
    expect(r.salida).toBe('--salida\t****\ttienda\n');
  });
});

describe('agregar: borrar el original', () => {
  it('si no se puede borrar, avisa y sale con 0', async () => {
    await preparar();
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const arch = join(sub, 'clave.txt');
    writeFileSync(arch, CLAVE_SQL + '\n');
    chmodSync(sub, 0o500); // sin escritura en el directorio: unlink falla
    try {
      const r = await correr(['agregar', 'mysql', 'bd', '--archivo', arch], {
        preguntas: ['', '', 'lector', 'tienda', 'n', 's'],
        ocultos: [FRASE],
      });
      expect(r.codigo).toBe(0);
      expect(r.error).toMatch(/no se pudo borrar/);
      expect(existsSync(arch)).toBe(true);
      const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
      expect(c.entradas[0]!.alias).toBe('bd');
    } finally {
      chmodSync(sub, 0o700);
    }
  });
});

describe('agregar guiado (--desde y deteccion)', () => {
  const llaveHost = utils.generateKeyPairSync('ed25519');
  const pubHost = llaveHost.public.trim().split(/\s+/).slice(0, 2).join(' ');
  const escaneo = `[127.0.0.1]:2222 ${pubHost}\n`;

  it('--desde my.cnf: pregunta alias, bases y dump; manda la entrada mysql correcta', async () => {
    await preparar();
    const arch = join(dir, 'my.cnf');
    writeFileSync(arch, `[client]\nuser=neri\npassword="${CLAVE_SQL} # x"\nhost=db.interno\nport=3307\n`, { mode: 0o600 });
    const r = await correr(['agregar', '--desde', arch], { preguntas: ['', 'tienda', 's', 's'], ocultos: [FRASE] });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(r.hechas.filter((h) => h.startsWith('pregunta:')).length).toBe(4);
    expect(r.hechas[0]).toContain('mysql-neri');
    expect(existsSync(arch)).toBe(false);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]).toEqual({
      alias: 'mysql-neri',
      tipo: 'mysql',
      secreto: `${CLAVE_SQL} # x`,
      plantilla: { host: 'db.interno', puerto: 3307, usuario: 'neri', bases: ['tienda'], permiteDump: true },
    });
  });

  it('--desde my.cnf con otros grupos: no ofrece borrar', async () => {
    await preparar();
    const arch = join(dir, 'my2.cnf');
    writeFileSync(arch, `[client]\nuser=neri\npassword=abc\n[mysqldump]\nquick\n`);
    const r = await correr(['agregar', 'bd2', '--desde', arch], { preguntas: ['tienda', 'n'], ocultos: [FRASE] });
    expect(r.codigo).toBe(0);
    expect(r.hechas.some((h) => h.includes('Borro'))).toBe(false);
    expect(existsSync(arch)).toBe(true);
  });

  it('--desde config:prod: lee el IdentityFile, fija la huella y no ofrece borrar el config', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ed25519');
    const llave = join(dir, 'id_prod');
    writeFileSync(llave, cliente.private, { mode: 0o600 });
    const cfg = join(dir, 'config');
    writeFileSync(cfg, `Host prod\n  HostName 127.0.0.1\n  Port 2222\n  User despliegue\n  IdentityFile ${llave}\n`);
    let escaneado: [string, number] | undefined;
    const r = await correr(['agregar', '--desde', `${cfg}:prod`], {
      preguntas: ['1', 's', ''],
      ocultos: [FRASE],
      escanear: async (h, p) => {
        escaneado = [h, p];
        return escaneo;
      },
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(escaneado).toEqual(['127.0.0.1', 2222]);
    expect(r.hechas.some((h) => h.includes('Borro'))).toBe(false);
    expect(existsSync(cfg)).toBe(true);
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    const e = c.entradas[0]!;
    expect(e.alias).toBe('ssh-127.0.0.1');
    expect(e.plantilla).toEqual({ host: '127.0.0.1', puerto: 2222, usuario: 'despliegue', huellaHost: `[127.0.0.1]:2222 ${pubHost}` });
    expect(e.secreto.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe(true);
  });

  it('--desde llave suelta: pregunta host y usuario y ofrece borrarla (default No)', async () => {
    await preparar();
    const cliente = utils.generateKeyPairSync('ed25519');
    const llave = join(dir, 'id_suelta');
    writeFileSync(llave, cliente.private, { mode: 0o600 });
    const r = await correr(['agregar', 'srv', '--desde', llave], {
      preguntas: ['127.0.0.1', '2222', 'root', '1', 's', ''],
      ocultos: [FRASE],
      escanear: async () => escaneo,
    });
    expect(r.codigo).toBe(0);
    expect(r.hechas.some((h) => h.includes('Borro el archivo original') && h.includes('(s/N)'))).toBe(true);
    expect(existsSync(llave)).toBe(true);
  });

  it('sin --desde: la primera pregunta decide el tipo (https)', async () => {
    await preparar();
    const r = await correr(['agregar'], {
      preguntas: [`https://127.0.0.1:${puertoWeb}/api`, 'bearer', ''],
      ocultos: [CLAVE_HTTP, FRASE],
    });
    expect(r.error).toBe('');
    expect(r.codigo).toBe(0);
    expect(r.hechas[0]).toContain('Pega el destino');
    const c = await abrirBoveda(join(dir, 'boveda.syb'), FRASE);
    expect(c.entradas[0]!.alias).toBe('http-127.0.0.1');
  });

  it('destino no reconocido y http:// se rechazan sin agregar nada', async () => {
    await preparar();
    expect((await correr(['agregar'], { preguntas: ['http://x.test/api'] })).codigo).toBe(1);
    expect((await correr(['agregar'], { preguntas: ['cualquier cosa'] })).codigo).toBe(1);
    expect((await abrirBoveda(join(dir, 'boveda.syb'), FRASE)).entradas).toEqual([]);
  });

  it('--desde con ruta que no existe: error legible', async () => {
    await preparar();
    const r = await correr(['agregar', '--desde', join(dir, 'nada:prod')]);
    expect(r.codigo).toBe(1);
    expect(r.error).toMatch(/No se pudo leer/);
  });
});

describe('politica', () => {
  const HORARIO_PALABRAS = 'lunes a viernes, de 08:00 a 18:00, hora del servidor · hasta 30 usos por hora';
  const FRASE_PEDIDA = 'oculto:Frase de la bóveda: ';
  const politicaEnAgente = async (alias: string) =>
    ((await pedir(join(dir, 'a.sock'), { op: 'lista' })) as { datos: { alias: string; politica: unknown }[] }).datos.find((f) => f.alias === alias)?.politica;

  // la regla se pone directo en el agente: con un telefono presente la CLI lo intentaria por el relevo, que aqui no existe
  const ponerSiempre = async (alias: string) =>
    expect((await pedir(join(dir, 'a.sock'), { op: 'politica', alias, cambio: { siempre: true }, frase: FRASE })).ok).toBe(true);

  // un telefono emparejado de mentira (solo el registro publico): basta para `siempre` y para `olvidar`
  function telefonoFalso(id = 'telefonoFalso1'): string {
    writeFileSync(
      join(dir, 'telefonos.json'),
      JSON.stringify([{ id, nombre: 'Teléfono de prueba', credId: 'AA', spki: 'AA', contador: 0, pkLecturaX25519: 'AA', pkLecturaP256: 'AA', pkEntregaX25519: 'AA', buzonTel: 'buzon1', creado: '2026-12-20T12:00:00.000Z' }]),
      { mode: 0o600 },
    );
    return id;
  }

  it('horario y tope con la frase: sale la politica en palabras, se ve con y sin opciones, y lista la muestra corta', async () => {
    await preparar();
    await agregarHttp('x');
    const r = await correr(['politica', 'x', '--horario', 'lun-vie 08:00-18:00', '--tope', '30'], { ocultos: [FRASE] });
    expect(r.codigo).toBe(0);
    expect(r.error).toBe('');
    expect(r.salida).toContain(HORARIO_PALABRAS);
    expect(r.hechas).toEqual([FRASE_PEDIDA]);
    expect(await politicaEnAgente('x')).toEqual({ horario: { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '18:00' }, tope: 30 });
    // verla no pide nada
    const v = await correr(['politica', 'x']);
    expect(v.codigo).toBe(0);
    expect(v.salida).toContain(HORARIO_PALABRAS);
    expect(v.hechas).toEqual([]);
    expect((await correr(['lista'])).salida).toContain('lun-vie 08:00-18:00 · 30 usos/h');
  });

  it('--quitar deja «sin política»; --sin-tope quita solo el tope', async () => {
    await preparar();
    await agregarHttp('x');
    await correr(['politica', 'x', '--horario', 'lun-vie 08:00-18:00', '--tope', '30'], { ocultos: [FRASE] });
    const s = await correr(['politica', 'x', '--sin-tope'], { ocultos: [FRASE] });
    expect(s.codigo).toBe(0);
    expect(s.salida).toContain('lunes a viernes, de 08:00 a 18:00, hora del servidor');
    expect(s.salida).not.toContain('usos por hora');
    const q = await correr(['politica', 'x', '--quitar'], { ocultos: [FRASE] });
    expect(q.codigo).toBe(0);
    expect(q.salida).toContain('sin política');
    expect(await politicaEnAgente('x')).toBeNull();
    expect((await correr(['lista'])).salida).not.toContain('usos/h');
  });

  it('opciones mal escritas: codigo 2, mensaje claro, sin pedir la frase y sin tocar al agente', async () => {
    await preparar();
    await agregarHttp('x');
    const casos: [string[], RegExp][] = [
      [['--horario', 'lun-vie 18:00-08:00'], /horario/i],
      [['--horario', 'cuando sea'], /horario|día|hora/i],
      [['--tope', '0'], /tope/i],
      [['--tope', '1001'], /tope/i],
      [['--tope', '2.5'], /tope/i],
      [['--tope', 'mucho'], /tope/i],
      [['--tope', '5', '--sin-tope'], /--tope.*--sin-tope|--sin-tope.*--tope/],
      [['--horario', 'lun-vie 08:00-18:00', '--sin-horario'], /--horario.*--sin-horario|--sin-horario.*--horario/],
      [['--siempre-telefono', '--sin-siempre'], /--siempre-telefono.*--sin-siempre|--sin-siempre.*--siempre-telefono/],
      [['--quitar', '--tope', '5'], /--quitar/],
      [['--horario'], /--horario/],
      [['--tope'], /--tope/],
      [['--volar'], /--volar/],
    ];
    for (const [opciones, patron] of casos) {
      const r = await correr(['politica', 'x', ...opciones]);
      expect(r.codigo, opciones.join(' ')).toBe(2);
      expect(r.error, opciones.join(' ')).toMatch(patron);
      expect(r.hechas, opciones.join(' ')).toEqual([]);
    }
    expect(await politicaEnAgente('x')).toBeNull();
    expect((await correr(['politica'])).codigo).toBe(2);
    expect((await correr(['politica', 'x', 'y'])).codigo).toBe(2);
  });

  it('alias inexistente: codigo 1 con el mensaje del agente', async () => {
    await preparar();
    const r = await correr(['politica', 'nada', '--tope', '5'], { ocultos: [FRASE] });
    expect(r.codigo).toBe(1);
    expect(r.error).toContain('No hay ninguna credencial con el alias «nada»');
    const v = await correr(['politica', 'nada']);
    expect(v.codigo).toBe(1);
    expect(v.error).toContain('«nada»');
  });

  it('siempre: sin telefono no se puede; con telefono, permitir falla nombrando la regla', async () => {
    await preparar();
    await agregarHttp('x');
    const sin = await correr(['politica', 'x', '--siempre-telefono'], { ocultos: [FRASE] });
    expect(sin.codigo).toBe(1);
    expect(sin.error).toContain('teléfono emparejado');
    telefonoFalso();
    await ponerSiempre('x');
    const v = await correr(['politica', 'x']);
    expect(v.salida).toContain('pide siempre al teléfono');
    const p = await correr(['permitir', 'x', '30m'], { ocultos: [FRASE] });
    expect(p.codigo).toBe(1);
    expect(p.error).toContain('pide siempre al teléfono');
    expect(p.error).toContain('No admite permisos');
  });

  it('fuera del horario, santo politica con un telefono emparejado no lo suena: pide la frase y el cambio se hace (I2)', async () => {
    await preparar();
    await agregarHttp('x');
    // fuera hoy y manana: vale a cualquier hora del reloj real, tambien cerca de medianoche
    const hoy = new Date().getDay();
    const dias = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== hoy && d !== (hoy + 1) % 7);
    expect((await pedir(join(dir, 'a.sock'), { op: 'politica', alias: 'x', cambio: { horario: { dias, desde: '00:00', hasta: '23:59' } }, frase: FRASE })).ok).toBe(true);
    telefonoFalso();
    const r = await correr(['politica', 'x', '--quitar'], { ocultos: [FRASE] });
    expect(r.codigo).toBe(0);
    expect(r.hechas).toEqual([FRASE_PEDIDA]);
    // el motivo lo dice el agente (no un fallo del relevo, que aqui no existe)
    expect(r.error).toContain('fuera de su horario');
    expect(r.error).not.toContain('Esperando');
    expect(r.salida).toContain('sin política');
    expect(await politicaEnAgente('x')).toBeNull();
  });

  it('lista sin politicas no agrega nada al final de la fila; estado muestra la politica bajo el permiso', async () => {
    await preparar();
    await agregarHttp('x');
    const antes = await correr(['lista']);
    expect(antes.salida).toBe(`x  http  https://127.0.0.1:${puertoWeb}/api  sin permiso\n`);
    await correr(['politica', 'x', '--tope', '7'], { ocultos: [FRASE] });
    await permitir('x');
    const l = await correr(['lista']);
    expect(l.salida).toMatch(/^x {2}http {2}\S+ {2}permiso hasta .+ {2}7 usos\/h\n$/);
    const e = await correr(['estado']);
    expect(e.salida).toMatch(/Permisos vigentes:\n {2}x hasta .+\n {4}7 usos\/h\n/);
  });

  it('la ayuda describe santo politica y el uso cada 20 segundos', async () => {
    const r = await correr(['ayuda']);
    expect(r.salida).toContain('santo politica <alias>');
    expect(r.salida).toContain('--siempre-telefono');
    expect(r.salida).toMatch(/un uso cada 20 segundos/);
  });

  describe('olvidar el ultimo telefono', () => {
    async function conSiempre(): Promise<string> {
      await preparar();
      await agregarHttp('x');
      const id = telefonoFalso();
      await ponerSiempre('x');
      return id;
    }
    const telefonosEnDisco = () => (JSON.parse(readFileSync(join(dir, 'telefonos.json'), 'utf8')) as unknown[]).length;

    it('responde n: avisa cuales quedan sin uso y no manda olvidar', async () => {
      const id = await conSiempre();
      const r = await correr(['olvidar', id], { ocultos: [FRASE], preguntas: ['n'] });
      expect(r.codigo).toBe(1);
      expect(r.hechas).toEqual([FRASE_PEDIDA, 'pregunta:¿Continuar? (s/N) ']);
      expect(r.salida).toContain('«x»');
      expect(r.salida + r.error).toMatch(/sin poder usarse|no se podrán usar/);
      expect(telefonosEnDisco()).toBe(1);
    });

    it('enter vacio tambien cancela', async () => {
      const id = await conSiempre();
      const r = await correr(['olvidar', id], { ocultos: [FRASE], preguntas: [''] });
      expect(r.codigo).toBe(1);
      expect(telefonosEnDisco()).toBe(1);
    });

    it('responde s: olvida el telefono', async () => {
      const id = await conSiempre();
      const r = await correr(['olvidar', id], { ocultos: [FRASE], preguntas: ['s'] });
      expect(r.codigo).toBe(0);
      expect(r.salida).toContain('olvidado');
      expect(telefonosEnDisco()).toBe(0);
    });

    describe('con la boveda bloqueada', () => {
      const AVISO_BLOQUEADA = /bóveda bloqueada no se puede comprobar/;

      it('ultimo telefono, responde n: avisa que no se pudo comprobar y no olvida', async () => {
        const id = await conSiempre();
        expect((await correr(['bloquear'])).codigo).toBe(0);
        const antes = readFileSync(join(dir, 'telefonos.json'), 'utf8');
        const r = await correr(['olvidar', id], { ocultos: [FRASE], preguntas: ['n'] });
        expect(r.codigo).toBe(1);
        expect(r.salida).toMatch(AVISO_BLOQUEADA);
        expect(r.hechas).toEqual([FRASE_PEDIDA, 'pregunta:¿Continuar? (s/N) ']);
        expect(readFileSync(join(dir, 'telefonos.json'), 'utf8')).toBe(antes);
      });

      it('ultimo telefono, responde s: sigue y olvida', async () => {
        const id = await conSiempre();
        await correr(['bloquear']);
        const r = await correr(['olvidar', id], { ocultos: [FRASE], preguntas: ['s'] });
        expect(r.codigo).toBe(0);
        expect(r.salida).toMatch(AVISO_BLOQUEADA);
        expect(r.salida).toContain('olvidado');
        expect(telefonosEnDisco()).toBe(0);
      });

      it('no es el ultimo: no pregunta nada', async () => {
        const id = await conSiempre();
        const dos = JSON.parse(readFileSync(join(dir, 'telefonos.json'), 'utf8')) as { id: string }[];
        writeFileSync(join(dir, 'telefonos.json'), JSON.stringify([...dos, { ...dos[0]!, id: 'otroTelefono2', buzonTel: 'buzon2' }]), { mode: 0o600 });
        await correr(['bloquear']);
        const r = await correr(['olvidar', id], { ocultos: [FRASE] });
        expect(r.codigo).toBe(0);
        expect(r.hechas).toEqual([FRASE_PEDIDA]);
        expect(telefonosEnDisco()).toBe(1);
      });
    });

    it('frase equivocada: muestra el error del agente, sale con 1 y no olvida', async () => {
      const id = await conSiempre();
      const r = await correr(['olvidar', id], { ocultos: ['frase equivocada!!'] });
      expect(r.codigo).toBe(1);
      expect(r.error).not.toBe('');
      expect(r.hechas).toEqual([FRASE_PEDIDA]);
      expect(telefonosEnDisco()).toBe(1);
    });

    it('sin credenciales con siempre no pregunta nada', async () => {
      await preparar();
      await agregarHttp('x');
      const id = telefonoFalso();
      const r = await correr(['olvidar', id], { ocultos: [FRASE] });
      expect(r.codigo).toBe(0);
      expect(r.hechas).toEqual([FRASE_PEDIDA]);
    });
  });
});
