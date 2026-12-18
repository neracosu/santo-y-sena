// La puerta como cliente del agente (13.6, 13.7): el cliente NDJSON, los sistemas dinamicos, el vale firmado, los
// cortes y las paginas de la autoridad. El agente es test/fijos/agente-falso.ts servido por un socket propio.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as crearSocket, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firmaNueva } from '@santo-y-sena/nucleo/primitivas';
import { request } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoridadPorSocket, ErrorAutoridad, type EventoPuerta } from '../src/agente.js';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import { salidaPara } from '../src/salida.js';
import { crearPuerta, type OpcionesPuerta } from '../src/servidor.js';
import { Vigia } from '../src/salud.js';
import type { Sistema } from '../src/tipos.js';
import { AgenteFalso, idPersonaAlAzar, servir, sistemaGuardado, type AgentePorSocket } from './fijos/agente-falso.js';
import { Entradas } from '../src/entrada/navegador.js';
import { abrirWs, asegurarCalce, Cliente, CHROME, DIR_CALCE, DOMINIO, type Puerta } from './ayuda.js';
import { panelClasico } from './fijos/sistemas.js';
import { Agent } from 'undici';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const USUARIO = 'ana';
const CLAVE = 'clave-de-prueba-larga-1234';
const CLAVE_N = 'contraseña-de-prueba-ñandú-99';
const IP = '203.0.113.7';
const PASE = '__Host-sys-pase';
const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function hasta(f: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const fin = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await espera(20);
  }
}

// ---- un sistema real de mentira, sin navegador: /entrar da la sesion HttpOnly ----

interface Vista {
  ruta: string;
  cabeceras: IncomingMessage['headers'];
}
interface Real {
  url: string;
  vistos: Vista[];
  ws: Set<Socket>;
  // flujos de eventos abiertos y cuantos cerro la puerta del lado del sistema real
  sse: Set<IncomingMessage>;
  sseCerrados: number;
  // cada GET a /cerrar-sesion: la cookie con que llego (esa sesion real deja de valer)
  cierres: Array<string | undefined>;
  cerrar(): Promise<void>;
}

async function sistemaReal(): Promise<Real> {
  const vistos: Vista[] = [];
  const sesiones = new Set<string>();
  const ws = new Set<Socket>();
  const sse = new Set<IncomingMessage>();
  const real = { sseCerrados: 0 };
  const cierres: Array<string | undefined> = [];
  const cookieDe = (req: IncomingMessage, n: string): string | undefined =>
    (req.headers.cookie ?? '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${n}=`))?.slice(n.length + 1);
  const srv: Server = createServer((req, res) => {
    const ruta = new URL(req.url ?? '/', 'http://x').pathname;
    vistos.push({ ruta: req.url ?? '/', cabeceras: req.headers });
    if (ruta === '/entrar') {
      const s = `ok-${randomBytes(16).toString('hex')}`;
      sesiones.add(s);
      res.writeHead(302, { location: '/', 'set-cookie': `sesion=${s}; HttpOnly; Path=/` });
      return void res.end();
    }
    const s = cookieDe(req, 'sesion');
    if (ruta === '/cerrar-sesion') {
      cierres.push(req.headers.cookie);
      if (s) sesiones.delete(s);
      res.writeHead(302, { location: '/', 'set-cookie': 'sesion=; Path=/; HttpOnly; Max-Age=0' });
      return void res.end();
    }
    if (!s || !sesiones.has(s)) {
      res.writeHead(401, { 'content-type': 'text/html' });
      return void res.end('<h1>fuera</h1>');
    }
    const eco = `cookie=${req.headers.cookie ?? ''}`;
    if (ruta === '/eco-plano') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return void res.end(eco);
    }
    if (ruta === '/eco-sin-tipo') {
      res.writeHead(200);
      return void res.end(eco);
    }
    if (ruta === '/rango') {
      if (req.headers.range) {
        res.writeHead(206, { 'content-type': 'text/plain', 'content-range': `bytes 0-${eco.length - 1}/${eco.length}` });
      } else res.writeHead(200, { 'content-type': 'text/plain' });
      return void res.end(eco);
    }
    if (ruta === '/sse') {
      // la sesion real y la clave, cada una partida entre dos trozos; despues queda abierto
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const partir = (x: string, dato: string): void => {
        const i = Math.floor(x.length / 2);
        res.write(`data: ${dato}=${x.slice(0, i)}`);
        setTimeout(() => res.write(`${x.slice(i)} fin\n\n`), 30);
      };
      partir(s, 'sesion');
      setTimeout(() => partir(CLAVE, 'clave'), 80);
      sse.add(req);
      req.socket.once('close', () => {
        sse.delete(req);
        real.sseCerrados++;
      });
      return;
    }
    if (ruta === '/plano-flujo') {
      // text/plain en trozos, con la clave partida (un eco tardio, despues de entrar)
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write(`antes ${CLAVE.slice(0, 7)}`);
      setTimeout(() => res.end(`${CLAVE.slice(7)} y ${encodeURIComponent(CLAVE)} despues`), 30);
      return;
    }
    if (ruta === '/raro') {
      // una codificacion que la puerta no sabe abrir: no puede revisar el cuerpo
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'x-raro' });
      return void res.end(eco);
    }
    if (ruta === '/eco-clave') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-eco': `u=${USUARIO}&p=${CLAVE}` });
      return void res.end(JSON.stringify({ clave: CLAVE }));
    }
    if (ruta === '/fuera-con-clave') {
      res.writeHead(302, { location: `https://fuera.ejemplo.com/volver?u=${USUARIO}&p=${encodeURIComponent(CLAVE)}&q=${CLAVE}` });
      return void res.end();
    }
    if (ruta === '/recarga-con-clave') {
      res.writeHead(200, { 'content-type': 'text/html', refresh: `0; url=https://fuera.ejemplo.com/?p=${CLAVE}` });
      return void res.end('<p>ya</p>');
    }
    if (ruta === '/gzipmalo') {
      // dice gzip y manda otra cosa: la puerta no la puede descomprimir
      const basura = Buffer.from('esto no es gzip, ni de lejos');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'content-length': basura.length });
      return void res.end(basura);
    }
    if (ruta === '/eco-n') {
      // la clave con «ñ» en crudo: los bytes UTF-8 en la cabecera (undici los entrega como latin1)
      res.writeHead(200, { 'content-type': 'text/plain', 'x-eco': Buffer.from(`p=${CLAVE_N}`, 'utf8').toString('latin1') });
      return void res.end('ok');
    }
    if (ruta === '/ir-con-clave') {
      res.writeHead(302, { location: `/destino?p=${encodeURIComponent(CLAVE)}` });
      return void res.end();
    }
    if (ruta === '/poner-clave') {
      const basica = Buffer.from(`${USUARIO}:${CLAVE}`).toString('base64');
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': [`auth=Basic ${basica}; Path=/`, 'visible=hola-legible; Path=/'] });
      return void res.end('<p>puesta</p>');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><p>adentro</p>');
  });
  srv.on('upgrade', (req: IncomingMessage, sock: Socket) => {
    const clave = String(req.headers['sec-websocket-key'] ?? '');
    const acepta = createHash('sha1').update(clave + GUID).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acepta}\r\n\r\n`);
    ws.add(sock);
    sock.on('error', () => undefined);
    sock.once('close', () => ws.delete(sock));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url,
    vistos,
    ws,
    sse,
    cierres,
    get sseCerrados() {
      return real.sseCerrados;
    },
    cerrar: () =>
      new Promise<void>((r) => {
        for (const s of ws) s.destroy();
        for (const q of sse) q.socket.destroy();
        srv.close(() => r());
        srv.closeAllConnections();
      }),
  };
}

// entrada sin navegador: /entrar pone la cookie de sesion; solo con la clave buena
const entradas = {
  claves: [] as string[],
  async entrar(s: Sistema, c: { usuario: string; clave: string }): Promise<ResultadoEntrada> {
    this.claves.push(c.clave);
    if (c.clave !== CLAVE && c.clave !== CLAVE_N) return { ok: false, motivo: 'rechazada' };
    const base = new URL(s.inicio).origin;
    const r = await request(`${base}/entrar`);
    await r.body.dump();
    const [name, value] = String(r.headers['set-cookie']).split(';')[0]!.split('=') as [string, string];
    return {
      ok: true,
      cookies: [{ name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
      ua: 'UA-prueba',
      llegada: `${base}/`,
      receta: null,
      entrada: `${base}/entrar`,
    };
  },
  async cerrar() {},
};

// ---- montaje: agente falso por socket, una puerta con autoridad y un sistema `a` ----

interface Montaje {
  dirRegistro: string;
  agente: AgenteFalso;
  socket: AgentePorSocket;
  ruta: string;
  puerta: Puerta;
  reales: Real[];
  persona: string;
  reloj: { t: number };
  host(id: string): string;
  cliente(ip?: string): Cliente;
  // vale firmado para la persona, ya con su entrada aprobada en el agente; devuelve la respuesta del canje
  entrar(c: Cliente, id: string, o?: { persona?: string; ip?: string; host?: string }): Promise<{ estado: number; pase: string | undefined }>;
  cerrar(): Promise<void>;
}

const abiertos: Montaje[] = [];
afterEach(async () => {
  for (const m of abiertos.splice(0)) await m.cerrar();
});

async function montar(extra: Partial<OpcionesPuerta> = {}, o: { sinSistema?: boolean; salir?: string } = {}): Promise<Montaje> {
  asegurarCalce();
  const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
  const reloj = { t: Date.now() };
  const agente = new AgenteFalso(() => reloj.t);
  const ruta = join(dir, 'puerta.sock');
  const socket = await servir(agente, ruta);
  const reales: Real[] = [];
  const persona = idPersonaAlAzar();
  agente.ponerPersona({ id: persona, nombre: 'Ana', sistemas: ['a'] });
  if (!o.sinSistema) {
    const real = await sistemaReal();
    reales.push(real);
    agente.ponerSistema(
      sistemaGuardado('a', `${real.url}/`, o.salir ? { reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: o.salir } } : {}),
      { usuario: USUARIO, clave: CLAVE },
    );
    agente.jornada.add('a');
  }
  const puerta = await crearPuerta({
    dominio: DOMINIO,
    puerto: 0,
    secreto: randomBytes(32),
    autoridad: autoridadPorSocket(ruta, { reconexionMinMs: 50, reconexionMaxMs: 200 }),
    chromium: '/no',
    dirCalce: DIR_CALCE,
    registro: join(dir, 'registro.jsonl'),
    entradas,
    reloj: () => reloj.t,
    soloPruebas: { permitirInternos: true, resincronizarMs: 100 },
    ...extra,
  });
  const http = new Agent({ keepAliveTimeout: 1000 });
  let sock = socket;
  const m: Montaje = {
    dirRegistro: dir,
    agente,
    get socket() {
      return sock;
    },
    set socket(s) {
      sock = s;
    },
    ruta,
    puerta,
    reales,
    persona,
    reloj,
    host(id) {
      const s = puerta.origenes.sistema(id)!;
      return puerta.origenes.hostDe(id, new URL(s.inicio).origin)!;
    },
    cliente: (ip = IP) => new Cliente(puerta.puerto, http, ip),
    async entrar(c, id, x = {}) {
      const p = x.persona ?? persona;
      const ip = x.ip ?? IP;
      agente.darEntrada(p, ip);
      const vf = agente.firmarVale({ host: x.host ?? m.host(id), idPersona: p, idSistema: id, ip, tope: reloj.t + 8 * 3600_000 });
      const h = x.host ?? m.host(id);
      const r = await c.pedir(`https://${h}/__puerta/canjear?vf=${vf}&volver=%2F`);
      return { estado: r.estado, pase: c.cookie(h, PASE) };
    },
    async cerrar() {
      await http.close();
      await puerta.cerrar();
      await sock.cerrar();
      for (const r of reales) await r.cerrar();
    },
  };
  abiertos.push(m);
  return m;
}

