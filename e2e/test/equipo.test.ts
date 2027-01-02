// El equipo entra por la puerta, de punta a punta: agente real (local/src, con sus dos sockets), relevo real
// (relevo/src) que sirve la PWA construida, la puerta (puerta/src) con la autoridad del agente por su socket y un panel
// de mentira como sistema real. Un Chromium con tres contextos: el telefono del dueño y el de Ana (cada uno con su
// autenticador WebAuthn virtual) y una computadora sin autenticador. Ver LEEME.md.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as pedirHttps, type Server as ServidorHttps } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page, type Response } from 'playwright-core';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { codigoDeAlta } from '../../relevo/test/ayuda.js';
import { Agente, type Ejecutores } from '../../local/src/agente.js';
import { opcionesArgon, ranuras, type Entrada } from '../../local/src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../../local/src/protocolo.js';
import { principal, type Io } from '../../local/src/cli.js';
import { autoridadPorSocket } from '../../puerta/src/agente.js';
import { contieneClave } from '../../puerta/src/entrada/fuga.js';
import type { ResultadoEntrada } from '../../puerta/src/entrada/navegador.js';
import type { CookieExportada } from '../../puerta/src/frasco.js';
import { crearPuerta } from '../../puerta/src/servidor.js';
import type { Clave, Sistema } from '../../puerta/src/tipos.js';
import { asegurarCalce, CHROME, DIR_CALCE, DOMINIO } from '../../puerta/test/ayuda.js';
import { CLAVE, panelClasico, USUARIO, type SistemaDeMentira } from '../../puerta/test/fijos/sistemas.js';
import { cerrarServidor, certificadoDe, levantarTerminador, terminarConexion } from './comun.js';

const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const FRASE = 'frase de prueba larga';
const ESPERA = 30_000;
const LIMITE_MS = 180_000;
// el sistema real: un panel de mentira detras de un terminador TLS, con un nombre que no es una IP interna
const HOST_PANEL = 'panel.sistema.test';
const NOMBRE_SISTEMA = 'Panel de pruebas';
const ID_SISTEMA = 'panel-de-pruebas'; // lo arma la app a partir del nombre
const ALIAS_WEB = `web-${ID_SISTEMA}`;
const TEXTO_CORTADA = 'Tu acceso fue cortado. Habla con quien administra tu equipo.';

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Recolector extends Writable {
  partes: string[] = [];
  override _write(c: Buffer | string, _e: BufferEncoding, cb: () => void) {
    this.partes.push(c.toString());
    cb();
  }
  texto() {
    return this.partes.join('');
  }
}

/** Espera hasta que `f` de true. */
async function hasta(f: () => boolean | Promise<boolean>, ms = ESPERA): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return;
    await dormir(100);
  }
  throw new Error('no se cumplio a tiempo');
}

// ---------- estado compartido de la prueba ----------

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
type Puerta = Awaited<ReturnType<typeof crearPuerta>>;
let inicioMs = 0;
let tmp = '';
let r: Rutas;
let agente: Agente | undefined;
let cerrarRelevo: (() => Promise<void>) | undefined;
let puerta: Puerta | undefined;
let panel: SistemaDeMentira | undefined;
let puertoPanel = 0;
const terminadores: ServidorHttps[] = [];
let navegador: Browser | undefined;
let ctxDueno: BrowserContext;
let ctxAna: BrowserContext;
let ctxCompu: BrowserContext;
let dueno: Page;
let ana: Page;
let compu: Page;
let cdpDueno: CDPSession;
let cdpAna: CDPSession;
let autDueno = '';
let autAna = '';
let origenPanel = '';
let certPanel: Buffer;
const entornoPrevio: Record<string, string | undefined> = {};

// lo que la puerta recibio del agente para entrar, y los valores de sesion que el panel entrego
const clavesRecibidas: Clave[] = [];
const pruebasDeSalud: string[] = [];
const sesionesEmitidas = new Set<string>();

// errores por contexto: pageerror, consola y CSP
const errores: Record<'dueno' | 'ana' | 'compu', string[]> = { dueno: [], ana: [], compu: [] };
// "Failed to load resource" de la consola: lo anota el navegador ante una respuesta 4xx/5xx que la prueba provoca
const recursosFallidos: Record<'dueno' | 'ana' | 'compu', string[]> = { dueno: [], ana: [], compu: [] };
// lo que vio la computadora (para el barrido de fugas)
const lecturas: Array<Promise<void>> = [];
const respuestasCompu: Array<{ url: string; estado: number; cabeceras: string; cuerpo: string | null }> = [];
const fallosDeLectura: string[] = [];
const tramasWs: string[] = [];

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);

