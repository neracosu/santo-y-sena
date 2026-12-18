import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'undici';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import type { Sistema } from '../src/tipos.js';
import { appDeUnaPagina, panelClasico, type AppDeUnaPagina, type PeticionVista, type SistemaDeMentira } from './fijos/sistemas.js';
import { abrirWs, marcoEnmascarado, type Cliente, type ClienteWs, type Montaje } from './ayuda.js';
import { montar } from './ayuda.js';

const PASE = '__Host-sys-pase';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// recoge la basura antes de medir: el rss debe reflejar lo que se retiene, no lo que aun no se recogio
function recoger(): void {
  setFlagsFromString('--expose-gc');
  (runInNewContext('gc') as () => void)();
}
const espera = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

// entrada sin navegador: /entrar pone la cookie de sesion
const entradas = {
  async entrar(s: Sistema): Promise<ResultadoEntrada> {
    const base = new URL(s.inicio).origin;
    const r = await request(`${base}/entrar`);
    await r.body.dump();
    const linea = String(r.headers['set-cookie']).split(';')[0]!;
    const [name, value] = linea.split('=') as [string, string];
    // la entrada pasa por la API (otro puerto), que pone la misma cookie: queda atada a los dos puertos
    const loc = r.headers.location;
    const puertos = [new URL(base).port, ...(typeof loc === 'string' && /^https?:/.test(loc) ? [new URL(loc).port] : [])];
    return {
      ok: true,
      cookies: [{ name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, puertos }],
      ua: 'UA-prueba',
      llegada: `${base}/`,
      receta: null,
      entrada: `${base}/entrar`,
    };
  },
  async cerrar() {},
};

// Sistema de mentira controlable: SSE que espera la orden de la prueba, WebSocket de bytes crudos que
// responde con cabeceras de mas, y una ruta que rechaza el upgrade.
interface Controlado extends SistemaDeMentira {
  liberar(): void; // manda el siguiente evento
  sockets: Set<Socket>;
  upgrades: number;
  enviados: number; // bytes que /flujo ya escribio
}

async function controlado(): Promise<Controlado> {
  const vistos: PeticionVista[] = [];
  const sockets = new Set<Socket>();
  const pendientes: Array<() => void> = [];
  let url = '';
  const c: Controlado = {
    url: '',
    vistos,
    sockets,
    upgrades: 0,
    enviados: 0,
    liberar: () => pendientes.shift()?.(),
    cerrar: () => cerrar(),
  };
  const ver = (req: IncomingMessage): void => {
    vistos.push({ metodo: req.method ?? 'GET', ruta: req.url ?? '/', cabeceras: req.headers, cuerpo: Buffer.alloc(0) });
  };
  const servidor: Server = createServer((req, res) => {
    ver(req);
    if (req.url === '/entrar') {
      res.writeHead(302, { location: '/', 'set-cookie': `sesion=ok-${randomBytes(8).toString('hex')}; HttpOnly; Path=/` });
      return void res.end();
    }
    if (req.url === '/eventos') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: uno ${url}/x\n\n`);
      let n = 1;
      const siguiente = (): void => {
        pendientes.push(() => {
          res.write(`data: ${n === 1 ? 'dos' : 'tres'}\n\n`);
          if (++n < 3) siguiente();
        });
      };
      siguiente();
      res.on('close', () => pendientes.length = 0);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  servidor.on('upgrade', (req, socket: Socket) => {
    ver(req);
    c.upgrades++;
    if (req.url === '/rechaza') {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\nSet-Cookie: x=1; HttpOnly\r\nX-Interno: secreto\r\n\r\nno');
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('end', () => socket.end());
    if (req.url === '/cuelga') return; // nunca responde: la persona se va a medio apreton
    const acepta = createHash('sha1').update(String(req.headers['sec-websocket-key']) + GUID).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acepta}\r\nSec-WebSocket-Protocol: chat\r\nSet-Cookie: nueva=1; HttpOnly; Path=/\r\nX-Interno: secreto\r\n\r\n`,
    );
    if (req.url === '/flujo') {
      // 200 MB desde un solo bufer, respetando la contrapresion de su propio socket
      const trozo = randomBytes(64 * 1024);
      const total = 200 * 1024 * 1024;
      const bombear = (): void => {
        while (c.enviados < total) {
          c.enviados += trozo.length;
          if (!socket.write(trozo)) return void socket.once('drain', bombear);
        }
      };
      bombear();
      return;
    }
    socket.on('end', () => socket.end()); // el servidor http deja los sockets de upgrade en media apertura
    socket.on('data', (t) => socket.write(t));
  });
  await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  c.url = url;
  const cerrar = (): Promise<void> =>
    new Promise((ok) => {
      for (const s of sockets) s.destroy();
      servidor.close(() => ok());
      servidor.closeAllConnections();
    });
  return c;
}

