// La libreria PHP (librerias/php/Secreto.php) contra un agente de prueba real, con el php de la linea de comandos.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, chmodSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro, type FilaRegistro } from '../src/registro.js';

const LIBRERIA = fileURLToPath(new URL('../../librerias/php/Secreto.php', import.meta.url));
const FIJO = fileURLToPath(new URL('./fijos/secreto-prueba.php', import.meta.url));
// el php de la linea de comandos: el del PATH o los lugares de siempre; sin ninguno, estas pruebas se saltan
const version = (p: string): number => {
  const r = spawnSync(p, ['-d', 'log_errors=0', '-r', 'echo PHP_VERSION_ID;'], { encoding: 'utf8' });
  return r.status === 0 ? Number(r.stdout) : NaN;
};
// la libreria pide PHP 8.2 o superior
const PHP = ['php', '/usr/local/bin/php', '/opt/cpanel/ea-php82/root/usr/bin/php', '/opt/cpanel/ea-php83/root/usr/bin/php'].find((p) => version(p) >= 80200);
// un php anterior a 8.2, si el servidor tiene alguno: para probar que la libreria se niega a cargar
const PHP_VIEJO = ['74', '80', '81'].flatMap((v) => [`/opt/cpanel/ea-php${v}/root/usr/bin/php`, `/opt/alt/php${v}/usr/bin/php`, `/usr/bin/php${v[0]}.${v[1]}`]).find((p) => existsSync(p) && version(p) < 80200);
const CON_SQLITE = PHP !== undefined && spawnSync(PHP, ['-d', 'log_errors=0', '-r', 'echo in_array("sqlite", PDO::getAvailableDrivers(), true) ? "si" : "no";'], { encoding: 'utf8' }).stdout === 'si';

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

type Paso = { valor?: string | null; ok?: boolean; clave?: string; mensaje?: string; esRuntime?: boolean; texto?: string; traza?: string; pdo?: string; modo?: number; errorPdo?: string; clase?: string; previa?: boolean; codigo?: number | string };

