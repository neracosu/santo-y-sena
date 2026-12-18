import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectarCampos, ErrorDetectar, limpiarCampos, MAX_CAMPOS, MAX_ETIQUETA, MAX_RESULTADO, MENSAJES_CAMPOS, resultadoDeCampos } from '../src/entrada/detectar.js';
import { Entradas } from '../src/entrada/navegador.js';
import { sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, USUARIO, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');

// una pagina cualquiera servida en 127.0.0.1
async function pagina(html: string): Promise<{ url: string; cerrar(): Promise<void> }> {
  const srv: Server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
    cerrar: () => new Promise<void>((r) => { srv.close(() => r()); srv.closeAllConnections(); }),
  };
}

describe('detectarCampos', () => {
  let panel: SistemaDeMentira | null = null;
  let extra: { cerrar(): Promise<void> } | null = null;
  let entradas: Entradas;
  const nueva = (o: { internos?: boolean; simultaneas?: number } = {}): Entradas =>
    (entradas = new Entradas({ chromium: CHROME, httpSinInternos: true, internosDePrueba: o.internos ?? true, ...(o.simultaneas ? { simultaneas: o.simultaneas } : {}) }));
  afterEach(async () => {
    await entradas?.cerrar();
    await panel?.cerrar();
    await extra?.cerrar();
    panel = null;
    extra = null;
  });

  it('del panel clasico da usuario, clave y boton con sus etiquetas, y ningun valor', async () => {
    panel = await panelClasico();
    const campos = await detectarCampos(nueva(), `${panel.url}/`);
    expect(campos).toEqual([
      { selector: 'input[name="usuario"]', clase: 'texto', etiqueta: 'Usuario' },
      { selector: 'input[name="clave"]', clase: 'clave', etiqueta: 'Clave' },
      { selector: 'form > button', clase: 'boton', etiqueta: 'Entrar' },
    ]);
  });

  it('solo lee: no escribe en la pagina ni devuelve valores aunque los campos vengan llenos', async () => {
    extra = await pagina(`<form><input id="u" value="admin-secreto"><input id="c" type="password" value="clave-sellada"><input id="t" placeholder="Correo" value="a@b.c"><input type="submit" value="Pasar"></form>`);
    const campos = await detectarCampos(nueva(), (extra as unknown as { url: string }).url);
    const texto = JSON.stringify(campos);
    expect(texto).not.toContain('admin-secreto');
    expect(texto).not.toContain('clave-sellada');
    expect(texto).not.toContain('a@b.c');
    expect(campos.map((c) => c.clase)).toEqual(['texto', 'clave', 'texto', 'boton']);
    expect(campos[2]!.etiqueta).toBe('Correo');
    expect(campos[3]!.etiqueta).toBe('Pasar');
  });

  it('cada selector devuelto elige un solo elemento de la pagina', async () => {
    extra = await pagina(`<div><form><input><input><input type="password"><button>Uno</button><button>Dos</button></form><form><input><button>Tres</button></form></div>`);
    const url = (extra as unknown as { url: string }).url;
    const campos = await detectarCampos(nueva(), url);
    expect(campos).toHaveLength(7);
    expect(new Set(campos.map((c) => c.selector)).size).toBe(7);
    const r = await entradas.sondear(url, async (page) => Promise.all(campos.map((c) => page.evaluate((s) => document.querySelectorAll(s).length, c.selector))));
    expect(r).toEqual({ ok: true, valor: [1, 1, 1, 1, 1, 1, 1] });
  });

  it('ve el panelRaro (textareas y un enlace) que la deteccion generica no ve', async () => {
    panel = await panelClasico({ raro: true });
    const campos = await detectarCampos(nueva(), `${panel.url}/`);
    expect(campos).toEqual([
      { selector: '#xq1', clase: 'texto', etiqueta: 'Identidad' },
      { selector: '#xq2', clase: 'texto', etiqueta: 'Santo' },
      { selector: '#ir', clase: 'boton', etiqueta: 'Pasar' },
    ]);
  });

  it('tope de 24 campos, etiquetas de 64 caracteres en texto plano y sin HTML ni controles', async () => {
    const largo = 'x'.repeat(200);
    const muchos = Array.from({ length: 40 }, (_, i) => `<input name="n${i}" placeholder="${i === 0 ? `<b>${largo}</b>\u202e\u0007` : `c${i}`}">`).join('');
    extra = await pagina(`<form>${muchos}</form>`);
    const campos = await detectarCampos(nueva(), (extra as unknown as { url: string }).url);
    expect(campos).toHaveLength(MAX_CAMPOS);
    expect(Array.from(campos[0]!.etiqueta).length).toBeLessThanOrEqual(MAX_ETIQUETA);
    expect(campos[0]!.etiqueta.startsWith('<b>xxx')).toBe(true); // texto, no HTML interpretado
    expect(campos[0]!.etiqueta).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(Buffer.byteLength(JSON.stringify(campos))).toBeLessThan(MAX_RESULTADO);
  });

  it('limpiarCampos no se fia de lo que vuelve de la pagina', () => {
    const hostil = [
      { selector: 'a', clase: 'texto', etiqueta: 'ok\u0000\u202e'.repeat(100), value: 'secreto', html: '<p>' },
      { selector: 'b', clase: 'otra', etiqueta: 'x' },
      { selector: 'c'.repeat(500), clase: 'texto', etiqueta: 'x' },
      { selector: 5, clase: 'texto', etiqueta: 'x' },
      null,
      'cadena',
    ];
    const r = limpiarCampos(hostil);
    expect(r).toHaveLength(1);
    expect(Object.keys(r[0]!).sort()).toEqual(['clase', 'etiqueta', 'selector']);
    expect(Array.from(r[0]!.etiqueta).length).toBeLessThanOrEqual(MAX_ETIQUETA);
    expect(limpiarCampos('no es lista')).toEqual([]);
    const gordos = Array.from({ length: 24 }, (_, i) => ({ selector: `#${'s'.repeat(190)}${i}`, clase: 'texto', etiqueta: 'e'.repeat(64) }));
    expect(Buffer.byteLength(JSON.stringify(limpiarCampos(gordos)))).toBeLessThanOrEqual(MAX_RESULTADO);
  });

  it('nunca esta maquina: localhost, loopback, privadas, link-local y sus propias direcciones, en cualquier puerto', async () => {
    const e = nueva({ internos: false });
    const malos = [
      'https://localhost/', 'https://localhost:2083/', 'https://foo.localhost/', 'https://127.0.0.1/', 'https://127.0.0.1:3003/',
      'https://[::1]/', 'https://10.0.0.5/', 'https://192.168.1.1:8443/', 'https://172.16.0.9/', 'https://169.254.169.254/',
      'https://100.64.0.1/', 'https://[fe80::1]/', 'http://ejemplo.com/', 'ftp://ejemplo.com/', 'file:///etc/passwd', 'javascript:1', 'no es url',
    ];
    for (const m of malos) {
      await expect(detectarCampos(e, m), m).rejects.toMatchObject({ name: 'ErrorDetectar', motivo: 'destino' });
    }
    // y una de las propias interfaces
    const propia = new Entradas({ chromium: CHROME, propias: ['203.0.113.77'] });
    entradas = propia;
    await expect(detectarCampos(propia, 'https://203.0.113.77:8443/')).rejects.toMatchObject({ motivo: 'destino' });
  });

  it('un nombre que resuelve a una direccion interna o propia no se abre', async () => {
    const e = (entradas = new Entradas({ chromium: CHROME, resolver: async () => ['127.0.0.1'] }));
    // el nombre es publico pero el DNS lo manda a esta maquina: la red vigilada lo aborta y no hay campos ni navegador abierto
    const r = await e.sondear('https://panel.ejemplo.com/', async (page) => page.title(), 5000);
    expect(r.ok).toBe(false);
  });

  it('con el plazo total vencido da tiempo y mata el navegador', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    const pids: number[] = [];
    entradas = new Entradas({ chromium: CHROME, httpSinInternos: true, internosDePrueba: true, vigilar: { lanzado: (p) => pids.push(p), cerrado: () => undefined } });
    const t0 = Date.now();
    await expect(detectarCampos(entradas, `${panel.url}/lento`, 1500)).rejects.toMatchObject({ motivo: 'tiempo' });
    expect(Date.now() - t0).toBeLessThan(8000);
    await entradas.cerrar(); // la limpieza del plazo vencido sigue aparte
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });

  it('el plazo cuenta tambien la espera en la cola de Chromium', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    const e = nueva({ simultaneas: 1 });
    const ocupa = e.sondear(`${panel.url}/lento`, async () => 'x', 3000); // se lleva el unico cupo hasta su plazo
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    await expect(detectarCampos(e, `${panel.url}/`, 800)).rejects.toMatchObject({ motivo: 'tiempo' });
    expect(Date.now() - t0).toBeLessThan(2000);
    await ocupa;
    // el cupo que quedo abandonado en la cola no se pierde
    expect(await detectarCampos(e, `${panel.url}/`)).toHaveLength(3);
  });

  it('el plazo es estricto: se contesta en el plazo aunque Chromium aun este arrancando y no se estira a 1 s', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    const pids: number[] = [];
    entradas = new Entradas({ chromium: CHROME, httpSinInternos: true, internosDePrueba: true, vigilar: { lanzado: (p) => pids.push(p), cerrado: () => undefined } });
    const t0 = Date.now();
    const corto = await entradas.sondear(`${panel.url}/lento`, async () => 'x', 300);
    expect(corto).toEqual({ ok: false, motivo: 'tiempo' });
    expect(Date.now() - t0).toBeLessThan(700); // antes: Math.max(1000, ...) y la espera del arranque
    const t1 = Date.now();
    expect(await entradas.sondear(`${panel.url}/lento`, async () => 'x', 1500)).toEqual({ ok: false, motivo: 'tiempo' });
    expect(Date.now() - t1).toBeLessThan(1900);
    await entradas.cerrar();
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });

  it('campos no ocupa mas de uno de los dos cupos: una entrada de una persona no espera por revisiones', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    const e = nueva({ simultaneas: 2 });
    let terminaron = false;
    const a = e.sondear(`${panel.url}/lento`, async () => 'x', 20_000);
    const b = e.sondear(`${panel.url}/lento`, async () => 'x', 20_000); // espera su turno de sondeo, sin tocar el segundo cupo
    void Promise.all([a, b]).then(() => { terminaron = true; });
    await new Promise((r) => setTimeout(r, 300));
    const inicio = `${panel.url}/`;
    const sistema = { id: 'panel', nombre: 'Panel', inicio, alias: 'panel', permitirInternos: true, guardado: sistemaGuardado('panel', inicio, { receta: null, plantilla: null }) };
    const t0 = Date.now();
    const r = await e.entrar(sistema, { usuario: USUARIO, clave: CLAVE });
    expect(r.ok).toBe(true);
    // los sondeos cuelgan hasta su plazo: si tomaran los dos cupos, la entrada esperaria a que terminaran
    expect(terminaron).toBe(false);
    expect(Date.now() - t0).toBeLessThan(18_000);
    await e.cerrar();
    await Promise.all([a, b]);
  }, 40_000);

  it('resultadoDeCampos: forma fija en exito y en fallo, nunca un texto de error', async () => {
    panel = await panelClasico();
    const e = nueva();
    const bien = await resultadoDeCampos(e, `${panel.url}/`);
    expect(bien).toMatchObject({ ok: true });
    expect(Object.keys(bien).sort()).toEqual(['campos', 'ok']);
    expect(await resultadoDeCampos(nueva({ internos: false }), 'https://127.0.0.1:3003/')).toEqual({ ok: false, mensaje: MENSAJES_CAMPOS.destino });
    expect(new ErrorDetectar('destino').message).toBe(MENSAJES_CAMPOS.destino);
  });
});