describe('WebSocket y SSE por la puerta', () => {
  let m: Montaje;
  let app: AppDeUnaPagina;
  let otro: SistemaDeMentira;
  let ctl: Controlado;
  let c: Cliente;
  let H: string;
  let HC: string;
  let HOtro: string;
  const cookieDe = (host: string, cl: Cliente = c): string => `${PASE}=${cl.cookie(host, PASE)}`;

  beforeAll(async () => {
    app = await appDeUnaPagina();
    otro = await panelClasico();
    ctl = await controlado();
    m = await montar([{ id: 'app', nombre: 'App', real: app }, { id: 'otro', real: otro }, { id: 'ctl', real: ctl }], {
      entradas,
      reverificarMs: 100,
    });
    H = m.host('app');
    HC = m.host('ctl');
    HOtro = m.host('otro');
    c = m.cliente();
    await m.entrar(c, 'app');
    await m.entrar(c, 'ctl');
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
    await ctl?.cerrar();
  });

  // el sistema ve cerrarse los sockets de las pruebas anteriores en cuanto la puerta los destruye
  const sinSockets = async (): Promise<void> => {
    for (let i = 0; i < 100 && ctl.sockets.size > 0; i++) await espera(20);
    expect(ctl.sockets.size).toBe(0);
  };

  const abrir = (host: string, o: Parameters<typeof abrirWs>[2] = {}, cl: Cliente = c): Promise<ClienteWs> =>
    abrirWs(m.puerta.puerto, host, { cookie: cookieDe(host, cl), ...o });

  it('con pase: un mensaje va y vuelve; el sistema ve su Origin real y su cookie de sesion, nunca el pase', async () => {
    const antes = app.vistos.length;
    const ws = await abrir(H, { origin: `https://${H}` });
    expect(ws.estado).toBe(101);
    expect(ws.cabeceras['sec-websocket-accept']).toBe(createHash('sha1').update(ws.clave + GUID).digest('base64'));
    await ws.enviar('hola');
    const eco = await ws.recibir();
    expect(eco?.opcode).toBe(1);
    expect(eco?.carga.toString()).toBe('hola');
    await ws.enviar(Buffer.from([1, 2, 3, 250]));
    const bin = await ws.recibir();
    expect(bin?.opcode).toBe(2);
    expect([...bin!.carga]).toEqual([1, 2, 3, 250]);
    const visto = app.vistos.slice(antes).find((v) => v.ruta === '/ws')!;
    expect(visto.cabeceras.origin).toBe(app.url);
    expect(visto.cabeceras.host).toBe(new URL(app.url).host);
    expect(String(visto.cabeceras.cookie)).toMatch(/^sesion=ok-/);
    expect(String(visto.cabeceras.cookie)).not.toContain(PASE);
    ws.destruir();
    await ws.cerrado;
    // queda en el registro: una linea al abrir y otra al cerrar, con duracion y bytes (I8)
    let lineas: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 50; i++) {
      lineas = readFileSync(m.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      if (lineas.some((l) => l.evento === 'ws-cierra')) break;
      await espera(20);
    }
    const abre = lineas.find((l) => l.evento === 'ws-abre' && l.sistema === 'app' && l.estado === 101);
    const cierra = lineas.find((l) => l.evento === 'ws-cierra' && l.sistema === 'app');
    expect(abre).toMatchObject({ persona: 'prueba', metodo: 'GET', ruta: '/ws' });
    expect(cierra).toMatchObject({ persona: 'prueba', ruta: '/ws', estado: 101 });
    expect(cierra!.bytes as number).toBeGreaterThan(20);
    expect(typeof cierra!.ms).toBe('number');
  });

  it('cabeceras de vuelta: solo las del apreton (nada de Set-Cookie ni cabeceras internas); el protocolo pasa', async () => {
    const ws = await abrir(HC, { extra: { 'Sec-WebSocket-Protocol': 'chat' } });
    expect(ws.estado).toBe(101);
    expect(ws.cabeceras['sec-websocket-protocol']).toBe('chat');
    expect(ws.cabeceras['sec-websocket-accept']).toBe(createHash('sha1').update(ws.clave + GUID).digest('base64'));
    expect(ws.crudo.toLowerCase()).not.toContain('set-cookie');
    expect(ws.crudo.toLowerCase()).not.toContain('x-interno');
    const visto = ctl.vistos.filter((v) => v.ruta === '/ws').at(-1)!;
    expect(visto.cabeceras['sec-websocket-protocol']).toBe('chat');
    expect(visto.cabeceras['sec-websocket-version']).toBe('13');
    // los bytes sin marco tambien van y vuelven tal cual (no se interpretan)
    ws.socket.write('crudo');
    const eco = await new Promise<string>((ok) => ws.socket.once('data', (t) => ok(t.toString())));
    expect(eco).toBe('crudo');
    ws.destruir();
    await ws.cerrado;
  });

  it('la cookie nueva de un 101 se guarda en el frasco, sin pasar a la persona', async () => {
    const ws = await abrir(HC);
    const sesion = await m.puerta.sesiones.de('prueba', { id: 'ctl', nombre: 'x', inicio: `${ctl.url}/`, alias: 'ctl', permitirInternos: true });
    expect(sesion.frasco.cabecera(`${ctl.url}/ws`)).toContain('nueva=1');
    ws.destruir();
    await ws.cerrado;
  });

  it('sin pase: 401 y el socket se cierra sin abrir conexion al sistema', async () => {
    const antes = app.vistos.length;
    const ws = await abrirWs(m.puerta.puerto, H, { origin: `https://${H}` });
    expect(ws.estado).toBe(401);
    expect(ws.crudo.toLowerCase()).toContain('content-length: 0');
    expect(ws.crudo.toLowerCase()).toContain('connection: close');
    await ws.cerrado;
    expect(app.vistos.length).toBe(antes);
  });

  it('pase de otro subdominio, o de otra IP: 401', async () => {
    const antes = app.vistos.length;
    const otroPase = m.cliente();
    await m.entrar(otroPase, 'otro');
    const a = await abrirWs(m.puerta.puerto, H, { cookie: cookieDe(HOtro, otroPase), origin: `https://${H}` });
    expect(a.estado).toBe(401);
    const b = await abrir(H, { ip: '9.9.9.9' });
    expect(b.estado).toBe(401);
    expect(app.vistos.length).toBe(antes);
  });

  it('un upgrade autenticado pero rechazado tambien queda en el registro, con su estado', async () => {
    const ws = await abrir(H, { origin: `https://${HOtro}` });
    expect(ws.estado).toBe(403);
    await ws.cerrado;
    const lineas = readFileSync(m.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lineas.some((l) => l.evento === 'ws-abre' && l.sistema === 'app' && l.estado === 403)).toBe(true);
  });

  it('Origin ajeno, ausente, null o de otro sistema: 403 y el sistema no ve ninguna conexion', async () => {
    const antes = app.vistos.length;
    for (const origin of ['https://evil.example', null, 'null', `https://${HOtro}`, `http://${H}`, `https://${H}:8443`]) {
      const ws = await abrir(H, { origin });
      expect(ws.estado, String(origin)).toBe(403);
      await ws.cerrado;
    }
    expect(app.vistos.length).toBe(antes);
  });

  it('un Origin hermano del mismo sistema si pasa', async () => {
    const HA = m.host('app', app.urlApi);
    const ws = await abrir(H, { origin: `https://${HA}` });
    expect(ws.estado).toBe(101);
    ws.destruir();
    await ws.cerrado;
  });

  it('ruta reservada /__puerta/x: 404; host desconocido: 404; // o \\ en la ruta: 400', async () => {
    const antes = app.vistos.length;
    expect((await abrir(H, { ruta: '/__puerta/x' })).estado).toBe(404);
    expect((await abrir(H, { ruta: '/__PUERTA/x' })).estado).toBe(404);
    expect((await abrir(H, { ruta: '/%5f_puerta/x' })).estado).toBe(404);
    expect((await abrirWs(m.puerta.puerto, 'p-0000000000.puerta.test', { cookie: cookieDe(H) })).estado).toBe(404);
    expect((await abrirWs(m.puerta.puerto, `salud.puerta.test`, { cookie: cookieDe(H) })).estado).toBe(404);
    expect((await abrir(H, { ruta: '//otro.example/ws' })).estado).toBe(400);
    expect((await abrir(H, { ruta: '/a\\b' })).estado).toBe(400);
    expect(app.vistos.length).toBe(antes);
  });

  it('un Upgrade que no es websocket: 400, sin tocar al sistema', async () => {
    const antes = app.vistos.length;
    const texto = await new Promise<string>((ok) => {
      const s = connect(m.puerta.puerto, '127.0.0.1');
      let d = '';
      s.on('data', (t) => (d += t.toString('latin1')));
      s.on('close', () => ok(d));
      s.on('error', () => undefined);
      s.write(`GET /ws HTTP/1.1\r\nHost: ${H}\r\nCookie: ${cookieDe(H)}\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nOrigin: https://${H}\r\n\r\n`);
    });
    expect(texto).toMatch(/^HTTP\/1\.1 400 /);
    expect(app.vistos.length).toBe(antes);
  });

  it('el sistema rechaza el upgrade (403): se relaya el estado sin cuerpo ni cabeceras, y no queda nada abierto', async () => {
    const ws = await abrir(HC, { ruta: '/rechaza' });
    expect(ws.estado).toBe(403);
    expect(ws.crudo.toLowerCase()).not.toContain('set-cookie');
    expect(ws.crudo.toLowerCase()).not.toContain('x-interno');
    expect(ws.crudo.toLowerCase()).toContain('content-length: 0');
    await ws.cerrado;
    await sinSockets();
  });

  it('1000 mensajes de 64 KiB van y vuelven sin que el rss suba mas de 30 MB', async () => {
    const carga = randomBytes(64 * 1024);
    const marco = marcoEnmascarado(carga, 0x2); // se arma una sola vez
    const ws = await abrir(H);
    expect(ws.estado).toBe(101);
    const correr = async (n: number): Promise<number> => {
      let bytes = 0;
      const enviar = (async () => {
        for (let i = 0; i < n; i++) await ws.escribir(marco);
      })();
      const recibir = (async () => {
        for (let i = 0; i < n; i++) {
          const r = await ws.recibir();
          if (!r) throw new Error('cerrado');
          bytes += r.carga.length;
          if (i === 0 && !r.carga.equals(carga)) throw new Error('eco distinto');
        }
      })();
      await Promise.all([enviar, recibir]);
      return bytes;
    };
    await correr(50); // calentamiento
    await espera(300);
    recoger();
    const antes = process.memoryUsage().rss;
    expect(await correr(1000)).toBe(1000 * carga.length);
    await espera(500);
    recoger();
    const despues = process.memoryUsage().rss;
    expect(despues - antes).toBeLessThan(30 * 1024 * 1024);
    ws.destruir();
    await ws.cerrado;
  }, 60_000);

  it('el sistema cierra: la persona recibe el cierre; la persona cierra: el sistema ve el socket cerrado', async () => {
    // el eco de appDeUnaPagina responde al cierre con su propio cierre y termina
    const a = await abrir(H);
    await a.enviar(Buffer.from([0x03, 0xe8]), 0x8);
    const cierre = await a.recibir();
    expect(cierre?.opcode).toBe(8);
    await a.cerrado;

    // el sistema controlado corta por su lado
    await sinSockets();
    const b = await abrir(HC);
    await espera(50);
    expect(ctl.sockets.size).toBe(1);
    for (const s of ctl.sockets) s.destroy();
    await b.cerrado;

    // la persona se va: el socket hacia el sistema se cierra
    await sinSockets();
    const d = await abrir(HC);
    await espera(50);
    expect(ctl.sockets.size).toBe(1);
    d.destruir();
    await d.cerrado;
    await sinSockets();
  });

  it('un pase revocado con el socket abierto: se cierra dentro del intervalo de revision', async () => {
    const otra = m.cliente();
    await m.entrar(otra, 'app', 'revocada');
    const ws = await abrir(H, {}, otra);
    expect(ws.estado).toBe(101);
    await ws.enviar('vivo');
    expect((await ws.recibir())?.carga.toString()).toBe('vivo');
    m.puerta.pases.revocar('revocada', 'app');
    const inicio = Date.now();
    await ws.cerrado;
    expect(Date.now() - inicio).toBeLessThan(1500);
  });

  it('una sesion cerrada con el socket abierto: tambien se cierra', async () => {
    const otra = m.cliente();
    await m.entrar(otra, 'ctl', 'sesioncerrada');
    const ws = await abrir(HC, {}, otra);
    expect(ws.estado).toBe(101);
    m.puerta.sesiones.cerrar('sesioncerrada', 'ctl');
    const inicio = Date.now();
    await ws.cerrado;
    expect(Date.now() - inicio).toBeLessThan(1500);
  });

  it('el conexion 33 de una persona recibe 429; al cerrarse una, entra otra', async () => {
    const otra = m.cliente();
    await m.entrar(otra, 'app', 'cupo');
    const abiertos: ClienteWs[] = [];
    for (let i = 0; i < 32; i++) {
      const ws = await abrir(H, {}, otra);
      expect(ws.estado, `conexion ${i + 1}`).toBe(101);
      abiertos.push(ws);
    }
    const de_mas = await abrir(H, {}, otra);
    expect(de_mas.estado).toBe(429);
    await de_mas.cerrado;
    // otra persona no se ve afectada
    const ajena = await abrir(H);
    expect(ajena.estado).toBe(101);
    ajena.destruir();
    abiertos[0]!.destruir();
    await abiertos[0]!.cerrado;
    let nueva: ClienteWs | null = null;
    for (let i = 0; i < 50; i++) {
      nueva = await abrir(H, {}, otra);
      if (nueva.estado === 101) break;
      await nueva.cerrado;
      await espera(20);
    }
    expect(nueva?.estado).toBe(101);
    nueva?.destruir();
    for (const ws of abiertos) ws.destruir();
    await Promise.all(abiertos.map((w) => w.cerrado));
  }, 60_000);

  it('el cupo por persona baja tras un upgrade rechazado por el sistema y tras irse a medio apreton', async () => {
    const otra = m.cliente();
    await m.entrar(otra, 'ctl', 'cuentas');
    for (let i = 0; i < 40; i++) {
      const r = await abrir(HC, { ruta: '/rechaza' }, otra);
      expect(r.estado, `rechazo ${i + 1}`).toBe(403);
      await r.cerrado;
    }
    // la persona se va con el sistema sin contestar: 40 apreton a medias
    for (let i = 0; i < 40; i++) {
      const antes = ctl.upgrades;
      const raw = connect(m.puerta.puerto, '127.0.0.1');
      raw.on('error', () => undefined);
      raw.write(`GET /cuelga HTTP/1.1\r\nHost: ${HC}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nOrigin: https://${HC}\r\nCookie: ${cookieDe(HC, otra)}\r\n\r\n`);
      for (let k = 0; k < 200 && ctl.upgrades === antes; k++) await espera(5); // el sistema ya la tiene
      raw.destroy();
    }
    await espera(200);
    const buena = await abrir(HC, {}, otra);
    expect(buena.estado).toBe(101); // ningun intento anterior dejo cupo ocupado
    buena.destruir();
    await buena.cerrado;
  }, 60_000);

  it('contrapresion: si la persona no lee, el sistema (200 MB) frena y el rss no crece; al leer llega todo', async () => {
    await sinSockets();
    ctl.enviados = 0;
    const ws = await abrir(HC, { ruta: '/flujo', contar: true });
    expect(ws.estado).toBe(101);
    ws.socket.pause(); // la persona deja de leer
    recoger();
    const antes = process.memoryUsage().rss;
    await espera(1500);
    recoger();
    const sinLeer = process.memoryUsage().rss;
    expect(sinLeer - antes).toBeLessThan(30 * 1024 * 1024);
    expect(ctl.enviados).toBeLessThan(100 * 1024 * 1024); // el sistema quedo frenado
    expect(ctl.enviados).toBeGreaterThan(0);
    ws.socket.resume();
    const total = 200 * 1024 * 1024;
    for (let i = 0; i < 600 && ws.bytes() < total; i++) await espera(50);
    expect(ws.bytes()).toBe(total);
    ws.destruir();
    await ws.cerrado;
  }, 60_000);

  it('SSE: tres eventos llegan uno a uno, sin reescribir, sin compresion ni largo, y sin acumulacion', async () => {
    const res = await request(`http://127.0.0.1:${m.puerta.puerto}/eventos`, {
      headers: { host: HC, cookie: cookieDe(HC), accept: 'text/event-stream', 'accept-encoding': 'gzip, br' },
    });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/event-stream');
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['cache-control']).toContain('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
    const it = res.body[Symbol.asyncIterator]();
    // el primero llega antes de que el sistema mande el segundo
    const uno = String((await it.next()).value);
    expect(uno).toContain('data: uno');
    expect(uno).toContain(`${ctl.url}/x`); // el origen real no se reescribe
    ctl.liberar();
    expect(String((await it.next()).value)).toBe('data: dos\n\n');
    ctl.liberar();
    expect(String((await it.next()).value)).toBe('data: tres\n\n');
    res.body.destroy();
    const visto = ctl.vistos.filter((v) => v.ruta === '/eventos').at(-1)!;
    expect(visto.cabeceras['accept-encoding']).toBe('identity');
  });

  // al final del bloque: deja la sesion de 'app' caida y sin cupo de reentradas
  it('un upgrade sobre una sesion marcada caida vuelve a entrar solo dentro del techo de 3 por minuto (I6)', async () => {
    const estados: number[] = [];
    for (let i = 0; i < 4; i++) {
      m.puerta.sesiones.marcarCaida('prueba', 'app');
      const ws = await abrir(H);
      estados.push(ws.estado);
      ws.destruir();
      await ws.cerrado;
    }
    expect(estados).toEqual([101, 101, 101, 502]);
  });
});

