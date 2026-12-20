import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ejecutarHttp } from '../src/usos/http.js';
import type { Entrada, PlantillaHttp } from '../src/boveda.js';
import type { FlujoUso } from '../src/agente.js';

const CLAVE = 'clave-http-inventada-9876';
type Visto = { metodo: string; url: string; cab: IncomingMessage['headers']; cuerpo: string };

let srv: Server;
let puerto = 0;
let vistos: Visto[] = [];
let otro: Server;
let puertoOtro = 0;
let vistosOtro: Visto[] = [];

function crear(lista: () => Visto[], extra: (u: string) => { estado: number; loc?: string } | undefined): Server {
  return createServer((req, res) => {
    const trozos: Buffer[] = [];
    req.on('data', (b: Buffer) => trozos.push(b));
    req.on('end', () => {
      lista().push({ metodo: req.method!, url: req.url!, cab: req.headers, cuerpo: Buffer.concat(trozos).toString() });
      const r = extra(req.url!);
      if (r?.loc) { res.writeHead(r.estado, { location: r.loc }); res.end(); return; }
      res.writeHead(r?.estado ?? 200, { 'content-type': 'text/plain' });
      res.end(req.method === 'HEAD' ? undefined : 'cuerpo-ok');
    });
  });
}

beforeAll(async () => {
  otro = crear(() => vistosOtro, () => undefined);
  await new Promise<void>((r) => otro.listen(0, '127.0.0.1', r));
  puertoOtro = (otro.address() as AddressInfo).port;
  srv = crear(() => vistos, (u) => {
    if (u.startsWith('/api/ext')) return { estado: 302, loc: `http://127.0.0.1:${puertoOtro}/api/x` };
    if (u.startsWith('/api/fuera')) return { estado: 302, loc: '/otro/x' };
    if (u.startsWith('/api/dentro')) return { estado: 302, loc: '/api/ok' };
    if (u.startsWith('/api/bucle')) return { estado: 302, loc: '/api/bucle' };
    if (u.startsWith('/api/p307')) return { estado: 307, loc: '/api/ok' };
    if (u.startsWith('/api/p303')) return { estado: 303, loc: '/api/ok' };
    if (u.startsWith('/api/404')) return { estado: 404 };
    return undefined;
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  puerto = (srv.address() as AddressInfo).port;
});
afterAll(async () => {
  await Promise.all([srv, otro].map((s) => new Promise<void>((r) => s.close(() => r()))));
});
beforeEach(() => { vistos = []; vistosOtro = []; });

const base = () => `http://127.0.0.1:${puerto}/api`;
const ent = (auth: PlantillaHttp['auth'] = { forma: 'bearer' }, b = base()): Entrada =>
  ({ alias: 'h', tipo: 'http', secreto: CLAVE, plantilla: { base: b, auth } });
const OPC = { permitirHttp: true };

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
const correr = (e: Entrada, args: string[], entrada: Uint8Array[] = []) => {
  const fl = flujo(entrada);
  return ejecutarHttp(e, args, fl.f, OPC).then((c) => ({ c, out: fl.out(), err: fl.err() }));
};

describe('formas de auth', () => {
  it('bearer', async () => {
    const r = await correr(ent({ forma: 'bearer' }), ['GET', '/api/x']);
    expect(r.c).toBe(0);
    expect(r.out).toBe('HTTP 200\ncuerpo-ok');
    expect(vistos[0]!.cab.authorization).toBe(`Bearer ${CLAVE}`);
  });
  it('basic', async () => {
    await correr(ent({ forma: 'basic', usuario: 'ana' }), ['GET', '/api/x']);
    expect(vistos[0]!.cab.authorization).toBe(`Basic ${Buffer.from(`ana:${CLAVE}`).toString('base64')}`);
  });
  it('cpanel', async () => {
    await correr(ent({ forma: 'cpanel', usuario: 'neri' }), ['GET', '/api/x']);
    expect(vistos[0]!.cab.authorization).toBe(`cpanel neri:${CLAVE}`);
  });
  it('cabecera', async () => {
    await correr(ent({ forma: 'cabecera', nombre: 'X-Api-Key' }), ['GET', '/api/x']);
    expect(vistos[0]!.cab['x-api-key']).toBe(CLAVE);
    expect(vistos[0]!.cab.authorization).toBeUndefined();
  });
  it('query', async () => {
    await correr(ent({ forma: 'query', parametro: 'key' }), ['GET', '/api/x?a=1']);
    expect(vistos[0]!.url).toBe(`/api/x?a=1&key=${CLAVE}`);
  });
  it('query reemplaza un parametro del mismo nombre puesto por el cliente', async () => {
    await correr(ent({ forma: 'query', parametro: 'key' }), ['GET', '/api/x?key=falso']);
    expect(vistos[0]!.url).toBe(`/api/x?key=${CLAVE}`);
  });
});

describe('metodos, cuerpo y salida', () => {
  it('POST con cuerpo desde la entrada', async () => {
    const r = await correr(ent(), ['POST', '/api/x', '--cuerpo', '-'], [Buffer.from('{"a":'), Buffer.from('1}')]);
    expect(r.c).toBe(0);
    expect(vistos[0]!.metodo).toBe('POST');
    expect(vistos[0]!.cuerpo).toBe('{"a":1}');
  });
  it('un corte mientras espera el cuerpo termina el uso (143) sin esperar la entrada', async () => {
    const ac = new AbortController();
    const out: Buffer[] = [];
    const f: FlujoUso = {
      entrada: (async function* () { await new Promise(() => undefined); yield new Uint8Array(0); })(),
      salida: (b) => out.push(Buffer.from(b)),
      error: () => undefined,
      senal: ac.signal,
    };
    const fin = ejecutarHttp(ent(), ['POST', '/api/x', '--cuerpo', '-'], f, OPC);
    setTimeout(() => ac.abort(), 30);
    const c = await Promise.race([fin, new Promise<string>((r) => setTimeout(() => r('colgado'), 1500))]);
    expect(c).toBe(143);
  });
  it('sin --cuerpo - no se lee la entrada', async () => {
    await correr(ent(), ['POST', '/api/x'], [Buffer.from('no')]);
    expect(vistos[0]!.cuerpo).toBe('');
  });
  it.each(['PUT', 'PATCH', 'DELETE'])('%s llega', async (m) => {
    await correr(ent(), [m, '/api/x']);
    expect(vistos[0]!.metodo).toBe(m);
  });
  it('HEAD imprime solo la linea de estado', async () => {
    const r = await correr(ent(), ['HEAD', '/api/x']);
    expect(r.out).toBe('HTTP 200\n');
    expect(vistos[0]!.metodo).toBe('HEAD');
  });
  it('estado no 2xx devuelve 1', async () => {
    const r = await correr(ent(), ['GET', '/api/404']);
    expect(r.c).toBe(1);
    expect(r.out.startsWith('HTTP 404\n')).toBe(true);
  });
  it('--salida se acepta e ignora', async () => {
    const r = await correr(ent(), ['GET', '/api/x', '--salida']);
    expect(r.c).toBe(0);
    expect(r.out).toBe('HTTP 200\ncuerpo-ok');
  });
  it('GET con --cuerpo se rechaza', async () => {
    const r = await correr(ent(), ['GET', '/api/x', '--cuerpo', '-']);
    expect(r.c).toBe(2);
    expect(vistos).toHaveLength(0);
  });
  it.each([['TRACE'], ['CONNECT'], ['get']])('metodo %s se rechaza', async (m) => {
    expect((await correr(ent(), [m!, '/api/x'])).c).toBe(2);
    expect(vistos).toHaveLength(0);
  });
  it('opcion desconocida o --cuerpo con archivo se rechaza', async () => {
    expect((await correr(ent(), ['GET', '/api/x', '--proxy', 'x'])).c).toBe(2);
    expect((await correr(ent(), ['POST', '/api/x', '--cuerpo', 'a.json'])).c).toBe(2);
    expect(vistos).toHaveLength(0);
  });
});

describe('rutas rechazadas sin enviar', () => {
  it.each([
    '/api/../etc', '/api/%2e%2e/x', '/api/%2E%2e/x', '/api/a/./b', '//otro-host/api/x', `http://127.0.0.1:${0}/api/x`,
    'https://evil.example/api/x', '/otro/x', '/apix', '/', '', 'api/x', '/api/x\\y', '/api/%zz', '/api/x\n', '/api/x#f',
  ])('%j', async (ruta) => {
    const r = await correr(ent(), ['GET', ruta]);
    expect(r.c).toBe(2);
    expect(vistos).toHaveLength(0);
    expect(vistosOtro).toHaveLength(0);
    expect(r.err).not.toContain(CLAVE);
  });
  it('la ruta exacta del prefijo y subrutas se aceptan', async () => {
    expect((await correr(ent(), ['GET', '/api'])).c).toBe(0);
    expect((await correr(ent(), ['GET', '/api/a/b?c=d'])).c).toBe(0);
  });
});

describe('--cabecera', () => {
  it('se envia', async () => {
    await correr(ent(), ['GET', '/api/x', '--cabecera', 'Accept:application/json', '--cabecera', 'X-Uno: dos']);
    expect(vistos[0]!.cab.accept).toBe('application/json');
    expect(vistos[0]!.cab['x-uno']).toBe('dos');
  });
  it.each(['Authorization:x', 'authorization:x', 'COOKIE:a=b', 'Host:evil', 'Proxy-Authorization:x', 'X-Api-Key:x', 'x-api-key:x'])(
    'rechaza %s', async (h) => {
      const r = await correr(ent({ forma: 'cabecera', nombre: 'X-Api-Key' }), ['GET', '/api/x', '--cabecera', h]);
      expect(r.c).toBe(2);
      expect(vistos).toHaveLength(0);
    });
  it.each(['sinvalor', ':x', 'Mal Nombre:x', 'X-A:b\r\nX-B:c'])('malformada %j se rechaza', async (h) => {
    expect((await correr(ent(), ['GET', '/api/x', '--cabecera', h])).c).toBe(2);
    expect(vistos).toHaveLength(0);
  });
  it('--cabecera sin valor se rechaza', async () => {
    expect((await correr(ent(), ['GET', '/api/x', '--cabecera'])).c).toBe(2);
  });
});

describe('redirecciones', () => {
  it('hacia otro host no se sigue', async () => {
    const r = await correr(ent(), ['GET', '/api/ext']);
    expect(r.out.startsWith('HTTP 302\n')).toBe(true);
    expect(r.c).toBe(1);
    expect(vistosOtro).toHaveLength(0);
  });
  it('fuera del prefijo no se sigue', async () => {
    const r = await correr(ent(), ['GET', '/api/fuera']);
    expect(r.out.startsWith('HTTP 302\n')).toBe(true);
    expect(vistos).toHaveLength(1);
  });
  it('dentro del prefijo se sigue con la auth recalculada', async () => {
    const r = await correr(ent({ forma: 'query', parametro: 'key' }), ['GET', '/api/dentro']);
    expect(r.out).toBe('HTTP 200\ncuerpo-ok');
    expect(vistos).toHaveLength(2);
    expect(vistos[1]!.url).toBe(`/api/ok?key=${CLAVE}`);
  });
  it('maximo 5 redirecciones', async () => {
    const r = await correr(ent(), ['GET', '/api/bucle']);
    expect(r.out.startsWith('HTTP 302\n')).toBe(true);
    expect(vistos).toHaveLength(6);
  });
  it('303 pasa a GET sin cuerpo; 307 conserva metodo y cuerpo', async () => {
    await correr(ent(), ['POST', '/api/p303', '--cuerpo', '-'], [Buffer.from('dato')]);
    expect(vistos[1]!.metodo).toBe('GET');
    expect(vistos[1]!.cuerpo).toBe('');
    vistos = [];
    await correr(ent(), ['POST', '/api/p307', '--cuerpo', '-'], [Buffer.from('dato')]);
    expect(vistos[1]!.metodo).toBe('POST');
    expect(vistos[1]!.cuerpo).toBe('dato');
  });
});

describe('esquema y senal', () => {
  it('en produccion http: se rechaza', async () => {
    const fl = flujo();
    const c = await ejecutarHttp(ent(), ['GET', '/api/x'], fl.f);
    expect(c).toBe(2);
    expect(vistos).toHaveLength(0);
  });
  it('base con credenciales o invalida se rechaza', async () => {
    expect((await correr(ent({ forma: 'bearer' }, `http://u:p@127.0.0.1:${puerto}/api`), ['GET', '/api/x'])).c).toBe(2);
    expect((await correr(ent({ forma: 'bearer' }, 'no es url'), ['GET', '/x'])).c).toBe(2);
  });
  it('tipo distinto de http se rechaza', async () => {
    const e = { alias: 'x', tipo: 'ssh' } as unknown as Entrada;
    await expect(ejecutarHttp(e, ['GET', '/x'], flujo().f)).rejects.toThrow();
  });
  it('senal ya abortada devuelve 143 sin enviar', async () => {
    const ac = new AbortController();
    ac.abort();
    const fl = flujo([], ac.signal);
    expect(await ejecutarHttp(ent(), ['GET', '/api/x'], fl.f, OPC)).toBe(143);
    expect(vistos).toHaveLength(0);
  });
  it('error de red devuelve 1 sin filtrar el secreto', async () => {
    const fl = flujo();
    const c = await ejecutarHttp(ent({ forma: 'query', parametro: 'k' }, 'http://127.0.0.1:1/api'), ['GET', '/api/x'], fl.f, OPC);
    expect(c).toBe(1);
    expect(fl.err()).not.toContain(CLAVE);
  });
});