// ---------------------------------------------------------------------------------------------

describe('autoridadPorSocket: el cliente NDJSON', () => {
  it('hola, sistemas y los motivos de rechazo del agente; sin socket, sin-autoridad', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
    const a = new AgenteFalso();
    a.ponerSistema(sistemaGuardado('a', 'https://panel.ejemplo.com/'), { usuario: 'u', clave: 'c' });
    const s = await servir(a, join(dir, 'p.sock'));
    try {
      const au = autoridadPorSocket(s.ruta);
      const h = await au.hola('puerta.test');
      expect([...h.pkVales]).toEqual([...a.pkVales]);
      expect(a.dominios).toEqual(['puerta.test']);
      expect((await au.sistemas()).map((x) => x.id)).toEqual(['a']);
      // sin entrada viva: sin-acceso, con el motivo fijo del agente
      await expect(au.clave('a', idPersonaAlAzar())).rejects.toMatchObject({ motivo: 'sin-acceso' });
      a.abierta = false;
      await expect(au.sistemas()).rejects.toMatchObject({ motivo: 'boveda' });
    } finally {
      await s.cerrar();
    }
    const caida = autoridadPorSocket(join(dir, 'p.sock'));
    const e = await caida.sistemas().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ErrorAutoridad);
    expect((e as ErrorAutoridad).motivo).toBe('sin-autoridad');
  });

  it('una linea de mas de 1 MiB o que no es JSON corta el pedido (sin-autoridad); nunca un texto del agente', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
    let respuesta = '';
    const srv = crearSocket((s) => {
      s.on('error', () => undefined);
      s.once('data', () => s.end(respuesta));
    });
    const ruta = join(dir, 'raro.sock');
    await new Promise<void>((r) => srv.listen(ruta, () => r()));
    try {
      const au = autoridadPorSocket(ruta);
      respuesta = JSON.stringify({ t: 'respuesta', ok: true, datos: { x: 'a'.repeat(1024 * 1024 + 10) } }) + '\n';
      await expect(au.sistemas()).rejects.toMatchObject({ motivo: 'sin-autoridad' });
      respuesta = '{no es json\n';
      await expect(au.sistemas()).rejects.toMatchObject({ motivo: 'sin-autoridad' });
      // un motivo que no tiene la forma fija no se usa: se queda en `invalido`
      respuesta = JSON.stringify({ t: 'respuesta', ok: false, mensaje: 'texto del agente', motivo: 'Texto <raro>' }) + '\n';
      const e = (await au.sistemas().catch((x: unknown) => x)) as ErrorAutoridad;
      expect(e.motivo).toBe('invalido');
      expect(e.message).not.toContain('texto del agente');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('puerta.clave con n: la clave de una prueba que emitio el agente, de un solo uso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
    const a = new AgenteFalso();
    a.ponerSistema(sistemaGuardado('a', 'https://panel.ejemplo.com/'), { usuario: 'u', clave: 'c' });
    const s = await servir(a, join(dir, 'p.sock'));
    try {
      const au = autoridadPorSocket(s.ruta);
      const vistos: EventoPuerta[] = [];
      const h = au.escuchar((e) => vistos.push(e));
      await hasta(() => s.escuchas() === 1);
      const n = a.probar('a');
      await hasta(() => vistos.length === 1);
      expect(vistos[0]).toEqual({ t: 'probar', n, idSistema: 'a' });
      expect(typeof n).toBe('string');
      expect(await au.claveDePrueba('a', n)).toEqual({ usuario: 'u', clave: 'c' });
      await expect(au.claveDePrueba('a', n)).rejects.toMatchObject({ motivo: 'sin-acceso' });
      await au.resultado(n, { ok: true });
      expect(a.resultados).toEqual([{ n, datos: { ok: true } }]);
      h.cerrar();
    } finally {
      await s.cerrar();
    }
  });

  it('escuchar reconecta sola (1 s doblando hasta 30 s, aqui acortado) y avisa cada conexion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
    const ruta = join(dir, 'p.sock');
    const a = new AgenteFalso();
    let s = await servir(a, ruta);
    const au = autoridadPorSocket(ruta, { reconexionMinMs: 30, reconexionMaxMs: 120 });
    let conexiones = 0;
    const vistos: EventoPuerta[] = [];
    const h = au.escuchar((e) => vistos.push(e), () => conexiones++);
    try {
      await hasta(() => conexiones === 1 && s.escuchas() === 1);
      a.emitir({ t: 'config' });
      await hasta(() => vistos.length === 1);
      await s.cerrar();
      await espera(300); // varios intentos fallidos
      s = await servir(a, ruta);
      await hasta(() => conexiones === 2 && s.escuchas() === 1);
      a.emitir({ t: 'cortar', idPersona: 'xxxxxxxxxxx' });
      await hasta(() => vistos.length === 2);
      expect(vistos[1]).toEqual({ t: 'cortar', idPersona: 'xxxxxxxxxxx' });
    } finally {
      h.cerrar();
      await s.cerrar();
    }
    await espera(200);
    expect(conexiones).toBe(2); // cerrada no vuelve a conectar
  });
});

