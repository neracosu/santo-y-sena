// La puerta con un navegador real: crearPuerta (puerta/src) delante de sistemas de mentira, con un
// terminador TLS minimo (como Apache) y subdominios comodin opacos *.puerta.test. Ver LEEME.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as pedirHttp } from 'node:http';
import { createServer as crearHttps, type Server as ServidorHttps } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright-core';
import { Entradas, type ResultadoEntrada } from '../../puerta/src/entrada/navegador.js';
import { crearPuerta } from '../../puerta/src/servidor.js';
import type { Sistema } from '../../puerta/src/tipos.js';
import { asegurarCalce, CHROME, DIR_CALCE, DOMINIO } from '../../puerta/test/ayuda.js';
import { appDeUnaPagina, CLAVE, panelClasico, USUARIO, type AppDeUnaPagina, type SistemaDeMentira } from '../../puerta/test/fijos/sistemas.js';

type Puerta = Awaited<ReturnType<typeof crearPuerta>>;

let tmp = '';
let navegador: Browser;
let terminador: ServidorHttps;
let puerta: Puerta;
let panelA: SistemaDeMentira;
let panelB: SistemaDeMentira;
let app: AppDeUnaPagina;
let ctx1: BrowserContext;
let ctx2: BrowserContext;
let hostA = '';
let hostB = '';
let hostApp = '';

const erroresPagina: string[] = [];
const erroresCsp: string[] = [];
const lecturas: Array<Promise<void>> = [];
const respuestasVistas: Array<{ url: string; estado: number; cabeceras: string; cuerpo: string | null }> = [];
const fallosDeLectura: string[] = []; // lecturas que fallaron sin ser un caso «sin cuerpo» esperado
const descartadasAPropsito: string[] = []; // cuerpos que el navegador tiro porque la pagina /navega se fue sola
const tramasWs: string[] = [];
const respuestasApi: Array<{ url: string; estado: number }> = [];
let otra: Page | undefined; // pagina de beto en el contexto 2
let inicioMs = 0;
const LIMITE_MS = 90_000;

const sesionesReales = (real: SistemaDeMentira): Set<string> => {
  const s = new Set<string>();
  for (const v of real.vistos) for (const m of String(v.cabeceras.cookie ?? '').matchAll(/(?:^|;\s*)sesion=([^;]+)/g)) s.add(m[1]!);
  return s;
};

// Terminador TLS como Apache: https hacia el http de la puerta, con la IP del cliente al final de X-Forwarded-For.
function levantarTerminador(llave: Buffer, cert: Buffer, puertoPuerta: number): Promise<ServidorHttps> {
  const xff = (crudo: string | undefined, dir: string | undefined): string => (crudo ? `${crudo}, ${dir ?? ''}` : (dir ?? ''));
  const srv = crearHttps({ key: llave, cert }, (req, res) => {
    const cab = { ...req.headers, 'x-forwarded-for': xff(req.headers['x-forwarded-for'] as string | undefined, req.socket.remoteAddress) };
    const salida = pedirHttp({ host: '127.0.0.1', port: puertoPuerta, method: req.method, path: req.url, headers: cab }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    salida.on('error', () => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end())));
    res.on('close', () => salida.destroy());
    req.pipe(salida);
  });
  srv.on('upgrade', (req, socket, cabeza) => {
    const previo = req.headers['x-forwarded-for'] as string | undefined;
    const lineas = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]!.toLowerCase() !== 'x-forwarded-for') lineas.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    lineas.push(`X-Forwarded-For: ${xff(previo, req.socket.remoteAddress)}`);
    const dest = connect(puertoPuerta, '127.0.0.1');
    dest.on('error', () => socket.destroy());
    socket.on('error', () => dest.destroy());
    dest.write(lineas.join('\r\n') + '\r\n\r\n');
    if (cabeza.length > 0) dest.write(cabeza);
    dest.pipe(socket);
    socket.pipe(dest);
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