const io = (o: Partial<Io> = {}): Io & { salida: Recolector; error: Recolector } =>
  ({
    entrada: process.stdin,
    salida: new Recolector(),
    error: new Recolector(),
    leerOculto: async () => FRASE,
    preguntar: async () => '',
    ...o,
  }) as Io & { salida: Recolector; error: Recolector };

const ejecutor = async (_e: Entrada, _a: string[], f: { salida(b: Uint8Array): void }) => {
  f.salida(new TextEncoder().encode('hecho'));
  return 0;
};
const ejecutores: Ejecutores = { ssh: ejecutor, 'ssh-envoltura': ejecutor, mysql: ejecutor, mysqldump: ejecutor, http: ejecutor };

/** Relevo real en 127.0.0.1 con un puerto al azar; sirve la PWA construida y deja a la app hablar con la puerta. */
async function levantarRelevo(datos: string): Promise<number> {
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const x = crearRelevo({ datos, puerto, dirPwa: DIST, origenPuerta: `https://${DOMINIO}` });
    try {
      await x.escuchar();
      cerrarRelevo = x.cerrar;
      return puerto;
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
}

const puertoDe = (s: ServidorHttps): number => (s.address() as AddressInfo).port;

// ---------- la entrada al panel ----------

// La puerta entra al sistema con la clave que le da el agente. El Chromium de entrada de la puerta no puede llegar
// a panel.sistema.test (no tiene un mapeo de nombres ni la raiz de confianza de la prueba): esta entrada hace lo
// mismo que el formulario del panel (POST /login por https) y devuelve sus cookies, como la del panel B de puerta.test.ts.
function postPanel(ruta: string, cuerpo: string): Promise<{ estado: number; cookies: string[]; location: string }> {
  return new Promise((ok, mal) => {
    const req = pedirHttps(
      {
        host: '127.0.0.1', port: Number(new URL(origenPanel).port), servername: HOST_PANEL, ca: certPanel, method: 'POST', path: ruta,
        headers: { host: new URL(origenPanel).host, 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(cuerpo) },
      },
      (res) => {
        res.resume();
        ok({ estado: res.statusCode ?? 0, cookies: ([] as string[]).concat(res.headers['set-cookie'] ?? []), location: String(res.headers.location ?? '') });
      },
    );
    req.on('error', mal);
    req.end(cuerpo);
  });
}

function cookieDe(linea: string): CookieExportada | null {
  const [par, ...attrs] = linea.split(';');
  const i = par!.indexOf('=');
  const name = par!.slice(0, i).trim();
  const value = par!.slice(i + 1).trim();
  if (attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a))) return null;
  return { name, value, domain: HOST_PANEL, path: '/', expires: -1, httpOnly: attrs.some((a) => /^\s*httponly\s*$/i.test(a)), secure: true };
}

async function entrarAlPanel(s: Sistema, c: Clave, dePersona = true): Promise<ResultadoEntrada> {
  if (dePersona) clavesRecibidas.push({ ...c });
  const base = new URL(s.inicio).origin;
  const res = await postPanel('/login', new URLSearchParams({ usuario: c.usuario, clave: c.clave }).toString());
  if (res.estado !== 302 || !/^\/sess\d{10}\//.test(res.location)) return { ok: false, motivo: 'rechazada' };
  const cookies = res.cookies.map(cookieDe).filter((x): x is CookieExportada => x !== null);
  for (const k of cookies) if (k.name === 'sesion') sesionesEmitidas.add(k.value);
  return { ok: true, cookies, ua: 'UA-prueba', llegada: new URL(res.location, base).href, receta: null, entrada: `${base}/` };
}

// ---------- vigilancia de los contextos ----------

function vigilarErrores(ctx: BrowserContext, quien: keyof typeof errores): void {
  ctx.on('weberror', (e) => errores[quien].push(`pageerror: ${e.error().message}`));
  ctx.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/^Failed to load resource: the server responded with a status of \d{3}/.test(m.text())) {
      recursosFallidos[quien].push(`${m.text().match(/status of (\d{3})/)![1]} ${m.location().url}`);
    } else errores[quien].push(`console: ${m.text()}`);
  });
  void ctx.exposeFunction('__reportarCsp', (m: string) => errores[quien].push(`securitypolicyviolation: ${m}`));
  void ctx.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportarCsp(m: string): void }).__reportarCsp(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
}