describe('puerta con autoridad: vale firmado (13.6)', () => {
  it('un vf bueno da un pase con el tope del vale, atado a la IP', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    m.agente.darEntrada(m.persona, IP);
    const tope = m.reloj.t + 120_000;
    const vf = m.agente.firmarVale({ host: h, idPersona: m.persona, idSistema: 'a', ip: IP, tope });
    const r = await c.pedir(`https://${h}/__puerta/canjear?vf=${vf}&volver=%2F`);
    expect(r.estado).toBe(302);
    expect((await c.pedir(`https://${h}/`)).texto).toContain('adentro');
    // otra IP con la misma cookie: no
    const otra = m.cliente('198.51.100.20');
    otra.cookies.set(h, new Map([[PASE, c.cookie(h, PASE)!]]));
    expect((await otra.pedir(`https://${h}/`)).estado).toBe(302); // sin pase: al portal
    // el pase muere en el tope del vale, aunque se renueve con el uso
    m.reloj.t += 60_000;
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    m.reloj.t += 61_000;
    expect((await c.pedir(`https://${h}/`)).estado).toBe(302); // sin pase: al portal
  });

  it('el mismo vf otra vez, otra IP, otro host, vencido, otra firma o de otro sistema: 401', async () => {
    const m = await montar();
    const realB = await sistemaReal();
    m.reales.push(realB);
    m.agente.ponerSistema(sistemaGuardado('b', `${realB.url}/`), { usuario: USUARIO, clave: CLAVE });
    await hasta(() => m.puerta.origenes.sistema('b') !== undefined);
    const ha = m.host('a');
    const hb = m.host('b');
    const tope = m.reloj.t + 3600_000;
    const firmar = (x: Partial<{ host: string; idSistema: string; ip: string; vence: number }> = {}, privada?: Uint8Array): string =>
      m.agente.firmarVale({ host: ha, idPersona: m.persona, idSistema: 'a', ip: IP, tope, ...x }, privada);
    const canje = async (vf: string, host = ha, ip = IP): Promise<number> =>
      (await m.cliente(ip).pedir(`https://${host}/__puerta/canjear?vf=${encodeURIComponent(vf)}`)).estado;

    const bueno = firmar();
    expect(await canje(bueno)).toBe(204);
    expect(await canje(bueno)).toBe(401); // un solo uso
    // presentado desde otra IP: no vale, y queda gastado
    const otraIp = firmar();
    expect(await canje(otraIp, ha, '198.51.100.20')).toBe(401);
    expect(await canje(otraIp)).toBe(401);
    // en otro host (el de b): no, y queda gastado
    const otroHost = firmar();
    expect(await canje(otroHost, hb)).toBe(401);
    expect(await canje(otroHost)).toBe(401);
    // vencido
    expect(await canje(firmar({ vence: m.reloj.t - 1 }))).toBe(401);
    // firmado con otra clave
    expect(await canje(firmar({}, firmaNueva().privada))).toBe(401);
    // de sistema a, firmado para el host de b
    expect(await canje(firmar({ host: hb }), hb)).toBe(401);
    // el vale aleatorio de la entrega 1 sigue sirviendo con la autoridad
    const vale = m.puerta.pases.crearVale(m.persona, 'a', ha);
    expect((await m.cliente().pedir(`https://${ha}/__puerta/canjear?vale=${vale}`)).estado).toBe(204);
  });
});

