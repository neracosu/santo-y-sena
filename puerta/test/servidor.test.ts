import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { request } from 'undici';
import { readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { connect, type AddressInfo } from 'node:net';
import { createServer, ServerResponse, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { enlaceDeEntrada, hostDe, ipDe } from '../src/servidor.js';
import { trasladar } from '../src/reenvio.js';
import type { Sesion } from '../src/sesiones.js';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import type { Sistema } from '../src/tipos.js';
import { appDeUnaPagina, CLAVE, panelClasico, type AppDeUnaPagina, type SistemaDeMentira } from './fijos/sistemas.js';
import { DIR_CALCE, montar, type Cliente, type Montaje, type Respuesta } from './ayuda.js';

const PASE = '__Host-sys-pase';
const sc = (r: Respuesta): string[] => {
  const v = r.cabeceras['set-cookie'];
  return Array.isArray(v) ? v : v ? [v] : [];
};
const valoresDeSesion = (real: SistemaDeMentira): Set<string> => {
  const s = new Set<string>();
  for (const v of real.vistos) {
    const m = /(?:^|;\s*)sesion=([^;]+)/.exec(String(v.cabeceras.cookie ?? ''));
    if (m) s.add(m[1]!);
  }
  return s;
};

// HTTP/1.1 a mano (para lo que undici no deja mandar o normaliza): devuelve lo recibido hasta el cierre
function crudo(puerto: number, texto: string, esperaMs = 300): Promise<string> {
  return new Promise((res) => {
    const s = connect(puerto, '127.0.0.1');
    let datos = '';
    s.on('data', (t) => (datos += t.toString('latin1')));
    s.on('close', () => res(datos));
    s.on('error', () => undefined);
    s.write(texto);
    setTimeout(() => s.end(), esperaMs);
  });
}

describe('ipDe y hostDe', () => {
  const req = (par: string, cab: Record<string, string>) => ({ socket: { remoteAddress: par }, headers: cab }) as never;
  it('detras de Apache (par local) toma la ULTIMA de X-Forwarded-For', () => {
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }))).toBe('1.2.3.4');
    expect(ipDe(req('::ffff:127.0.0.1', { 'x-forwarded-for': '1.2.3.4' }))).toBe('1.2.3.4');
    expect(ipDe(req('::1', { 'x-forwarded-for': ' 1.2.3.4 ' }))).toBe('1.2.3.4');
  });
  it('un par que no es local no puede elegir su IP', () => {
    expect(ipDe(req('9.9.9.9', { 'x-forwarded-for': '1.2.3.4' }))).toBe('9.9.9.9');
    expect(ipDe(req('127.0.0.1', {}))).toBe('127.0.0.1');
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4, ' }))).toBe('127.0.0.1');
  });
  it('con secreto de proxy, X-Forwarded-For solo cuenta si llega X-Santo-Proxy correcto', () => {
    const S = 'a'.repeat(43);
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4' }), S)).toBe('127.0.0.1');
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4', 'x-santo-proxy': 'a'.repeat(42) + 'b' }), S)).toBe('127.0.0.1');
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4', 'x-santo-proxy': 'a' }), S)).toBe('127.0.0.1');
    expect(ipDe(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4', 'x-santo-proxy': S }), S)).toBe('1.2.3.4');
    expect(ipDe(req('9.9.9.9', { 'x-forwarded-for': '1.2.3.4', 'x-santo-proxy': S }), S)).toBe('9.9.9.9');
  });
  it('hostDe: minusculas y sin puerto', () => {
    expect(hostDe({ headers: { host: 'P-ABC.Puerta.Test:443' } } as never)).toBe('p-abc.puerta.test');
    expect(hostDe({ headers: {} } as never)).toBe('');
  });
});

describe('trasladar', () => {
  const ses = (llegada: string) => ({ llegada }) as Sesion;
  const vieja = ses('http://r/cpsess111/frontend/inicio');
  const nueva = ses('http://r/cpsess222/frontend/inicio');
  it('cambia solo el segmento de la misma posicion', () => {
    expect(trasladar('/cpsess111/frontend/x?a=1', vieja, nueva)).toBe('/cpsess222/frontend/x?a=1');
    expect(trasladar('/otra/cpsess111/x', vieja, nueva)).toBeNull();
    expect(trasladar('/cpsess111/cpsess111', vieja, nueva)).toBe('/cpsess222/cpsess111');
  });
  it('null si no cambio nada o la ruta no lleva el segmento viejo', () => {
    expect(trasladar('/x', vieja, nueva)).toBeNull();
    expect(trasladar('/cpsess111/x', vieja, vieja)).toBeNull();
  });
});