// Todas las cabeceras y los cuerpos de texto de lo que recibe la computadora, y sus tramas de WebSocket.
function vigilarRespuestas(ctx: BrowserContext): void {
  ctx.on('response', (res: Response) => {
    lecturas.push(
      (async () => {
        const estado = res.status();
        try {
          const cabeceras = (await res.headersArray()).map((h) => `${h.name}: ${h.value}`).join('\n');
          const tipo = res.headers()['content-type'] ?? '';
          const sinCuerpo = estado === 204 || estado === 304 || (estado >= 300 && estado < 400) || res.request().method() === 'HEAD';
          const binario = /octet-stream|event-stream/i.test(tipo);
          const cuerpo = !sinCuerpo && !binario ? (await res.body()).toString('latin1') : null;
          respuestasCompu.push({ url: res.url(), estado, cabeceras, cuerpo });
        } catch (e) {
          fallosDeLectura.push(`${estado} ${res.url()}: ${String(e).slice(0, 120)}`);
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
}

async function autenticador(p: Page, prf: boolean): Promise<{ cdp: CDPSession; id: string }> {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const v = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: prf },
  });
  return { cdp, id: v.authenticatorId };
}

// ---------- el telefono del dueño ----------

/** Abre la tarjeta de la solicitud con ese titulo y devuelve cuando el detalle esta a la vista. */
async function abrirSolicitud(titulo: string): Promise<void> {
  const tarjeta = dueno.locator('div.espera', { hasText: titulo });
  await tarjeta.waitFor({ timeout: ESPERA });
  await tarjeta.getByRole('button', { name: 'Revisar y aprobar' }).click();
  await dueno.getByRole('heading', { name: titulo }).waitFor({ timeout: ESPERA });
}

/** Con el detalle a la vista: aprueba con la huella, y de la pantalla «Aprobado» vuelve al inicio con «Listo». */
async function confirmarConHuella(): Promise<void> {
  await dueno.getByRole('button', { name: 'Aprobar con mi huella' }).click();
  await dueno.getByRole('heading', { level: 1, name: 'Aprobado', exact: true }).waitFor({ timeout: ESPERA });
  await dueno.getByRole('button', { name: 'Listo', exact: true }).click();
  await enInicio();
}

/** Aprueba con la huella la solicitud con ese titulo; vuelve cuando la app regreso al inicio. */
async function aprobar(titulo: string): Promise<void> {
  await abrirSolicitud(titulo);
  await confirmarConHuella();
}

/** El h1 del inicio: «Inicio», o «Te esperan (n)» si queda algo por responder. */
async function enInicio(): Promise<void> {
  await dueno.getByRole('heading', { level: 1, name: /^(Inicio|Te esperan \(\d+\))$/ }).waitFor({ timeout: ESPERA });
}

const pestana = (nombre: RegExp) => dueno.locator('nav.barra').getByRole('button', { name: nombre });

async function aInicio(): Promise<void> {
  await pestana(/^Inicio/).click();
  await enInicio();
}

/** Al panel se llega por la pestana «Mi negocio»; la primera vez (aun sin pestana), por «Más». */
async function irAlPanel(boton: 'Equipo' | 'Sistemas', titulo: string): Promise<void> {
  await pestana(/^Más$/).waitFor({ timeout: ESPERA });
  if ((await pestana(/^Mi negocio$/).count()) > 0) await pestana(/^Mi negocio$/).click();
  else {
    await pestana(/^Más$/).click();
    await dueno.getByRole('main').getByRole('button', { name: 'Mi negocio', exact: true }).click();
  }
  await dueno.getByRole('heading', { name: 'Mi negocio', exact: true }).waitFor({ timeout: ESPERA });
  await dueno.getByRole('button', { name: boton, exact: true }).click();
  await dueno.getByRole('heading', { name: titulo, exact: true }).waitFor({ timeout: ESPERA });
}

async function volver(titulo: string): Promise<void> {
  await dueno.getByRole('button', { name: '‹ Volver' }).click();
  await dueno.getByRole('heading', { name: titulo, exact: true }).waitFor({ timeout: ESPERA });
}

/** El `idEntrada` del QR que la computadora tiene a la vista: el valor de su cookie de espera (la lee la prueba). */
async function entradaDeLaCompu(): Promise<string> {
  const c = (await ctxCompu.cookies(`https://${DOMINIO}/`)).find((x) => x.name === '__Host-sys-espera');
  expect(c?.value).toMatch(/^[A-Za-z0-9_-]{22}$/);
  return c!.value;
}

const h1 = async (p: Page): Promise<string> => ((await p.locator('h1').first().textContent()) ?? '').trim();

// ---------- arranque y limpieza ----------

beforeAll(async () => {
  inicioMs = Date.now();
  expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'app.js'))).toBe(true);
  expect(existsSync(CHROME)).toBe(true);
  // el certificado lo genera tls-global.ts antes de lanzar este proceso (es tambien su raiz de confianza)
  const llaveArch = process.env.SANTO_E2E_LLAVE;
  const certArch = process.env.SANTO_E2E_CERT;
  expect(llaveArch && certArch && process.env.NODE_EXTRA_CA_CERTS === certArch).toBeTruthy();
  const { llave, cert, huella } = certificadoDe(llaveArch!, certArch!);
  certPanel = cert;
  asegurarCalce();
  opcionesArgon.m = 1024;
  tmp = mkdtempSync(join(tmpdir(), 'santo-equipo-'));

  // relevo y app en https://app.santoysena.app
  const puertoRelevo = await levantarRelevo(join(tmp, 'buzones.json'));
  const tApp = await levantarTerminador(llave, cert, puertoRelevo);
  terminadores.push(tApp);

  // el sistema real: https://panel.sistema.test:<puerto>/ (el terminador conoce el puerto del panel despues)
  const tPanel = await levantarTerminador(llave, cert, () => puertoPanel);
  terminadores.push(tPanel);
  origenPanel = `https://${HOST_PANEL}:${puertoDe(tPanel)}`;
  panel = await panelClasico({ origenPublico: origenPanel });
  puertoPanel = Number(new URL(panel.url).port);

  // agente real con sus dos sockets, en un directorio temporal
  const estadoDir = join(tmp, 'estado');
  mkdirSync(estadoDir, { mode: 0o700 });
  // el relevo solo admite a un agente nuevo con un codigo de alta; en un servidor lo deja instalar.sh
  writeFileSync(join(estadoDir, 'alta.codigo'), codigoDeAlta(tmp), { mode: 0o600 });
  r = {
    estado: estadoDir,
    boveda: join(estadoDir, 'boveda.syb'),
    registro: join(estadoDir, 'registro.jsonl'),
    socket: join(estadoDir, 'agente.sock'),
    dispositivo: join(estadoDir, 'dispositivo.json'),
    telefonos: join(estadoDir, 'telefonos.json'),
    relevo: `http://127.0.0.1:${puertoRelevo}`,
    socketPuerta: join(estadoDir, 'puerta.sock'),
    firmaPuerta: join(estadoDir, 'firma-puerta.json'),
    cortadas: join(estadoDir, 'cortadas.json'),
  };
  for (const [k, v] of Object.entries({ SANTO_SOCKET: r.socket, SANTO_SOCKET_PUERTA: r.socketPuerta!, SANTO_ESTADO: estadoDir, SANTO_RELEVO: r.relevo })) {
    entornoPrevio[k] = process.env[k];
    process.env[k] = v;
  }
  agente = new Agente({ rutas: r, ejecutores });
  await agente.escuchar();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);

  // la puerta, con la autoridad del agente por su socket; el nombre del panel resuelve a 127.0.0.1
  puerta = await crearPuerta({
    dominio: DOMINIO,
    puerto: 0,
    secreto: randomBytes(32),
    autoridad: autoridadPorSocket(r.socketPuerta!),
    chromium: CHROME,
    dirCalce: DIR_CALCE,
    registro: join(tmp, 'registro-puerta.jsonl'),
    resolver: async (h) => (h === HOST_PANEL ? ['127.0.0.1'] : []),
    // la prueba diaria de salud que ordena el agente tambien entra: se anota aparte
    entradas: { entrar: entrarAlPanel, entrarDePrueba: (s, c) => (pruebasDeSalud.push(s.id), entrarAlPanel(s, c, false)), cerrar: async () => undefined },
    soloPruebas: { permitirInternos: true },
  });
  const tPuerta = await levantarTerminador(llave, cert, puerta.puerto);
  terminadores.push(tPuerta);

  navegador = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      `--host-resolver-rules=MAP app.santoysena.app 127.0.0.1:${puertoDe(tApp)},MAP ${DOMINIO} 127.0.0.1:${puertoDe(tPuerta)},MAP *.${DOMINIO} 127.0.0.1:${puertoDe(tPuerta)}`,
      `--ignore-certificate-errors-spki-list=${huella}`,
    ],
  });
  ctxDueno = await navegador.newContext();
  ctxAna = await navegador.newContext();
  ctxCompu = await navegador.newContext();
  vigilarErrores(ctxDueno, 'dueno');
  vigilarErrores(ctxAna, 'ana');
  vigilarErrores(ctxCompu, 'compu');
  vigilarRespuestas(ctxCompu);
  dueno = await ctxDueno.newPage();
  ana = await ctxAna.newPage();
  compu = await ctxCompu.newPage();
  ({ cdp: cdpDueno, id: autDueno } = await autenticador(dueno, true));
  // la passkey del miembro no usa PRF
  ({ cdp: cdpAna, id: autAna } = await autenticador(ana, false));
}, 90_000);

