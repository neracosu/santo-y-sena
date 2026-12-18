import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

// Prueba en Chromium real, sin red: dos origenes de mentira atendidos con context.route.
const REAL = 'https://real.test';
const PUERTA = 'https://p-0000000000.puerta.test';
const HERMANO = 'https://p-1111111111.puerta.test';
const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const aqui = new URL('..', import.meta.url).pathname;

interface Visto {
  url: string;
  metodo: string;
  cuerpo: string | null;
  t: number;
}

let navegador: Browser;
let ctx: BrowserContext;
let page: Page;
let calce = '';
const vistos: Visto[] = [];
const sockets: string[] = [];
const finSaltos: Array<{ a: string; t: number }> = [];
// salto retenido a mano (sin depender de milisegundos): el de `retenido` espera a que la prueba lo suelte
const retenido = 'p-8888888888.puerta.test';
let soltarSalto: () => void = () => undefined;
let saltoRetenido: Promise<void> = Promise.resolve();

const config = { pares: [{ real: REAL, puerta: PUERTA }] };
const pagina = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script src="/__puerta/calce.js" data-config='${JSON.stringify(config)}'></script>
<form id="f1" method="post" action="${REAL}/envio"><input name="a" value="1"><button id="b1">ir</button></form>
<form id="f2" method="post" action="/local"><input name="a" value="2"><button id="b2" formaction="${REAL}/boton">ir</button></form>
</body></html>`;

// escalon 4: paginas de entrada con la ficha y el usuario en la configuracion del calce
const FICHA_PRUEBA = 'sys-ficha-CCCCCCCCCCCCCCCCCCCCCC';
const conEntrada = (e: Record<string, string>): string =>
  `<script src="/__puerta/calce.js" data-config='${JSON.stringify({ pares: config.pares, entrada: { ficha: FICHA_PRUEBA, usuario: 'ana', ...e } })}'></script>`;
const paginasEntrada: Record<string, string> = {
  '/entrada': `<!doctype html><html><head><meta charset="utf-8">${conEntrada({})}</head><body>
<form id="f" method="post" action="/login"><input name="buscar" type="search"><input name="usuario" id="u"><input name="clave" id="c" type="password">
<input name="nueva" id="n" type="password" autocomplete="new-password"><button id="b">Entrar</button></form></body></html>`,
  '/entrada-tarde': `<!doctype html><html><head><meta charset="utf-8">${conEntrada({})}</head><body><div id="raiz"></div>
<script>setTimeout(function () { document.getElementById('raiz').innerHTML = '<form method="post" action="/login"><input name="correo" type="email" id="u"><input name="pwd" type="password" id="c"></form>'; }, 150);</script></body></html>`,
  '/entrada-raro': `<!doctype html><html><head><meta charset="utf-8">${conEntrada({ selUsuario: '#xq1', selClave: '#xq2' })}</head><body>