// Anota cada respuesta de cualquier pagina (todas las cabeceras y el cuerpo de lo que no es binario),
// las tramas de WebSocket y las violaciones de CSP. Una lectura que falla sin motivo conocido cuenta como fallo.
function vigilar(ctx: BrowserContext): void {
  ctx.on('response', (r: Response) => {
    lecturas.push(
      (async () => {
        const estado = r.status();
        // /navega se va de la pagina a proposito a los 100 ms: el navegador descarta lo que cargaba
        const paginaQueSeVa = r.frame().url().endsWith('/navega') || r.url().endsWith('/navega');
        try {
          const cabeceras = (await r.headersArray()).map((h) => `${h.name}: ${h.value}`).join('\n');
          if (r.url().includes('/api/datos')) respuestasApi.push({ url: r.url(), estado });
          const tipo = r.headers()['content-type'] ?? '';
          const sinCuerpo = estado === 204 || estado === 304 || (estado >= 300 && estado < 400) || r.request().method() === 'HEAD';
          const binario = /octet-stream|event-stream/i.test(tipo);
          let cuerpo: string | null = null;
          if (!sinCuerpo && !binario) cuerpo = (await r.body()).toString('latin1');
          respuestasVistas.push({ url: r.url(), estado, cabeceras, cuerpo });
        } catch (e) {
          if (paginaQueSeVa) {
            descartadasAPropsito.push(r.url());
            return;
          }
          fallosDeLectura.push(`${estado} ${r.url()}: ${String(e).slice(0, 120)}`);
        }
      })(),
    );
  });
  ctx.on('page', (p) => {
    p.on('websocket', (ws) => {
      ws.on('framereceived', (f) => tramasWs.push(String(f.payload)));
      ws.on('framesent', (f) => tramasWs.push(String(f.payload)));
    });
  });
  void ctx.exposeFunction('__reportarCsp', (m: string) => erroresCsp.push(`securitypolicyviolation: ${m}`));
  void ctx.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportarCsp(m: string): void }).__reportarCsp(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  ctx.on('weberror', (e) => erroresPagina.push(`pageerror: ${e.error().message}`));
  ctx.on('console', (m) => {
    if (m.type() === 'error' && /content security policy|refused to/i.test(m.text())) erroresCsp.push(m.text());
  });
}

const valeDe = (persona: string, id: string, host: string): string => `https://${host}/__puerta/canjear?vale=${puerta.pases.crearVale(persona, id, host)}&volver=%2F`;

// Entrada sin navegador, solo para el panel B (nadie mira su entrada; ahorra un Chromium).
function pedirReal(url: string, metodo: 'GET' | 'POST', cuerpo?: string): Promise<{ cookies: string[]; location: string }> {
  return new Promise((ok, mal) => {
    const req = pedirHttp(url, { method: metodo, headers: cuerpo ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(cuerpo) } : {} }, (r) => {
      r.resume();
      ok({ cookies: ([] as string[]).concat(r.headers['set-cookie'] ?? []), location: String(r.headers.location ?? '/') });
    });
    req.on('error', mal);
    req.end(cuerpo);
  });
}

const cookieDe = (linea: string): { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean } => {
  const [name, value] = linea.split(';')[0]!.split('=') as [string, string];
  return { name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: /httponly/i.test(linea), secure: false };
};

// el panel clasico: POST /login con las claves de prueba
async function entrarPanel(s: Sistema): Promise<ResultadoEntrada> {
  const base = new URL(s.inicio).origin;
  const r = await pedirReal(`${base}/login`, 'POST', `usuario=${USUARIO}&clave=${CLAVE}`);
  return { ok: true, cookies: r.cookies.map(cookieDe), ua: 'UA-prueba', llegada: new URL(r.location, base).href, receta: null, entrada: `${base}/` };
}