describe('servidor: camino feliz con panelClasico', () => {
  let m: Montaje;
  let real: SistemaDeMentira;
  let otroReal: SistemaDeMentira;
  let c: Cliente;
  let H: string;
  let privada: Respuesta;

  beforeAll(async () => {
    real = await panelClasico();
    otroReal = await panelClasico();
    m = await montar([
      { id: 'panel', nombre: 'Panel <de> pruebas', real },
      { id: 'otro', real: otroReal },
    ]);
    H = m.host('panel');
    c = m.cliente();
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  it('sin pase: 401 con el texto y sin tocar el sistema', async () => {
    const r = await c.pedir(`https://${H}/`);
    expect(r.estado).toBe(401);
    expect(r.texto).toContain('Entrar a Panel &lt;de&gt; pruebas con Santo y Seña');
    expect(r.texto).toContain('Pide un enlace de entrada a quien administra este sistema.');
    expect(r.cabeceras['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(r.cabeceras['x-content-type-options']).toBe('nosniff');
    expect(r.cabeceras['referrer-policy']).toBe('no-referrer');
    expect(r.cabeceras['cache-control']).toBe('no-store');
    expect(real.vistos).toHaveLength(0);
  });

  it('volver que no es una ruta local: 400', async () => {
    for (const v of ['https://malo.ejemplo', '//malo.ejemplo', '/\\malo.ejemplo', 'malo', '/\tx', '/%0a', '/a\nb', '']) {
      const vale = m.puerta.pases.crearVale('prueba', 'panel', H);
      const r = await c.pedir(`https://${H}/__puerta/canjear?vale=${vale}&volver=${encodeURIComponent(v)}`);
      expect(r.estado, JSON.stringify(v)).toBe(v === '/%0a' ? 302 : 400);
    }
  });

  it('volver con caracteres fuera de latin1: se manda serializado y el proceso sigue vivo', async () => {
    const vale = m.puerta.pases.crearVale('prueba', 'panel', H);
    const r = await c.pedir(`https://${H}/__puerta/canjear?vale=${vale}&volver=%2F%E4%B8%80%3Fa%3D%C3%B1`);
    expect(r.estado).toBe(302);
    expect(r.cabeceras.location).toBe('/%E4%B8%80?a=%C3%B1');
    expect((await c.pedir(`https://${H}/`)).estado).not.toBe(500);
  });

  it('un error interno forzado: 500 con pagina fija y el servidor sigue atendiendo', async () => {
    const espia = vi.spyOn(m.puerta.pases, 'verificar').mockImplementationOnce(() => {
      throw new Error('detalle interno que no debe salir');
    });
    const r = await c.pedir(`https://${H}/`);
    espia.mockRestore();
    expect(r.estado).toBe(500);
    expect(r.texto).toContain('Algo falló en la puerta. Intenta de nuevo en un momento.');
    expect(r.texto).not.toContain('detalle interno');
    expect((await c.pedir(`https://${H}/__puerta/x`)).estado).toBe(404);
  });

  it('vale malo o de otro host: 401 y sin pase', async () => {
    const vale = m.puerta.pases.crearVale('prueba', 'otro', m.host('otro'));
    const r = await c.pedir(`https://${H}/__puerta/canjear?vale=${vale}&volver=%2F`);
    expect(r.estado).toBe(401);
    expect(sc(r).some((l) => l.startsWith(`${PASE}=`) && !/max-age=0/i.test(l))).toBe(false);
    // y quedo consumido: ya no sirve ni en su propio host
    const r2 = await c.pedir(`https://${m.host('otro')}/__puerta/canjear?vale=${vale}`);
    expect(r2.estado).toBe(401);
  });

  it('canjear sin volver: 204 con el pase', async () => {
    const c2 = m.cliente();
    const vale = m.puerta.pases.crearVale('prueba', 'panel', H);
    const r = await c2.pedir(`https://${H}/__puerta/canjear?vale=${vale}`);
    expect(r.estado).toBe(204);
    expect(c2.cookie(H, PASE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('canjear con vale bueno: 302 a volver y Set-Cookie del pase', async () => {
    const r = await m.entrar(c, 'panel');
    expect(r.estado).toBe(302);
    expect(r.cabeceras.location).toBe('/');
    expect(r.cabeceras['cache-control']).toBe('no-store');
    expect(r.cabeceras['referrer-policy']).toBe('no-referrer');
    const linea = sc(r).find((l) => l.startsWith(`${PASE}=`))!;
    expect(linea).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=900$/);
    expect(linea).not.toMatch(/domain/i);
  });

  it('con pase: la entrada lleva a la pagina privada (200) con el calce y los enlaces traducidos', async () => {
    privada = await c.pedir(`https://${H}/`, { seguir: true });
    expect(privada.estado).toBe(200);
    expect(new URL(privada.url).pathname).toMatch(/^\/sess\d{10}\/inicio$/);
    const hash = readFileSync(join(DIR_CALCE, 'HASH'), 'utf8').trim();
    const tag = new RegExp(`<script nonce="([^"]+)" src="/__puerta/calce\\.${hash}\\.js" data-config="([^"]+)"></script>`).exec(privada.texto);
    expect(tag).not.toBeNull();
    expect(String(privada.cabeceras['content-security-policy'])).toContain(`'nonce-${tag![1]}'`);
    const config = JSON.parse(tag![2]!.replace(/&quot;/g, '"')) as { pares: Array<{ real: string; puerta: string }>; hermanosSinPase: string[] };
    expect(config.pares).toContainEqual({ real: real.url, puerta: `https://${H}` });
    expect(privada.texto).toMatch(new RegExp(`<a id="otra" href="https://${H.replace(/\./g, '\\.')}/sess\\d{10}/otra">`));
    // el pase se renueva en cada respuesta
    expect(sc(privada).some((l) => l.startsWith(`${PASE}=`))).toBe(true);
  });

  it('GET a la pagina de entrada con sesion viva: 302 a la llegada, sin tocar el sistema; solo con la ruta identica', async () => {
    const antes = real.vistos.length;
    for (const ruta of ['/', '/?a=1']) {
      const r = await c.pedir(`https://${H}${ruta}`);
      expect(r.estado, ruta).toBe(302);
      expect(r.cabeceras.location).toBe(privada.url);
    }
    expect(real.vistos.length).toBe(antes);
    // otra ruta (aunque empiece igual) se reenvia
    const otra = await c.pedir(`https://${H}/no-es-la-entrada`);
    expect(otra.estado).toBe(404);
    expect(real.vistos.at(-1)!.ruta).toBe('/no-es-la-entrada');
  });

  it('el sistema vio su Host, su cookie de sesion y no vio el pase', () => {
    const ultimo = real.vistos.filter((v) => v.ruta.startsWith('/sess')).at(-1)!;
    expect(ultimo.cabeceras.host).toBe(new URL(real.url).host);
    expect(String(ultimo.cabeceras.cookie)).toMatch(/sesion=/);
    for (const v of real.vistos) expect(String(v.cabeceras.cookie ?? '')).not.toContain(PASE);
    expect(ultimo.cabeceras['x-forwarded-for']).toBeUndefined();
  });

  it('csrftoken llega al navegador y un POST que la usa funciona, con Origin propio', async () => {
    const csrf = c.cookie(H, 'csrftoken');
    expect(csrf).toMatch(/^[0-9a-f]{32}$/);
    const ruta = new URL(privada.url).pathname.replace('/inicio', '/accion');
    const r = await c.pedir(`https://${H}${ruta}`, {
      metodo: 'POST',
      cuerpo: `dato=x&csrf=${csrf}`,
      cabeceras: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${H}` },
    });
    expect(r.estado).toBe(200);
    const visto = real.vistos.at(-1)!;
    expect(visto.metodo).toBe('POST');
    expect(visto.cabeceras.origin).toBe(real.url);
    expect(String(visto.cabeceras.cookie)).toContain(`csrftoken=${csrf}`);
    expect(visto.cuerpo.toString()).toBe(`dato=x&csrf=${csrf}`);
  });

  it('CSRF: POST con Origin de otro sistema de la misma puerta → 403 y el sistema no lo ve', async () => {
    const ruta = new URL(privada.url).pathname.replace('/inicio', '/accion');
    const antes = real.vistos.length;
    const casos: Array<Record<string, string>> = [
      { origin: `https://${m.host('otro')}` },
      { origin: 'null' },
      { origin: 'https://otro.ejemplo' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const cab of casos) {
      const r = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=x', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', ...cab } });
      expect(r.estado, JSON.stringify(cab)).toBe(403);
      expect(r.texto).toContain('La puerta no dejó pasar esta petición');
    }
    expect(real.vistos.length).toBe(antes);
  });

  it('CSRF: POST con Origin de un hermano del mismo sistema pasa; sin Origin ni Sec-Fetch-Site tambien', async () => {
    const hermano = m.host('panel', otroReal.url); // otro origen permitido del mismo sistema
    const ruta = new URL(privada.url).pathname.replace('/inicio', '/accion');
    const antes = real.vistos.length;
    const r = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=x', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${hermano}`, 'sec-fetch-site': 'same-site' } });
    expect(real.vistos.length).toBe(antes + 1); // llego al sistema (que decide con su propio Origin)
    expect(r.texto).not.toContain('La puerta no dejó pasar');
    const sin = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=x', cabeceras: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(sin.estado).toBe(200);
    const mismo = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=x', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin' } });
    expect(mismo.estado).toBe(200);
  });

  it('CSRF: Origin null solo pasa con Sec-Fetch-Site exactamente same-origin (Referrer-Policy no-referrer)', async () => {
    const ruta = new URL(privada.url).pathname.replace('/inicio', '/accion');
    const pedir = (extra: Record<string, string>) =>
      c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=x', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null', ...extra } });
    const antes = real.vistos.length;
    for (const sitio of [undefined, 'same-site', 'cross-site', 'none']) {
      const r = await pedir(sitio ? { 'sec-fetch-site': sitio } : {});
      expect(r.estado, String(sitio)).toBe(403);
    }
    expect(real.vistos.length).toBe(antes);
    const bueno = await pedir({ 'sec-fetch-site': 'same-origin' });
    expect(real.vistos.length).toBe(antes + 1);
    expect(bueno.texto).not.toContain('La puerta no dejó pasar');
  });

  it('un throw dentro de los oyentes de reporte queda contenido: 500 y el servidor sigue', async () => {
    await m.entrar(c, 'panel'); // pase fresco: el primer writeHead que se rompe es el 204 del oyente `end`
    const espia = vi.spyOn(ServerResponse.prototype, 'writeHead').mockImplementationOnce(() => {
      throw new Error('fallo en el oyente');
    });
    const r = await c.pedir(`https://${H}/__puerta/reporte`, { metodo: 'POST', cuerpo: '{}' });
    espia.mockRestore();
    expect(r.estado).toBe(500);
    expect((await c.pedir(`https://${H}/__puerta/x`)).estado).toBe(404);
  });

  it('CSRF: GET /logout desde otro sistema → 403 y la sesion sigue; reporte con Origin ajeno → 403', async () => {
    const r = await c.pedir(`https://${H}/logout`, { cabeceras: { 'sec-fetch-site': 'same-site', origin: `https://${m.host('otro')}` } });
    expect(r.estado).toBe(403);
    expect((await c.pedir(privada.url)).estado).toBe(200);
    const antes = m.puerta.reportes().get('panel') ?? 0;
    const rep = await c.pedir(`https://${H}/__puerta/reporte`, { metodo: 'POST', cuerpo: '{}', cabeceras: { origin: `https://${m.host('otro')}` } });
    expect(rep.estado).toBe(403);
    expect(m.puerta.reportes().get('panel') ?? 0).toBe(antes);
  });

  it('el pase esta atado a la IP: otra IP detras de Apache da 401', async () => {
    const pase = c.cookie(H, PASE)!;
    const r = await m.cliente('203.0.113.9').pedir(`https://${H}/`, { cabeceras: { cookie: `${PASE}=${pase}` } });
    expect(r.estado).toBe(401);
  });

  it('el pase de un host no vale en el de otro sistema', async () => {
    const pase = c.cookie(H, PASE)!;
    const antes = otroReal.vistos.length;
    const r = await c.pedir(`https://${m.host('otro')}/`, { cabeceras: { cookie: `${PASE}=${pase}` } });
    expect(r.estado).toBe(401);
    expect(otroReal.vistos.length).toBe(antes);
  });

  it('host desconocido: 404 sin tocar ningun sistema', async () => {
    const antes = [real.vistos.length, otroReal.vistos.length];
    for (const h of ['p-0000000000.puerta.test', 'otro.ejemplo', '127.0.0.1']) {
      const r = await c.pedir(`https://${h}/`);
      expect(r.estado).toBe(404);
    }
    expect([real.vistos.length, otroReal.vistos.length]).toEqual(antes);
  });

  it('/__puerta/ desconocidas: 404 de la puerta, nunca llegan al sistema', async () => {
    const antes = real.vistos.length;
    for (const ruta of ['/__puerta/x', '/__puerta/', '/__puerta', '/%5F%5Fpuerta/x', '/__puerta/canjear/otra']) {
      const r = await c.pedir(`https://${H}${ruta}`);
      expect(r.estado, ruta).toBe(404);
    }
    expect(real.vistos.length).toBe(antes);
  });

  it('rutas ambiguas (//… o con \\): 400 antes de decidir nada; nunca llegan al sistema', async () => {
    const antes = real.vistos.length;
    for (const ruta of ['//__puerta/x', '/\\__puerta/x', '//otro.ejemplo/a', '/a\\b']) {
      const r = await crudo(m.puerta.puerto, `GET ${ruta} HTTP/1.1\r\nHost: ${H}\r\nCookie: ${PASE}=${c.cookie(H, PASE)}\r\nConnection: close\r\n\r\n`);
      expect(r, ruta).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect(real.vistos.length).toBe(antes);
  });

  it('CONNECT no se reenvia: Node cierra la conexion sin respuesta', async () => {
    const antes = real.vistos.length;
    const r = await crudo(m.puerta.puerto, `CONNECT ${new URL(real.url).host} HTTP/1.1\r\nHost: ${H}\r\n\r\n`);
    expect(r).toBe('');
    expect(real.vistos.length).toBe(antes);
  });

  it('calce.<hash>.js: solo con el hash bueno, con su tipo y cache', async () => {
    const hash = readFileSync(join(DIR_CALCE, 'HASH'), 'utf8').trim();
    const r = await c.pedir(`https://${H}/__puerta/calce.${hash}.js`);
    expect(r.estado).toBe(200);
    expect(r.cabeceras['content-type']).toBe('text/javascript; charset=utf-8');
    expect(r.cabeceras['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(r.texto).toBe(readFileSync(join(DIR_CALCE, 'calce.js'), 'utf8'));
    expect((await c.pedir(`https://${H}/__puerta/calce.${'0'.repeat(64)}.js`)).estado).toBe(404);
  });

  it('reporte: exige pase, cuenta por sistema y corta mas de 4 KiB', async () => {
    const antes = m.puerta.reportes().get('panel') ?? 0;
    const r = await c.pedir(`https://${H}/__puerta/reporte`, { metodo: 'POST', cuerpo: '{"u":["https://x.ejemplo"]}', cabeceras: { 'content-type': 'application/json' } });
    expect(r.estado).toBe(204);
    expect(m.puerta.reportes().get('panel')).toBe(antes + 1);
    const sinPase = await m.cliente().pedir(`https://${H}/__puerta/reporte`, { metodo: 'POST', cuerpo: '{}' });
    expect(sinPase.estado).toBe(401);
    const cab = `Host: ${H}\r\nCookie: ${PASE}=${c.cookie(H, PASE)}\r\nContent-Type: application/json\r\n`;
    // declarado de mas
    const declarado = await crudo(m.puerta.puerto, `POST /__puerta/reporte HTTP/1.1\r\n${cab}Content-Length: 5000\r\n\r\n`);
    expect(declarado).toMatch(/^HTTP\/1\.1 413 /);
    // en trozos, sin largo declarado
    const trozo = 'x'.repeat(3000);
    const enTrozos = await crudo(m.puerta.puerto, `POST /__puerta/reporte HTTP/1.1\r\n${cab}Transfer-Encoding: chunked\r\n\r\n${(3000).toString(16)}\r\n${trozo}\r\n${(3000).toString(16)}\r\n${trozo}\r\n0\r\n\r\n`);
    expect(enTrozos).toMatch(/^HTTP\/1\.1 413 /);
    expect(m.puerta.reportes().get('panel')).toBe(antes + 1);
  });

  it('salud solo en salud.<dominio>; sin comprobar Chromium al arrancar no dice que esta bien', async () => {
    const r = await c.pedir('https://salud.puerta.test/__puerta/salud');
    expect(r.estado).toBe(503);
    const j = JSON.parse(r.texto) as { ok: boolean; chromium: boolean; sesiones: number; rss: number };
    expect(j.ok).toBe(false);
    expect(j.chromium).toBe(false);
    expect(Object.keys(j).sort()).toEqual(['chromium', 'ok', 'rss', 'sesiones']);
    expect(j.sesiones).toBe(1);
    expect(j.rss).toBeGreaterThan(0);
    expect((await c.pedir(`https://${H}/__puerta/salud`)).estado).toBe(404);
  });

  it('TRACE: 405; Upgrade websocket sin Origin: 403 (lo atiende el manejador de upgrade); nada llega al sistema', async () => {
    const antes = real.vistos.length;
    expect((await c.pedir(`https://${H}/`, { metodo: 'TRACE' })).estado).toBe(405);
    // undici no deja mandar Upgrade en request(): se habla HTTP a mano
    const ws = await new Promise<string>((res, rej) => {
      const s = connect(m.puerta.puerto, '127.0.0.1');
      let datos = '';
      s.on('data', (t) => (datos += t.toString('latin1')));
      s.on('end', () => res(datos));
      s.on('error', rej);
      s.write(`GET /ws HTTP/1.1\r\nHost: ${H}\r\nCookie: ${PASE}=${c.cookie(H, PASE)}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      setTimeout(() => s.end(), 300);
    });
    expect(ws).toMatch(/^HTTP\/1\.1 403 /);
    expect(real.vistos.length).toBe(antes);
  });

  it('registro: una linea por peticion reenviada, sin consulta, cabeceras ni cuerpo; modo 600', async () => {
    const ruta = new URL(privada.url).pathname;
    await c.pedir(`https://${H}${ruta}?token=ConsultaSecreta`);
    const texto = readFileSync(m.registro, 'utf8');
    expect(statSync(m.registro).mode & 0o777).toBe(0o600);
    const todas = texto.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    // las peticiones reenviadas no llevan `evento`; los canjes y las entradas si (y nada mas)
    const lineas = todas.filter((l) => l.evento === undefined);
    for (const l of lineas) expect(Object.keys(l)).toEqual(['t', 'persona', 'sistema', 'metodo', 'ruta', 'estado', 'bytes', 'ms']);
    for (const l of todas.filter((x) => x.evento !== undefined)) {
      expect(['canje', 'entrada', 'ws-abre']).toContain(l.evento);
      expect(Object.keys(l).filter((k) => k !== 'evento' && k !== 'motivo')).toEqual(['t', 'persona', 'sistema', 'metodo', 'ruta', 'estado', 'bytes', 'ms']);
    }
    expect(todas.some((l) => l.evento === 'entrada' && l.motivo === 'ok' && l.persona === 'prueba' && l.sistema === 'panel')).toBe(true);
    expect(todas.some((l) => l.evento === 'canje' && l.persona === 'prueba' && l.estado === 302)).toBe(true);
    expect(todas.some((l) => l.evento === 'canje' && l.motivo === 'vale-invalido' && l.estado === 401)).toBe(true);
    const ultima = lineas.at(-1)!;
    expect(ultima).toMatchObject({ persona: 'prueba', sistema: 'panel', metodo: 'GET', ruta: '/sess…/inicio', estado: 200 });
    expect(ultima.bytes).toBeGreaterThan(100);
    expect(typeof ultima.ms).toBe('number');
    expect(lineas.some((l) => l.metodo === 'POST' && l.ruta === '/sess…/accion')).toBe(true);
    // las rutas propias (canje con su vale, calce, reporte) no se registran
    expect(lineas.some((l) => String(l.ruta).startsWith('/__puerta'))).toBe(false);
    expect(texto).not.toContain('ConsultaSecreta');
    expect(texto).not.toContain(CLAVE);
    for (const s of valoresDeSesion(real)) expect(texto).not.toContain(s);
    expect(texto).not.toContain(c.cookie(H, PASE)!);
    expect(texto).not.toContain(c.cookie(H, 'csrftoken')!);
  });

  it('ninguna respuesta de la puerta lleva la cookie HttpOnly del sistema ni la clave', () => {
    const sesiones = valoresDeSesion(real);
    expect(sesiones.size).toBeGreaterThan(0);
    expect(c.respuestas.length).toBeGreaterThan(10);
    for (const r of c.respuestas) {
      const todo = JSON.stringify(r.cabeceras) + r.texto;
      for (const s of sesiones) expect(todo).not.toContain(s);
      expect(todo).not.toContain(CLAVE);
      for (const l of sc(r)) expect(l).not.toMatch(/^sesion=/);
    }
  });
});

describe('servidor: arranque', () => {
  it('se niega si el calce no coincide con su HASH', async () => {
    const real = await panelClasico();
    await expect(montar([{ id: 'panel', real }], { dirCalce: '/nonexistent-calce' })).rejects.toThrow();
    await real.cerrar();
  });

  it('se niega a arrancar con un sistema cuyo inicio no es https sin permitirInternos', async () => {
    const { crearPuerta } = await import('../src/servidor.js');
    const { mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const registro = join(mkdtempSync(join(tmpdir(), 'puerta-')), 'registro.jsonl');
    const base = { dominio: 'puerta.test', puerto: 0, secreto: new Uint8Array(32), fuente: { obtener: async () => ({ usuario: 'u', clave: 'c' }) }, chromium: '/no', dirCalce: DIR_CALCE, registro };
    await expect(crearPuerta({ ...base, sistemas: [{ id: 'x', nombre: 'X', inicio: 'http://panel.ejemplo.com/', alias: 'x' }] })).rejects.toThrow(/https/);
    expect(existsSync(registro)).toBe(false); // se nego antes de abrir nada
  });

  it('comprobarChromium: la salud dice chromium true si se lanzo con la configuracion real; con uno que no arranca, 503 y false', async () => {
    const real = await panelClasico();
    const bien = await montar([{ id: 'panel', real }], { comprobarChromium: true });
    const mal = await montar([{ id: 'panel', real }], { comprobarChromium: true, chromium: '/no-hay-chromium' });
    try {
      const rb = await bien.cliente().pedir('https://salud.puerta.test/__puerta/salud');
      expect(rb.estado).toBe(200);
      expect(JSON.parse(rb.texto)).toMatchObject({ ok: true, chromium: true });
      const rm = await mal.cliente().pedir('https://salud.puerta.test/__puerta/salud');
      expect(rm.estado).toBe(503);
      expect(JSON.parse(rm.texto)).toMatchObject({ ok: false, chromium: false });
    } finally {
      await bien.cerrar();
      await mal.puerta.cerrar();
    }
  });

  it('enlaceDeEntrada: un vale de 60 s para el origen de inicio, que se canjea una vez', async () => {
    const real = await panelClasico();
    const m = await montar([{ id: 'panel', real }]);
    try {
      const s = m.puerta.origenes.sistema('panel')!;
      const enlace = new URL(enlaceDeEntrada(m.puerta, s, 'prueba'));
      expect(enlace.origin).toBe(`https://${m.host('panel')}`);
      expect(enlace.pathname).toBe('/__puerta/canjear');
      expect(enlace.searchParams.get('volver')).toBe('/');
      const c = m.cliente();
      expect((await c.pedir(enlace.href)).estado).toBe(302);
      expect((await m.cliente().pedir(enlace.href)).estado).toBe(401);
      expect(real.vistos).toHaveLength(0);
    } finally {
      await m.cerrar();
    }
  });

  it('escucha solo en 127.0.0.1', async () => {
    const real = await panelClasico();
    const m = await montar([{ id: 'panel', real }]);
    try {
      const r = await request(`http://127.0.0.1:${m.puerta.puerto}/`, { headers: { host: m.host('panel') } });
      await r.body.dump();
      expect(r.statusCode).toBe(401);
      // por otra interfaz de esta maquina, el mismo puerto (el nuestro) no responde
      const otra = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
      if (otra) {
        const error = await new Promise<string>((res) => {
          const s = connect(m.puerta.puerto, otra.address);
          s.once('connect', () => {
            s.destroy();
            res('conecto');
          });
          s.once('error', (e: NodeJS.ErrnoException) => res(e.code ?? 'error'));
        });
        expect(error).toBe('ECONNREFUSED');
      }
    } finally {
      await m.cerrar();
    }
  });
});

describe('servidor: sesion vencida y salida', () => {
  let m: Montaje;
  let real: SistemaDeMentira;
  let H: string;
  const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    // margen holgado: la persona sigue la redireccion mucho antes de 1,5 s; la espera de 1,6 s la vence
    real = await panelClasico({ venceMs: 1500 });
    m = await montar([{ id: 'panel', nombre: 'Panel corto', real }]);
    H = m.host('panel');
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  it('un GET tras el vencimiento vuelve a entrar solo y llega a la pagina privada', async () => {
    const c = m.cliente();
    await m.entrar(c, 'panel', 'uno');
    const primera = await c.pedir(`https://${H}/`, { seguir: true });
    expect(primera.estado).toBe(200);
    expect(primera.texto).toContain('Inicio del panel');
    await esperar(1600);
    const r = await c.pedir(primera.url, { seguir: true });
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('Inicio del panel');
    // se entro de nuevo: al menos dos POST /login al sistema real
    expect(real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === '/login').length).toBeGreaterThanOrEqual(2);
  });

  it('un POST tras el vencimiento: 409 con su texto y el sistema no lo recibe dos veces', async () => {
    const c = m.cliente();
    await m.entrar(c, 'panel', 'dos');
    const p = await c.pedir(`https://${H}/`, { seguir: true });
    const ruta = new URL(p.url).pathname.replace('/inicio', '/accion');
    await esperar(1600);
    const antes = real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === ruta).length;
    const r = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=unico', cabeceras: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(r.estado).toBe(409);
    expect(r.texto).toContain('La sesión de Panel corto se había vencido y ya volvimos a entrar. Repite lo que estabas haciendo.');
    expect(real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === ruta).length).toBe(antes + 1);
  });

  it('la regla de salida: ruta y parametros action, _task, route; solo en navegaciones o envios', async () => {
    const { esSalida } = await import('../src/reenvio.js');
    const doc = { 'sec-fetch-dest': 'document' };
    for (const r of ['/logout', '/x/log_out', '/a/signout?x', '/sign_out', '/logoff.php', '/salir', '/cpsess1/logout/?locale=es', '/index.php?action=logout',
      '/x?y=1&action=logout', '/wp-login.php?action=logout&_wpnonce=1', '/?_task=logout&_token=abc', '/index.php?route=/logout', '/LogOut', '/%6Cogout']) {
      expect(esSalida(r, {}), r).toBe(true);
      expect(esSalida(r, doc), r).toBe(true);
      expect(esSalida(r, { 'sec-fetch-dest': 'empty' }), r).toBe(true);
    }
    for (const r of ['/salirse', '/logouts', '/blogout', '/salida', '/x?faction=logout', '/x?next=/logout', '/x?q=salir', '/buscar?texto=logout', '/?_task=mail'])
      expect(esSalida(r, doc), r).toBe(false);
    // un recurso llamado logout.* (icono, script, estilo, fuente, imagen) no cierra nada
    for (const [r, dest] of [['/img/logout.svg', 'image'], ['/icon-logout.png', 'image'], ['/js/logout.js', 'script'], ['/css/salir.css', 'style'], ['/f/logout.woff2', 'font'], ['/logout', 'iframe']])
      expect(esSalida(r!, { 'sec-fetch-dest': dest! }), r).toBe(false);
  });
});

describe('servidor: salida', () => {
  let m: Montaje;
  let real: SistemaDeMentira;
  let H: string;

  beforeAll(async () => {
    real = await panelClasico();
    m = await montar([{ id: 'panel', nombre: 'Panel corto', real }]);
    H = m.host('panel');
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  it('salir: no se reenvia, cierra sesion y pase de esa persona; otra persona sigue dentro', async () => {
    const ana = m.cliente();
    const beto = m.cliente();
    await m.entrar(ana, 'panel', 'ana');
    await m.entrar(beto, 'panel', 'beto');
    expect((await ana.pedir(`https://${H}/`, { seguir: true })).estado).toBe(200);
    const pb = await beto.pedir(`https://${H}/`, { seguir: true });
    expect(pb.estado).toBe(200);
    const antes = real.vistos.length;
    const r = await ana.pedir(`https://${H}/salir`);
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('Saliste de Panel corto.');
    expect(sc(r)).toContain('__Host-sys-pase=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    expect(r.cabeceras['clear-site-data']).toBe('"storage"');
    expect(real.vistos.length).toBe(antes);
    // aun con el pase viejo, ana ya no entra
    const viejo = await ana.pedir(`https://${H}/`, { cabeceras: { cookie: '' } });
    expect(viejo.estado).toBe(401);
    expect((await beto.pedir(pb.url, { seguir: true })).estado).toBe(200);
  });
});

describe('servidor: tiempos, cortes y flujo (Review Focus)', () => {
  const MB = 1_048_576;

  // mide el maximo de rss durante `trabajo` respecto del inicio
  async function picoRss<T>(trabajo: () => Promise<T>): Promise<{ valor: T; sube: number }> {
    const base = process.memoryUsage().rss;
    let pico = base;
    const reloj = setInterval(() => {
      pico = Math.max(pico, process.memoryUsage().rss);
    }, 20);
    try {
      const valor = await trabajo();
      pico = Math.max(pico, process.memoryUsage().rss);
      return { valor, sube: pico - base };
    } finally {
      clearInterval(reloj);
    }
  }

  it("lento 'cuelga': 504 con su texto, con los tiempos inyectados", async () => {
    const real = await panelClasico({ lento: 'cuelga' });
    const m = await montar([{ id: 'panel', nombre: 'Panel lento', real }], { tiempos: { cabecerasMs: 400 } });
    try {
      const c = m.cliente();
      await m.entrar(c, 'panel');
      expect((await c.pedir(`https://${m.host('panel')}/`, { seguir: true })).estado).toBe(200);
      const t0 = Date.now();
      const r = await c.pedir(`https://${m.host('panel')}/lento`);
      expect(r.estado).toBe(504);
      expect(r.texto).toContain('No pudimos llegar a Panel lento. Intenta de nuevo en un momento.');
      expect(Date.now() - t0).toBeLessThan(61_000);
    } finally {
      await m.cerrar();
    }
  }, 60_000);

  describe('con un panel que corta, descarga y recibe', () => {
    let m: Montaje;
    let real: SistemaDeMentira;
    let c: Cliente;
    let H: string;
    const resueltos: string[] = [];
    let testigo: SistemaDeMentira;

    beforeAll(async () => {
      real = await panelClasico({ lento: 'corta' });
      testigo = await panelClasico();
      m = await montar([{ id: 'panel', nombre: 'Panel', real }, { id: 'testigo', real: testigo }], {
        resolver: async (h) => {
          resueltos.push(h);
          return ['127.0.0.1'];
        },
      });
      H = m.host('panel');
      c = m.cliente();
      await m.entrar(c, 'panel');
      expect((await c.pedir(`https://${H}/`, { seguir: true })).estado).toBe(200);
    }, 60_000);
    afterAll(async () => {
      await m?.cerrar();
    });

    it("lento 'corta': se cierra la conexion con el navegador (sin final limpio) y la puerta sigue atendiendo", async () => {
      const r = await c.pedir(`https://${H}/lento`).catch((e: Error) => e);
      expect(r).toBeInstanceOf(Error);
      const otra = await c.pedir(`https://${H}/`, { seguir: true });
      expect(otra.estado).toBe(200);
    });

    it('GET /bajar?mb=300 pasa completo y en flujo', async () => {
      const { valor, sube } = await picoRss(() => c.pedir(`https://${H}/bajar?mb=300`, { contar: true }));
      expect(valor.estado).toBe(200);
      expect(c.bytes).toBe(300 * MB);
      expect(sube).toBeLessThan(60 * MB);
    }, 120_000);

    it('POST /subir de 300 MB pasa completo y en flujo', async () => {
      const trozo = Buffer.alloc(64 * 1024, 0x63);
      const cuerpo = Readable.from(
        (function* () {
          for (let i = 0; i < (300 * MB) / trozo.length; i++) yield trozo;
        })(),
      );
      const { valor, sube } = await picoRss(() =>
        c.pedir(`https://${H}/subir`, {
          metodo: 'POST',
          cuerpo,
          cabeceras: { 'content-type': 'application/octet-stream', 'content-length': String(300 * MB) },
        }),
      );
      expect(valor.estado).toBe(200);
      expect(JSON.parse(valor.texto)).toEqual({ bytes: 300 * MB });
      expect(sube).toBeLessThan(60 * MB);
    }, 120_000);

    it('si la persona se va a media descarga, la puerta sigue atendiendo', async () => {
      const { request: pedir } = await import('undici');
      const pase = c.cookie(H, PASE)!;
      const res = await pedir(`http://127.0.0.1:${m.puerta.puerto}/bajar?mb=4096`, { headers: { host: H, cookie: `${PASE}=${pase}` } });
      let n = 0;
      for await (const t of res.body) {
        n += (t as Buffer).length;
        if (n > 8 * MB) break; // sale del bucle: destruye el cuerpo
      }
      // el sistema real deja de mandar: la puerta sigue atendiendo enseguida
      const otra = await c.pedir(`https://${H}/`, { seguir: true });
      expect(otra.estado).toBe(200);
    }, 60_000);

    it('la redireccion a https://fuera.ejemplo/ muestra «quiere llevarte» y la puerta no sale hacia alla', async () => {
      const antes = real.vistos.length;
      const r = await c.pedir(`https://${H}/fuera`);
      expect(r.estado).toBe(200);
      expect(r.texto).toContain('Panel quiere llevarte a fuera.ejemplo, que está fuera de este sistema.');
      expect(r.texto).toContain('<a href="/">Volver</a>');
      expect(r.texto).toContain('<a href="https://fuera.ejemplo/" rel="noreferrer noopener">Abrir fuera de la puerta</a>');
      expect(r.cabeceras.location).toBeUndefined();
      expect(r.cabeceras['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
      // la puerta solo pidio /fuera al sistema real, y nada mas salio de ella (ni DNS ni otro sistema)
      expect(real.vistos.slice(antes).map((v) => `${v.metodo} ${v.ruta}`)).toEqual(['GET /fuera']);
      expect(resueltos).toEqual([]);
      expect(testigo.vistos).toEqual([]);
    });
  });
});

describe('servidor: salto entre hermanos (appDeUnaPagina)', () => {
  let m: Montaje;
  let app: AppDeUnaPagina;
  let otroReal: SistemaDeMentira;
  let c: Cliente;
  let H: string;
  let HA: string;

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

  beforeAll(async () => {
    app = await appDeUnaPagina();
    otroReal = await panelClasico();
    m = await montar([{ id: 'app', nombre: 'App', real: app }, { id: 'otro', real: otroReal }], { entradas });
    H = m.host('app');
    c = m.cliente();
    await m.entrar(c, 'app');
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  it('la primera pagina ya trae la API traducida a su hermano (el calce saltara antes de pedirla)', async () => {
    const r = await c.pedir(`https://${H}/`);
    expect(r.estado).toBe(200);
    HA = m.host('app', app.urlApi);
    expect(r.texto).toContain(`https://${HA}/api/datos`);
    const config = JSON.parse(/data-config="([^"]+)"/.exec(r.texto)![1]!.replace(/&quot;/g, '"')) as Record<string, unknown>;
    expect(Object.keys(config)).toEqual(['pares']);
  });

  it('salto con pase: 302 a canjear en el hermano; canjeado, la API responde con la sesion', async () => {
    const r = await c.pedir(`https://${H}/__puerta/salto?a=${HA}`);
    expect(r.estado).toBe(302);
    const destino = new URL(String(r.cabeceras.location));
    expect(destino.origin).toBe(`https://${HA}`);
    expect(destino.pathname).toBe('/__puerta/canjear');
    expect(destino.searchParams.get('vale')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(destino.searchParams.has('volver')).toBe(false);
    const canje = await c.pedir(destino.href);
    expect(canje.estado).toBe(204);
    const api = await c.pedir(`https://${HA}/api/datos`, { cabeceras: { origin: `https://${H}` } });
    expect(api.estado).toBe(200);
    expect(JSON.parse(api.texto)).toEqual({ ok: true });
    expect(api.cabeceras['access-control-allow-origin']).toBe(`https://${H}`);
  });

  it('salto a otro sistema, a un host desconocido o a si mismo: 400; sin pase: 401', async () => {
    for (const a of [m.host('otro'), 'p-0000000000.puerta.test', H, '', 'x y']) {
      const r = await c.pedir(`https://${H}/__puerta/salto?a=${encodeURIComponent(a)}`);
      expect(r.estado, a).toBe(400);
    }
    expect((await m.cliente().pedir(`https://${H}/__puerta/salto?a=${HA}`)).estado).toBe(401);
  });

  it('salto pedido desde otro sitio (Sec-Fetch-Site: cross-site): 403', async () => {
    const r = await c.pedir(`https://${H}/__puerta/salto?a=${HA}`, { cabeceras: { 'sec-fetch-site': 'cross-site' } });
    expect(r.estado).toBe(403);
  });

  it('el vale del salto solo lo canjea la IP del pase que lo pidio (y hereda su tope)', async () => {
    const r = await c.pedir(`https://${H}/__puerta/salto?a=${HA}`);
    expect(r.estado).toBe(302);
    const ajeno = await m.cliente('198.51.100.9').pedir(String(r.cabeceras.location));
    expect(ajeno.estado).toBe(401);
    expect(ajeno.cabeceras['set-cookie']).toBeUndefined();
  });

  it('el pase del hermano vale solo en el hermano', async () => {
    const paseApi = c.cookie(HA, PASE)!;
    const r = await m.cliente().pedir(`https://${H}/`, { cabeceras: { cookie: `${PASE}=${paseApi}` } });
    expect(r.estado).toBe(401);
  });
});

describe('servidor: la persona se va a medias', () => {
  // sistema minimo: /infinito manda sin fin; /tragar lee sin fin; anota cuando su lado se cierra
  const eventos: string[] = [];
  let entrar = 0;
  let rechazos = 0;
  let vigente = ''; // la unica sesion que /dato acepta (la de la ultima entrada)
  let url = '';
  let ahora = Date.now(); // reloj inyectado
  let srv: Server;
  let m: Montaje;
  let c: Cliente;
  let H: string;

  beforeAll(async () => {
    srv = createServer((req, res) => {
      if (req.url === '/infinito') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const trozo = Buffer.alloc(65_536, 0x64);
        const empujar = (): void => {
          while (!res.destroyed && res.write(trozo));
        };
        res.on('drain', empujar);
        res.on('close', () => eventos.push(res.writableFinished ? 'infinito-terminado' : 'infinito-abortado'));
        empujar();
        return;
      }
      if (req.url === '/dato') {
        const ok = (req.headers.cookie ?? '').includes(`sesion=${vigente}`);
        // los 401 salen escalonados: algunos llegan cuando la sesion nueva ya esta instalada
        setTimeout(() => {
          res.writeHead(ok ? 200 : 401, { 'content-type': 'text/plain' });
          res.end(ok ? 'dato' : 'no');
        }, ok ? 0 : 15 * (rechazos++ % 10));
        return;
      }
      if (req.url === '/privada') {
        const ok = (req.headers.cookie ?? '').includes(`sesion=${vigente}`);
        if (ok) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('privada');
        } else {
          res.writeHead(302, { location: '/' });
          res.end();
        }
        return;
      }
      if (req.url === '/tira') {
        // tira la sesion en cada peticion: cada reentrada sirve una vez
        const ok = (req.headers.cookie ?? '').includes(`sesion=${vigente}`);
        if (ok) vigente = 'tirada';
        res.writeHead(ok ? 200 : 401, { 'content-type': 'text/plain' });
        res.end(ok ? 'tira' : 'no');
        return;
      }
      if (req.url === '/pisa') {
        res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': ['__Host-sys-pase=malo; Path=/; Secure', '__host-sys-pase=malo2; Path=/', 'buena=1; Path=/'] });
        res.end('pisa');
        return;
      }
      if (req.url === '/parcial') {
        const cuerpo = `<a href="${url}/x">parte</a>`;
        res.writeHead(206, { 'content-type': 'text/html', 'content-range': `bytes 100-${99 + cuerpo.length}/5000`, 'content-length': String(cuerpo.length) });
        res.end(cuerpo);
        return;
      }
      if (req.url === '/no') {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('no');
        return;
      }
      if (req.url === '/creado') {
        res.writeHead(201, { 'content-type': 'application/json', location: 'https://fuera.ejemplo/recurso/1' });
        res.end('{"id":1}');
        return;
      }
      if (req.url === '/recarga') {
        res.writeHead(200, { 'content-type': 'text/plain', refresh: '0; url=https://fuera.ejemplo/' });
        res.end('recarga');
        return;
      }
      if (req.url === '/tragar') {
        req.on('data', () => undefined);
        req.on('end', () => eventos.push('tragar-completo'));
        req.on('close', () => eventos.push(req.complete ? 'tragar-cerrado' : 'tragar-abortado'));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const entradas = {
      entrar: async (): Promise<ResultadoEntrada> => {
        entrar++;
        await new Promise((r) => setTimeout(r, 30)); // una entrada tarda algo: las concurrentes la encuentran en curso
        vigente = `s${entrar}`;
        return {
          ok: true,
          cookies: [{ name: 'sesion', value: vigente, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
          ua: 'UA',
          llegada: `${url}/dentro`,
          receta: null,
          entrada: `${url}/`,
        };
      },
      cerrar: async () => undefined,
    };
    m = await montar([{ id: 'flujo', nombre: 'Panel flujo', real: { url, vistos: [], cerrar: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }) } }], { entradas, reloj: () => ahora });
    H = m.host('flujo');
    c = m.cliente();
    await m.entrar(c, 'flujo');
  }, 30_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  const esperarEvento = async (e: string): Promise<void> => {
    for (let i = 0; i < 100 && !eventos.includes(e); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it('descarga: al irse la persona se aborta la peticion al sistema real', async () => {
    const pase = c.cookie(H, PASE)!;
    const res = await request(`http://127.0.0.1:${m.puerta.puerto}/infinito`, { headers: { host: H, cookie: `${PASE}=${pase}` } });
    let n = 0;
    for await (const t of res.body) {
      n += (t as Buffer).length;
      if (n > 4 * 1_048_576) break;
    }
    await esperarEvento('infinito-abortado');
    expect(eventos).toContain('infinito-abortado');
  });

  it('10 peticiones a la vez sobre una sesion caida: UNA entrada y las 10 terminan bien', async () => {
    const d = m.cliente();
    await m.entrar(d, 'flujo', 'concurrente');
    expect((await d.pedir(`https://${H}/dato`)).estado).toBe(200);
    vigente = 'otra'; // el sistema real tiro la sesion
    const antes = entrar;
    const rs = await Promise.all(Array.from({ length: 10 }, () => d.pedir(`https://${H}/dato`)));
    expect(rs.map((r) => r.estado)).toEqual(Array(10).fill(200));
    expect(rs.some((r) => r.texto.includes('No pudimos entrar'))).toBe(false);
    expect(entrar - antes).toBe(1);
  });

  it('un 401 que sigue tras reentrar no es sesion caida: una entrada, el 401 tal cual y espera de 60 s (que se duplica)', async () => {
    const e = m.cliente();
    await m.entrar(e, 'flujo', 'cuatro');
    expect((await e.pedir(`https://${H}/dato`)).estado).toBe(200);
    const antes = entrar;
    const estados: number[] = [];
    for (let i = 0; i < 3; i++) estados.push((await e.pedir(`https://${H}/no`)).estado);
    expect(estados).toEqual([401, 401, 401]);
    expect(e.respuestas.at(-1)!.texto).toBe('no');
    expect(entrar - antes).toBe(1);
    // la sesion sigue sirviendo para lo demas
    expect((await e.pedir(`https://${H}/dato`)).estado).toBe(200);
    ahora += 59_000;
    await e.pedir(`https://${H}/no`);
    expect(entrar - antes).toBe(1);
    ahora += 2_000; // pasados 60 s: una reentrada mas, que tampoco sirve
    expect((await e.pedir(`https://${H}/no`)).estado).toBe(401);
    expect(entrar - antes).toBe(2);
    ahora += 61_000; // ahora la espera es de 120 s
    await e.pedir(`https://${H}/no`);
    expect(entrar - antes).toBe(2);
    ahora += 60_000;
    await e.pedir(`https://${H}/no`);
    expect(entrar - antes).toBe(3);
  });

  it('sesion caida de verdad durante la espera: sin bucle, pagina 503 con retry-after; pasada la espera vuelve a entrar', async () => {
    const f = m.cliente();
    await m.entrar(f, 'flujo', 'cinco');
    expect((await f.pedir(`https://${H}/privada`)).estado).toBe(200);
    expect((await f.pedir(`https://${H}/no`)).estado).toBe(401); // abre la espera de 60 s
    vigente = 'perdida'; // ahora la sesion se cae de verdad
    const antes = entrar;
    const r = await f.pedir(`https://${H}/privada`, { seguir: true });
    const saltos = f.respuestas.slice(f.respuestas.indexOf(r) - 1);
    expect(r.estado).toBe(503);
    expect(saltos.length).toBeLessThanOrEqual(2);
    expect(r.texto).toContain('La sesión de Panel flujo se venció. Intenta de nuevo en un momento.');
    expect(Number(r.cabeceras['retry-after'])).toBeGreaterThan(0);
    expect(Number(r.cabeceras['retry-after'])).toBeLessThanOrEqual(60);
    expect(r.cabeceras['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
    // un POST que parece caido durante la espera: la misma pagina 503, no la respuesta del sistema
    const post = await f.pedir(`https://${H}/privada`, { metodo: 'POST', cuerpo: 'x=1' });
    expect(post.estado).toBe(503);
    expect(post.texto).toContain('se venció');
    expect(entrar).toBe(antes);
    ahora += 61_000;
    const tras = await f.pedir(`https://${H}/privada`, { seguir: true });
    expect(tras.estado).toBe(200);
    expect(tras.texto).toBe('privada');
    expect(entrar).toBe(antes + 1);
  });

  it('techo: 3 reentradas utiles en un minuto; la cuarta da la pagina de entrada fallida y no entra', async () => {
    const g = m.cliente();
    await m.entrar(g, 'flujo', 'seis');
    expect((await g.pedir(`https://${H}/tira`)).estado).toBe(200);
    const antes = entrar;
    for (let i = 0; i < 3; i++) expect((await g.pedir(`https://${H}/tira`)).estado).toBe(200);
    expect(entrar - antes).toBe(3);
    const cuarta = await g.pedir(`https://${H}/tira`);
    expect(cuarta.estado).toBe(502);
    expect(cuarta.texto).toContain('No pudimos entrar a Panel flujo. Avisa a quien lo administra.');
    expect(entrar - antes).toBe(3);
  });

  it('una cookie legible del sistema con el nombre del pase no pisa el pase', async () => {
    const r = await c.pedir(`https://${H}/pisa`);
    const lineas = sc(r);
    expect(lineas.filter((l) => /^__host-sys-pase=/i.test(l))).toHaveLength(1);
    expect(lineas.find((l) => /^__host-sys-pase=/i.test(l))).toMatch(/^__Host-sys-pase=[A-Za-z0-9_-]{43};/);
    expect(lineas.join('\n')).not.toContain('malo');
    expect(lineas.some((l) => l.startsWith('buena=1'))).toBe(true);
  });

  it('206 de un tipo reescribible: no se reescribe, con su content-range; pasa solo por el tachado (sin content-length)', async () => {
    const r = await c.pedir(`https://${H}/parcial`, { cabeceras: { range: 'bytes=100-' } });
    const cuerpo = `<a href="${url}/x">parte</a>`;
    expect(r.estado).toBe(206);
    expect(r.texto).toBe(cuerpo);
    expect(r.cabeceras['content-range']).toBe(`bytes 100-${99 + cuerpo.length}/5000`);
    // la clave de la sesion se tacha tambien de un trozo: el largo puede cambiar, asi que no se promete
    expect(r.cabeceras['content-length']).toBeUndefined();
  });

  it('Location de fuera en una respuesta que no redirige: se quita y el cuerpo llega', async () => {
    const r = await c.pedir(`https://${H}/creado`);
    expect(r.estado).toBe(201);
    expect(r.cabeceras.location).toBeUndefined();
    expect(r.texto).toBe('{"id":1}');
  });

  it('Refresh hacia fuera: pagina de «quiere llevarte»', async () => {
    const r = await c.pedir(`https://${H}/recarga`);
    expect(r.estado).toBe(200);
    expect(r.cabeceras.refresh).toBeUndefined();
    expect(r.texto).toContain('Panel flujo quiere llevarte a fuera.ejemplo, que está fuera de este sistema.');
  });

  it('subida: al irse la persona se aborta la peticion al sistema real', async () => {
    const pase = c.cookie(H, PASE)!;
    const corte = new AbortController();
    const trozo = Buffer.alloc(65_536, 0x65);
    let enviados = 0;
    const cuerpo = new Readable({
      read() {
        enviados += trozo.length;
        if (enviados > 4 * 1_048_576) corte.abort();
        else this.push(trozo);
      },
    });
    await request(`http://127.0.0.1:${m.puerta.puerto}/tragar`, {
      method: 'POST',
      headers: { host: H, cookie: `${PASE}=${pase}`, 'content-length': String(64 * 1_048_576) },
      body: cuerpo,
      signal: corte.signal,
    }).catch(() => undefined);
    await esperarEvento('tragar-abortado');
    expect(eventos).toContain('tragar-abortado');
    expect(eventos).not.toContain('tragar-completo');
  });
});

describe('servidor: revision final con un sistema propio (tachado, entre sitios, salidas)', () => {
  const SESION = 'sesion-real-0123456789abcdef';
  const vistos: Array<{ metodo: string; ruta: string; cookie: string }> = [];
  let srv: Server;
  let url = '';
  let m: Montaje;
  let H = '';
  let HB = '';
  let c: Cliente;

  beforeAll(async () => {
    srv = createServer((req, res) => {
      vistos.push({ metodo: req.method ?? 'GET', ruta: req.url ?? '/', cookie: String(req.headers.cookie ?? '') });
      req.resume();
      const ruta = new URL(req.url ?? '/', 'http://x').pathname;
      if (ruta === '/eco') {
        // una pagina de depuracion que imprime la peticion (como un phpinfo)
        const ck = String(req.headers.cookie ?? '');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<pre>Cookie: ${ck}\nCodificada: ${encodeURIComponent(ck)}</pre>`);
        return;
      }
      if (ruta === '/eco.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ cookie: String(req.headers.cookie ?? '') }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const entradas = {
      entrar: async (): Promise<ResultadoEntrada> => ({
        ok: true,
        cookies: [{ name: 'sesion', value: SESION, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
        ua: 'UA',
        llegada: `${url}/dentro`,
        receta: null,
        entrada: `${url}/`,
      }),
      cerrar: async () => undefined,
    };
    const otro = await panelClasico();
    m = await montar(
      [
        { id: 'propio', nombre: 'Sistema propio', real: { url, vistos: [], cerrar: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }) } },
        { id: 'otro', real: otro },
      ],
      { entradas },
    );
    H = m.host('propio');
    HB = m.host('otro');
    c = m.cliente();
    await m.entrar(c, 'propio');
  }, 60_000);
  afterAll(async () => {
    await m?.cerrar();
  });

  it('una pagina que imprime la peticion no le muestra a la persona la cookie HttpOnly (I4)', async () => {
    for (const ruta of ['/eco', '/eco.json']) {
      const r = await c.pedir(`https://${H}${ruta}`);
      expect(r.estado, ruta).toBe(200);
      expect(vistos.at(-1)!.cookie, ruta).toContain(SESION); // el sistema si la recibio
      expect(r.texto, ruta).not.toContain(SESION);
      expect(r.texto, ruta).not.toContain(encodeURIComponent(SESION));
      expect(r.texto, ruta).toContain('[oculto]');
    }
  });

  // I5: entre sistemas, solo pasa lo que viene de un host del mismo sistema o la navegacion de primer nivel
  const nuevas = (): number => vistos.length;
  it('same-site o cross-site sin Origin ni Referer del sistema: 403 y el sistema no lo ve (imagen, script, iframe, fetch)', async () => {
    const casos: Array<Record<string, string>> = [
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script', referer: `https://${HB}/pagina` },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', referer: `https://${HB}/` },
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: `https://${HB}` },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: 'null' },
      // un Origin ajeno manda aunque el Referer sea del sistema
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: `https://${HB}`, referer: `https://${H}/` },
    ];
    for (const cab of casos) {
      const antes = nuevas();
      const r = await c.pedir(`https://${H}/x`, { cabeceras: cab });
      expect(r.estado, JSON.stringify(cab)).toBe(403);
      expect(nuevas(), JSON.stringify(cab)).toBe(antes);
    }
  });

  it('pasa la navegacion de primer nivel desde otro sitio y lo que trae Origin o Referer de un host del mismo sistema', async () => {
    const HH = m.puerta.origenes.hostDe('propio', 'http://127.0.0.1:1')!; // un hermano del mismo sistema
    const casos: Array<Record<string, string>> = [
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', referer: `https://${HB}/` },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image', referer: `https://${HH}/app` },
      { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', origin: `https://${HH}` },
      { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' },
      {},
    ];
    for (const cab of casos) {
      const r = await c.pedir(`https://${H}/x`, { cabeceras: cab });
      expect(r.estado, JSON.stringify(cab)).toBe(200);
    }
    // la navegacion de primer nivel no vale para un POST
    const post = await c.pedir(`https://${H}/x`, { metodo: 'POST', cuerpo: 'a=1', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    expect(post.estado).toBe(403);
  });

  it('pedir un icono logout.svg no cierra la sesion; ?_task=logout si (I7)', async () => {
    const icono = await c.pedir(`https://${H}/img/logout.svg`, { cabeceras: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
    expect(icono.estado).toBe(200);
    expect(vistos.at(-1)!.ruta).toBe('/img/logout.svg');
    expect((await c.pedir(`https://${H}/x`)).estado).toBe(200); // sigue dentro
    const antes = vistos.length;
    const salir = await c.pedir(`https://${H}/?_task=logout&_token=t`, { cabeceras: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    expect(salir.texto).toContain('Saliste de Sistema propio.');
    expect(vistos.length).toBe(antes);
    expect((await c.pedir(`https://${H}/x`)).estado).toBe(401);
    const lineas = readFileSync(m.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lineas.some((l) => l.evento === 'salida' && l.persona === 'prueba' && l.sistema === 'propio')).toBe(true);
    await m.entrar(c, 'propio'); // las pruebas siguientes vuelven a entrar
  });

  it('un salto pedido desde otro sistema (same-site sin Origin ni Referer del sistema): 403', async () => {
    const HH = m.puerta.origenes.hostDe('propio', 'http://127.0.0.1:1')!;
    const r = await c.pedir(`https://${H}/__puerta/salto?a=${HH}`, { cabeceras: { 'sec-fetch-site': 'same-site', 'sec-fetch-dest': 'image', referer: `https://${HB}/` } });
    expect(r.estado).toBe(403);
  });
});

describe('servidor: entrada y aplicacion en la misma ruta (I6) y reentradas por señal', () => {
  // sistema tipo Roundcube: entrada en `/` y la aplicacion en `/?_task=...`
  let entradasHechas = 0;
  let srv: Server;
  let url = '';
  let ahora = 1_000_000;
  const montarCon = async (llegada: (u: string) => string): Promise<{ m: Montaje; H: string; c: Cliente }> => {
    entradasHechas = 0;
    srv = createServer((req, res) => {
      req.resume();
      const u = new URL(req.url ?? '/', 'http://x');
      const html = (cuerpo: string): void => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(cuerpo);
      };
      if (u.pathname === '/redir') {
        res.writeHead(302, { location: '/?_task=addressbook' });
        return res.end();
      }
      if (u.pathname === '/' && u.searchParams.get('_task') === 'settings') return html('<form><input type="password" name="nueva"></form>');
      if (u.pathname === '/' && req.method === 'POST') return html('<form method="post"><input type="password" name="clave"></form>');
      if (u.pathname === '/') return html(`<h1>Correo ${u.searchParams.get('_task') ?? ''}</h1>`);
      html('<p>ok</p>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const entradas = {
      entrar: async (): Promise<ResultadoEntrada> => {
        entradasHechas++;
        return {
          ok: true,
          cookies: [{ name: 'sesion', value: `s${entradasHechas}`, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
          ua: 'UA',
          llegada: llegada(url),
          receta: null,
          entrada: `${url}/`,
        };
      },
      cerrar: async () => undefined,
    };
    const m = await montar([{ id: 'correo', nombre: 'Correo', real: { url, vistos: [], cerrar: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }) } }], { entradas, reloj: () => ahora });
    const H = m.host('correo');
    const c = m.cliente();
    await m.entrar(c, 'correo');
    return { m, H, c };
  };

  it('con la llegada en la ruta de entrada: una redireccion a /?_task=… no es caida y la aplicacion no da 503', async () => {
    const { m, H, c } = await montarCon((u) => `${u}/?_task=mail`);
    try {
      const r = await c.pedir(`https://${H}/redir`);
      expect(r.estado).toBe(302);
      expect(r.cabeceras.location).toBe('/?_task=addressbook');
      expect(entradasHechas).toBe(1);
      const app = await c.pedir(`https://${H}/?_task=mail`);
      expect(app.estado).toBe(200);
      expect(app.texto).toContain('Correo mail');
      // una pagina de la aplicacion con un campo de clave (cambiar contraseña) no marca la sesion caida
      expect((await c.pedir(`https://${H}/?_task=settings`)).estado).toBe(200);
      expect((await c.pedir(`https://${H}/?_task=mail`)).estado).toBe(200);
      expect(entradasHechas).toBe(1);
    } finally {
      await m.cerrar();
    }
  });

  it('una reentrada por el campo de clave en la pagina de entrada pasa por el techo de 3 por minuto', async () => {
    const { m, H, c } = await montarCon((u) => `${u}/dentro`);
    try {
      const post = (): Promise<Respuesta> => c.pedir(`https://${H}/`, { metodo: 'POST', cuerpo: 'a=1', cabeceras: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${H}` } });
      for (let i = 0; i < 4; i++) {
        expect((await post()).estado).toBe(200); // muestra el formulario: la sesion queda marcada caida
        const r = await c.pedir(`https://${H}/x`);
        expect(r.estado, `vuelta ${i}`).toBe(i < 3 ? 200 : 502);
      }
      expect(entradasHechas).toBe(4); // la primera mas 3 reentradas; la cuarta no entro
      ahora += 61_000;
      expect((await c.pedir(`https://${H}/x`)).estado).toBe(200);
      expect(entradasHechas).toBe(5);
    } finally {
      await m.cerrar();
    }
  });
});