// asincrono: el agente vive en este mismo proceso y tiene que poder responder mientras php corre
function php(pasos: string[], entorno: Record<string, string> = {}): Promise<Paso[]> {
  return new Promise((res, rej) => {
    execFile(PHP!, [...SIN_REGISTRO, '-d', 'display_errors=stderr', '-d', 'zend.exception_ignore_args=0', FIJO, LIBRERIA, ...pasos], { env: { PATH: process.env.PATH ?? '', SANTO_SOCKET: socket, ...entorno }, timeout: 20_000 }, (err, stdout, stderr) => {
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

// cuantas entregas hizo el agente: el registro las agrega por minuto (una fila con `veces` resume las que siguen a la
// primera), y pedir `registro` hace que escriba lo que tenga contado
const entregas = async (): Promise<number> =>
  ((await op({ op: 'registro', ultimos: 100_000 })) as unknown as { datos: FilaRegistro[] }).datos
    .filter((f) => f.uso === 'entregar' && f.resultado === 'ok')
    .reduce((n, f) => n + (f.veces ?? 1), 0);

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
    // pide PHP 8.2 al cargar (antes de 8.2 la traza de un PDO que falla lleva la clave) y lo dice en su cabecera
    expect(fuente).toContain('PHP 8.2 o superior');
    expect(codigo).toMatch(/PHP_VERSION_ID < 80200/);
    // su sintaxis la entiende un PHP 7.4: asi el error que ve quien la carga en uno viejo es el nuestro, no uno de sintaxis
    expect(codigo).not.toMatch(/\breadonly\b|\benum\b|\): never\b|\bmatch\s*\(|\?->|\): static\b|\): mixed\b/);
    // cargarla no imprime nada
    const sola = spawnSync(PHP!, [...SIN_REGISTRO, '-d', 'display_errors=1', '-r', 'require $argv[1]; echo class_exists("SantoYSena\\\\Secreto") && class_exists("SantoYSena\\\\ErrorSecreto") ? "ok" : "no";', LIBRERIA], { encoding: 'utf8' });
    expect(sola.stdout).toBe('ok');
    expect(sola.stderr).toBe('');
  });

  it.skipIf(PHP_VIEJO === undefined)('con un PHP anterior a 8.2 se niega a cargar y dice por que', () => {
    const r = spawnSync(PHP_VIEJO!, [...SIN_REGISTRO, '-d', 'display_errors=stderr', '-r', 'try { require $argv[1]; echo "cargo"; } catch (\\Throwable $e) { echo get_class($e), "|", $e->getMessage(); }', LIBRERIA], { encoding: 'utf8' });
    expect(r.stdout).toContain('RuntimeException|');
    expect(r.stdout).toContain('necesita PHP 8.2 o superior');
  });

  it('get devuelve el valor exacto, pide una sola vez por proceso y olvidar hace que pida de nuevo', async () => {
    const r = await php(['get:tienda-db', 'get:tienda-db', 'intentar:tienda-db']);
    expect(r).toEqual([{ valor: VALOR }, { valor: VALOR }, { valor: VALOR }]);
    expect(await entregas()).toBe(1);
    const r2 = await php(['get:tienda-db', 'olvidar', 'get:tienda-db']);
    expect(r2).toEqual([{ valor: VALOR }, { ok: true }, { valor: VALOR }]);
    expect(await entregas()).toBe(3);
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

  it('pausada llega con su clave; una clave que el agente no usa (como la vieja «demasiadas») es protocolo', async () => {
    expect((await op({ op: 'pausar', alias: 'tienda-db' })).ok).toBe(true);
    const r = await php(['get:tienda-db', 'intentar:tienda-db']);
    expect(r[0]).toMatchObject({ clave: 'pausada' });
    expect(r[0]!.mensaje).toContain('santo reanudar tienda-db');
    expect(r[1]).toEqual({ valor: null });
    const ruta = await agenteFalso((s) => s.end('{"ok":false,"error":"demasiadas","mensaje":"x"}\n'));
    expect((await php(['get:tienda-db'], { SANTO_SOCKET: ruta }))[0]).toMatchObject({ clave: 'protocolo' });
    expect(readFileSync(LIBRERIA, 'utf8')).not.toContain('demasiadas');
  });

  it('cada proceso (cada peticion web) pide por su cuenta: muchas seguidas no se quedan sin clave', async () => {
    const antes = await entregas();
    let n = 0;
    for (let i = 0; i < 6; i++) n += (await php(['get:tienda-db']))[0]!.valor === VALOR ? 1 : 0;
    expect(n).toBe(6);
    expect(await entregas()).toBe(antes + 6);
  }, 30_000);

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

  it.skipIf(process.getuid?.() === 0)('socket que existe pero no se puede abrir (falta el grupo): clave sin-permiso, y el mensaje nombra el grupo', async () => {
    const ruta = await agenteFalso((s) => s.end('{"ok":true,"valor":"eA=="}\n'));
    chmodSync(ruta, 0);
    const r = await php(['get:tienda-db', 'intentar:tienda-db'], { SANTO_SOCKET: ruta });
    expect(r[0]).toMatchObject({ clave: 'sin-permiso', esRuntime: true });
    expect(r[0]!.mensaje).toContain('santo-uso');
    expect(r[0]!.mensaje).toContain(ruta);
    expect(r[0]!.mensaje).toContain('/proc/');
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

  it.skipIf(!CON_SQLITE)('Secreto::pdo conecta con la clave del alias sin que el valor pase por el codigo de quien llama', async () => {
    const r = await php(['pdo:tienda-db|sqlite::memory:']);
    // errores como excepciones por defecto (PDO::ERRMODE_EXCEPTION = 2)
    expect(r).toEqual([{ pdo: '1', modo: 2 }]);
    expect(await entregas()).toBe(1);
  });

  it.skipIf(!CON_SQLITE)('Secreto::pdo: si la conexion falla, relanza una PDOException nueva, sin la anterior y sin la clave en mensaje ni traza', async () => {
    const r = await php(['pdo:tienda-db|sqlite:/no/existe/esta/carpeta/x.db', 'pdo:tienda-db|controlador-que-no-existe:x']);
    for (const x of r) {
      expect(x.clase).toBe('PDOException');
      expect(x.previa).toBe(false);
      expect(typeof x.errorPdo).toBe('string');
      expect(x.errorPdo).not.toBe('');
    }
    const todo = JSON.stringify(r);
    for (const v of [VALOR, Buffer.from(VALOR).toString('base64'), 'clave de programa inventada']) expect(todo).not.toContain(v);
    // la traza nombra a Secreto::pdo con sus argumentos (dsn, usuario, alias): ahi no hay clave
    expect(r[0]!.traza).toContain('tienda-db');
  });

  it('Secreto::pdo: sin la credencial lanza ErrorSecreto, como get', async () => {
    const r = await php(['pdo:nadie|sqlite::memory:']);
    expect(r[0]).toMatchObject({ clave: 'no-existe' });
  });

  it('las pruebas no dejan un error_log en el arbol', () => {
    for (const d of ['.', './test', './test/fijos', '../librerias/php']) {
      expect(readdirSync(fileURLToPath(new URL(`../${d}/`, import.meta.url))).includes('error_log')).toBe(false);
    }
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