// cada limpieza en su propio try y con tope de tiempo: ninguna impide las demas ni el borrado del directorio
const limpiar = async (nombre: string, f: () => Promise<unknown> | unknown): Promise<void> => {
  try {
    await Promise.race([Promise.resolve().then(f), new Promise((_, mal) => setTimeout(() => mal(new Error(`${nombre}: tiempo agotado`)), 10_000).unref())]);
  } catch (e) {
    console.error(`limpieza fallida (${nombre}):`, String(e));
  }
};

afterAll(async () => {
  try {
    for (const [n, c] of [['dueno', ctxDueno], ['ana', ctxAna], ['compu', ctxCompu]] as const) await limpiar(n, () => c?.close());
    await limpiar('navegador', () => navegador?.close());
    for (const t of terminadores) await limpiar('terminador', () => cerrarServidor(t));
    await limpiar('puerta', () => puerta?.cerrar());
    await limpiar('panel', () => panel?.cerrar());
    await limpiar('relevo', () => cerrarRelevo?.());
    await limpiar('agente', () => agente?.cerrar());
  } finally {
    for (const [k, v] of Object.entries(entornoPrevio)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
});

// si un paso falla, lo que muestran las tres pantallas (para entender el fallo sin volver a correr)
afterEach(async (c) => {
  if (c.task.result?.state !== 'fail') return;
  for (const [n, p] of [['dueño', dueno], ['ana', ana], ['computadora', compu]] as const) {
    const t = await p?.locator('body').innerText({ timeout: 2000 }).catch(() => '(sin lectura)');
    console.error(`--- pantalla de ${n} (${p?.url()}):\n${String(t).slice(0, 1500)}`);
  }
});

// ---------- el recorrido (en orden: cada paso usa lo que dejo el anterior) ----------

describe('el equipo entra por la puerta de punta a punta', () => {
  let codigoAna = '';
  let hostSistema = '';
  let idCortada = '';

  it('1. el dueño empareja su teléfono y abre la bóveda con la huella', async () => {
    let alEnlace!: (e: string) => void;
    const enlaceP = new Promise<string>((ok) => (alEnlace = ok));
    let alCodigo!: (c: string) => void;
    const codigoP = new Promise<string>((ok) => (alCodigo = ok));
    const salida = new (class extends Recolector {
      override _write(c: Buffer | string, e: BufferEncoding, cb: () => void) {
        super._write(c, e, cb);
        const m = /https:\/\/app\.santoysena\.app\/app\/#p=\S+/.exec(this.texto());
        if (m) alEnlace(m[0]);
      }
    })();
    const x = io({ salida, preguntar: async () => codigoP });
    const corre = principal(['emparejar', 'Teléfono del dueño'], x);
    const enlace = await Promise.race([
      enlaceP,
      corre.then((c) => {
        throw new Error(`santo emparejar termino antes del enlace (${c}): ${x.error.texto()}`);
      }),
    ]);
    await dueno.goto(enlace);
    await dueno.getByRole('button', { name: 'Crear mi llave' }).click();
    const nodo = dueno.locator('p.codigo');
    await nodo.waitFor({ timeout: ESPERA });
    alCodigo(((await nodo.textContent()) ?? '').trim());
    expect(await corre).toBe(0);
    await terminarConexion(dueno, ESPERA);
    await enInicio();
    const tels = JSON.parse(readFileSync(r.telefonos, 'utf8')) as Array<{ id: string }>;
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: tels[0]!.id }]);

    // abrir la boveda: bloqueada, `santo desbloquear` sin frase y el telefono aprueba
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    await dueno.locator('span.est', { hasText: 'cerrada' }).waitFor({ timeout: ESPERA });
    const preguntas: string[] = [];
    const d = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    const abre = principal(['desbloquear'], d);
    await aprobar('Abrir la bóveda');
    expect(await abre).toBe(0);
    expect(preguntas).toEqual([]);
    expect(d.salida.texto()).toContain('Bóveda desbloqueada.');
    await dueno.locator('span.est', { hasText: 'abierta' }).waitFor({ timeout: ESPERA });
  });

  it('2. desde el panel agrega el sistema: la credencial web y el sistema, dos huellas', async () => {
    await irAlPanel('Sistemas', 'Sistemas');
    await dueno.getByRole('button', { name: 'Agregar un sistema' }).click();
    await dueno.getByRole('heading', { name: 'Agregar un sistema' }).waitFor({ timeout: ESPERA });
    await dueno.getByLabel('Nombre del sistema').fill(NOMBRE_SISTEMA);
    await dueno.getByLabel('Dirección de entrada (https://…)').fill(`${origenPanel}/`);
    await dueno.getByLabel('Usuario', { exact: true }).fill(USUARIO);
    await dueno.getByLabel('Clave', { exact: true }).fill(CLAVE);
    await dueno.getByRole('button', { name: 'Agregar el sistema' }).click();

    await aprobar(`Guardar «${ALIAS_WEB}»`);
    await aprobar(`Guardar el sistema «${NOMBRE_SISTEMA}»`);
    // el sistema llega a la puerta por su socket (evento config y sincronizacion)
    await hasta(() => puerta!.origenes.sistema(ID_SISTEMA) !== undefined);
    const s = puerta!.origenes.sistema(ID_SISTEMA)!;
    expect(s).toMatchObject({ nombre: NOMBRE_SISTEMA, inicio: `${origenPanel}/`, alias: ALIAS_WEB });
    hostSistema = puerta!.origenes.hostDe(ID_SISTEMA, origenPanel)!;
    expect(hostSistema).toMatch(new RegExp(`^p-[0-9a-f]{10}\\.${DOMINIO.replace('.', '\\.')}$`));
  });

  it('3. invita a «Ana»: su teléfono crea la llave y muestra el código; el dueño ve el mismo y aprueba', async () => {
    await irAlPanel('Equipo', 'Tu equipo');
    await dueno.getByLabel('Nombre de la persona').fill('Ana');
    await dueno.getByRole('button', { name: 'Invitar a alguien' }).click();
    const nodo = dueno.locator('p.enlace-invitacion');
    await nodo.waitFor({ timeout: ESPERA });
    const enlace = ((await nodo.textContent()) ?? '').trim();
    expect(enlace.startsWith(`${ORIGEN}/app/#m=`)).toBe(true);
    expect(enlace.endsWith(`.${DOMINIO}`)).toBe(true);
    await volver('Tu equipo');
    await volver('Mi negocio');
    await aInicio();

    await ana.goto(enlace);
    await ana.getByText(`Dominio de tu equipo: ${DOMINIO}`).waitFor({ timeout: ESPERA });
    await ana.getByRole('button', { name: 'Crear mi llave' }).click();
    const cod = ana.locator('p.codigo');
    await cod.waitFor({ timeout: ESPERA });
    codigoAna = ((await cod.textContent()) ?? '').trim();
    expect(codigoAna).toMatch(/^\d{6}$/);
    expect(ana.url()).toBe(`${ORIGEN}/app/`);
    const creds = (await cdpAna.send('WebAuthn.getCredentials', { authenticatorId: autAna })).credentials;
    expect(creds).toHaveLength(1);
    expect(creds[0]!.rpId).toBe('app.santoysena.app');

    await abrirSolicitud('Dar de alta a Ana');
    await dueno.locator('dd', { hasText: codigoAna }).waitFor({ timeout: ESPERA });
    await confirmarConHuella();
    // el telefono de Ana sondea su alta y queda como miembro
    await ana.getByRole('heading', { name: 'Mi trabajo' }).waitFor({ timeout: ESPERA });
    await ana.getByRole('heading', { name: 'Inicio', exact: true, level: 1 }).waitFor({ timeout: ESPERA });
    // la passkey del dueño y la de Ana son distintas, cada una en su telefono
    const delDueno = (await cdpDueno.send('WebAuthn.getCredentials', { authenticatorId: autDueno })).credentials;
    expect(delDueno.map((c) => c.credentialId)).not.toContain(creds[0]!.credentialId);
  });

  it('4. el dueño le da el sistema a Ana y lo aprueba', async () => {
    await irAlPanel('Equipo', 'Tu equipo');
    const fila = dueno.locator('li.fila-persona', { hasText: 'Ana' });
    await fila.locator('p.s', { hasText: 'Sin sistemas' }).waitFor({ timeout: ESPERA });
    await fila.locator('button.tarjeta').click();
    await dueno.getByRole('heading', { name: 'Ana', exact: true }).waitFor({ timeout: ESPERA });
    await dueno.getByLabel(NOMBRE_SISTEMA).check();
    await dueno.getByRole('button', { name: 'Guardar los cambios' }).click();
    await aprobar('Cambiar el acceso de Ana');
    await irAlPanel('Equipo', 'Tu equipo');
    await dueno.locator('li.fila-persona', { hasText: 'Ana' }).locator('p.s', { hasText: '1 sistema' }).waitFor({ timeout: ESPERA });
    await volver('Mi negocio');
    await aInicio();
  });

  it('5. la computadora abre el portal, Ana escanea y toca el número, el dueño da el permiso de hoy: la computadora entra', async () => {
    await compu.goto(`https://${DOMINIO}/`);
    expect(await h1(compu)).toBe('Entrar con Santo y Seña');
    expect(await compu.locator('div.qr svg').count()).toBe(1);
    const id = await entradaDeLaCompu();

    // Ana "escanea": su telefono abre el enlace del QR
    await ana.goto(`${ORIGEN}/app/#e=${id}`);
    await ana.getByRole('heading', { name: 'Entrar a tus sistemas' }).waitFor({ timeout: ESPERA });
    const opciones = await ana.locator('button.numero-opcion').allTextContents();
    expect(opciones).toHaveLength(3);
    // la computadora (que se recarga sola cada 2 s) muestra el numero
    const numero = compu.locator('p.numero');
    await numero.waitFor({ timeout: ESPERA });
    const n = ((await numero.textContent()) ?? '').trim();
    expect(opciones).toContain(n);
    await ana.getByRole('button', { name: n, exact: true }).click();
    await ana.getByText('Listo. Vuelve a la computadora.').waitFor({ timeout: ESPERA });

    // la computadora canjea el vale del portal y ve sus sistemas
    await compu.getByRole('heading', { name: 'Tus sistemas' }).waitFor({ timeout: ESPERA });
    await compu.getByRole('link', { name: NOMBRE_SISTEMA }).click();
    // la primera entrada del dia: falta el permiso de hoy y llega la solicitud al dueño
    await compu.getByRole('heading', { name: `Falta el permiso de hoy para ${NOMBRE_SISTEMA}`, exact: false }).waitFor({ timeout: ESPERA });
    expect(new URL(compu.url()).host).toBe(hostSistema);
    expect(clavesRecibidas).toEqual([]);
    await abrirSolicitud('Abrir por hoy tu negocio');
    await dueno.locator('dd', { hasText: ID_SISTEMA }).waitFor({ timeout: ESPERA });
    await confirmarConHuella();

    await hasta(async () => {
      await compu.reload();
      return (await h1(compu)) === 'Inicio del panel';
    });
    expect(new URL(compu.url()).host).toBe(hostSistema);
    expect(new URL(compu.url()).pathname).toMatch(/^\/sess\d{10}\/inicio$/);
    // la puerta entro con la clave que el dueño guardo, sacada de la boveda por el socket de la puerta
    expect(clavesRecibidas.length).toBeGreaterThanOrEqual(1);
    expect(clavesRecibidas.at(-1)).toEqual({ usuario: USUARIO, clave: CLAVE });
    // el panel vio la sesion real por la puerta, sin que la computadora la tenga
    expect(panel!.vistos.some((v) => /(^|;\s*)sesion=/.test(String(v.cabeceras.cookie ?? '')))).toBe(true);
  });

  it('6. barrido de fugas: la computadora no vio la clave ni la cookie de sesión real', async () => {
    await barrido();
  });

  it('7. cambiar la clave desde la computadora da la página de la puerta y no llega al sistema', async () => {
    const antes = panel!.vistos.length;
    const res = compu.waitForResponse((x) => x.url() === `https://${hostSistema}/cambiar-clave` && x.request().method() === 'POST');
    void compu
      .evaluate(() => {
        const f = document.createElement('form');
        f.method = 'post';
        f.action = '/cambiar-clave';
        const i = document.createElement('input');
        i.name = 'clave_nueva';
        i.value = 'otra-clave-nueva-2026';
        f.append(i);
        document.body.append(f);
        f.submit();
      })
      .catch(() => undefined);
    expect((await res).status()).toBe(403);
    await compu.waitForLoadState('load');
    expect(await h1(compu)).toBe(`${NOMBRE_SISTEMA}: cambiar la clave o el correo no se puede desde la puerta.`);
    expect(panel!.vistos.slice(antes).some((v) => v.ruta.includes('cambiar-clave'))).toBe(false);
  });

  it('8. el dueño toca «Cortar ahora»: la siguiente petición de la computadora vuelve al portal', async () => {
    await irAlPanel('Equipo', 'Tu equipo');
    const fila = dueno.locator('li.fila-persona', { hasText: 'Ana' });
    await fila.getByRole('button', { name: 'Cortar ahora' }).click();
    await dueno.getByRole('alertdialog', { name: '¿Cortar a Ana ahora?' }).waitFor({ timeout: ESPERA });
    await dueno.getByRole('button', { name: 'Sí, cortar' }).click();
    await dueno.getByText('Corté el acceso de Ana.').waitFor({ timeout: ESPERA });

    const antes = panel!.vistos.length;
    await compu.goto(`https://${hostSistema}/`);
    expect(new URL(compu.url()).host).toBe(DOMINIO);
    expect(await h1(compu)).toBe('Entrar con Santo y Seña');
    // nada de la computadora llego al panel despues del corte
    expect(panel!.vistos.length).toBe(antes);
    await dueno.locator('li.fila-persona', { hasText: 'Ana' }).locator('p.s', { hasText: 'Acceso cortado' }).waitFor({ timeout: ESPERA });
    await volver('Mi negocio');
    await aInicio();
  });

  it('9. Ana intenta entrar otra vez: su teléfono dice que el acceso fue cortado', async () => {
    idCortada = await entradaDeLaCompu();
    await ana.goto(`${ORIGEN}/app/#e=${idCortada}`);
    await ana.getByText(TEXTO_CORTADA).waitFor({ timeout: ESPERA });
    expect(await ana.locator('button.numero-opcion').count()).toBe(0);
    // la computadora no entra: sigue en el portal
    await compu.reload();
    expect(new URL(compu.url()).host).toBe(DOMINIO);
    expect(await h1(compu)).not.toBe('Tus sistemas');
  });

  it('10. sin errores de consola ni de CSP en los tres contextos', async () => {
    await barrido();
    expect(errores).toEqual({ dueno: [], ana: [], compu: [] });
    // los 4xx/5xx que el navegador anota en la consola: solo los que la prueba provoca a proposito
    const api = `https://${DOMINIO}/__puerta/api/entrada/`;
    expect(recursosFallidos.dueno).toEqual([]);
    expect(recursosFallidos.ana).toEqual([`403 ${api}${idCortada}/abrir`]);
    // el «Falta el permiso de hoy» (503), el cambio de clave (403) y el favicon que Chromium pide solo y el panel no tiene
    const esperados = new Set([`503 https://${hostSistema}/`, `403 https://${hostSistema}/cambiar-clave`, `404 https://${hostSistema}/favicon.ico`]);
    expect(recursosFallidos.compu.filter((x) => !esperados.has(x))).toEqual([]);
    expect(recursosFallidos.compu).toContain(`403 https://${hostSistema}/cambiar-clave`);
    // la prueba diaria de salud que ordena el agente corrio con la misma entrada y no cuenta como de Ana
    expect(pruebasDeSalud.every((id) => id === ID_SISTEMA)).toBe(true);
    expect(Date.now() - inicioMs).toBeLessThan(LIMITE_MS);
  });
});

