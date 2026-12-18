// La campana de medicion (campana/pasos.mjs y campana/correr.mjs) contra los sistemas de mentira: nunca contra nada real.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Entradas } from '../src/entrada/navegador.js';
import { fuenteDeArchivo } from '../src/claves.js';
import { crearPuerta, enlaceDeEntrada } from '../src/servidor.js';
import { asegurarCalce, CHROME, DIR_CALCE } from './ayuda.js';
import { appDeUnaPagina, CLAVE, panelClasico, USUARIO } from './fijos/sistemas.js';

// los .mjs no tienen tipos: se cargan por URL
const cargar = async (f: string): Promise<any> => import(pathToFileURL(join(import.meta.dirname, '..', 'campana', f)).href);

describe('campana: correr.mjs contra los dos sistemas de mentira', () => {
  it('una fila por sistema con los cinco controles y las cinco medidas', async () => {
    asegurarCalce();
    const { correrCampana } = await cargar('correr.mjs');
    const panel = await panelClasico();
    const app = await appDeUnaPagina({ conFormulario: true });
    const dir = mkdtempSync(join(tmpdir(), 'campana-test-'));
    const claves = join(dir, 'claves.json');
    writeFileSync(claves, JSON.stringify({ panel: { usuario: USUARIO, clave: CLAVE }, app: { usuario: USUARIO, clave: CLAVE } }));
    chmodSync(claves, 0o600);
    const salida = join(dir, 'tabla.txt');
    try {
      const cfg = {
        chromium: CHROME,
        claves,
        dirCalce: DIR_CALCE,
        salida,
        peticiones: 8,
        sesiones: 3,
        sistemas: [
          {
            id: 'panel', nombre: 'Panel de mentira', inicio: `${panel.url}/`, alias: 'panel', permitirInternos: true,
            selectores: {
              formulario: { selector: 'form', campos: { 'input[name="dato"]': 'valor' }, enviar: 'form button' },
              subir: { ruta: '/subir' },
              bajar: { ruta: '/bajar?mb=1' },
            },
          },
          { id: 'app', nombre: 'App de una pagina', inicio: `${app.url}/entrar`, alias: 'app', permitirInternos: true, selectores: {} },
        ],
      };
      const r = await correrCampana(cfg, { crearPuerta, enlaceDeEntrada, fuenteDeArchivo, Entradas, chromium });
      expect(r.filas).toHaveLength(2);
      for (const f of r.filas) {
        for (const c of ['entro', 'navego', 'guardo', 'archivos', 'vivo']) expect(f.controles[c], `${f.nombre} ${c}`).toMatchObject({ ok: true });
        expect(f.entradaSeg).toBeGreaterThan(0);
        expect(f.chromiumPicoMB).toBeGreaterThan(0);
        expect(typeof f.reentradaSeg).toBe('number');
        expect(typeof f.medianaMs).toBe('number');
        for (const k of ['rssReposoMB', 'rss1MB', 'rss10MB']) expect(typeof f[k]).toBe('number');
      }
      // el panel hizo de verdad las cuatro cosas; la app no tiene formulario, archivos ni parte en vivo
      expect(r.filas[0].controles.guardo.nota).toBe('Guardó un cambio.');
      expect(r.filas[0].controles.archivos.nota).toBe('Subió y bajó un archivo.');
      expect(r.filas[1].controles.guardo.nota).toMatch(/^No aplica/);
      const lineas = r.tabla.split('\n');
      expect(lineas).toHaveLength(4); // encabezado, separador y una fila por sistema
      expect(lineas[2]).toContain('Panel de mentira');
      expect(lineas[3]).toContain('App de una pagina');
      for (const col of ['Entrada (s)', 'Chromium pico (MB)', 'Reentrada (s)', '+ms/petición', 'RSS reposo (MB)', 'RSS 1 ses. (MB)', 'RSS 10 ses. (MB)']) expect(lineas[0]).toContain(col);
      // ni la clave ni una cookie de sesion aparecen en lo que se imprime y se guarda
      expect(r.tabla).not.toContain(CLAVE);
      expect(JSON.stringify(r.filas)).not.toMatch(/sesion=|secreta/);
    } finally {
      await panel.cerrar();
      await app.cerrar();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

describe('campana: pasos.mjs, los controles que fallan', () => {
  let navegador: Browser;
  let page: Page;
  let servidor: Server;
  let urlA = '';
  let urlB = '';
  let pasos: any;
  const levantar = (f: (url: string) => string): Promise<{ srv: Server; url: string }> =>
    new Promise((ok) => {
      const srv = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(f(req.url ?? '/'));
      });
      srv.listen(0, '127.0.0.1', () => ok({ srv, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` }));
    });
  let servidorB: Server;

  beforeAll(async () => {
    pasos = await cargar('pasos.mjs');
    navegador = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    page = await navegador.newPage();
    const b = await levantar(() => 'real');
    servidorB = b.srv;
    urlB = b.url;
    // A: la pagina de «adentro» con un enlace propio, uno a salir y una imagen que va directo al «sistema real» B
    const a = await levantar((ruta) =>
      ruta === '/directo'
        ? `<a href="/b">b</a><img src="${urlB}/x.png">`
        : ruta === '/clave'
          ? '<input type="password">'
          : '<a href="/directo">directo</a><a href="/salir">salir</a><form><button>x</button></form>',
    );
    servidor = a.srv;
    urlA = a.url;
  }, 60_000);
  afterAll(async () => {
    await navegador?.close();
    servidor?.closeAllConnections();
    servidor?.close();
    servidorB?.closeAllConnections();
    servidorB?.close();
  });

  it('entroSola falla si el sistema sigue pidiendo la clave, y no la nombra', async () => {
    const r = await pasos.entroSola(page, { urlPuerta: `${urlA}/clave`, hostReal: new URL(urlB).host });
    expect(r).toEqual({ ok: false, nota: 'No entró: el sistema sigue pidiendo la clave.' });
    expect((await pasos.entroSola(page, { urlPuerta: `${urlA}/`, hostReal: new URL(urlB).host })).ok).toBe(true);
  });

  it('navego10 falla si una peticion sale directo al origen real', async () => {
    const r = await pasos.navego10(page, { urlPuerta: `${urlA}/`, hostReal: new URL(urlB).host });
    expect(r).toEqual({ ok: false, nota: 'Una petición salió directo al sistema real.' });
    // sin ese origen real, las mismas paginas pasan, y «salir» no se sigue
    const bien = await pasos.navego10(page, { urlPuerta: `${urlA}/`, hostReal: '127.0.0.1:1' });
    expect(bien.ok).toBe(true);
  });

  it('guardoCambio falla si el formulario no esta; sin formulario configurado no aplica', async () => {
    const r = await pasos.guardoCambio(page, { urlPuerta: `${urlA}/`, selectores: { formulario: { selector: '#no-existe', enviar: '#no-existe' } } });
    expect(r.ok).toBe(false);
    expect(r.nota).toMatch(/^Falló/);
    expect(await pasos.guardoCambio(page, { urlPuerta: `${urlA}/` })).toEqual({ ok: true, nota: 'No aplica: no se configuró un formulario.' });
    expect((await pasos.subioYBajo(page, { urlPuerta: `${urlA}/` })).nota).toMatch(/^No aplica/);
  });

  it('parteEnVivo: una pagina que abre un WebSocket que no contesta es mala', async () => {
    const { srv, url } = await levantar(() => '<script>new WebSocket("ws://127.0.0.1:1/x")</script>');
    try {
      const r = await pasos.parteEnVivo(page, { urlPuerta: `${url}/`, selectores: { vivo: { esperaMs: 1000 } } });
      expect(r.ok).toBe(false);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  }, 60_000);
});
