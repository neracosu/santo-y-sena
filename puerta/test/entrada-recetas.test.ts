// Escalones 1 y 2 de la entrada con Chromium (13.1): la receta ensenada por el dueño y la de la plantilla.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RecetaEnsenada } from '@santo-y-sena/nucleo/puerta';
import { afterEach, describe, expect, it } from 'vitest';
import { Entradas, origenConClave } from '../src/entrada/navegador.js';
import type { Sistema } from '../src/tipos.js';
import { sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, USUARIO, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const SEMILLA = 'JBSWY3DPEHPK3PXP';
const buena = { usuario: USUARIO, clave: CLAVE };
const RAROS: RecetaEnsenada = { usuario: '#xq1', clave: '#xq2', boton: '#ir', totp: null };

const sistema = (inicio: string, receta: RecetaEnsenada | null, plantilla: 'cpanel' | 'whm' | 'wordpress' | null = null): Sistema => ({
  id: 'panel', nombre: 'Panel de pruebas', inicio, alias: 'panel', permitirInternos: true,
  guardado: sistemaGuardado('panel', inicio, { receta, plantilla }),
});

describe('Entradas con receta', () => {
  let panel: SistemaDeMentira | null = null;
  let extra: Server[] = [];
  let entradas: Entradas;
  const pids: number[] = [];
  const nueva = (): Entradas =>
    (entradas = new Entradas({ chromium: CHROME, httpSinInternos: true, vigilar: { lanzado: (p) => pids.push(p), cerrado: () => undefined } }));
  afterEach(async () => {
    await entradas?.cerrar();
    await panel?.cerrar();
    for (const s of extra) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
    extra = [];
    panel = null;
    for (const pid of pids.splice(0)) expect(() => process.kill(pid, 0)).toThrow();
  });
  const logins = (): number => panel!.vistos.filter((v) => v.metodo === 'POST' && v.ruta === '/login').length;

  it('con una receta ensenada entra al panelRaro; sin ella da sin-campos', async () => {
    panel = await panelClasico({ raro: true });
    const sin = await nueva().entrar(sistema(`${panel.url}/`, null), buena);
    expect(sin).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(logins()).toBe(0);
    const con = await entradas.entrar(sistema(`${panel.url}/`, RAROS), buena);
    expect(con.ok).toBe(true);
    if (!con.ok) return;
    expect(con.cookies.find((c) => c.name === 'sesion')?.httpOnly).toBe(true);
    expect(con.llegada).toMatch(/\/sess\d{10}\/inicio$/);
    expect(con.receta).toBeNull(); // la ensenada ya es la receta: nada que aprender
    expect(JSON.stringify(con)).not.toContain(CLAVE);
    expect(logins()).toBe(1);
  });

  it('clave mala con receta: rechazada', async () => {
    panel = await panelClasico({ raro: true });
    expect(await nueva().entrar(sistema(`${panel.url}/`, RAROS), { usuario: USUARIO, clave: 'mala' })).toEqual({ ok: false, motivo: 'rechazada' });
  });

  it('un selector ensenado que no existe da sin-campos y no cae a la deteccion generica', async () => {
    panel = await panelClasico();
    const mala: RecetaEnsenada = { usuario: '#no-existe', clave: 'input[name="clave"]', boton: 'button', totp: null };
    expect(await nueva().entrar(sistema(`${panel.url}/`, mala), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(logins()).toBe(0);
    // ni uno solo de los tres
    for (const campo of ['usuario', 'clave', 'boton'] as const) {
      const r = { usuario: 'input[name="usuario"]', clave: 'input[name="clave"]', boton: 'button', totp: null, [campo]: '#no-existe' };
      expect(await entradas.entrar(sistema(`${panel.url}/`, r), buena), campo).toEqual({ ok: false, motivo: 'sin-campos' });
    }
    expect(logins()).toBe(0);
  }, 120_000);

  it('los selectores son solo CSS: otros motores de Playwright, XPath o texto raro no se evaluan', async () => {
    panel = await panelClasico();
    const raros = ['xpath=//input', 'text=Usuario', 'input >> nth=0', "x'); fetch('/pwn')//", 'a'.repeat(500)];
    nueva();
    for (const s of raros) {
      const r: RecetaEnsenada = { usuario: s, clave: 'input[name="clave"]', boton: 'button', totp: null };
      expect(await entradas.entrar(sistema(`${panel.url}/`, r), buena), s).toEqual({ ok: false, motivo: 'sin-campos' });
    }
    expect(logins()).toBe(0);
    expect(panel.vistos.some((v) => v.ruta.includes('pwn'))).toBe(false);
  }, 120_000);

  it('no escribe la clave en un formulario cuya accion va a otro origen', async () => {
    const otroVisto: string[] = [];
    const otro = createServer((req, res) => {
      otroVisto.push(`${req.method} ${req.url}`);
      res.writeHead(200).end('ok');
    });
    await new Promise<void>((r) => otro.listen(0, '127.0.0.2', () => r()));
    const puertoOtro = (otro.address() as AddressInfo).port;
    const aqui = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<form method="post" action="http://127.0.0.2:${puertoOtro}/robar"><textarea id="u"></textarea><textarea id="c"></textarea><button id="b">Entrar</button></form>`);
    });
    await new Promise<void>((r) => aqui.listen(0, '127.0.0.1', () => r()));
    extra.push(otro, aqui);
    const url = `http://127.0.0.1:${(aqui.address() as AddressInfo).port}/`;
    const r = await nueva().entrar(sistema(url, { usuario: '#u', clave: '#c', boton: '#b', totp: null }), buena);
    expect(r).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(otroVisto).toEqual([]);
  });

  it('con la semilla, la receta con totp llena el codigo del segundo paso', async () => {
    panel = await panelClasico({ totp: SEMILLA });
    const rec: RecetaEnsenada = { usuario: 'input[name="usuario"]', clave: 'input[name="clave"]', boton: 'button', totp: 'input[name="codigo"]' };
    const r = await nueva().entrar(sistema(`${panel.url}/`, rec), { ...buena, totp: SEMILLA });
    expect(r.ok).toBe(true);
    // sin semilla (segundo paso): sin-campos, no rechazada (no activa la espera ni «clave cambiada»)
    expect(await entradas.entrar(sistema(`${panel.url}/`, rec), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
  });

  it('la receta de la plantilla entra al panel que tiene sus selectores; si no, sigue con la deteccion generica', async () => {
    panel = await panelClasico({ raro: 'cpanel' });
    const r = await nueva().entrar(sistema(`${panel.url}/`, null, 'cpanel'), buena);
    expect(r.ok).toBe(true);
    await panel.cerrar();
    // un panel clasico (sin #user, #pass ni #login_submit): la plantilla no encuentra nada y la generica entra
    panel = await panelClasico();
    const g = await entradas.entrar(sistema(`${panel.url}/`, null, 'cpanel'), buena);
    expect(g.ok).toBe(true);
    if (g.ok) expect(g.receta).not.toBeNull(); // la generica si aprende la receta HTTP
    // y el raro con una plantilla sin sus selectores sigue sin entrar
    await panel.cerrar();
    panel = await panelClasico({ raro: true });
    expect(await entradas.entrar(sistema(`${panel.url}/`, null, 'cpanel'), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
}, 120_000);

  it('la ensenada manda sobre la de la plantilla', async () => {
    panel = await panelClasico({ raro: true });
    const r = await nueva().entrar(sistema(`${panel.url}/`, RAROS, 'cpanel'), buena);
    expect(r.ok).toBe(true);
  });

  // una pagina suelta con el HTML dado en 127.0.0.1; devuelve su url y lo que le llega
  async function pagina(html: (url: string) => string): Promise<{ url: string; vistos: string[] }> {
    const vistos: string[] = [];
    const srv = createServer((req, res) => {
      vistos.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    extra.push(srv);
    return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, vistos };
  }
  const CAMPOS: RecetaEnsenada = { usuario: '#u', clave: '#c', boton: '#b', totp: null };

  it('origenConClave: origen exacto de inicio o https por defecto de un permitido; subdominio y otro puerto no', () => {
    const s = (permitidos?: string[]): Sistema => ({ ...sistema('https://panel.ejemplo.com/entrar', null), permitirInternos: false, ...(permitidos ? { permitidos } : {}) });
    expect(origenConClave(s(), new URL('https://panel.ejemplo.com/otra'))).toBe(true);
    expect(origenConClave(s(), new URL('https://panel.ejemplo.com:8443/'))).toBe(false); // otro puerto
    expect(origenConClave(s(), new URL('http://panel.ejemplo.com/'))).toBe(false); // otro esquema
    expect(origenConClave(s(), new URL('https://usuarios.ejemplo.com/'))).toBe(false); // subdominio del mismo dominio
    expect(origenConClave(s(), new URL('https://ejemplo.com/'))).toBe(false);
    expect(origenConClave(s(['auth.ejemplo.com']), new URL('https://auth.ejemplo.com/login'))).toBe(true); // permitido
    expect(origenConClave(s(['auth.ejemplo.com']), new URL('https://auth.ejemplo.com:8443/'))).toBe(false);
    expect(origenConClave(s(['auth.ejemplo.com']), new URL('http://auth.ejemplo.com/'))).toBe(false);
    expect(origenConClave(s(['auth.ejemplo.com']), new URL('https://otro.ejemplo.com/'))).toBe(false);
  });

  it('una pagina en otro puerto del mismo host (redireccion de inicio) no recibe la clave', async () => {
    const destino = await pagina(() => '<form method="post" action="/login"><textarea id="u"></textarea><textarea id="c"></textarea><button id="b">Entrar</button></form>');
    const origen = createServer((_req, res) => {
      res.writeHead(302, { location: destino.url });
      res.end();
    });
    await new Promise<void>((r) => origen.listen(0, '127.0.0.1', () => r()));
    extra.push(origen);
    const url = `http://127.0.0.1:${(origen.address() as AddressInfo).port}/`;
    expect(await nueva().entrar(sistema(url, CAMPOS), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(destino.vistos.filter((v) => v.startsWith('POST'))).toEqual([]);
  });

  it('el formulario con <input name="action"> no oculta su destino (otro origen)', async () => {
    const otro = await pagina(() => 'ok');
    const aqui = await pagina(() => `<form method="post" action="${otro.url}robar"><input name="action" value="x"><textarea id="u"></textarea><textarea id="c"></textarea><button id="b">Entrar</button></form>`);
    expect(await nueva().entrar(sistema(aqui.url, CAMPOS), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(otro.vistos).toEqual([]);
  });

  it('el formaction del boton hacia otro origen tambien se rechaza', async () => {
    const otro = await pagina(() => 'ok');
    const aqui = await pagina(() => `<form method="post" action="/login"><textarea id="u"></textarea><textarea id="c"></textarea><button id="b" formaction="${otro.url}robar">Entrar</button></form>`);
    expect(await nueva().entrar(sistema(aqui.url, CAMPOS), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(otro.vistos).toEqual([]);
  });

  it('con el codigo de un solo uso exigido y sin semilla no escribe nada ni da rechazada', async () => {
    const aqui = await pagina(() => '<form method="post" action="/login"><input id="u" name="u"><input id="c" name="c" type="password"><input id="t" name="t"><button id="b">Entrar</button></form>');
    const rec: RecetaEnsenada = { ...CAMPOS, totp: '#t' };
    expect(await nueva().entrar(sistema(aqui.url, rec), buena)).toEqual({ ok: false, motivo: 'sin-campos' });
    expect(aqui.vistos.filter((v) => v.startsWith('POST'))).toEqual([]);
  });
});