describe('puerta con autoridad: sistemas dinamicos', () => {
  it('{t:config} con un sistema nuevo lo vuelve alcanzable sin reiniciar; uno quitado cierra sus pases y sesiones', async () => {
    const m = await montar();
    const realB = await sistemaReal();
    m.reales.push(realB);
    expect(m.puerta.origenes.sistema('b')).toBeUndefined();
    m.agente.personas.get(m.persona)!.sistemas.push('b');
    m.agente.jornada.add('b');
    m.agente.ponerSistema(sistemaGuardado('b', `${realB.url}/`), { usuario: USUARIO, clave: CLAVE });
    await hasta(() => m.puerta.origenes.sistema('b') !== undefined);
    const s = m.puerta.origenes.sistema('b')!;
    expect(s.guardado?.reglas.ritmoPorMin).toBe(600);
    expect(s.permitirInternos).toBe(true); // solo por soloPruebas
    const c = m.cliente();
    const hb = m.host('b');
    expect((await m.entrar(c, 'b')).estado).toBe(302);
    expect((await c.pedir(`https://${hb}/`)).texto).toContain('adentro');
    // tambien una sesion en a, que no se toca
    expect((await m.entrar(c, 'a')).estado).toBe(302);
    expect((await c.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
    expect(m.puerta.sesiones.activas()).toBe(2);

    const pasesAntes = m.puerta.pases.tamano().pases;
    m.agente.quitarSistema('b');
    await hasta(() => m.puerta.origenes.sistema('b') === undefined);
    expect(m.puerta.sesiones.activas()).toBe(1);
    // el pase de b se revoco de verdad: queda solo el de a
    expect(m.puerta.pases.tamano().pases).toBe(pasesAntes - 1);
    expect(m.puerta.pases.pares()).toEqual([[m.persona, 'a']]);
    expect((await c.pedir(`https://${hb}/`)).estado).toBe(404);
    expect((await c.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
  });

  it('un sistema del agente que apunta a este servidor no se registra en ningun puerto; uno ajeno en 2083/2087/2096 si (Ruling 28)', async () => {
    const m = await montar({ soloPruebas: { permitirInternos: false }, propias: ['93.184.216.34', '127.0.0.1'] }, { sinSistema: true });
    const malos = [
      'https://127.0.0.1/', 'https://localhost/', 'https://cpanel.localhost/', 'https://10.1.2.3/', 'https://[::1]/',
      'https://169.254.169.254/', 'https://93.184.216.34/', 'http://panel.ejemplo.com/', 'https://127.0.0.1:2083/',
      'https://localhost:2087/', 'https://93.184.216.34:2096/', 'https://100.64.0.1:2083/', 'https://93.184.216.34:8443/',
    ];
    malos.forEach((inicio, i) => m.agente.ponerSistema(sistemaGuardado(`malo-${i}`, inicio), { usuario: 'u', clave: 'c' }));
    const buenos = ['https://93.184.216.35/', 'https://panel.ejemplo.com:2083/', 'https://panel.ejemplo.com:2087/', 'https://93.184.216.35:2096/'];
    buenos.forEach((inicio, i) => m.agente.ponerSistema(sistemaGuardado(`bueno-${i}`, inicio, { plantilla: i === 1 ? 'cpanel' : i === 2 ? 'whm' : null }), { usuario: 'u', clave: 'c' }));
    await hasta(() => m.puerta.origenes.ids().length === buenos.length);
    expect(m.puerta.origenes.ids().sort()).toEqual(buenos.map((_, i) => `bueno-${i}`));
  });

  it('configuracion fija y conexion: un sistema ajeno en 2083/2087 se admite, este servidor en ningun puerto; con permitirInternos esos puertos nunca', async () => {
    const { crearPuerta: crear } = await import('../src/servidor.js');
    const dir = mkdtempSync(join(tmpdir(), 'puerta-'));
    const base = { dominio: DOMINIO, puerto: 0, secreto: new Uint8Array(32), fuente: { obtener: async () => ({ usuario: 'u', clave: 'c' }) }, chromium: '/no', dirCalce: DIR_CALCE, registro: join(dir, 'r.jsonl') };
    const ajena = await crear({ ...base, sistemas: [{ id: 'x', nombre: 'X', inicio: 'https://panel.ejemplo.com:2087/', alias: 'x' }] });
    await ajena.cerrar();
    await expect(crear({ ...base, sistemas: [{ id: 'x', nombre: 'X', inicio: 'https://127.0.0.1/', alias: 'x' }] })).rejects.toThrow(/servidor/);
    await expect(crear({ ...base, sistemas: [{ id: 'x', nombre: 'X', inicio: 'https://127.0.0.1:2083/', alias: 'x' }] })).rejects.toThrow(/servidor/);
    await expect(crear({ ...base, sistemas: [{ id: 'x', nombre: 'X', inicio: 'http://127.0.0.1:2083/', alias: 'x', permitirInternos: true }] })).rejects.toThrow(/puerto/);
    // al conectar: un nombre en 2083 que resuelve a una IP propia no se toca (sin red: el resolvedor de la prueba)
    const propia: Sistema = { id: 'y', nombre: 'Y', inicio: 'https://panel.ejemplo.com:2083/', alias: 'y' };
    const dp = salidaPara(propia, async () => ['93.184.216.34'], {}, ['93.184.216.34']);
    const s: Sistema = { id: 'x', nombre: 'X', inicio: 'http://127.0.0.1:2083/', alias: 'x', permitirInternos: true };
    const d = salidaPara(s);
    try {
      await expect(request('https://panel.ejemplo.com:2083/', { dispatcher: dp })).rejects.toThrow(/Destino no permitido/);
      await expect(request('http://127.0.0.1:2083/', { dispatcher: d })).rejects.toThrow(/Destino no permitido/);
    } finally {
      await d.destroy();
      await dp.destroy();
    }
  });

  it('con la boveda bloqueada al arrancar no hay sistemas; vuelve a pedirlos y aparecen al abrirse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'puerta-agente-'));
    const a = new AgenteFalso();
    a.ponerSistema(sistemaGuardado('a', 'https://panel.ejemplo.com/'), { usuario: 'u', clave: 'c' });
    a.abierta = false;
    const s = await servir(a, join(dir, 'p.sock'));
    asegurarCalce();
    const p = await crearPuerta({
      dominio: DOMINIO, puerto: 0, secreto: randomBytes(32), autoridad: autoridadPorSocket(s.ruta), chromium: '/no', dirCalce: DIR_CALCE,
      registro: join(dir, 'r.jsonl'), entradas, soloPruebas: { resincronizarMs: 50 },
    });
    try {
      expect(p.origenes.ids()).toEqual([]);
      a.abierta = true;
      await hasta(() => p.origenes.sistema('a') !== undefined);
    } finally {
      await p.cerrar();
      await s.cerrar();
    }
  });
});

describe('puerta con autoridad: cortes y bloqueo', () => {
  it('{t:cortar, idPersona} cierra pases, sesiones y WebSocket de esa persona; la siguiente peticion va al portal en menos de 5 s', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    const { pase } = await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    // otra persona en el mismo sistema no se toca
    const otra = idPersonaAlAzar();
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['a'] });
    const c2 = m.cliente('198.51.100.30');
    await m.entrar(c2, 'a', { persona: otra, ip: '198.51.100.30' });
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
    const w = await abrirWs(m.puerta.puerto, h, { cookie: `${PASE}=${pase}`, ip: IP });
    expect(w.estado).toBe(101);
    expect(m.puerta.contexto.ws.total()).toBe(1);

    const t0 = Date.now();
    m.agente.cortar(m.persona);
    await w.cerrado;
    await hasta(async () => (await c.pedir(`https://${h}/`)).estado === 302);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(m.puerta.contexto.ws.total()).toBe(0);
    expect(m.puerta.sesiones.activas()).toBe(1);
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
  });

  it('{t:bloqueada} no cierra ninguna sesion viva', async () => {
    const m = await montar();
    const c = m.cliente();
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
    m.agente.bloquear();
    await espera(150);
    expect((await c.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
    expect(m.puerta.sesiones.activas()).toBe(1);
  });
});

describe('puerta con autoridad: paginas de la clave', () => {
  it('clave lanza boveda en una reentrada: bovedaCerrada (503) con un solo pedido de clave; jornada: faltaJornada', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    expect(m.agente.cuenta('puerta.clave')).toBe(1);

    m.agente.falloClave = 'boveda';
    m.puerta.sesiones.marcarCaida(m.persona, 'a');
    let r = await c.pedir(`https://${h}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('La bóveda está cerrada. Avisa a quien administra Sistema a.');
    expect(m.agente.cuenta('puerta.clave')).toBe(2);

    m.agente.falloClave = 'jornada';
    r = await c.pedir(`https://${h}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('Falta el permiso de hoy para Sistema a. Ya se lo pedimos a quien lo administra; intenta de nuevo en un momento.');
    expect(m.agente.cuenta('puerta.clave')).toBe(3);
    // la pagina nunca lleva la clave ni el texto del agente
    expect(r.texto).not.toContain(CLAVE);
  });

  it('sin jornada en una entrada nueva: faltaJornada, y la clave nunca llega al navegador', async () => {
    const m = await montar();
    m.agente.jornada.clear();
    const c = m.cliente();
    await m.entrar(c, 'a');
    const intentos = entradas.claves.length;
    const r = await c.pedir(`https://${m.host('a')}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('Falta el permiso de hoy para Sistema a.');
    // sin clave no se intenta entrar al sistema real
    expect(entradas.claves.length).toBe(intentos);
    expect(m.agente.cuenta('puerta.clave')).toBe(1);
  });

  it('con el socket caido las sesiones vivas siguen; una entrada nueva da sinAutoridad; al volver, escuchar reconecta y pide sistemas', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    const otra = idPersonaAlAzar();
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['a'] });

    await m.socket.cerrar();
    // la viva sigue
    expect((await c.pedir(`https://${h}/`)).texto).toContain('adentro');
    // la nueva: el vale firmado se canjea (pkVales en memoria), pero sin agente no hay clave
    const c2 = m.cliente('198.51.100.30');
    expect((await m.entrar(c2, 'a', { persona: otra, ip: '198.51.100.30' })).estado).toBe(302);
    const r = await c2.pedir(`https://${h}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('No pudimos hablar con la bóveda. Intenta de nuevo en un momento.');

    const antes = m.agente.cuenta('puerta.sistemas');
    m.socket = await servir(m.agente, m.ruta);
    await hasta(() => m.agente.cuenta('puerta.sistemas') > antes && m.socket.escuchas() === 1);
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
  });
});

describe('heredado de la entrega 1 (final-rereview)', () => {
  it('(a) con cookies HttpOnly en el frasco no se reenvian Range ni If-Range: el sistema da el 200 entero, que se tacha', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/rango`, { cabeceras: { range: 'bytes=0-', 'if-range': '"x"' } });
    expect(r.estado).toBe(200);
    const visto = m.reales[0]!.vistos.at(-1)!;
    expect(visto.cabeceras.range).toBeUndefined();
    expect(visto.cabeceras['if-range']).toBeUndefined();
    expect(r.texto).toContain('sesion=[oculto]');
    expect(r.texto).not.toMatch(/ok-[0-9a-f]{32}/);
  });

  it('(b) se tachan las cookies HttpOnly en text/plain y en respuestas sin Content-Type', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    for (const ruta of ['/eco-plano', '/eco-sin-tipo']) {
      const r = await c.pedir(`https://${h}${ruta}`);
      expect(r.estado).toBe(200);
      expect(r.texto).toContain('sesion=[oculto]');
      expect(r.texto).not.toMatch(/ok-[0-9a-f]{32}/);
    }
  });

  it('(c) un Referer que no es de un host del mismo sistema no llega al sistema real', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    await c.pedir(`https://${h}/x`, { cabeceras: { referer: `https://p-0000000000.${DOMINIO}/de-otro` } });
    expect(m.reales[0]!.vistos.at(-1)!.cabeceras.referer).toBeUndefined();
    await c.pedir(`https://${h}/x`, { cabeceras: { referer: 'https://fuera.ejemplo/pagina' } });
    expect(m.reales[0]!.vistos.at(-1)!.cabeceras.referer).toBeUndefined();
    await c.pedir(`https://${h}/x`, { cabeceras: { referer: `https://${h}/de-aqui` } });
    expect(m.reales[0]!.vistos.at(-1)!.cabeceras.referer).toBe(`${m.reales[0]!.url}/de-aqui`);
  });

  it('(d) una cookie legible con la clave puesta despues de la entrada no llega al navegador; el sistema la sigue recibiendo', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/poner-clave`);
    const sc = ([] as string[]).concat(r.cabeceras['set-cookie'] ?? []);
    expect(sc.some((x) => x.startsWith('visible=hola-legible'))).toBe(true);
    expect(sc.some((x) => x.startsWith('auth='))).toBe(false);
    expect(sc.join('\n')).not.toContain(Buffer.from(`${USUARIO}:${CLAVE}`).toString('base64'));
    await c.pedir(`https://${h}/eco-plano`);
    expect(String(m.reales[0]!.vistos.at(-1)!.cabeceras.cookie)).toContain('auth=Basic');
  });
});

