import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'undici';
import { readFileSync, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { connect, type AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { enlaceDeEntrada, hostDe, ipDe } from '../src/servidor.js';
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
  it('hostDe: minusculas y sin puerto', () => {
    expect(hostDe({ headers: { host: 'P-ABC.Puerta.Test:443' } } as never)).toBe('p-abc.puerta.test');
    expect(hostDe({ headers: {} } as never)).toBe('');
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

  it('el sistema vio su Host, su cookie de sesion y no vio el pase', () => {
    const ultimo = real.vistos.at(-1)!;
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
    const grande = await c.pedir(`https://${H}/__puerta/reporte`, { metodo: 'POST', cuerpo: 'x'.repeat(5000) }).catch(() => null);
    if (grande) expect(grande.estado).toBe(413);
    expect(m.puerta.reportes().get('panel')).toBe(antes + 1);
  });

  it('salud solo en salud.<dominio>', async () => {
    const r = await c.pedir('https://salud.puerta.test/__puerta/salud');
    expect(r.estado).toBe(200);
    const j = JSON.parse(r.texto) as { ok: boolean; sesiones: number; rss: number };
    expect(j.ok).toBe(true);
    expect(j.sesiones).toBe(1);
    expect(j.rss).toBeGreaterThan(0);
    expect((await c.pedir(`https://${H}/__puerta/salud`)).estado).toBe(404);
  });

  it('CONNECT y TRACE: 405; Upgrade websocket: 426; nada llega al sistema', async () => {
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
    expect(ws).toMatch(/^HTTP\/1\.1 426 /);
    expect(real.vistos.length).toBe(antes);
  });

  it('registro: una linea por peticion reenviada, sin consulta, cabeceras ni cuerpo; modo 600', async () => {
    const ruta = new URL(privada.url).pathname;
    await c.pedir(`https://${H}${ruta}?token=ConsultaSecreta`);
    const texto = readFileSync(m.registro, 'utf8');
    expect(statSync(m.registro).mode & 0o777).toBe(0o600);
    const lineas = texto.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const l of lineas) expect(Object.keys(l)).toEqual(['t', 'persona', 'sistema', 'metodo', 'ruta', 'estado', 'bytes', 'ms']);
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
    real = await panelClasico({ venceMs: 200 });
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
    await esperar(300);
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
    await esperar(300);
    const antes = real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === ruta).length;
    const r = await c.pedir(`https://${H}${ruta}`, { metodo: 'POST', cuerpo: 'dato=unico', cabeceras: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(r.estado).toBe(409);
    expect(r.texto).toContain('La sesión de Panel corto se había vencido y ya volvimos a entrar. Repite lo que estabas haciendo.');
    expect(real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === ruta).length).toBe(antes + 1);
  });

  it('la regla de salida', async () => {
    const { SALIR } = await import('../src/reenvio.js');
    for (const r of ['/logout', '/x/log_out', '/a/signout?x', '/sign_out', '/logoff.php', '/salir', '/cpsess1/logout/?locale=es', '/index.php?action=logout', '/x?y=1&action=logout', '/wp-login.php?action=logout&_wpnonce=1'])
      expect(SALIR.test(r), r).toBe(true);
    for (const r of ['/salirse', '/logouts', '/blogout', '/salida', '/x?faction=logout']) expect(SALIR.test(r), r).toBe(false);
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

    beforeAll(async () => {
      real = await panelClasico({ lento: 'corta' });
      m = await montar([{ id: 'panel', nombre: 'Panel', real }], {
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
      const r = await c.pedir(`https://${H}/fuera`);
      expect(r.estado).toBe(200);
      expect(r.texto).toContain('Panel quiere llevarte a fuera.ejemplo, que está fuera de este sistema.');
      expect(r.texto).toContain('<a href="/">Volver</a>');
      expect(r.texto).toContain('<a href="https://fuera.ejemplo/" rel="noreferrer noopener">Abrir fuera de la puerta</a>');
      expect(r.cabeceras.location).toBeUndefined();
      expect(r.cabeceras['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
      expect(resueltos.filter((h) => h.includes('fuera'))).toEqual([]);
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

  it('la pagina descubre la API y, desde la siguiente, el calce pide salto hacia ella', async () => {
    const primera = await c.pedir(`https://${H}/`);
    expect(primera.estado).toBe(200);
    // la etiqueta del calce sale antes de leer el cuerpo: el hermano descubierto en esta pagina
    // entra en la configuracion de la siguiente
    const r = await c.pedir(`https://${H}/`);
    HA = m.host('app', app.urlApi);
    const config = JSON.parse(/data-config="([^"]+)"/.exec(r.texto)![1]!.replace(/&quot;/g, '"')) as { hermanosSinPase: string[] };
    expect(config.hermanosSinPase).toEqual([HA]);
    expect(r.texto).toContain(`https://${HA}/api/datos`);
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
    // ya con pase en la API, el calce no vuelve a pedir el salto
    const r2 = await c.pedir(`https://${H}/`);
    expect(JSON.parse(/data-config="([^"]+)"/.exec(r2.texto)![1]!.replace(/&quot;/g, '"')).hermanosSinPase).toEqual([]);
  });

  it('salto a otro sistema, a un host desconocido o a si mismo: 400; sin pase: 401', async () => {
    for (const a of [m.host('otro'), 'p-0000000000.puerta.test', H, '', 'x y']) {
      const r = await c.pedir(`https://${H}/__puerta/salto?a=${encodeURIComponent(a)}`);
      expect(r.estado, a).toBe(400);
    }
    expect((await m.cliente().pedir(`https://${H}/__puerta/salto?a=${HA}`)).estado).toBe(401);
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
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const entradas = {
      entrar: async (): Promise<ResultadoEntrada> => {
        entrar++;
        return { ok: true, cookies: [], ua: 'UA', llegada: `${url}/dentro`, receta: null, entrada: `${url}/` };
      },
      cerrar: async () => undefined,
    };
    m = await montar([{ id: 'flujo', nombre: 'Panel flujo', real: { url, vistos: [], cerrar: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }) } }], { entradas });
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

  it('un sistema que parece caido tras cada entrada: a lo sumo 3 reentradas por minuto, luego 502', async () => {
    const antes = entrar;
    const estados: number[] = [];
    for (let i = 0; i < 6; i++) estados.push((await c.pedir(`https://${H}/no`)).estado);
    expect(entrar - antes).toBe(3);
    expect(estados.slice(0, 3)).toEqual([302, 302, 302]); // a la llegada de la sesion nueva
    expect(estados.slice(3)).toEqual([502, 502, 502]);
    expect(c.respuestas.at(-1)!.texto).toContain('No pudimos entrar a Panel flujo. Avisa a quien lo administra.');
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
