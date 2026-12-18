import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { repetir, type Receta } from '../src/entrada/receta.js';
import type { Sistema } from '../src/tipos.js';
import { CLAVE, USUARIO, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const sistema = (inicio: string, extra: Partial<Sistema> = {}): Sistema => ({
  id: 'panel', nombre: 'Panel de pruebas', inicio, alias: 'panel', permitirInternos: true, ...extra,
});
const recetaDe = (url: string, campos = { usuario: 'usuario', clave: 'clave' }): Receta => ({
  formulario: `${url}/`, accion: `${url}/login`, campos,
});
const buena = { usuario: USUARIO, clave: CLAVE };

describe('repetir (receta)', () => {
  let panel: SistemaDeMentira;
  let extra: Server | null = null;
  afterEach(async () => {
    await panel?.cerrar();
    if (extra) {
      extra.closeAllConnections();
      await new Promise<void>((r) => extra!.close(() => r()));
      extra = null;
    }
  });

  it('con la clave buena devuelve ok con la cookie HttpOnly y la llegada', async () => {
    panel = await panelClasico();
    const r = await repetir(recetaDe(panel.url), buena, sistema(panel.url));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cookies.find((c) => c.name === 'sesion')?.httpOnly).toBe(true);
    expect(r.llegada).toMatch(/\/sess\d{10}\/inicio$/);
    expect(r.receta).toEqual(recetaDe(panel.url));
    expect(r.ua).toBeTruthy();
    expect(panel.vistos.map((v) => `${v.metodo} ${v.ruta.replace(/sess\d+/, 'sess')}`)).toEqual(['GET /', 'POST /login', 'GET /sess/inicio']);
  });

  it('cada cookie lleva el puerto del origen que la puso (el frasco la ata a el)', async () => {
    panel = await panelClasico();
    const r = await repetir(recetaDe(panel.url), buena, sistema(panel.url));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.cookies.find((c) => c.name === 'sesion')?.puertos).toEqual([new URL(panel.url).port]);
  });

  it('con la clave mala es rechazada', async () => {
    panel = await panelClasico();
    expect(await repetir(recetaDe(panel.url), { usuario: USUARIO, clave: 'mala' }, sistema(panel.url))).toEqual({ ok: false, motivo: 'rechazada' });
  });

  it('si el formulario cambio de nombre de campo es rechazada y no envia nada', async () => {
    panel = await panelClasico();
    const r = await repetir(recetaDe(panel.url, { usuario: 'usuario', clave: 'password' }), buena, sistema(panel.url));
    expect(r).toEqual({ ok: false, motivo: 'rechazada' });
    expect(panel.vistos.filter((v) => v.metodo === 'POST')).toHaveLength(0);
  });

  it('copia los campos ocultos del formulario y los manda con usuario y clave', async () => {
    const cuerpos: string[] = [];
    extra = createServer((req, res) => {
      if (req.url === '/dentro') return void res.writeHead(200).end('<h1>Dentro</h1>');
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<form method="post" action="/p"><input type="hidden" name="csrf" value="a&amp;b=1"><input name="u"><input type="password" name="c"></form>`);
      }
      const trozos: Buffer[] = [];
      req.on('data', (t: Buffer) => trozos.push(t));
      req.on('end', () => {
        const cuerpo = Buffer.concat(trozos).toString();
        cuerpos.push(cuerpo);
        const f = new URLSearchParams(cuerpo);
        if (f.get('csrf') === 'a&b=1' && f.get('u') === USUARIO && f.get('c') === CLAVE) {
          res.writeHead(302, { location: '/dentro', 'set-cookie': 'sid=1; HttpOnly; Path=/' });
        } else res.writeHead(200, { 'content-type': 'text/html' });
        res.end(f.get('csrf') === 'a&b=1' ? '' : '<input type="password">');
      });
    });
    await new Promise<void>((r) => extra!.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(extra.address() as AddressInfo).port}`;
    panel = await panelClasico(); // solo para tener que cerrar
    const r = await repetir({ formulario: `${url}/f`, accion: `${url}/p`, campos: { usuario: 'u', clave: 'c' } }, buena, sistema(url));
    expect(r.ok).toBe(true);
    expect(cuerpos).toHaveLength(1);
  });

  it('la llegada no lleva la clave y una cookie legible con ella queda HttpOnly', async () => {
    extra = createServer((req, res) => {
      if (req.url?.startsWith('/dentro')) return void res.writeHead(200).end('<h1>Dentro</h1>');
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<form method="post" action="/p"><input name="u"><input type="password" name="c"></form>`);
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(302, { location: `/dentro?c=${encodeURIComponent(CLAVE)}`, 'set-cookie': ['sid=1; HttpOnly; Path=/', `recuerdo=${CLAVE}; Path=/`] });
        res.end();
      });
    });
    await new Promise<void>((r) => extra!.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(extra.address() as AddressInfo).port}`;
    panel = await panelClasico(); // solo para tener que cerrar
    const r = await repetir({ formulario: `${url}/f`, accion: `${url}/p`, campos: { usuario: 'u', clave: 'c' } }, buena, sistema(url));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.llegada).toBe(`${url}/dentro`);
    expect(r.cookies.find((k) => k.name === 'recuerdo')?.httpOnly).toBe(true);
  });

  it('no sigue una redireccion fuera de los origenes permitidos', async () => {
    panel = await panelClasico();
    const r = await repetir({ ...recetaDe(panel.url), formulario: `${panel.url}/fuera` }, buena, sistema(panel.url));
    expect(r).toEqual({ ok: false, motivo: 'rechazada' });
    expect(panel.vistos.map((v) => v.ruta)).toEqual(['/fuera']);
  });

  it('sale por salidaPara: sin permitirInternos no toca una direccion interna', async () => {
    panel = await panelClasico();
    const r = await repetir(recetaDe(panel.url), buena, sistema(panel.url, { permitirInternos: false }));
    expect(r.ok).toBe(false);
    expect(panel.vistos).toHaveLength(0);
  });

  it('el resultado de un fallo no contiene la clave ni el usuario', async () => {
    panel = await panelClasico();
    const r = await repetir(recetaDe(panel.url), { usuario: 'quien-sea', clave: 'clave-secreta-xyz' }, sistema(panel.url));
    expect(JSON.stringify(r)).not.toMatch(/quien-sea|clave-secreta-xyz/);
  });
});
