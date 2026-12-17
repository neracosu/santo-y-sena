import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

// Prueba en Chromium real, sin red: dos origenes de mentira atendidos con context.route.
const REAL = 'https://real.test';
const PUERTA = 'https://p-0000000000.puerta.test';
const CHROME = join(homedir(), '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const aqui = new URL('..', import.meta.url).pathname;

interface Visto {
  url: string;
  metodo: string;
  cuerpo: string | null;
}

let navegador: Browser;
let ctx: BrowserContext;
let page: Page;
let calce = '';
const vistos: Visto[] = [];
const sockets: string[] = [];

const config = { pares: [{ real: REAL, puerta: PUERTA }], hermanosSinPase: ['hermano.test', 'hermano.test'] };
const pagina = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script src="/__puerta/calce.js" data-config='${JSON.stringify(config)}'></script>
<form id="f1" method="post" action="${REAL}/envio"><input name="a" value="1"><button id="b1">ir</button></form>
<form id="f2" method="post" action="/local"><input name="a" value="2"><button id="b2" formaction="${REAL}/boton">ir</button></form>
</body></html>`;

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
    vistos.push({ url: r.url(), metodo: r.method(), cuerpo: r.postData() });
    const u = new URL(r.url());
    if (u.pathname === '/pagina') return route.fulfill({ status: 200, contentType: 'text/html', body: pagina });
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
  it('pide el salto al hermano una sola vez, al origen actual', () => {
    const saltos = vistos.filter((v) => v.url.includes('/__puerta/salto'));
    expect(saltos.map((v) => v.url)).toEqual([`${PUERTA}/__puerta/salto?a=hermano.test`]);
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
});
