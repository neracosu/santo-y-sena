import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser, type Page } from 'playwright-core';
import { buscarCampos } from '../src/entrada/campos.js';
import { Entradas, esquemaPermitido } from '../src/entrada/navegador.js';
import type { Sistema } from '../src/tipos.js';
import { CLAVE, USUARIO, appDeUnaPagina, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');

describe('buscarCampos (dentro de Chromium)', () => {
  let navegador: Browser;
  let page: Page;
  beforeAll(async () => {
    navegador = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await navegador.newPage();
  }, 60_000);
  afterAll(async () => {
    await navegador?.close();
  });

  // id (o etiqueta) de cada campo hallado, o null
  async function ids(html: string): Promise<Record<string, string | null>> {
    await page.setContent(html);
    const h = await page.evaluateHandle(buscarCampos, await page.evaluateHandle(() => document));
    const salida: Record<string, string | null> = {};
    for (const k of ['usuario', 'clave', 'totp', 'enviar']) {
      const e = (await h.getProperty(k)).asElement();
      salida[k] = e ? await e.evaluate((x) => x.id || x.tagName) : null;
    }
    return salida;
  }
  it('clave por type=password y usuario por autocomplete=username', async () => {
    const r = await ids(`<form><input id="otro" type="text"><input id="u" autocomplete="username"><input id="c" type="password"><button id="b">Entrar</button></form>`);
    expect(r).toMatchObject({ usuario: 'u', clave: 'c', totp: null, enviar: 'b' });
  });

  it('usuario por type=email cuando no hay autocomplete', async () => {
    const r = await ids(`<form><input id="t" type="text"><input id="e" type="email"><input id="c" type="password"></form>`);
    expect(r.usuario).toBe('e');
  });

  it('usuario por el input de texto visible inmediatamente anterior', async () => {
    const r = await ids(`<form><input id="a" type="text"><input id="oculto" type="text" style="display:none"><input id="b" type="text"><input id="c" type="password"><input id="s" type="submit"></form>`);
    expect(r).toMatchObject({ usuario: 'b', clave: 'c', enviar: 's' });
  });

  it('totp por autocomplete=one-time-code y por nombre con maxlength de 6 a 8', async () => {
    expect((await ids(`<form><input id="t" autocomplete="one-time-code"></form>`)).totp).toBe('t');
    expect((await ids(`<form><label>Código 2FA <input id="t" name="otp" maxlength="6"></label></form>`)).totp).toBe('t');
    expect((await ids(`<form><input id="t" name="token" maxlength="12"></form>`)).totp).toBeNull();
  });

  it('sin maxlength, «código de usuario/cliente» y «token» solos no son TOTP', async () => {
    expect((await ids(`<form><label>Código de usuario <input id="t" name="codigo_usuario"></label></form>`)).totp).toBeNull();
    expect((await ids(`<form><label>Código de cliente <input id="t" name="cliente"></label></form>`)).totp).toBeNull();
    expect((await ids(`<form><input id="t" name="token"></form>`)).totp).toBeNull();
  });

  it('sin maxlength es TOTP con inputmode=numeric o con otp/totp/2fa en el nombre', async () => {
    expect((await ids(`<form><input id="t" name="codigo" inputmode="numeric"></form>`)).totp).toBe('t');
    expect((await ids(`<form><input id="t" name="mi_totp"></form>`)).totp).toBe('t');
    expect((await ids(`<form><input id="t" id2="x" name="verificacion_2fa"></form>`)).totp).toBe('t');
  });

  it('con maxlength de 6 a 8 basta el nombre o la etiqueta de código', async () => {
    expect((await ids(`<form><label>Código de cliente <input id="t" name="cliente" maxlength="6"></label></form>`)).totp).toBe('t');
  });

  it('ignora campos ocultos', async () => {
    const r = await ids(`<form><input id="c0" type="password" style="display:none"><input id="u" type="text"><input id="c" type="password"></form>`);
    expect(r).toMatchObject({ usuario: 'u', clave: 'c' });
    expect((await ids(`<form><input id="c0" type="password" hidden></form>`)).clave).toBeNull();
  });

  it('ignora el formulario de registrarse (dos type=password) y toma el de entrar', async () => {
    const r = await ids(`<form id="reg"><input id="ru" type="text"><input id="rc1" type="password"><input id="rc2" type="password"></form>
      <form id="login"><input id="u" type="text"><input id="c" type="password"><button id="b">Entrar</button></form>`);
    expect(r).toMatchObject({ usuario: 'u', clave: 'c', enviar: 'b' });
    const solo = await ids(`<form><input type="text"><input id="rc1" type="password"><input id="rc2" type="password"></form>`);
    expect(solo.clave).toBeNull();
  });

  it('primer paso: solo usuario', async () => {
    const r = await ids(`<form><input id="u" name="usuario" type="text"><button id="b">Siguiente</button></form>`);
    expect(r).toMatchObject({ usuario: 'u', clave: null, enviar: 'b' });
  });
});

// ---------------------------------------------------------------------------------------------
// Entradas (navegador)

const SEMILLA = 'JBSWY3DPEHPK3PXP';
const buena = { usuario: USUARIO, clave: CLAVE };
const sistema = (inicio: string, extra: Partial<Sistema> = {}): Sistema => ({
  id: 'panel', nombre: 'Panel de pruebas', inicio, alias: 'panel', permitirInternos: true, ...extra,
});
const vivo = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('Entradas', () => {
  let panel: SistemaDeMentira | null = null;
  const pids: number[] = [];
  let abiertos = 0;
  let pico = 0;
  const vigilar = {
    lanzado: (pid: number) => { pids.push(pid); abiertos++; pico = Math.max(pico, abiertos); },
    cerrado: () => { abiertos--; },
  };
  let entradas: Entradas;
  // los sistemas de mentira no tienen TLS: las pruebas dejan http aun con permitirInternos falso, salvo que lo apaguen
  const nueva = (o: { simultaneas?: number; tiempoMs?: number; resolver?: (h: string) => Promise<string[]>; httpSinInternos?: boolean } = {}): Entradas =>
    (entradas = new Entradas({ chromium: CHROME, vigilar, httpSinInternos: true, ...o }));
  const arrancar = async (o: Parameters<typeof panelClasico>[0] = {}): Promise<SistemaDeMentira> => (panel = await panelClasico(o));

  afterEach(async () => {
    await entradas?.cerrar();
    await panel?.cerrar();
    panel = null;
    for (const pid of pids) expect(vivo(pid)).toBe(false); // ningun navegador queda vivo
    pids.length = 0;
    abiertos = 0;
    pico = 0;
  });

  it('entra, devuelve la cookie HttpOnly, la llegada y una receta sin valores', async () => {
    const p = await arrancar();
    const r = await nueva().entrar(sistema(p.url), buena);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const sesion = r.cookies.find((c) => c.name === 'sesion');
    expect(sesion?.httpOnly).toBe(true);
    expect(r.llegada).toMatch(/\/sess\d{10}\/inicio$/);
    expect(r.ua).toMatch(/Chrome/);
    expect(r.entrada).toBe(`${p.url}/`);
    expect(r.receta).toEqual({ formulario: `${p.url}/`, accion: `${p.url}/login`, campos: { usuario: 'usuario', clave: 'clave' } });
    expect(JSON.stringify(r.receta)).not.toContain(CLAVE);
    expect(JSON.stringify(r.receta)).not.toContain(USUARIO);
  });

  it('en dos pasos entra y no aprende receta', async () => {
    const p = await arrancar({ dosPasos: true });
    const r = await nueva().entrar(sistema(p.url), buena);
    expect(r.ok && r.receta).toBeNull();
    expect(r.ok && r.cookies.some((c) => c.name === 'sesion' && c.httpOnly)).toBe(true);
  });

  it('con totp escribe el codigo de otpauth', async () => {
    const p = await arrancar({ totp: SEMILLA });
    const r = await nueva().entrar(sistema(p.url), { ...buena, totp: SEMILLA });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.receta).toBeNull();
  });

  it('con totp exigido y sin semilla es rechazada', async () => {
    const p = await arrancar({ totp: SEMILLA });
    expect(await nueva().entrar(sistema(p.url), buena)).toEqual({ ok: false, motivo: 'rechazada' });
  });

  it('clave mala: rechazada (tambien en dos pasos)', async () => {
    const p = await arrancar();
    expect(await nueva().entrar(sistema(p.url), { usuario: USUARIO, clave: 'mala' })).toEqual({ ok: false, motivo: 'rechazada' });
    await panel?.cerrar();
    const q = await arrancar({ dosPasos: true });
    expect(await entradas.entrar(sistema(q.url), { usuario: USUARIO, clave: 'mala' })).toEqual({ ok: false, motivo: 'rechazada' });
    expect(await entradas.entrar(sistema(q.url), { usuario: 'otro', clave: CLAVE })).toEqual({ ok: false, motivo: 'rechazada' });
  });

  it('pagina sin formulario: sin-campos', async () => {
    const p = await arrancar();
    expect(await nueva().entrar(sistema(`${p.url}/nada`), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
  });

  it('un sistema que cuelga da tiempo y mata el navegador que lanzo', async () => {
    const p = await arrancar({ lento: 'cuelga' });
    const t0 = Date.now();
    const r = await nueva({ tiempoMs: 2000 }).entrar(sistema(`${p.url}/lento`), buena);
    expect(r).toEqual({ ok: false, motivo: 'tiempo' });
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(pids).toHaveLength(1);
    expect(vivo(pids[0]!)).toBe(false);
    expect(abiertos).toBe(0);
  });

  it('5 entradas a la vez con simultaneas 2 nunca tienen mas de 2 navegadores', async () => {
    const p = await arrancar();
    const e = nueva({ simultaneas: 2 });
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => e.entrar(sistema(p.url), buena)));
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(pico).toBe(2);
    expect(pids).toHaveLength(5);
  }, 90_000);

  it('la clave no aparece en ningun console.log ni error', async () => {
    const llamadas: string[] = [];
    const espias = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => {
      const original = console[m];
      console[m] = (...a: unknown[]) => { llamadas.push(a.map(String).join(' ')); };
      return () => { console[m] = original; };
    });
    try {
      const p = await arrancar();
      const mala = { usuario: USUARIO, clave: 'clave-que-no-debe-salir' };
      const r = await nueva().entrar(sistema(p.url), mala);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain(mala.clave);
      const lento = await arrancar({ lento: 'cuelga' });
      await nueva({ tiempoMs: 1500 }).entrar(sistema(`${lento.url}/lento`), mala);
    } finally {
      espias.forEach((f) => f());
    }
    expect(llamadas.join('\n')).not.toContain('clave-que-no-debe-salir');
  }, 30_000);

  it('una clave mala que redirige a una pagina de error sin formulario es rechazada, aunque haya cookies previas', async () => {
    const p = await arrancar({ errorAlRechazar: true });
    expect(await nueva().entrar(sistema(p.url), { usuario: USUARIO, clave: 'mala' })).toEqual({ ok: false, motivo: 'rechazada' });
    const buena2 = await entradas.entrar(sistema(p.url), buena);
    expect(buena2.ok).toBe(true);
  });

  it('cada cookie lleva los puertos de los origenes que la pusieron (entrada que pasa por otro puerto)', async () => {
    const app = await appDeUnaPagina({ conFormulario: true });
    try {
      const r = await nueva().entrar(sistema(`${app.url}/entrar`), buena);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.llegada).toBe(`${app.url}/`);
      expect(r.cookies.find((k) => k.name === 'sesion')?.puertos?.sort()).toEqual([new URL(app.url).port, new URL(app.urlApi).port].sort());
    } finally {
      await app.cerrar();
    }
  });

  it('formulario GET: la llegada no lleva la clave y una cookie legible con ella queda HttpOnly', async () => {
    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname === '/entrar' && u.searchParams.get('c') === CLAVE) {
        const basic = Buffer.from(`${USUARIO}:${CLAVE}`).toString('base64');
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['sid=s1; HttpOnly; Path=/', `auth=Basic%20${basic}; Path=/`] });
        return res.end('<h1>Dentro</h1>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<form method="get" action="/entrar"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const r = await nueva().entrar(sistema(`${url}/`), buena);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.llegada).toBe(`${url}/entrar`);
      expect(r.receta).toBeNull();
      expect(r.cookies.find((k) => k.name === 'auth')?.httpOnly).toBe(true);
      expect(JSON.stringify(r.cookies.filter((k) => !k.httpOnly))).not.toContain(Buffer.from(`${USUARIO}:${CLAVE}`).toString('base64'));
    } finally {
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('la clave se envia una sola vez aunque el sistema vuelva a pedir solo el usuario', async () => {
    let posts = 0;
    const servidor = createServer((req, res) => {
      if (req.method === 'POST') {
        posts++;
        req.resume();
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form method="post" action="/"><input name="u" type="text"><button>ir</button></form>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<form method="post" action="/"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>');
    });
    await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', () => r()));
    try {
      const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/`;
      expect(await nueva().entrar(sistema(url), buena)).toEqual({ ok: false, motivo: 'rechazada' });
      expect(posts).toBe(1);
    } finally {
      servidor.closeAllConnections();
      await new Promise<void>((r) => servidor.close(() => r()));
    }
  });

  describe('SSRF dentro del navegador', () => {
    let a: Server;
    let b: SistemaDeMentira;
    let puertoA = 0;
    beforeAll(async () => {
      b = await panelClasico();
      a = createServer((req, res) => {
        if (req.url === '/formulario') {
          res.writeHead(200, { 'content-type': 'text/html' });
          return res.end('<form method="post" action="/enviar"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>');
        }
        if (req.url === '/enviar') {
          req.resume();
          res.writeHead(302, { location: '/dentro', 'set-cookie': 'sesion=abc; HttpOnly; Path=/' });
          return res.end();
        }
        if (req.url === '/dentro') {
          res.writeHead(200, { 'content-type': 'text/html' });
          return res.end('<h1>Dentro</h1>');
        }
        if (req.url === '/cadena') {
          res.writeHead(302, { location: `http://localhost:${puertoA}/ir` });
          return res.end();
        }
        if (req.url === '/ir') {
          res.writeHead(302, { location: `${b.url}/redirigido` });
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><form method="post" action="/"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>
<img src="${b.url}/incrustado.png"><link rel="stylesheet" href="${b.url}/estilo.css">`);
      });
      await new Promise<void>((r) => a.listen(0, '127.0.0.1', () => r()));
      puertoA = (a.address() as AddressInfo).port;
    });
    afterAll(async () => {
      a.closeAllConnections();
      await new Promise<void>((r) => a.close(() => r()));
      await b.cerrar();
    });
    const publico = async (): Promise<string[]> => ['93.184.216.34'];

    it('no pide recursos de una direccion interna', async () => {
      b.vistos.length = 0;
      const r = await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${puertoA}/`, { permitirInternos: false }), buena);
      expect(r).toEqual({ ok: false, motivo: 'rechazada' }); // vio el formulario: la pagina si cargo
      expect(b.vistos).toHaveLength(0);
    });

    it('no sigue una redireccion hacia una direccion interna', async () => {
      b.vistos.length = 0;
      const r = await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${puertoA}/ir`, { permitirInternos: false }), buena);
      expect(r).toEqual({ ok: false, motivo: 'navegador' });
      expect(b.vistos).toHaveLength(0);
    });

    it('no sigue una cadena de redirecciones que termina en una direccion interna', async () => {
      b.vistos.length = 0;
      const r = await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${puertoA}/cadena`, { permitirInternos: false }), buena);
      expect(b.vistos).toHaveLength(0);
      expect(r.ok).toBe(false);
    });

    it('con permitirInternos false igual entra: el POST con redireccion y la cookie HttpOnly pasan por la ruta vigilada', async () => {
      const r = await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${puertoA}/formulario`, { permitirInternos: false }), buena);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.llegada).toBe(`http://localhost:${puertoA}/dentro`);
        expect(r.cookies.find((c) => c.name === 'sesion')?.httpOnly).toBe(true);
      }
    });

    it('un login por fetch con la clave en el cuerpo que recibe 302 no la reenvia al destino', async () => {
      const recibido: Array<{ metodo: string; ruta: string; cuerpo: string; cabeceras: string }> = [];
      const c = createServer((req, res) => {
        const trozos: Buffer[] = [];
        req.on('data', (t: Buffer) => trozos.push(t));
        req.on('end', () => {
          recibido.push({ metodo: req.method ?? '', ruta: req.url ?? '', cuerpo: Buffer.concat(trozos).toString(), cabeceras: JSON.stringify(req.headers) });
          res.writeHead(200, { 'access-control-allow-origin': '*' });
          res.end('{}');
        });
      });
      await new Promise<void>((r) => c.listen(0, '127.0.0.1', () => r()));
      const puertoC = (c.address() as AddressInfo).port;
      const a2 = createServer((req, res) => {
        if (req.url === '/api') {
          req.resume();
          res.writeHead(302, { location: `http://localhost:${puertoC}/destino` });
          return res.end();
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<form method="post" action="/"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>
<script>fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clave: 'clave-json-secreta' }) }).catch(() => {});</script>`);
      });
      await new Promise<void>((r) => a2.listen(0, '127.0.0.1', () => r()));
      try {
        const puerto = (a2.address() as AddressInfo).port;
        await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${puerto}/`, { permitirInternos: false, permitidos: ['localhost'] }), buena);
        await vi.waitFor(() => expect(recibido.length).toBeGreaterThan(0), { timeout: 5000 });
        expect(recibido[0]!.ruta).toBe('/destino');
        expect(recibido[0]!.metodo).toBe('GET');
        expect(recibido[0]!.cuerpo).toBe('');
        expect(JSON.stringify(recibido)).not.toContain('clave-json-secreta');
        expect(recibido[0]!.cabeceras).not.toMatch(/application\/json/);
      } finally {
        for (const x of [a2, c]) {
          x.closeAllConnections();
          await new Promise<void>((r) => x.close(() => r()));
        }
      }
    });

    // dos servidores que anotan lo que reciben: A (origen de la pagina) y B (otro origen, mismo host)
    async function conDos(
      a: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, puertoB: number) => boolean,
      pagina: (puertoA: number) => string,
    ) {
      type Visto = { metodo: string; ruta: string; cuerpo: string; cab: import('node:http').IncomingHttpHeaders };
      const deA: Visto[] = [];
      const deB: Visto[] = [];
      const registrar = (lista: Visto[], manejar: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) =>
        createServer((req, res) => {
          const trozos: Buffer[] = [];
          req.on('data', (t: Buffer) => trozos.push(t));
          req.on('end', () => {
            lista.push({ metodo: req.method ?? '', ruta: req.url ?? '', cuerpo: Buffer.concat(trozos).toString(), cab: req.headers });
            manejar(req, res);
          });
        });
      const sb = registrar(deB, (req, res) => {
        if (req.url === '/salto1') {
          res.writeHead(302, { location: `http://localhost:${(sb.address() as AddressInfo).port}/salto2` });
          return res.end();
        }
        res.writeHead(200, { 'access-control-allow-origin': '*' });
        res.end('{}');
      });
      await new Promise<void>((r) => sb.listen(0, '127.0.0.1', () => r()));
      const puertoB = (sb.address() as AddressInfo).port;
      const sa = registrar(deA, (req, res) => {
        if (a(req, res, puertoB)) return;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(pagina((sa.address() as AddressInfo).port));
      });
      await new Promise<void>((r) => sa.listen(0, '127.0.0.1', () => r()));
      const puertoA = (sa.address() as AddressInfo).port;
      const cerrarTodo = async (): Promise<void> => {
        for (const x of [sa, sb]) {
          x.closeAllConnections();
          await new Promise<void>((r) => x.close(() => r()));
        }
      };
      return { deA, deB, puertoA, puertoB, cerrarTodo };
    }
    const formulario = '<form method="post" action="/"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>';

    it('en una cadena A -> B -> B no viajan authorization, origin ni referer de A', async () => {
      const t = await conDos(
        (req, res, pB) => {
          if (req.url !== '/api') return false;
          res.writeHead(302, { location: `http://localhost:${pB}/salto1` });
          res.end();
          return true;
        },
        () => `${formulario}<script>fetch('/api', { method: 'POST', headers: { authorization: 'Bearer secreto-de-a', 'content-type': 'application/json' }, body: '{"k":"v"}' }).catch(() => {});</script>`,
      );
      try {
        await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${t.puertoA}/`, { permitirInternos: false, permitidos: ['localhost'] }), buena);
        await vi.waitFor(() => expect(t.deB.map((v) => v.ruta)).toContain('/salto2'), { timeout: 5000 });
        for (const v of t.deB) {
          expect(v.cab.authorization).toBeUndefined();
          expect(v.cab.cookie).toBeUndefined();
          expect(String(v.cab.origin ?? '')).not.toContain(String(t.puertoA));
          expect(String(v.cab.referer ?? '')).not.toContain(String(t.puertoA));
          expect(v.cuerpo).toBe('');
        }
      } finally {
        await t.cerrarTodo();
      }
    });

    it('un 307 hacia otro origen se aborta: el destino no recibe nada', async () => {
      const t = await conDos(
        (req, res, pB) => {
          if (req.url !== '/api') return false;
          res.writeHead(307, { location: `http://localhost:${pB}/destino` });
          res.end();
          return true;
        },
        () => `${formulario}<script>fetch('/api', { method: 'POST', body: '{"clave":"clave-307"}' }).catch(() => {});</script>`,
      );
      try {
        await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${t.puertoA}/`, { permitirInternos: false }), buena);
        await vi.waitFor(() => expect(t.deA.map((v) => v.ruta)).toContain('/api'), { timeout: 5000 });
        await new Promise((r) => setTimeout(r, 300));
        expect(t.deB).toHaveLength(0);
      } finally {
        await t.cerrarTodo();
      }
    });

    it('un 307 en el mismo origen conserva el metodo y el cuerpo', async () => {
      const t = await conDos(
        (req, res) => {
          if (req.url !== '/api') return false;
          res.writeHead(307, { location: '/api2' });
          res.end();
          return true;
        },
        () => `${formulario}<script>fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"k":"v307"}' }).catch(() => {});</script>`,
      );
      try {
        await nueva({ resolver: publico }).entrar(sistema(`http://localhost:${t.puertoA}/`, { permitirInternos: false }), buena);
        await vi.waitFor(() => expect(t.deA.map((v) => v.ruta)).toContain('/api2'), { timeout: 5000 });
        const v = t.deA.find((x) => x.ruta === '/api2')!;
        expect(v.metodo).toBe('POST');
        expect(v.cuerpo).toBe('{"k":"v307"}');
      } finally {
        await t.cerrarTodo();
      }
    });

    it('con permitirInternos false solo se piden hosts del dominio del sistema: un tercero ni se resuelve', async () => {
      const preguntados: string[] = [];
      const espia = async (h: string): Promise<string[]> => {
        preguntados.push(h);
        return ['93.184.216.34'];
      };
      const t = createServer((_q, r) => {
        r.writeHead(200, { 'content-type': 'text/html' });
        r.end(`<form method="post" action="/"><input name="u" type="text"><input name="c" type="password"><button>ir</button></form>
<img src="http://tercero.example:1/x.png"><script src="http://otro.example:1/a.js"></script>`);
      });
      await new Promise<void>((r) => t.listen(0, '127.0.0.1', () => r()));
      try {
        const puerto = (t.address() as AddressInfo).port;
        const r = await nueva({ resolver: espia }).entrar(sistema(`http://localhost:${puerto}/`, { permitirInternos: false }), buena);
        expect(r).toEqual({ ok: false, motivo: 'rechazada' });
        expect(preguntados).not.toContain('tercero.example');
        expect(preguntados).not.toContain('otro.example');
        expect(preguntados).toContain('localhost');
      } finally {
        t.closeAllConnections();
        await new Promise<void>((r) => t.close(() => r()));
      }
    });

    it('sin permitirInternos, http no se pide: ni la pagina inicial ni nada (la clave no viaja en claro)', async () => {
      b.vistos.length = 0;
      const r = await nueva({ resolver: publico, httpSinInternos: false }).entrar(sistema(`${b.url}/`, { permitirInternos: false }), buena);
      expect(r).toEqual({ ok: false, motivo: 'navegador' });
      expect(b.vistos).toHaveLength(0);
      expect(pids).toHaveLength(0); // ni siquiera se lanza Chromium
    });

    it('control: con permitirInternos si lo pide', async () => {
      b.vistos.length = 0;
      await nueva().entrar(sistema(`http://127.0.0.1:${puertoA}/`, { permitirInternos: true }), buena);
      expect(b.vistos.length).toBeGreaterThan(0);
    });
  });
});

describe('esquemaPermitido (la ruta vigilada de Chromium)', () => {
  const s = (permitirInternos: boolean): Sistema => ({ id: 's', nombre: 's', inicio: 'https://p.ejemplo.com/', alias: 's', permitirInternos });
  it('sin permitirInternos solo https (y data:, blob:, about:)', () => {
    expect(esquemaPermitido(s(false), new URL('https://p.ejemplo.com/x'))).toBe(true);
    expect(esquemaPermitido(s(false), new URL('http://p.ejemplo.com/x'))).toBe(false);
    expect(esquemaPermitido(s(false), new URL('ftp://p.ejemplo.com/x'))).toBe(false);
    expect(esquemaPermitido(s(false), new URL('data:text/plain,x'))).toBe(true);
  });
  it('con permitirInternos, o con la opcion de pruebas, tambien http', () => {
    expect(esquemaPermitido(s(true), new URL('http://p.ejemplo.com/x'))).toBe(true);
    expect(esquemaPermitido(s(false), new URL('http://p.ejemplo.com/x'), true)).toBe(true);
    expect(esquemaPermitido(s(true), new URL('ws://p.ejemplo.com/x'))).toBe(false);
  });
});