// ---------------------------------------------------------------------------------------------
// Ronda de arreglos 1 de la Task 7

/** Un pedido con la sesion de `c` que no espera el final: lee el cuerpo a medida que llega. */
async function abrirFlujo(m: Montaje, c: Cliente, h: string, ruta: string) {
  const jar = c.cookies.get(h)!;
  const r = await request(`http://127.0.0.1:${m.puerta.puerto}${ruta}`, {
    headers: { host: h, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-forwarded-for': IP },
  });
  let texto = '';
  const fin = (async () => {
    try {
      for await (const t of r.body) texto += (t as Buffer).toString('latin1');
      return 'fin';
    } catch {
      return 'cortado';
    }
  })();
  return { r, fin, texto: () => texto };
}

describe('ronda 1: cortes perdidos, vigentes y falla cerrada', () => {
  it('un corte mientras escuchar estaba caido se aplica al reconectar (puerta.vigentes), y ese vale ya no se canjea', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    // un vale de antes del corte, sin canjear
    m.agente.darEntrada(m.persona, IP);
    const vf = m.agente.firmarVale({ host: h, idPersona: m.persona, idSistema: 'a', ip: IP, tope: m.reloj.t + 3600_000 });

    await m.socket.cerrar();
    m.agente.cortar(m.persona); // nadie escucha: el evento se pierde
    expect(m.puerta.sesiones.activas()).toBe(1);
    const antes = m.agente.cuenta('puerta.vigentes');
    m.socket = await servir(m.agente, m.ruta);
    await hasta(() => m.agente.cuenta('puerta.vigentes') > antes && m.puerta.sesiones.activas() === 0);
    expect(m.puerta.pases.tamano().pases).toBe(0);
    expect((await c.pedir(`https://${h}/`)).estado).toBe(302); // sin pase: al portal
    const c2 = m.cliente();
    const r = await c2.pedir(`https://${h}/__puerta/canjear?vf=${vf}&volver=%2F`);
    expect(r.estado).not.toBe(302);
    expect(c2.cookie(h, PASE)).toBeUndefined();
  });

  it('vigentes cierra a quien ya no existe o ya no tiene el sistema, y deja al resto', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const otra = idPersonaAlAzar();
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['a'] });
    const c2 = m.cliente('198.51.100.30');
    await m.entrar(c2, 'a', { persona: otra, ip: '198.51.100.30' });
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    // sin evento: la persona deja de existir (Ana) y Beto sigue
    m.agente.personas.delete(m.persona);
    await hasta(() => m.puerta.sesiones.activas() === 1);
    expect((await c.pedir(`https://${h}/`)).estado).toBe(302); // sin pase: al portal
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
    // y Beto pierde el sistema
    m.agente.personas.get(otra)!.sistemas = [];
    await hasta(() => m.puerta.sesiones.activas() === 0);
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(302); // sin pase: al portal
  });

  it('sin agente mas de 90 s: toda peticion con pase da 503 sin cerrar la sesion; al volver se sirve de nuevo', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    const w = await abrirWs(m.puerta.puerto, h, { cookie: `${PASE}=${c.cookie(h, PASE)}`, ip: IP });
    expect(w.estado).toBe(101);

    await m.socket.cerrar();
    m.reloj.t += 89_000;
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    m.reloj.t += 2_000;
    const vistos = m.reales[0]!.vistos.length;
    const r = await c.pedir(`https://${h}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('No pudimos hablar con la bóveda. Intenta de nuevo en un momento.');
    // no llego al sistema real, y un WebSocket nuevo tampoco se abre
    expect(m.reales[0]!.vistos.length).toBe(vistos);
    expect((await abrirWs(m.puerta.puerto, h, { cookie: `${PASE}=${c.cookie(h, PASE)}`, ip: IP })).estado).toBe(503);
    // la sesion se guarda
    expect(m.puerta.sesiones.activas()).toBe(1);

    m.socket = await servir(m.agente, m.ruta);
    await hasta(async () => (await c.pedir(`https://${h}/`)).estado === 200);
    expect(m.puerta.sesiones.activas()).toBe(1);
  });

  it('con la boveda bloqueada mas de 90 s (vigentes da boveda): 503 de bóveda cerrada; al abrirla se sirve', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    m.agente.vigentesFalla = 'boveda';
    const antes = m.agente.cuenta('puerta.vigentes');
    await hasta(() => m.agente.cuenta('puerta.vigentes') > antes + 1);
    m.reloj.t += 91_000;
    const r = await c.pedir(`https://${h}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('Sistema a');
    expect(r.texto).not.toContain('No pudimos hablar con la bóveda. Intenta');
    m.agente.vigentesFalla = null;
    await hasta(async () => (await c.pedir(`https://${h}/`)).estado === 200);
  });

  it('un SistemaGuardado malformado se salta solo, con un mensaje fijo; los demas se registran', async () => {
    const m = await montar();
    const errores: string[] = [];
    const original = console.error;
    console.error = (...x: unknown[]) => void errores.push(x.map(String).join(' '));
    try {
      const realB = await sistemaReal();
      m.reales.push(realB);
      m.agente.sistemasGuardados.push({ id: 'roto', nombre: 'Roto', inicio: 'https://x.ejemplo.com/', alias: 'secreto-raro', permitidos: 'no-es-lista' } as never);
      m.agente.ponerSistema(sistemaGuardado('b', `${realB.url}/`), { usuario: USUARIO, clave: CLAVE });
      await hasta(() => m.puerta.origenes.sistema('b') !== undefined);
    } finally {
      console.error = original;
    }
    expect(m.puerta.origenes.sistema('a')).toBeDefined();
    expect(m.puerta.origenes.sistema('roto')).toBeUndefined();
    expect(errores).toContain('puerta: un sistema del agente no tiene la forma esperada; se salta');
    expect(errores.join('\n')).not.toContain('secreto-raro');
  });
});