beforeAll(async () => {
  inicioMs = Date.now();
  tmp = mkdtempSync(join(tmpdir(), 'puerta-e2e-'));
  const llaveArch = join(tmp, 'llave.pem');
  const certArch = join(tmp, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=*.${DOMINIO}`,
      '-addext', `subjectAltName=DNS:*.${DOMINIO}`, '-days', '1', '-keyout', llaveArch, '-out', certArch,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certArch);
  const huella = createHash('sha256').update(createPublicKey(cert).export({ type: 'spki', format: 'der' })).digest('base64');

  asegurarCalce();
  panelA = await panelClasico();
  panelB = await panelClasico();
  app = await appDeUnaPagina({ conFormulario: true });
  const sistemas: Sistema[] = [
    { id: 'a', nombre: 'Panel Alfa', inicio: `${panelA.url}/`, alias: 'a', permitirInternos: true },
    { id: 'b', nombre: 'Panel Beta', inicio: `${panelB.url}/`, alias: 'b', permitirInternos: true },
    { id: 'app', nombre: 'App Uno', inicio: `${app.url}/entrar`, alias: 'app', permitirInternos: true },
  ];
  // un solo Chromium de entrada a la vez (el del navegador de la prueba hace dos)
  const reales = new Entradas({ chromium: CHROME, simultaneas: 1 });
    const entradas = {
    async entrar(s: Sistema, c: Parameters<Entradas['entrar']>[1]): Promise<ResultadoEntrada> {
      // el panel A y la app entran con el Chromium real de la puerta (uno a la vez); el panel B, con cookies sinteticas
      return s.id === 'b' ? entrarPanel(s) : reales.entrar(s, c);
    },
    cerrar: () => reales.cerrar(),
  };
  puerta = await crearPuerta({
    dominio: DOMINIO,
    puerto: 0,
    secreto: randomBytes(32),
    sistemas,
    fuente: { obtener: async () => ({ usuario: USUARIO, clave: CLAVE }) },
    chromium: CHROME,
    dirCalce: DIR_CALCE,
    registro: join(tmp, 'registro.jsonl'),
    entradas,
  });
  terminador = await levantarTerminador(readFileSync(llaveArch), cert, puerta.puerto);
  const puertoHttps = (terminador.address() as AddressInfo).port;
  hostA = puerta.origenes.hostDe('a', panelA.url)!;
  hostB = puerta.origenes.hostDe('b', panelB.url)!;
  hostApp = puerta.origenes.hostDe('app', app.url)!;

  navegador = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [`--host-resolver-rules=MAP *.${DOMINIO} 127.0.0.1:${puertoHttps}`, `--ignore-certificate-errors-spki-list=${huella}`],
  });
  ctx1 = await navegador.newContext();
  ctx2 = await navegador.newContext();
  vigilar(ctx1);
  vigilar(ctx2);
}, 90_000);

// cada limpieza en su propio try y con tope de tiempo: ninguna impide las demas ni el borrado de la clave
const limpiar = async (nombre: string, f: () => Promise<unknown> | unknown): Promise<void> => {
  try {
    await Promise.race([Promise.resolve().then(f), new Promise((_, mal) => setTimeout(() => mal(new Error(`${nombre}: tiempo agotado`)), 10_000).unref())]);
  } catch (e) {
    console.error(`limpieza fallida (${nombre}):`, String(e));
  }
};

afterAll(async () => {
  try {
    await limpiar('ctx1', () => ctx1?.close());
    await limpiar('ctx2', () => ctx2?.close());
    await limpiar('navegador', () => navegador?.close());
    await limpiar('terminador', () => {
      terminador?.closeAllConnections();
      return new Promise<void>((ok) => (terminador ? terminador.close(() => ok()) : ok()));
    });
    await limpiar('puerta', () => puerta?.cerrar());
    for (const [i, x] of [panelA, panelB, app].entries()) await limpiar(`sistema ${i}`, () => x?.cerrar());
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
});

describe('la puerta con un navegador real', () => {
  let pagina: Page;

  it('abre el enlace del vale y muestra el panel sin la cookie de sesion en el navegador', async () => {
    pagina = await ctx1.newPage();
    await pagina.goto(valeDe('ana', 'a', hostA));
    expect(await pagina.locator('h1').textContent()).toBe('Inicio del panel');
    expect(new URL(pagina.url()).host).toBe(hostA);
    const cookieJs = await pagina.evaluate(() => document.cookie);
    expect(cookieJs).not.toMatch(/(^|;\s*)sesion=/);
    expect(cookieJs).toMatch(/(^|;\s*)csrftoken=/);
    const reales = sesionesReales(panelA);
    expect(reales.size).toBeGreaterThan(0);
    for (const c of await ctx1.cookies()) {
      expect(reales.has(c.value)).toBe(false);
      expect(c.name === 'sesion').toBe(false);
    }
    const pase = (await ctx1.cookies()).find((c) => c.name === '__Host-sys-pase');
    expect(pase).toMatchObject({ httpOnly: true, secure: true });
  }, 60_000);

  it('un enlace absoluto, un formulario con Origin, una subida de 5 MB y una bajada', async () => {
    await pagina.click('#otra');
    await pagina.waitForURL(/\/otra$/);
    expect(new URL(pagina.url()).host).toBe(hostA);
    await pagina.goBack();
    await Promise.all([pagina.waitForURL(/\/accion$/), pagina.click('button')]);
    expect(await pagina.locator('h1').textContent()).toBe('Inicio del panel');
    const post = panelA.vistos.filter((v) => v.metodo === 'POST' && v.ruta.endsWith('/accion')).at(-1)!;
    expect(post.cabeceras.origin).toBe(panelA.url);
    expect(post.cabeceras.host).toBe(new URL(panelA.url).host);

    const MB5 = 5 * 1024 * 1024;
    const subida = await pagina.evaluate(async (n) => {
      const r = await fetch('/subir', { method: 'POST', body: new Blob([new Uint8Array(n)]) });
      return (await r.json()) as { bytes: number };
    }, MB5);
    expect(subida.bytes).toBe(MB5);
    const bajada = await pagina.evaluate(async () => (await (await fetch('/bajar?mb=5')).arrayBuffer()).byteLength);
    expect(bajada).toBe(MB5);
  }, 60_000);

  it('una redireccion del sistema hacia afuera muestra el aviso de la puerta', async () => {
    await pagina.click('a[href$="/fuera"]');
    await pagina.waitForSelector('text=quiere llevarte a');
    const t = await pagina.locator('h1').textContent();
    expect(t).toContain('Panel Alfa quiere llevarte a fuera.ejemplo');
    expect(new URL(pagina.url()).host).toBe(hostA);
  });

  it('una pagina con Referrer-Policy no-referrer envia su formulario al propio origen', async () => {
    await pagina.goto(`https://${hostA}/noref`);
    const [res] = await Promise.all([pagina.waitForResponse((r) => r.url().endsWith('/eco') && r.request().method() === 'POST'), pagina.click('#enviar')]);
    expect(res.status()).toBe(200);
    expect((await res.request().allHeaders()).origin).toBe('null');
    expect(await pagina.textContent('p')).toBe('eco-recibido');
    const llego = panelA.vistos.filter((v) => v.metodo === 'POST' && v.ruta === '/eco');
    expect(llego).toHaveLength(1);
    expect(llego[0]!.cabeceras.origin).toBe('null');
  });

  it('una navegacion por script hacia el origen real termina en el host de la puerta', async () => {
    await pagina.goto(`https://${hostA}/navega`);
    await pagina.waitForURL(/\/latin1$/);
    expect(new URL(pagina.url()).host).toBe(hostA);
    expect(pagina.url()).not.toContain(new URL(panelA.url).host);
    expect(await pagina.textContent('p')).toContain('Canción');
  });

  it('entre sistemas: un formulario de B hacia el host de A recibe 403 y A no ve el POST', async () => {
    const pb = await ctx1.newPage();
    await pb.goto(valeDe('ana', 'b', hostB));
    expect(await pb.locator('h1').textContent()).toBe('Inicio del panel');
    const antes = panelA.vistos.filter((v) => v.metodo === 'POST').length;
    const esperada = pb.waitForResponse((r) => r.url() === `https://${hostA}/eco` && r.request().method() === 'POST');
    // la navegacion destruye el contexto del evaluate: no se espera su promesa
    void pb
      .evaluate((h) => {
        const f = document.createElement('form');
        f.method = 'post';
        f.action = `https://${h}/eco`;
        document.body.append(f);
        f.submit();
      }, hostA)
      .catch(() => undefined);
    const res = await esperada;
    expect(res.status()).toBe(403);
    expect(panelA.vistos.filter((v) => v.metodo === 'POST').length).toBe(antes);
    expect(await res.text()).toContain('no dejó pasar');
    await pb.waitForLoadState('load');
    await pb.close();
  }, 60_000);

  it('app de una pagina: salto silencioso, fetch al hermano, WebSockets y service worker rechazado', async () => {
    const pa = await ctx1.newPage();
    let navegaciones = 0;
    pa.on('framenavigated', (f) => f === pa.mainFrame() && navegaciones++);
    await pa.goto(valeDe('ana', 'app', hostApp));
    await pa.waitForFunction(() => document.getElementById('salida')?.textContent !== 'cargando', undefined, { timeout: 30_000 });
    expect(await pa.textContent('#salida')).toBe('{"ok":true}');
    // el primer fetch al origen hermano ya llego con pase, sin recargar
    await Promise.all(lecturas);
    expect(respuestasApi[0]?.estado).toBe(200);
    expect(respuestasApi.every((r) => r.estado === 200)).toBe(true);
    expect(navegaciones).toBe(1); // solo la del canje: ni recargas ni otra navegacion
    const hostApi = puerta.origenes.hostDe('app', app.urlApi)!;
    expect(new URL(respuestasApi[0]!.url).host).toBe(hostApi);

    const eco = (u: string): Promise<string> =>
      pa.evaluate(
        (url) =>
          new Promise<string>((ok) => {
            const ws = new WebSocket(url);
            ws.onopen = () => ws.send('hola');
            ws.onmessage = (e) => (ws.close(), ok(String(e.data)));
            ws.onerror = () => ok('error');
            ws.onclose = () => ok('cerrado');
          }),
        u,
      );
    expect(await eco(`wss://${hostApp}/ws`)).toBe('hola');
    expect(await eco(`wss://${hostApi}/ws`)).toBe('hola');

    const sw = await pa.evaluate(() => navigator.serviceWorker.register('/sw.js').then(() => 'registrado', () => 'rechazado'));
    expect(sw).toBe('rechazado');
    await pa.close();
  }, 60_000);

  it('Salir cierra a una persona y no a otra', async () => {
    otra = await ctx2.newPage();
    await otra.goto(valeDe('beto', 'a', hostA));
    expect(await otra.locator('h1').textContent()).toBe('Inicio del panel');

    await pagina.goto(`https://${hostA}/`);
    await pagina.waitForSelector('text=Inicio del panel');
    const activasAntes = puerta.sesiones.activas();
    await pagina.click('a:has-text("Salir")');
    await pagina.waitForSelector('text=Saliste de');
    expect(await pagina.locator('h1').textContent()).toBe('Saliste de Panel Alfa.');
    const res = await pagina.reload();
    expect(res?.status()).toBe(401);
    // la puerta suelta su lado: la sesion de ana en A sale del frasco (el sistema real no se avisa; vence sola)
    expect(puerta.sesiones.activas()).toBe(activasAntes - 1);

    const sigue = await otra.reload();
    expect(sigue?.status()).toBe(200);
    expect(await otra.locator('h1').textContent()).toBe('Inicio del panel');
  }, 60_000);

  it('barrido final: ninguna fuga en respuestas, cabeceras, tramas ni cookies del navegador, y sin errores', async () => {
    await Promise.all(lecturas);
    expect(fallosDeLectura).toEqual([]);
    expect(descartadasAPropsito.length).toBeLessThanOrEqual(3); // a lo sumo el documento, el calce y algun recurso de /navega
    // valores reales de sesion de TODOS los sistemas, no triviales
    const reales = new Map<string, Set<string>>([['a', sesionesReales(panelA)], ['b', sesionesReales(panelB)], ['app', sesionesReales(app)]]);
    const todos: string[] = [];
    for (const [id, vals] of reales) {
      expect(vals.size, `sin sesion real vista de ${id}`).toBeGreaterThan(0);
      for (const v of vals) {
        expect(v.length, `valor de sesion corto en ${id}`).toBeGreaterThanOrEqual(16);
        todos.push(v);
      }
    }
    expect(reales.get('a')!.size).toBeGreaterThanOrEqual(2); // ana y beto

    // cabeceras de TODAS las respuestas y cuerpos de texto
    expect(respuestasVistas.length).toBeGreaterThan(40);
    expect(respuestasVistas.filter((r) => r.cuerpo !== null).length).toBeGreaterThan(20);
    expect(respuestasVistas.some((r) => /^set-cookie: /im.test(r.cabeceras))).toBe(true);
    for (const r of respuestasVistas) {
      expect(r.cabeceras, `Set-Cookie de sesion en ${r.url}`).not.toMatch(/^set-cookie: sesion=/im);
      for (const texto of [r.cabeceras, r.cuerpo ?? '']) {
        expect(texto, `la clave en ${r.url}`).not.toContain(CLAVE);
        for (const v of todos) expect(texto, `una sesion real en ${r.url}`).not.toContain(v);
      }
    }
    // tramas de WebSocket (el eco de «hola» al menos dos veces: host propio y hermano)
    expect(tramasWs.filter((t) => t === 'hola').length).toBeGreaterThanOrEqual(4);
    for (const t of tramasWs) {
      expect(t).not.toContain(CLAVE);
      for (const v of todos) expect(t).not.toContain(v);
    }
    // cookies del navegador (los dos contextos) y document.cookie de las paginas abiertas
    const visibles = [...(await ctx1.cookies()), ...(await ctx2.cookies())];
    expect(visibles.length).toBeGreaterThan(0);
    for (const c of visibles) {
      expect(todos, `cookie ${c.name} trae una sesion real`).not.toContain(c.value);
      for (const v of todos) expect(c.value).not.toContain(v);
    }
    for (const p of [pagina, otra!]) {
      const js = await p.evaluate(() => document.cookie);
      for (const v of todos) expect(js).not.toContain(v);
    }
    expect(erroresPagina).toEqual([]);
    expect(erroresCsp).toEqual([]);
    // el total, medido desde beforeAll, cabe en el limite
    expect(Date.now() - inicioMs).toBeLessThan(LIMITE_MS);
  });
});
