// La libreria PHP (librerias/php/Secreto.php) contra un agente de prueba real, con el php de la linea de comandos.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';

const LIBRERIA = fileURLToPath(new URL('../../librerias/php/Secreto.php', import.meta.url));
const FIJO = fileURLToPath(new URL('./fijos/secreto-prueba.php', import.meta.url));
// el php de la linea de comandos: el del PATH o los lugares de siempre; sin ninguno, estas pruebas se saltan
const PHP = ['php', '/usr/local/bin/php', '/opt/cpanel/ea-php82/root/usr/bin/php'].find((p) => {
  const r = spawnSync(p, ['-r', 'echo PHP_MAJOR_VERSION;'], { encoding: 'utf8' });
  return r.status === 0 && Number(r.stdout) >= 8;
});

// sin esto, el php de algunos servidores deja un archivo error_log en la carpeta desde la que corre
const SIN_REGISTRO = ['-d', 'log_errors=0'];

const FRASE = 'frase de prueba larga';
const VALOR = 'clave de programa inventada: ñ "comillas" \\ y más 123';
const HTTP = 'tok-secreto-inventado-98765';

let dir: string;
let socket: string;
let agente: Agente | undefined;
let falso: Server | undefined;
const salidas: string[] = [];

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };
const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(socket, p as Pedido);

type Paso = { valor?: string | null; ok?: boolean; clave?: string; mensaje?: string; esRuntime?: boolean; texto?: string; traza?: string };

// asincrono: el agente vive en este mismo proceso y tiene que poder responder mientras php corre
function php(pasos: string[], entorno: Record<string, string> = {}): Promise<Paso[]> {
  return new Promise((res, rej) => {
    execFile(PHP!, [...SIN_REGISTRO, '-d', 'display_errors=stderr', FIJO, LIBRERIA, ...pasos], { env: { PATH: process.env.PATH ?? '', SANTO_SOCKET: socket, ...entorno }, timeout: 20_000 }, (err, stdout, stderr) => {
      salidas.push(stdout, stderr);
      if (err) return rej(new Error(`php fallo: ${err.message}\n${stderr}`));
      if (stderr !== '') return rej(new Error(`php escribio en stderr: ${stderr}`));
      res(JSON.parse(stdout) as Paso[]);
    });
  });
}

/** Un agente falso: a cada conexion le hace lo que diga `f`. */
async function agenteFalso(f: (s: Socket) => void): Promise<string> {
  const ruta = join(dir, 'falso.sock');
  falso = createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => f(s));
  });
  await new Promise<void>((r) => falso!.listen(ruta, r));
  return ruta;
}

const entregas = () => leerRegistro(join(dir, 'registro.jsonl'), 100_000).filter((f) => f.uso === 'entregar' && f.resultado === 'ok').length;

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-php-'));
  socket = join(dir, 'a.sock');
  agente = new Agente({
    rutas: { estado: dir, boveda: join(dir, 'boveda.syb'), registro: join(dir, 'registro.jsonl'), socket, dispositivo: join(dir, 'dispositivo.json'), telefonos: join(dir, 'telefonos.json'), relevo: 'http://127.0.0.1:9' },
    ejecutores,
  });
  await agente.escuchar();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'tienda-db', tipo: 'programa', secreto: VALOR } })).ok).toBe(true);
  expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'api', tipo: 'http', secreto: HTTP, plantilla: { base: 'https://ejemplo.test', auth: { forma: 'bearer' } } } })).ok).toBe(true);
});

afterEach(async () => {
  await agente?.cerrar();
  agente = undefined;
  if (falso) await new Promise<void>((r) => falso!.close(() => r()));
  falso = undefined;
  rmSync(dir, { recursive: true, force: true });
  salidas.length = 0;
});