// El barrido de la entrega 1 sobre lo que vio la computadora: la clave (con las formas de puerta/src/entrada/fuga.ts)
// y los valores de la cookie de sesion real, en todas las cabeceras y cuerpos de texto, en las tramas de WebSocket,
// en las cookies del contexto y en document.cookie.
async function barrido(): Promise<void> {
  await Promise.all(lecturas);
  expect(fallosDeLectura).toEqual([]);
  const reales = new Set(sesionesEmitidas);
  for (const v of panel!.vistos) for (const m of String(v.cabeceras.cookie ?? '').matchAll(/(?:^|;\s*)sesion=([^;]+)/g)) reales.add(m[1]!);
  expect(reales.size).toBeGreaterThan(0);
  for (const v of reales) expect(v.length).toBeGreaterThanOrEqual(16);
  const clave: Clave = { usuario: USUARIO, clave: CLAVE };
  expect(respuestasCompu.length).toBeGreaterThan(5);
  expect(respuestasCompu.some((x) => x.cuerpo?.includes('Inicio del panel'))).toBe(true);
  for (const x of respuestasCompu) {
    expect(x.cabeceras, `Set-Cookie de sesion en ${x.url}`).not.toMatch(/^set-cookie: sesion=/im);
    for (const t of [x.cabeceras, x.cuerpo ?? '']) {
      expect(contieneClave(t, clave), `la clave en ${x.url}`).toBe(false);
      for (const v of reales) expect(t, `una sesion real en ${x.url}`).not.toContain(v);
    }
  }
  for (const t of tramasWs) {
    expect(contieneClave(t, clave)).toBe(false);
    for (const v of reales) expect(t).not.toContain(v);
  }
  const visibles = await ctxCompu.cookies();
  expect(visibles.length).toBeGreaterThan(0);
  for (const c of visibles) {
    expect(c.name).not.toBe('sesion');
    expect(contieneClave(c.value, clave)).toBe(false);
    for (const v of reales) expect(c.value).not.toContain(v);
  }
  const js = await compu.evaluate(() => document.cookie);
  expect(contieneClave(js, clave)).toBe(false);
  for (const v of reales) expect(js).not.toContain(v);
}