<textarea id="xq1"></textarea><textarea id="xq2"></textarea></body></html>`,
};

function desde(inicio: number): Visto[] {
  return vistos.slice(inicio);
}
const urlsDesde = (inicio: number) => desde(inicio).map((v) => v.url);

beforeAll(async () => {
  execFileSync('node', [join(aqui, 'calce/construir.mjs')], { stdio: 'ignore' });
  calce = readFileSync(join(aqui, 'dist-calce/calce.js'), 'utf8');
  navegador = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  ctx = await navegador.newContext({ ignoreHTTPSErrors: true });
  await ctx.route('**/*', async (route) => {
    const r = route.request();
    vistos.push({ url: r.url(), metodo: r.method(), cuerpo: r.postData(), t: Date.now() });
    const u = new URL(r.url());
    if (u.pathname === '/__puerta/salto' && u.searchParams.get('a') === 'p-5555555555.puerta.test') {
      return; // salto que nunca responde (el calce corta a los 5 s)
    }
    if (u.pathname === '/__puerta/salto') {
      // salto lento: lo que espera al salto llega despues de que este termina
      await new Promise((ok) => setTimeout(ok, 200));
      if (u.searchParams.get('a') === retenido) await saltoRetenido;
      finSaltos.push({ a: u.searchParams.get('a') ?? '', t: Date.now() });
      // (la cadena 302 → canje en el hermano se prueba en servidor.test.ts; aqui basta un 204)
      return route.fulfill({ status: 204, body: '' });
    }
    if (u.pathname === '/pagina') return route.fulfill({ status: 200, contentType: 'text/html', body: pagina });
    if (paginasEntrada[u.pathname]) return route.fulfill({ status: 200, contentType: 'text/html', body: paginasEntrada[u.pathname]! });
    if (u.pathname === '/__puerta/calce.js') return route.fulfill({ status: 200, contentType: 'text/javascript', body: calce });
    if (u.pathname.startsWith('/__puerta/')) return route.fulfill({ status: 204, body: '' });
    return route.fulfill({ status: 200, contentType: 'text/html', headers: { 'access-control-allow-origin': '*' }, body: '<html><body>ok</body></html>' });
  });
  page = await ctx.newPage();
  // los WebSocket se interceptan (sin red real) y se anota la URL que el navegador de verdad abre
  await page.routeWebSocket(/.*/, (ws) => { sockets.push(ws.url().toString()); void ws.close(); });
  await page.goto(`${PUERTA}/pagina`);
  await page.waitForTimeout(300);
}, 60000);

afterAll(async () => {
  await navegador?.close();
});

async function reiniciar(): Promise<void> {
  if (page.url() !== `${PUERTA}/pagina`) {
    await page.goto(`${PUERTA}/pagina`);
    await page.waitForTimeout(200);
  }
}

describe('calce en Chromium', () => {
  it('al cargar no pide ningun salto', () => {
    expect(vistos.filter((v) => v.url.includes('/__puerta/salto'))).toEqual([]);
  });

  it('fetch a un hermano nuevo: primero el salto (que termina), despues la peticion; la segunda sin salto', async () => {
    const i = vistos.length;
    await page.evaluate((u) => fetch(u).then((r) => r.text()), `${HERMANO}/api/datos`);
    const v = desde(i);
    expect(v.map((x) => x.url).filter((x) => !x.endsWith('/__puerta/reporte'))).toEqual([`${PUERTA}/__puerta/salto?a=p-1111111111.puerta.test`, `${HERMANO}/api/datos`]);
    const fin = finSaltos.find((f) => f.a === 'p-1111111111.puerta.test')!;
    expect(v.find((x) => x.url === `${HERMANO}/api/datos`)!.t).toBeGreaterThanOrEqual(fin.t);
    const j = vistos.length;
    await page.evaluate((u) => fetch(u).then((r) => r.text()), `${HERMANO}/api/otra`);
    expect(urlsDesde(j).filter((x) => !x.endsWith('/__puerta/reporte'))).toEqual([`${HERMANO}/api/otra`]);
  });

  it('otro hermano: su propio salto antes de la peticion', async () => {
    const i = vistos.length;
    await page.evaluate((u) => fetch(u).then((r) => r.text()), 'https://p-2222222222.puerta.test/x');
    expect(urlsDesde(i)[0]).toBe(`${PUERTA}/__puerta/salto?a=p-2222222222.puerta.test`);
    expect(urlsDesde(i).at(-1)).toBe('https://p-2222222222.puerta.test/x');
  });

  it('XMLHttpRequest asincrono a un hermano nuevo: el send espera al salto', async () => {
    const i = vistos.length;
    const estado = await page.evaluate((u) => new Promise<number>((ok) => {
      const x = new XMLHttpRequest();
      x.open('GET', u);
      x.onloadend = () => ok(x.status);
      x.send();
    }), 'https://p-3333333333.puerta.test/xhr');
    expect(estado).toBe(200);
    const v = desde(i);
    expect(v[0]!.url).toBe(`${PUERTA}/__puerta/salto?a=p-3333333333.puerta.test`);
    const pedido = v.find((x) => x.url === 'https://p-3333333333.puerta.test/xhr')!;
    expect(pedido.t).toBeGreaterThanOrEqual(finSaltos.find((f) => f.a === 'p-3333333333.puerta.test')!.t);
  });

  it('XHR a un hermano nuevo con abort() antes del send diferido: el hermano no recibe nada', async () => {
    await page.evaluate((u) => {
      const x = new XMLHttpRequest();
      x.open('POST', u);
      x.send('cuerpo');
      x.abort();
    }, 'https://p-4444444444.puerta.test/abortada');
    await page.waitForTimeout(600);
    expect(vistos.some((v) => v.url.includes('p-4444444444.puerta.test/abortada'))).toBe(false);
  });

  it('XHR con open() nuevo antes del send diferido: el envio viejo no sale con la configuracion nueva', async () => {
    const i = vistos.length;
    await page.evaluate(() => {
      const x = new XMLHttpRequest();
      x.open('POST', 'https://p-6666666666.puerta.test/primera');
      x.send('uno');
      x.open('GET', '/local-segunda'); // sin send: nada debe salir
    });
    await page.waitForTimeout(600);
    const urls = urlsDesde(i);
    expect(urls.filter((u) => u.includes('/primera') || u.endsWith('/local-segunda'))).toEqual([]);
  });

  it('un salto que no responde se corta a los 5 s y la peticion sigue', async () => {
    const inicio = Date.now();
    await page.evaluate((u) => fetch(u).then((r) => r.text()), 'https://p-5555555555.puerta.test/tras-salto-colgado');
    const visto = vistos.find((v) => v.url === 'https://p-5555555555.puerta.test/tras-salto-colgado')!;
    expect(visto.t - inicio).toBeGreaterThanOrEqual(4800);
    expect(visto.t - inicio).toBeLessThan(8000);
  }, 20_000);

  it('Referrer-Policy no-referrer: un formulario POST al mismo origen lleva Origin: null y Sec-Fetch-Site: same-origin', async () => {
    // cabeceras reales de red (page.route no ve las Sec-Fetch-*): servidor local, otro contexto sin rutas
    let vistas: Record<string, unknown> | null = null;
    const srv = createServer((req, res) => {
      if (req.url === '/recibe-post') {
        vistas = req.headers;
        req.resume();
        res.end('ok');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html', 'referrer-policy': 'no-referrer' });
      res.end('<!doctype html><form method="post" action="/recibe-post"><input name="a" value="1"><button id="b">ir</button></form>');
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
    const otro = await navegador.newContext();
    try {
      const p = await otro.newPage();
      await p.goto(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/sinref`);
      await p.click('#b');
      await p.waitForURL(/recibe-post/);
      expect(vistas!['origin']).toBe('null');
      expect(vistas!['sec-fetch-site']).toBe('same-origin');
    } finally {
      await otro.close();
      await new Promise<void>((ok) => srv.close(() => ok()));
    }
  });

  it('tras recargar, el salto recordado (sessionStorage, 5 min) no se repite', async () => {
    await page.reload();
    await page.waitForTimeout(200);
    const i = vistos.length;
    await page.evaluate((u) => fetch(u).then((r) => r.text()), `${HERMANO}/api/tras-recargar`);
    expect(urlsDesde(i).filter((u) => u.includes('/__puerta/salto'))).toEqual([]);
  });

  it('fetch(string) llega a la puerta y no al real', async () => {
    const i = vistos.length;
    await page.evaluate((u) => fetch(u).then((r) => r.text()), `${REAL}/datos?x=1`);
    expect(urlsDesde(i)).toEqual([`${PUERTA}/datos?x=1`]);
  });

  it('fetch(Request POST con cuerpo) llega a la puerta con su cuerpo y nunca al real', async () => {
    const i = vistos.length;
    await page.evaluate((u) => fetch(new Request(u, { method: 'POST', body: 'hola-cuerpo', headers: { 'content-type': 'text/plain' } })).then((r) => r.text()), `${REAL}/api`);
    const v = desde(i);
    expect(v.map((x) => x.url)).toEqual([`${PUERTA}/api`]);
    expect(v[0]?.metodo).toBe('POST');
    expect(v[0]?.cuerpo).toBe('hola-cuerpo');
  });

  it('si no se puede reconstruir la Request traducida, fetch rechaza y nada sale hacia el real', async () => {
    const i = vistos.length;
    const r = await page.evaluate(async (u) => {
      const original = Request.prototype.clone;
      Request.prototype.clone = function () {
        throw new TypeError('sin clon');
      };
      try {
        await fetch(new Request(u, { method: 'POST', body: 'cuerpo', headers: { 'content-type': 'text/plain' } }));
        return 'resolvio';
      } catch (e) {
        return (e as Error).name;
      } finally {
        Request.prototype.clone = original;
      }
    }, `${REAL}/api`);
    expect(r).toBe('TypeError');
    expect(urlsDesde(i).filter((x) => x.startsWith(REAL))).toEqual([]);
    expect(urlsDesde(i)).toEqual([]);
  });

  it('XMLHttpRequest llega a la puerta', async () => {
    const i = vistos.length;
    await page.evaluate((u) => new Promise<void>((ok) => {
      const x = new XMLHttpRequest();
      x.open('GET', u);
      x.onloadend = () => ok();
      x.send();
    }), `${REAL}/xhr`);
    expect(urlsDesde(i)).toEqual([`${PUERTA}/xhr`]);
  });

  it('new WebSocket(urlReal) abre la URL de la puerta', async () => {
    await page.evaluate((u) => { try { new WebSocket(u).onerror = () => {}; } catch { /* nada */ } }, 'wss://real.test/sock');
    await page.waitForTimeout(300);
    expect(sockets).toContain('wss://p-0000000000.puerta.test/sock');
    expect(sockets.some((s) => s.includes('real.test'))).toBe(false);
  });

  it('WebSocket y EventSource a un hermano nuevo no esperan al salto: lo lanzan y siguen', async () => {
    const hermano = retenido;
    saltoRetenido = new Promise<void>((ok) => (soltarSalto = ok));
    const i = vistos.length;
    const j = sockets.length;
    await page.evaluate((h) => {
      try { new WebSocket(`wss://${h}/s`).onerror = () => {}; } catch { /* nada */ }
      try { new EventSource(`https://${h}/e`).onerror = () => {}; } catch { /* nada */ }
    }, hermano);
    // con el salto retenido: el WebSocket y el EventSource ya salieron y el salto no ha terminado
    await expect.poll(() => urlsDesde(i).includes(`${PUERTA}/__puerta/salto?a=${hermano}`)).toBe(true);
    await expect.poll(() => sockets.slice(j).includes(`wss://${hermano}/s`)).toBe(true);
    await expect.poll(() => urlsDesde(i).includes(`https://${hermano}/e`)).toBe(true);
    expect(finSaltos.some((f) => f.a === hermano)).toBe(false);
    soltarSalto();
    await expect.poll(() => finSaltos.filter((f) => f.a === hermano).length).toBe(1); // un solo salto para los dos
    await page.waitForTimeout(100);
    expect(finSaltos.filter((f) => f.a === hermano)).toHaveLength(1);
    await reiniciar();
  });

  it('history.pushState con URL real queda en la puerta', async () => {
    await page.evaluate((u) => history.pushState({}, '', u), `${REAL}/ruta/nueva`);
    expect(page.url()).toBe(`${PUERTA}/ruta/nueva`);
    await page.goBack();
    await reiniciar();
  });

  it('form.submit() envia a la puerta', async () => {
    const i = vistos.length;
    await page.evaluate(() => (document.getElementById('f1') as HTMLFormElement).submit());
    await page.waitForURL(`${PUERTA}/envio`);
    expect(urlsDesde(i).filter((u) => u.includes('/envio'))).toEqual([`${PUERTA}/envio`]);
    await reiniciar();
  });

  it('boton con formaction al origen real envia a la puerta', async () => {
    const i = vistos.length;
    await page.click('#b2');
    await page.waitForURL(`${PUERTA}/boton`);
    expect(urlsDesde(i).some((u) => u.startsWith(REAL))).toBe(false);
    await reiniciar();
  });

  it('location.href = urlReal navega a la puerta (Navigation API)', async () => {
    const i = vistos.length;
    await page.evaluate((u) => { location.href = u; }, `${REAL}/destino`);
    await page.waitForURL(`${PUERTA}/destino`);
    expect(urlsDesde(i).some((u) => u.startsWith(REAL))).toBe(false);
    await reiniciar();
  });

  it('serviceWorker.register rechaza, tambien por el prototipo', async () => {
    const r = await page.evaluate(async () => {
      const a = await navigator.serviceWorker.register('/sw.js').then(() => 'ok', (e: Error) => e.message);
      const b = await ServiceWorkerContainer.prototype.register.call(navigator.serviceWorker, '/sw.js').then(() => 'ok', (e: Error) => e.message);
      return [a, b];
    });
    expect(r).toEqual(['Bloqueado por Santo y Seña', 'Bloqueado por Santo y Seña']);
  });

  it('reporta solo origenes de absolutas ajenas', async () => {
    await reiniciar();
    const i = vistos.length;
    await page.evaluate(() => { fetch('https://ajeno.test/ruta/secreta?token=abc').catch(() => {}); });
    await page.waitForTimeout(1500);
    const rep = desde(i).find((v) => v.url.endsWith('/__puerta/reporte'));
    expect(rep).toBeTruthy();
    const cuerpo = rep?.cuerpo ?? '';
    expect(JSON.parse(cuerpo)).toEqual({ u: ['https://ajeno.test'] });
    expect(cuerpo).not.toContain('secreta');
  });

  it('escalon 4: el calce escribe el usuario y la ficha (solo lectura) y el formulario se envia con la ficha', async () => {
    const p = await ctx.newPage();
    try {
      await p.goto(`${PUERTA}/entrada`);
      await p.waitForTimeout(100);
      const campos = await p.evaluate(() => {
        const q = (s: string) => document.querySelector(s) as HTMLInputElement;
        return { u: q('#u').value, c: q('#c').value, soloLectura: q('#c').readOnly, buscar: q('[name=buscar]').value, nueva: q('#n').value, nuevaDeshabilitada: q('#n').disabled };
      });
      expect(campos).toEqual({ u: 'ana', c: FICHA_PRUEBA, soloLectura: true, buscar: '', nueva: '', nuevaDeshabilitada: true });
      // la persona no puede cambiar la ficha escribiendo
      await p.click('#c');
      await p.keyboard.type('otra');
      expect(await p.evaluate(() => (document.querySelector('#c') as HTMLInputElement).value)).toBe(FICHA_PRUEBA);
      // aunque un script la cambie, el envio sale con la ficha
      const i = vistos.length;
      await p.evaluate(() => { (document.querySelector('#c') as HTMLInputElement).value = 'escrita'; });
      await p.click('#b');
      await p.waitForTimeout(300);
      const envio = desde(i).find((v) => v.metodo === 'POST' && v.url.endsWith('/login'));
      expect(envio?.cuerpo).toBe(`buscar=&usuario=ana&clave=${FICHA_PRUEBA}`);
      // un formulario que aparece despues (aplicaciones de una pagina) tambien
      await p.goto(`${PUERTA}/entrada-tarde`);
      await p.waitForTimeout(500);
      expect(await p.evaluate(() => [(document.querySelector('#u') as HTMLInputElement).value, (document.querySelector('#c') as HTMLInputElement).value])).toEqual(['ana', FICHA_PRUEBA]);
      // con selectores de la receta (aqui textareas)
      await p.goto(`${PUERTA}/entrada-raro`);
      await p.waitForTimeout(100);
      expect(await p.evaluate(() => [(document.querySelector('#xq1') as HTMLTextAreaElement).value, (document.querySelector('#xq2') as HTMLTextAreaElement).value, (document.querySelector('#xq2') as HTMLTextAreaElement).readOnly])).toEqual(['ana', FICHA_PRUEBA, true]);
    } finally {
      await p.close();
    }
  });
});