describe.skipIf(PHP === undefined)('libreria PHP: Secreto', () => {
  it('el archivo es PHP valido, estricto, con su espacio de nombres y sin dependencias', async () => {
    const lint = spawnSync(PHP!, [...SIN_REGISTRO, '-l', LIBRERIA], { encoding: 'utf8' });
    expect(lint.status).toBe(0);
    const fuente = readFileSync(LIBRERIA, 'utf8');
    expect(fuente.startsWith('<?php\n')).toBe(true);
    expect(fuente).toContain('declare(strict_types=1);');
    expect(fuente).toContain('namespace SantoYSena;');
    const codigo = fuente.split('\n').filter((l) => !/^\s*(\/?\*|\/\/)/.test(l)).join('\n');
    expect(codigo).not.toMatch(/\b(require|include)(_once)?\b/);
    // nada posterior a PHP 8.0
    expect(fuente).not.toMatch(/\breadonly\b|\benum\b|\): never\b|#\[\\?SensitiveParameter/);
    // cargarla no imprime nada
    const sola = spawnSync(PHP!, [...SIN_REGISTRO, '-d', 'display_errors=1', '-r', 'require $argv[1]; echo class_exists("SantoYSena\\\\Secreto") && class_exists("SantoYSena\\\\ErrorSecreto") ? "ok" : "no";', LIBRERIA], { encoding: 'utf8' });
    expect(sola.stdout).toBe('ok');
    expect(sola.stderr).toBe('');
  });

  it('get devuelve el valor exacto, pide una sola vez por proceso y olvidar hace que pida de nuevo', async () => {
    const r = await php(['get:tienda-db', 'get:tienda-db', 'intentar:tienda-db']);
    expect(r).toEqual([{ valor: VALOR }, { valor: VALOR }, { valor: VALOR }]);
    expect(entregas()).toBe(1);
    const r2 = await php(['get:tienda-db', 'olvidar', 'get:tienda-db']);
    expect(r2).toEqual([{ valor: VALOR }, { ok: true }, { valor: VALOR }]);
    expect(entregas()).toBe(3);
  });

  it('un alias que no existe y uno de otro tipo: ErrorSecreto con clave no-existe; intentar da null', async () => {
    const r = await php(['get:nadie', 'get:api', 'intentar:nadie', 'intentar:api']);
    expect(r[0]).toMatchObject({ clave: 'no-existe', esRuntime: true });
    expect(r[0]!.mensaje).toContain('«nadie»');
    expect(r[0]!.mensaje).toContain('santo agregar programa nadie');
    expect(r[1]).toMatchObject({ clave: 'no-existe' });
    expect(r[1]!.mensaje).toBe(r[0]!.mensaje!.replaceAll('nadie', 'api'));
    expect(r[2]).toEqual({ valor: null });
    expect(r[3]).toEqual({ valor: null });
    expect(JSON.stringify(r)).not.toContain(HTTP);
  });

  it('pausada y demasiadas llegan con su clave', async () => {
    expect((await op({ op: 'pausar', alias: 'tienda-db' })).ok).toBe(true);
    const r = await php(['get:tienda-db', 'intentar:tienda-db']);
    expect(r[0]).toMatchObject({ clave: 'pausada' });
    expect(r[0]!.mensaje).toContain('santo reanudar tienda-db');
    expect(r[1]).toEqual({ valor: null });
    const ruta = await agenteFalso((s) => s.end('{"ok":false,"error":"demasiadas","mensaje":"x"}\n'));
    expect((await php(['get:tienda-db'], { SANTO_SOCKET: ruta }))[0]).toMatchObject({ clave: 'demasiadas' });
  });

  it('el alias se valida antes de mandarlo: no llega nada al agente y el mensaje no lo repite', async () => {
    const malos = ['', 'Tienda', 'a.b', '-a', 'a b', 'a'.repeat(65), 'una-clave-pegada-por-error-AQUI', 'x\ny'];
    const r = await php(malos.map((a) => `get:${a}`));
    for (const [i, x] of r.entries()) {
      expect(x.clave).toBe('alias-invalido');
      if (malos[i] !== '') expect(x.mensaje).not.toContain(malos[i]);
    }
    expect((await php(['intentar:Tienda']))[0]).toEqual({ valor: null });
    expect(leerRegistro(join(dir, 'registro.jsonl'), 1000).filter((f) => f.uso === 'entregar')).toEqual([]);
  });

  it('socket ausente: clave sin-agente, sin avisos de PHP', async () => {
    const r = await php(['get:tienda-db', 'intentar:tienda-db'], { SANTO_SOCKET: join(dir, 'no-hay.sock') });
    expect(r[0]).toMatchObject({ clave: 'sin-agente' });
    expect(r[0]!.mensaje).toContain(join(dir, 'no-hay.sock'));
    expect(r[1]).toEqual({ valor: null });
  });

  it('sin SANTO_SOCKET usa /run/santo/agente.sock', async () => {
    const fuente = readFileSync(LIBRERIA, 'utf8');
    expect(fuente).toContain("'/run/santo/agente.sock'");
    expect(fuente).toContain("getenv('SANTO_SOCKET')");
  });

  it('respuesta cortada, que no es JSON o con forma rara: clave protocolo y el mensaje no trae lo recibido', async () => {
    const SECRETO_A_MEDIAS = Buffer.from('valor-secreto-a-medias-inventado').toString('base64');
    const casos = [
      `{"ok":true,"valor":"${SECRETO_A_MEDIAS}`,
      `esto no es json ${SECRETO_A_MEDIAS}\n`,
      `{"ok":true,"valor":"***${SECRETO_A_MEDIAS}"}\n`,
      `{"ok":true,"valor":7}\n`,
      `["${SECRETO_A_MEDIAS}"]\n`,
      `{"ok":false,"error":"${SECRETO_A_MEDIAS}","mensaje":"${SECRETO_A_MEDIAS}"}\n`,
      `{"t":"respuesta","ok":false,"mensaje":"Pedido inválido ${SECRETO_A_MEDIAS}"}\n`,
      '',
    ];
    let n = 0;
    const ruta = await agenteFalso((s) => s.end(casos[n++] ?? ''));
    for (let i = 0; i < casos.length; i++) {
      const r = (await php(['get:tienda-db'], { SANTO_SOCKET: ruta }))[0]!;
      expect(r.clave, `caso ${i}`).toBe('protocolo');
      expect(JSON.stringify(r)).not.toContain(SECRETO_A_MEDIAS);
      expect(JSON.stringify(r)).not.toContain('valor-secreto-a-medias');
    }
  });

  it('un agente que no responde: clave tiempo a los 3 s', async () => {
    const ruta = await agenteFalso(() => {});
    const t0 = Date.now();
    const r = (await php(['get:tienda-db'], { SANTO_SOCKET: ruta }))[0]!;
    const ms = Date.now() - t0;
    expect(r.clave).toBe('tiempo');
    expect(ms).toBeGreaterThanOrEqual(2900);
    expect(ms).toBeLessThan(10_000);
  }, 30_000);

  it('ningun mensaje de error, texto de la excepcion ni traza lleva el valor', async () => {
    // el valor esta en memoria del proceso cuando fallan los demas pedidos
    const r = await php(['get:tienda-db', 'get:nadie', 'get:Mal', 'get:api']);
    expect(r[0]).toEqual({ valor: VALOR });
    const resto = JSON.stringify(r.slice(1));
    for (const v of [VALOR, Buffer.from(VALOR).toString('base64'), 'clave de programa inventada']) expect(resto).not.toContain(v);
  });

  it('un valor grande (256 KiB) llega entero', async () => {
    const grande = 'x'.repeat(256 * 1024);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'grande', tipo: 'programa', secreto: grande } })).ok).toBe(true);
    const r = await new Promise<string>((res, rej) => {
      execFile(PHP!, [...SIN_REGISTRO, '-r', 'require $argv[1]; echo strlen(SantoYSena\\Secreto::get("grande")), ":", md5(SantoYSena\\Secreto::get("grande"));', LIBRERIA], { env: { PATH: process.env.PATH ?? '', SANTO_SOCKET: socket } }, (e, so) => (e ? rej(e) : res(so)));
    });
    const { createHash } = await import('node:crypto');
    expect(r).toBe(`${grande.length}:${createHash('md5').update(grande).digest('hex')}`);
  });
});