describe('WebSocket: cierre de la puerta', () => {
  it('cerrar() destruye los sockets vivos, y no queda ningun oyente ni socket abierto', async () => {
    const app = await appDeUnaPagina();
    const m = await montar([{ id: 'app', real: app }], { entradas });
    const c = m.cliente();
    await m.entrar(c, 'app');
    const H = m.host('app');
    const ws = await abrirWs(m.puerta.puerto, H, { cookie: `${PASE}=${c.cookie(H, PASE)}` });
    expect(ws.estado).toBe(101);
    const puerto = m.puerta.puerto;
    await m.cerrar();
    await ws.cerrado;
    await expect(
      new Promise((ok, rej) => {
        const s = connect(puerto, '127.0.0.1');
        s.on('connect', () => {
          s.destroy();
          ok(true);
        });
        s.on('error', rej);
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  }, 30_000);
});

describe('WebSocket: el pase vence por inactividad aunque el socket siga abierto', () => {
  let m: Montaje;
  let app: AppDeUnaPagina;
  let ctl: Controlado;
  let t = 1_000_000;
  const MIN = 60_000;

  beforeAll(async () => {
    app = await appDeUnaPagina();
    ctl = await controlado();
    m = await montar([{ id: 'app', real: app }, { id: 'ctl', real: ctl }], { entradas, reverificarMs: 80, reloj: () => t });
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
    await ctl?.cerrar();
  });

  const entrar = async (id: string, persona: string): Promise<{ ws: ClienteWs; c: Cliente; H: string }> => {
    const c = m.cliente();
    await m.entrar(c, id, persona);
    const H = m.host(id);
    const ws = await abrirWs(m.puerta.puerto, H, { cookie: `${PASE}=${c.cookie(H, PASE)}` });
    expect(ws.estado).toBe(101);
    return { ws, c, H };
  };

  it('ocioso: el pase vence a los 15 min y el socket se cierra en la revision siguiente', async () => {
    const { ws } = await entrar('app', 'ocioso');
    await espera(250); // varias revisiones con el pase aun vigente: el socket sigue
    expect(ws.socket.destroyed).toBe(false);
    t += 16 * MIN;
    await Promise.race([ws.cerrado, espera(1500)]);
    expect(ws.socket.destroyed).toBe(true);
  });

  it('con mensajes de la persona sigue vivo pasado ese tiempo', async () => {
    const { ws } = await entrar('app', 'activa');
    for (let i = 0; i < 4; i++) {
      await ws.enviar(`latido ${i}`);
      expect((await ws.recibir())?.carga.toString()).toBe(`latido ${i}`);
      await espera(250); // al menos una revision con bytes de la persona: renueva
      t += 10 * MIN;
    }
    // pasaron 40 min en total
    expect(ws.socket.destroyed).toBe(false);
    await ws.enviar('sigo');
    expect((await ws.recibir())?.carga.toString()).toBe('sigo');
    ws.destruir();
    await ws.cerrado;
  });

  it('mensajes solo del sistema hacia la persona no renuevan', async () => {
    const { ws } = await entrar('ctl', 'pasiva');
    for (let i = 0; i < 3; i++) {
      for (const s of ctl.sockets) s.write('del sistema');
      await espera(250);
      t += 6 * MIN;
    }
    // 18 min: el pase vencio (15 min) sin que la persona dijera nada
    await Promise.race([ws.cerrado, espera(1500)]);
    expect(ws.socket.destroyed).toBe(true);
  });
});