describe('ronda 1: respuestas en vuelo y tachado en flujo', () => {
  it('un SSE abierto: tacha la sesion y la clave partidas entre trozos; un corte lo termina en menos de 1 s y cierra la conexion al sistema real', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const f = await abrirFlujo(m, c, h, '/sse');
    expect(f.r.statusCode).toBe(200);
    await hasta(() => (f.texto().match(/fin/g) ?? []).length === 2);
    expect(f.texto()).toContain('data: sesion=[oculto] fin');
    expect(f.texto()).toContain('data: clave=[oculto] fin');
    expect(f.texto()).not.toMatch(/ok-[0-9a-f]{4}/);
    expect(f.texto()).not.toContain(CLAVE.slice(0, 10));
    expect(m.puerta.contexto.enVuelo.total()).toBe(1);
    expect(m.reales[0]!.sse.size).toBe(1);

    const t0 = Date.now();
    m.agente.cortar(m.persona);
    expect(await f.fin).toBe('cortado');
    expect(Date.now() - t0).toBeLessThan(1000);
    await hasta(() => m.reales[0]!.sseCerrados === 1, 1000);
    expect(m.puerta.contexto.enVuelo.total()).toBe(0);
  });

  it('un cambio de inicio del sistema tambien termina lo que esta en vuelo', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const f = await abrirFlujo(m, c, h, '/sse');
    await hasta(() => m.reales[0]!.sse.size === 1);
    const g = m.agente.sistemasGuardados.find((x) => x.id === 'a')!;
    m.agente.ponerSistema({ ...g, inicio: `${g.inicio}otro/` }, { usuario: USUARIO, clave: CLAVE });
    expect(await f.fin).toBe('cortado');
    await hasta(() => m.reales[0]!.sseCerrados === 1, 1000);
  });

  it('un text/plain en trozos con un eco tardio de la clave (literal y codificada) sale tachado', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/plano-flujo`);
    expect(r.estado).toBe(200);
    expect(r.texto).toBe('antes [oculto] y [oculto] despues');
  });

  it('la clave en una cabecera, en un cuerpo JSON o en una Location se tacha', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/eco-clave`);
    expect(r.cabeceras['x-eco']).toBe('u=ana&p=[oculto]');
    expect(r.texto).not.toContain(CLAVE);
    const ir = await c.pedir(`https://${h}/ir-con-clave`);
    expect(JSON.stringify(ir.cabeceras)).not.toContain(encodeURIComponent(CLAVE));
    expect(JSON.stringify(ir.cabeceras)).not.toContain(CLAVE);
  });

  it('con algo que tachar, una Content-Encoding que la puerta no sabe abrir da su 502 fijo y no reenvia el cuerpo', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/raro`);
    expect(r.estado).toBe(502);
    expect(r.cabeceras['content-encoding']).toBeUndefined();
    expect(r.texto).not.toMatch(/ok-[0-9a-f]{32}/);
    expect(r.texto).toContain('Sistema a');
    // y al sistema real se le pidio solo lo que la puerta sabe abrir
    expect(m.reales[0]!.vistos.at(-1)!.cabeceras['accept-encoding']).toBe('gzip, br');
  });
});

describe('ronda 2: cabeceras tachadas antes de derivar, suspension y vigentes con la boveda bloqueada', () => {
  const sinClave = (r: { texto: string; cabeceras: Record<string, unknown> }, clave = CLAVE): void => {
    const todo = r.texto + JSON.stringify(r.cabeceras);
    for (const f of [clave, encodeURIComponent(clave), Buffer.from(clave, 'utf8').toString('latin1')]) expect(todo).not.toContain(f);
  };

  it('una Location hacia fuera con la clave: la pagina «quiere llevarte» muestra la direccion tachada', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/fuera-con-clave`);
    expect(r.texto).toContain('quiere llevarte');
    expect(r.texto).toContain('fuera.ejemplo.com');
    expect(r.texto).toContain('[oculto]');
    sinClave(r);
  });

  it('un Refresh hacia fuera con la clave: la pagina propia muestra la direccion tachada', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const r = await c.pedir(`https://${h}/recarga-con-clave`);
    expect(r.texto).toContain('quiere llevarte');
    expect(r.texto).toContain('[oculto]');
    sinClave(r);
  });

  it('una clave con «ñ» que llega cruda (bytes UTF-8) en una cabecera se tacha', async () => {
    const m = await montar();
    const realN = await sistemaReal();
    m.reales.push(realN);
    m.agente.personas.get(m.persona)!.sistemas.push('n');
    m.agente.jornada.add('n');
    m.agente.ponerSistema(sistemaGuardado('n', `${realN.url}/`), { usuario: USUARIO, clave: CLAVE_N });
    await hasta(() => m.puerta.origenes.sistema('n') !== undefined);
    const c = m.cliente();
    expect((await m.entrar(c, 'n')).estado).toBe(302);
    const r = await c.pedir(`https://${m.host('n')}/eco-n`);
    expect(r.estado).toBe(200);
    expect(r.cabeceras['x-eco']).toBe('p=[oculto]');
    sinClave(r, CLAVE_N);
  });

  it('al quedar suspendida (mas de 90 s sin sincronizar) se corta un SSE en vuelo; la sesion se guarda', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const f = await abrirFlujo(m, c, h, '/sse');
    await hasta(() => m.reales[0]!.sse.size === 1);
    await m.socket.cerrar();
    m.reloj.t += 91_000;
    expect(await f.fin).toBe('cortado');
    await hasta(() => m.reales[0]!.sseCerrados === 1, 1000);
    expect(m.puerta.contexto.enVuelo.total()).toBe(0);
    expect(m.puerta.sesiones.activas()).toBe(1);
  });

  it('con la boveda bloqueada (personas: null), una cortada que llega solo por vigentes se cierra y nadie mas', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const otra = idPersonaAlAzar();
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['a'] });
    const c2 = m.cliente('198.51.100.30');
    await m.entrar(c2, 'a', { persona: otra, ip: '198.51.100.30' });
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
    // bloqueada sin evento, y el corte sin evento: solo lo trae puerta.vigentes
    m.agente.abierta = false;
    m.agente.cortadas.add(m.persona);
    const antes = m.agente.cuenta('puerta.vigentes');
    await hasta(() => m.puerta.sesiones.activas() === 1);
    expect(m.agente.cuenta('puerta.vigentes')).toBeGreaterThan(antes);
    // sin pase: ya no llega al sistema (la puerta la manda al portal)
    expect((await c.pedir(`https://${h}/`)).estado).not.toBe(200);
    expect((await c2.pedir(`https://${h}/`)).estado).toBe(200);
    expect(m.puerta.pases.pares()).toEqual([[otra, 'a']]);
  });
});

