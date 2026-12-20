// La libreria Node (librerias/node/secreto.mjs) contra un agente de prueba real.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createServer, type Server, type Socket } from 'node:net';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro, type FilaRegistro } from '../src/registro.js';
import { secreto, intentar, olvidar, ErrorSecreto } from '../../librerias/node/secreto.mjs';

const LIBRERIA = fileURLToPath(new URL('../../librerias/node/secreto.mjs', import.meta.url));
const FRASE = 'frase de prueba larga';
const VALOR = 'clave de programa inventada: ñ "comillas" \\ y más 123';
const HTTP = 'tok-secreto-inventado-98765';

let dir: string;
let socket: string;
let agente: Agente | undefined;
let falso: Server | undefined;
const previo = process.env.SANTO_SOCKET;

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };
const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(socket, p as Pedido);
// cuantas entregas hizo el agente: el registro las agrega por minuto (una fila con `veces` resume las que siguen a la
// primera), y pedir `registro` hace que escriba lo que tenga contado
const entregas = async (): Promise<number> =>
  ((await op({ op: 'registro', ultimos: 100_000 })) as unknown as { datos: FilaRegistro[] }).datos
    .filter((f) => f.uso === 'entregar' && f.resultado === 'ok')
    .reduce((n, f) => n + (f.veces ?? 1), 0);

async function agenteFalso(f: (s: Socket) => void): Promise<void> {
  const ruta = join(dir, 'falso.sock');
  falso = createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => f(s));
  });
  await new Promise<void>((r) => falso!.listen(ruta, r));
  process.env.SANTO_SOCKET = ruta;
}

/** El error que lanza `secreto(alias)`; falla si no lanza. */
async function errorDe(alias: string): Promise<ErrorSecreto> {
  try {
    await secreto(alias);
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorSecreto);
    expect(e).toBeInstanceOf(Error);
    return e as ErrorSecreto;
  }
  throw new Error('no lanzo');
}

const todoDe = (e: ErrorSecreto) => JSON.stringify([e.message, e.clave, e.stack, String(e), { ...e }, (e as { cause?: unknown }).cause ?? null]);

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-node-'));
  socket = join(dir, 'a.sock');
  process.env.SANTO_SOCKET = socket;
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
  olvidar();
  await agente?.cerrar();
  agente = undefined;
  if (falso) await new Promise<void>((r) => falso!.close(() => r()));
  falso = undefined;
  rmSync(dir, { recursive: true, force: true });
  if (previo === undefined) delete process.env.SANTO_SOCKET;
  else process.env.SANTO_SOCKET = previo;
});