describe('Task 10: salir del sistema real, campos y ajustes con el agente', () => {
  const conEscucha = async (m: Montaje): Promise<Montaje> => {
    await hasta(() => m.socket.escuchas() >= 1);
    return m;
  };
  const sesionDe = (cookie: string | undefined): string => (cookie ?? '').split(';').map((x) => x.trim()).find((x) => x.startsWith('sesion='))!.slice(7);

  it('«Salir» de la persona: el pase muere primero y el sistema real recibe el GET con su cookie', async () => {
    const m = await montar({}, { salir: '/cerrar-sesion' });
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${h}/`)).estado).toBe(200);
    expect(m.puerta.sesiones.activas()).toBe(1);
    const r = await c.pedir(`https://${h}/logout`);
    expect(r.estado).toBe(200);
    expect(m.puerta.pases.pares()).toEqual([]);
    expect(m.puerta.sesiones.activas()).toBe(0);
    await hasta(() => m.reales[0]!.cierres.length === 1);
    expect(sesionDe(m.reales[0]!.cierres[0])).toMatch(/^ok-[0-9a-f]{32}$/);
    // lo que llega al navegador no lleva la cookie real
    expect(JSON.stringify(c.respuestas.map((x) => x.cabeceras))).not.toMatch(/ok-[0-9a-f]{32}/);
  });

  it('un corte, quitar el sistema y el apagado tambien salen del sistema real', async () => {
    const m = await montar({}, { salir: '/cerrar-sesion' });
    const real = m.reales[0]!;
    const c = m.cliente();
    await m.entrar(c, 'a');
    expect((await c.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
    m.agente.cortar(m.persona);
    await hasta(() => real.cierres.length === 1);
    // el sistema quitado por config
    const otra = idPersonaAlAzar();
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['a'] });
    const c2 = m.cliente('198.51.100.30');
    await m.entrar(c2, 'a', { persona: otra, ip: '198.51.100.30' });
    expect((await c2.pedir(`https://${m.host('a')}/`)).estado).toBe(200);
    const antes = m.puerta.sesiones.activas();
    m.agente.quitarSistema('a');
    await hasta(() => real.cierres.length === 2);
    expect(antes).toBe(1);
    // el apagado: una sesion nueva en un sistema nuevo
    m.agente.ponerSistema(sistemaGuardado('b', `${real.url}/`, { reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: '/cerrar-sesion' } }), { usuario: USUARIO, clave: CLAVE });
    m.agente.ponerPersona({ id: otra, nombre: 'Beto', sistemas: ['b'] });
    m.agente.jornada.add('b');
    await hasta(() => m.puerta.origenes.sistema('b') !== undefined);
    await m.entrar(c2, 'b', { persona: otra, ip: '198.51.100.30' });
    expect((await c2.pedir(`https://${m.host('b')}/`)).estado).toBe(200);
    await m.puerta.cerrar();
    expect(real.cierres).toHaveLength(3);
  });

  it('{t:campos}: la puerta lee la pagina y contesta con puerta.resultado solo selectores, clase y etiqueta', async () => {
    const panel = await panelClasico();
    try {
      const nav = new Entradas({ chromium: CHROME, httpSinInternos: true, internosDePrueba: true });
      const m = await conEscucha(await montar({ entradas: nav }));
      m.agente.emitir({ t: 'campos', n: 'n-campos-1', inicio: `${panel.url}/` });
      await hasta(() => m.agente.resultados.length === 1, 30_000);
      expect(m.agente.resultados[0]).toEqual({
        n: 'n-campos-1',
        datos: {
          ok: true,
          campos: [
            { selector: 'input[name="usuario"]', clase: 'texto', etiqueta: 'Usuario' },
            { selector: 'input[name="clave"]', clase: 'clave', etiqueta: 'Clave' },
            { selector: 'form > button', clase: 'boton', etiqueta: 'Entrar' },
          ],
        },
      });
      // un inicio que apunta a este servidor: resultado fijo de error y el navegador ni se abre
      const sinInternos = await conEscucha(await montar({ entradas: new Entradas({ chromium: CHROME, httpSinInternos: true }) }));
      sinInternos.agente.emitir({ t: 'campos', n: 'n-malo', inicio: `${panel.url}/` });
      sinInternos.agente.emitir({ t: 'campos', n: 'n-malo2', inicio: 'https://localhost:2083/' });
      await hasta(() => sinInternos.agente.resultados.length === 2);
      expect(sinInternos.agente.resultados.map((r) => r.datos)).toEqual([
        { ok: false, mensaje: 'Esa dirección no se puede revisar.' },
        { ok: false, mensaje: 'Esa dirección no se puede revisar.' },
      ]);
    } finally {
      await panel.cerrar();
    }
  }, 60_000);

  describe('{t:registro}', () => {
    const fila = (i: number, persona: string, sistema: string, ruta = `/r${i}`) =>
      ({ t: new Date(1_800_000_000_000 + i * 1000).toISOString(), persona, sistema, metodo: 'GET', ruta, estado: 200, bytes: 1, ms: 1 });
    const registroDe = (m: Montaje): string => join(m.dirRegistro, 'registro.jsonl');
    const contestado = async (m: Montaje, n: string): Promise<{ ok: boolean; filas: Array<Record<string, unknown>>; mensaje?: string }> => {
      await hasta(() => m.agente.resultados.some((r) => r.n === n));
      return m.agente.resultados.find((r) => r.n === n)!.datos as never;
    };

    it('filtra por persona y por sistema, mas nuevas primero, y contesta con puerta.resultado', async () => {
      const m = await conEscucha(await montar());
      for (let i = 0; i < 6; i++) m.puerta.contexto.anotar(fila(i, i % 2 ? 'ana' : 'beto', i < 3 ? 'a' : 'b'));
      m.agente.emitir({ t: 'registro', n: 'n-reg-1', filtro: { limite: 50, persona: 'ana' } });
      expect((await contestado(m, 'n-reg-1')).filas.map((f) => f.ruta)).toEqual(['/r5', '/r3', '/r1']);
      m.agente.emitir({ t: 'registro', n: 'n-reg-2', filtro: { limite: 50, sistema: 'a' } });
      const d = await contestado(m, 'n-reg-2');
      expect(d.ok).toBe(true);
      expect(d.filas.map((f) => f.ruta)).toEqual(['/r2', '/r1', '/r0']);
      expect(Object.keys(d.filas[0]!).sort()).toEqual(['bytes', 'estado', 'metodo', 'ms', 'persona', 'ruta', 'sistema', 't']);
    });

    it('nunca pasa de 50 filas, aunque pidan 200', async () => {
      const m = await conEscucha(await montar());
      for (let i = 0; i < 80; i++) m.puerta.contexto.anotar(fila(i, 'ana', 'a'));
      m.agente.emitir({ t: 'registro', n: 'n-reg-50', filtro: { limite: 200 } });
      const d = await contestado(m, 'n-reg-50');
      expect(d.filas).toHaveLength(50);
      expect(d.filas[0]!.ruta).toBe('/r79');
    });

    it('recorta las filas mas viejas hasta que la respuesta quepa en 47 000 bytes', async () => {
      const m = await conEscucha(await montar());
      // 50 filas de ~1,4 KB: no caben en 47 000 con el sobre; las mas viejas son las que se van
      for (let i = 0; i < 50; i++) m.puerta.contexto.anotar(fila(i, 'p'.repeat(400), 's'.repeat(400), `/${'x'.repeat(400)}${i}`));
      m.agente.emitir({ t: 'registro', n: 'n-reg-cota', filtro: { limite: 50 } });
      const d = await contestado(m, 'n-reg-cota');
      expect(Buffer.byteLength(JSON.stringify(d))).toBeLessThanOrEqual(47_000);
      expect(d.filas.length).toBeGreaterThan(10);
      expect(d.filas.length).toBeLessThan(50);
      expect(d.filas[0]!.ruta).toMatch(/49$/);
      expect(String(d.filas.at(-1)!.ruta)).not.toMatch(/x0$/);
    });

    it('un registro ilegible contesta una lista vacia con un mensaje fijo, sin dejar al agente esperando', async () => {
      const m = await conEscucha(await montar());
      m.puerta.contexto.anotar(fila(0, 'ana', 'a'));
      chmodSync(registroDe(m), 0o000);
      try {
        m.agente.emitir({ t: 'registro', n: 'n-reg-mal', filtro: { limite: 10 } });
        const d = await contestado(m, 'n-reg-mal');
        expect(d).toEqual({ ok: false, mensaje: 'No se pudo leer el registro de la puerta.', filas: [] });
      } finally {
        chmodSync(registroDe(m), 0o600);
      }
    });

    it('un filtro raro da una lista vacia y un n raro se ignora', async () => {
      const m = await conEscucha(await montar());
      m.puerta.contexto.anotar(fila(0, 'ana', 'a'));
      m.agente.emitir({ t: 'registro', n: 'n-reg-raro', filtro: { limite: 5, persona: 4 } as never });
      expect((await contestado(m, 'n-reg-raro')).filas).toEqual([]);
      const antes = m.agente.resultados.length;
      m.agente.emitir({ t: 'registro', n: '', filtro: { limite: 5 } });
      m.agente.emitir({ t: 'registro', n: 'x'.repeat(200), filtro: { limite: 5 } });
      await espera(150);
      expect(m.agente.resultados.length).toBe(antes);
    });
  });

  it('{t:campos}: sin sondeo contesta un error fijo; con 4 en curso, el quinto da «ocupada»; un n raro se ignora', async () => {
    let libera!: () => void;
    const colgado = new Promise<void>((r) => { libera = r; });
    const llamadas: string[] = [];
    const falsa = {
      ...entradas,
      sondear: async (inicio: string): Promise<{ ok: false; motivo: 'tiempo' }> => {
        llamadas.push(inicio);
        await colgado;
        return { ok: false, motivo: 'tiempo' };
      },
    } as unknown as NonNullable<OpcionesPuerta['entradas']>;
    const m = await conEscucha(await montar({ entradas: falsa }));
    for (let i = 0; i < 5; i++) m.agente.emitir({ t: 'campos', n: `n${i}`, inicio: 'https://panel.ejemplo.com/' });
    m.agente.emitir({ t: 'campos', n: '', inicio: 'https://panel.ejemplo.com/' });
    m.agente.emitir({ t: 'campos', n: 'x'.repeat(200), inicio: 'https://panel.ejemplo.com/' });
    await hasta(() => m.agente.resultados.length === 1);
    expect(m.agente.resultados[0]).toEqual({ n: 'n4', datos: { ok: false, mensaje: 'La puerta está ocupada revisando otras páginas.' } });
    expect(llamadas).toHaveLength(4);
    libera();
    await hasta(() => m.agente.resultados.length === 5);
    expect(m.agente.resultados.slice(1).every((r) => JSON.stringify(r.datos) === JSON.stringify({ ok: false, mensaje: 'La página tardó demasiado en responder.' }))).toBe(true);
    // sin `sondear`, un error fijo
    const m2 = await conEscucha(await montar());
    m2.agente.emitir({ t: 'campos', n: 'k', inicio: 'https://panel.ejemplo.com/' });
    await hasta(() => m2.agente.resultados.length === 1);
    expect(m2.agente.resultados[0]!.datos).toEqual({ ok: false, mensaje: 'No se pudo abrir la página.' });
  });

  it('dos respuestas seguidas que no se descomprimen dejan al sistema sin comprimir; la tercera pide identity', async () => {
    const m = await montar();
    const c = m.cliente();
    const h = m.host('a');
    await m.entrar(c, 'a');
    const pedido = async (): Promise<void> => { await c.pedir(`https://${h}/gzipmalo`).catch(() => undefined); };
    await pedido();
    await pedido();
    await hasta(() => m.puerta.contexto.ajustes.sinComprimir('a'));
    await pedido();
    const vistos = m.reales[0]!.vistos.filter((v) => v.ruta === '/gzipmalo').map((v) => v.cabeceras['accept-encoding']);
    expect(vistos).toEqual(['gzip, br', 'gzip, br', 'identity']);
    expect(m.puerta.contexto.ajustes.resumen('a')[0]).toMatch(/^Sin compresión hasta /);
  });

  it('una entrada que el sistema rechaza manda entrada-fallida al agente, una vez por intento', async () => {
    const m = await montar();
    m.agente.ponerSistema(sistemaGuardado('a', `${m.reales[0]!.url}/`), { usuario: USUARIO, clave: 'clave-equivocada-1234' });
    await hasta(() => m.agente.claves.get('a')?.clave === 'clave-equivocada-1234');
    const c = m.cliente();
    await m.entrar(c, 'a');
    await c.pedir(`https://${m.host('a')}/`);
    await hasta(() => m.agente.avisos.length >= 1);
    expect(m.agente.avisos).toEqual([{ clase: 'entrada-fallida', idPersona: m.persona, idSistema: 'a' }]);
  });
});

describe('Task 12: la prueba de salud con el evento probar', () => {
  const conEscucha = async (m: Montaje): Promise<Montaje> => {
    await hasta(() => m.socket.escuchas() >= 1);
    return m;
  };
  const saludes = (m: Montaje) => m.agente.avisos.filter((a) => a.clase === 'salud');

  it('{t:probar}: entra con la clave del n, abre la pantalla, sale del sistema real y contesta ok con nota fija', async () => {
    const m = await conEscucha(await montar({}, { salir: '/cerrar-sesion' }));
    // sin evento no sale ninguna clave de prueba, aunque pasen varias sincronizaciones
    await espera(350);
    expect(m.agente.cuenta('puerta.clave')).toBe(0);
    const n = m.agente.probar('a');
    await hasta(() => m.agente.resultados.length === 1);
    expect(m.agente.resultados[0]).toEqual({ n, datos: { ok: true, nota: 'Entró sola y abrió 1 pantalla (no hay más enlaces).' } });
    expect(m.agente.cuenta('puerta.clave')).toBe(1);
    await hasta(() => m.reales[0]!.cierres.length === 1);
    expect(m.puerta.sesiones.activas()).toBe(0);
    expect(saludes(m)).toEqual([]);
    expect(JSON.stringify(m.agente.resultados)).not.toContain(CLAVE);
  });

  it('un n usado o de otro sistema no da clave: la prueba dice que no pudo correr y no navega', async () => {
    const m = await conEscucha(await montar());
    m.agente.emitir({ t: 'probar', n: 'n-inventado', idSistema: 'a' });
    await hasta(() => m.agente.resultados.length === 1);
    expect(m.agente.resultados[0]).toEqual({ n: 'n-inventado', datos: { ok: false, nota: 'La prueba no pudo correr.' } });
    expect(m.reales[0]!.vistos).toEqual([]);
    expect(saludes(m)).toEqual([]);
  });

  it('de bien a mal manda un solo aviso salud; de mal a mal no manda otro', async () => {
    const m = await conEscucha(await montar());
    m.agente.probar('a');
    await hasta(() => m.agente.resultados.length === 1);
    expect(m.agente.resultados[0]!.datos).toMatchObject({ ok: true });
    // el sistema cambio la clave: la entrada es rechazada
    m.agente.claves.set('a', { usuario: USUARIO, clave: 'otra-clave' });
    m.agente.probar('a');
    await hasta(() => m.agente.resultados.length === 2);
    expect(m.agente.resultados[1]!.datos).toEqual({ ok: false, nota: 'No pudo entrar: el sistema no aceptó la clave.' });
    await hasta(() => saludes(m).length === 1);
    expect(saludes(m)).toEqual([{ clase: 'salud', idSistema: 'a' }]);
    m.agente.probar('a');
    await hasta(() => m.agente.resultados.length === 3);
    await espera(100);
    expect(saludes(m)).toHaveLength(1);
    expect(m.agente.resultados[2]!.datos).toEqual({ ok: false, nota: 'No pudo entrar: el sistema no aceptó la clave.' });
  });

  it('cada sincronizacion buena le da la jornada al Vigia con los sistemas guardados', async () => {
    const espia = vi.spyOn(Vigia.prototype, 'alTenerJornada');
    try {
      const m = await conEscucha(await montar());
      await hasta(() => espia.mock.calls.length >= 1);
      expect(espia.mock.calls[0]![0].map((x) => x.id)).toEqual(['a']);
      expect(m.agente.cuenta('puerta.clave')).toBe(0);
    } finally {
      espia.mockRestore();
    }
  });

  it('con la entrada de prueba de Chromium (entrarDePrueba) se usa ese cupo en vez de entrar', async () => {
    const llamadas: string[] = [];
    const falsa = {
      ...entradas,
      entrar: async () => (llamadas.push('entrar'), { ok: false, motivo: 'navegador' } as ResultadoEntrada),
      entrarDePrueba: async () => (llamadas.push('entrarDePrueba'), { ok: false, motivo: 'tiempo' } as ResultadoEntrada),
    } as unknown as NonNullable<OpcionesPuerta['entradas']>;
    const m = await conEscucha(await montar({ entradas: falsa }));
    m.agente.probar('a');
    await hasta(() => m.agente.resultados.length === 1);
    expect(llamadas).toEqual(['entrarDePrueba']);
    expect(m.agente.resultados[0]!.datos).toEqual({ ok: false, nota: 'No pudo entrar: el sistema tardó demasiado.' });
  });
});