describe('libreria Node: secreto', () => {
  it('es un modulo ESM sin dependencias: solo importa de node:', () => {
    const fuente = readFileSync(LIBRERIA, 'utf8');
    const codigo = fuente.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const importados = [...codigo.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|\brequire\(/g)].map((m) => m[1] ?? m[2] ?? 'require');
    expect(importados.length).toBeGreaterThan(0);
    for (const m of importados) expect(m).toMatch(/^node:/);
    expect(fuente).toContain("'/run/santo/agente.sock'");
    expect(fuente).toContain('process.env.SANTO_SOCKET');
  });

  it('secreto devuelve el valor exacto, pide una sola vez por proceso y olvidar hace que pida de nuevo', async () => {
    expect(await secreto('tienda-db')).toBe(VALOR);
    expect(await secreto('tienda-db')).toBe(VALOR);
    expect(await intentar('tienda-db')).toBe(VALOR);
    expect(await entregas()).toBe(1);
    olvidar();
    expect(await secreto('tienda-db')).toBe(VALOR);
    expect(await entregas()).toBe(2);
  });

  it('varios pedidos a la vez del mismo alias comparten una sola peticion', async () => {
    const r = await Promise.all([secreto('tienda-db'), secreto('tienda-db'), intentar('tienda-db'), secreto('tienda-db')]);
    expect(r).toEqual([VALOR, VALOR, VALOR, VALOR]);
    expect(await entregas()).toBe(1);
  });

  it('corre en un proceso node aparte, importada por su ruta', async () => {
    const guion = `import { secreto, intentar } from ${JSON.stringify(LIBRERIA)}; const v = await secreto('tienda-db'); process.stdout.write(JSON.stringify([v, await intentar('nadie')]));`;
    const salida = await new Promise<string>((res, rej) => {
      execFile(process.execPath, ['--input-type=module', '-e', guion], { env: { SANTO_SOCKET: socket }, timeout: 20_000 }, (e, so, se) => (e || se ? rej(e ?? new Error(se)) : res(so)));
    });
    expect(JSON.parse(salida)).toEqual([VALOR, null]);
  });

  it('un alias que no existe y uno de otro tipo: ErrorSecreto con clave no-existe; intentar da null', async () => {
    const a = await errorDe('nadie');
    const b = await errorDe('api');
    expect(a.clave).toBe('no-existe');
    expect(a.name).toBe('ErrorSecreto');
    expect(a.message).toContain('santo agregar programa nadie');
    expect(b.clave).toBe('no-existe');
    expect(b.message).toBe(a.message.replaceAll('nadie', 'api'));
    expect(await intentar('nadie')).toBeNull();
    expect(await intentar('api')).toBeNull();
    expect(todoDe(b)).not.toContain(HTTP);
    // un fallo no queda guardado: cuando la credencial aparece, se entrega
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'nadie', tipo: 'programa', secreto: 'ya-esta' } })).ok).toBe(true);
    expect(await secreto('nadie')).toBe('ya-esta');
  });

  it('pausada llega con su clave; una clave que el agente no usa (como la vieja «demasiadas») es protocolo', async () => {
    expect((await op({ op: 'pausar', alias: 'tienda-db' })).ok).toBe(true);
    const e = await errorDe('tienda-db');
    expect(e.clave).toBe('pausada');
    expect(e.message).toContain('santo reanudar tienda-db');
    await agenteFalso((s) => s.end('{"ok":false,"error":"demasiadas","mensaje":"x"}\n'));
    expect((await errorDe('tienda-db')).clave).toBe('protocolo');
    expect(readFileSync(LIBRERIA, 'utf8')).not.toContain('demasiadas');
    expect(readFileSync(LIBRERIA.replace(/\.mjs$/, '.d.mts'), 'utf8')).not.toContain('demasiadas');
  });

  it('el alias se valida antes de mandarlo: no llega nada al agente y el mensaje no lo repite', async () => {
    for (const malo of ['', 'Tienda', 'a.b', '-a', 'a b', 'a'.repeat(65), 'una-clave-pegada-por-error-AQUI', 'x\ny', 7, null, undefined, {}]) {
      const e = await errorDe(malo as string);
      expect(e.clave).toBe('alias-invalido');
      if (typeof malo === 'string' && malo !== '') expect(e.message).not.toContain(malo);
    }
    expect(await intentar('Tienda')).toBeNull();
    expect(leerRegistro(join(dir, 'registro.jsonl'), 1000).filter((f) => f.uso === 'entregar')).toEqual([]);
  });

  it('socket ausente: clave sin-agente', async () => {
    process.env.SANTO_SOCKET = join(dir, 'no-hay.sock');
    const e = await errorDe('tienda-db');
    expect(e.clave).toBe('sin-agente');
    expect(e.message).toContain(join(dir, 'no-hay.sock'));
    expect(await intentar('tienda-db')).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)('socket que existe pero no se puede abrir (falta el grupo): clave sin-permiso, y el mensaje nombra el grupo', async () => {
    await agenteFalso((s) => s.end('{"ok":true,"valor":"eA=="}\n'));
    const ruta = process.env.SANTO_SOCKET!;
    chmodSync(ruta, 0);
    const e = await errorDe('tienda-db');
    expect(e.clave).toBe('sin-permiso');
    expect(e.message).toContain('santo-uso');
    expect(e.message).toContain(ruta);
    expect(e.message).toContain('/proc/');
    expect(await intentar('tienda-db')).toBeNull();
    expect(readFileSync(LIBRERIA.replace(/\.mjs$/, '.d.mts'), 'utf8')).toContain("'sin-permiso'");
  });

  it('respuesta cortada, que no es JSON o con forma rara: clave protocolo y nada de lo recibido en el error', async () => {
    const SECRETO_A_MEDIAS = Buffer.from('valor-secreto-a-medias-inventado').toString('base64');
    const casos = [
      `{"ok":true,"valor":"${SECRETO_A_MEDIAS}`,
      `esto no es json ${SECRETO_A_MEDIAS}\n`,
      `{"ok":true,"valor":"***${SECRETO_A_MEDIAS}"}\n`,
      `{"ok":true,"valor":7}\n`,
      `["${SECRETO_A_MEDIAS}"]\n`,
      `{"ok":false,"error":"${SECRETO_A_MEDIAS}","mensaje":"${SECRETO_A_MEDIAS}"}\n`,
      `{"t":"respuesta","ok":false,"mensaje":"Pedido inválido ${SECRETO_A_MEDIAS}"}\n`,
      'null\n',
      '',
    ];
    let n = 0;
    await agenteFalso((s) => s.end(casos[n++] ?? ''));
    for (let i = 0; i < casos.length; i++) {
      const e = await errorDe('tienda-db');
      expect(e.clave, `caso ${i}`).toBe('protocolo');
      expect(todoDe(e)).not.toContain(SECRETO_A_MEDIAS);
      expect(todoDe(e)).not.toContain('valor-secreto-a-medias');
    }
  });

  it('una respuesta sin fin de linea que no para: se corta en el tope, clave protocolo', async () => {
    await agenteFalso((s) => {
      const trozo = 'a'.repeat(64 * 1024);
      const seguir = () => {
        while (!s.destroyed && s.write(trozo));
      };
      s.on('drain', seguir);
      seguir();
    });
    expect((await errorDe('tienda-db')).clave).toBe('protocolo');
  }, 20_000);

  it('un agente que no responde: clave tiempo a los 3 s', async () => {
    await agenteFalso(() => {});
    const t0 = Date.now();
    const e = await errorDe('tienda-db');
    const ms = Date.now() - t0;
    expect(e.clave).toBe('tiempo');
    expect(ms).toBeGreaterThanOrEqual(2900);
    expect(ms).toBeLessThan(10_000);
  }, 30_000);

  it('ningun error lleva el valor, aunque ya este en memoria', async () => {
    expect(await secreto('tienda-db')).toBe(VALOR);
    for (const alias of ['nadie', 'Mal', 'api']) {
      const t = todoDe(await errorDe(alias));
      for (const v of [VALOR, JSON.stringify(VALOR).slice(1, -1), Buffer.from(VALOR).toString('base64'), 'clave de programa inventada']) expect(t).not.toContain(v);
    }
  });

  it('un valor grande (256 KiB) llega entero', async () => {
    const grande = 'x'.repeat(256 * 1024);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'grande', tipo: 'programa', secreto: grande } })).ok).toBe(true);
    expect(await secreto('grande')).toBe(grande);
  });
});
