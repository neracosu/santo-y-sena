// Telefono simulado de punta a punta: agente real (local/src), relevo real (relevo/src) que sirve la PWA
// construida (pwa/dist) y un Chromium sin ventana con un autenticador WebAuthn virtual (CDP) que hace de
// telefono en el origen https://app.santoysena.app. Ver LEEME.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createPublicKey, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as pedirHttp } from 'node:http';
import { createServer as crearHttps, type Server as ServidorHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core';
// el cliente MCP sale del mismo paquete que usa el servidor MCP del agente
import { Client } from '../../local/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../local/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { codigoDeAlta } from '../../relevo/test/ayuda.js';
import { Agente, ESPERANDO_TELEFONO, type Ejecutores } from '../../local/src/agente.js';
import { ENTRE_ALIAS_MS, PAUSA_MS } from '../../local/src/aprobaciones.js';
import { VIGENCIA_LOCAL_MS } from '../../nucleo/src/constantes.js';
import { opcionesArgon, ranuras, type Entrada } from '../../local/src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../../local/src/protocolo.js';
import { leerRegistro } from '../../local/src/registro.js';
import { crearServidorMcp } from '../../local/src/mcp.js';
import { principal, type Io } from '../../local/src/cli.js';
import { terminarConexion } from './comun.js';

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const FRASE = 'frase de prueba larga';
const ESPERA = 30_000;
// la IP con que el proxy presenta al telefono ante el relevo (TEST-NET-1, RFC 5737)
const IP_TELEFONO = '192.0.2.7';

const utf8 = (s: string) => new TextEncoder().encode(s);
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const http = (alias: string): Entrada => ({
  alias,
  tipo: 'http',
  secreto: `secreto-${alias}-inventado-999`,
  plantilla: { base: `https://${alias}.ejemplo.test/v1`, auth: { forma: 'bearer' } },
});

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
    await dormir(50);
  }
  throw new Error('no se cumplio a tiempo');
}

// ---------- estado compartido de la prueba ----------

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
let tmp = '';
let r: Rutas;
let agente: Agente | undefined;
let cerrarRelevo: (() => Promise<void>) | undefined;
let proxy: ServidorHttps | undefined;
let navegador: Browser | undefined;
let pagina: Page;
let cdp: CDPSession;
let idAutenticador = '';
let mcp: Client | undefined;
const usos: Array<{ alias: string; args: string[] }> = [];
// el reloj del agente se adelanta para no esperar los 20 s de la antifatiga entre pedidos del mismo alias
let desfase = 0;
const saltarAntifatiga = () => {
  desfase += ENTRE_ALIAS_MS + 1000;
};
const erroresPagina: string[] = [];
const entornoPrevio: Record<string, string | undefined> = {};

const ejecutor = async (e: Entrada, args: string[], f: { salida(b: Uint8Array): void }) => {
  usos.push({ alias: e.alias, args });
  f.salida(utf8(`hecho-${e.alias}`));
  return 0;
};
const ejecutores: Ejecutores = { ssh: ejecutor, 'ssh-envoltura': ejecutor, mysql: ejecutor, mysqldump: ejecutor, http: ejecutor };

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);
type Estado = { desbloqueada: boolean; permisos: Array<{ alias: string; vence: string | null }>; telefonos: number };
const estado = async () => ((await op({ op: 'estado' })) as { datos: Estado }).datos;
const registro = () => leerRegistro(r.registro, 100_000);

const io = (o: Partial<Io> = {}): Io & { salida: Recolector; error: Recolector } =>
  ({
    entrada: process.stdin,
    salida: new Recolector(),
    error: new Recolector(),
    leerOculto: async () => FRASE,
    preguntar: async () => '',
    ...o,
  }) as Io & { salida: Recolector; error: Recolector };

/** Relevo real en 127.0.0.1 con un puerto al azar; sirve la PWA construida. */
async function levantarRelevo(datos: string): Promise<number> {
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const x = crearRelevo({ datos, puerto, dirPwa: DIST });
    try {
      await x.escuchar();
      cerrarRelevo = x.cerrar;
      return puerto;
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
}

/** Proxy https minimo (certificado propio de app.santoysena.app) hacia el relevo http. */
async function levantarProxy(llave: Buffer, cert: Buffer, puertoRelevo: number): Promise<number> {
  proxy = crearHttps({ key: llave, cert }, (req, res) => {
    // como Apache: el telefono llega al relevo con su propia IP (una de documentacion), no con la del agente
    const headers = { ...req.headers, 'x-forwarded-for': IP_TELEFONO };
    const p = pedirHttp(
      { host: '127.0.0.1', port: puertoRelevo, method: req.method, path: req.url, headers },
      (rr) => {
        res.writeHead(rr.statusCode ?? 502, rr.headers);
        rr.pipe(res);
      },
    );
    p.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    // si el navegador corta el sondeo largo, se corta tambien hacia el relevo
    res.on('close', () => p.destroy());
    req.pipe(p);
  });
  await new Promise<void>((ok, mal) => {
    proxy!.once('error', mal);
    proxy!.listen(0, '127.0.0.1', () => ok());
  });
  return (proxy!.address() as { port: number }).port;
}

/** Credenciales del autenticador virtual (lo que guardo el "telefono"). */
async function credencialesVirtuales() {
  return (await cdp.send('WebAuthn.getCredentials', { authenticatorId: idAutenticador })).credentials;
}

const NADA_ESPERA = 'No hay nada esperando. Cuando alguien pida algo, te avisamos aquí.';

/** Abre la tarjeta de la solicitud con ese titulo y devuelve cuando el detalle esta a la vista. */
async function abrirSolicitud(titulo: string) {
  const tarjeta = pagina.locator('div.espera', { hasText: titulo });
  await tarjeta.waitFor({ timeout: ESPERA });
  await tarjeta.getByRole('button', { name: 'Revisar y aprobar' }).click();
  await pagina.getByRole('heading', { name: titulo }).waitFor({ timeout: ESPERA });
}

/** Las filas (etiqueta -> valor) de la solicitud abierta, las de arriba y las de «Detalle», como las muestra la pagina. */
async function filasDetalle(): Promise<Record<string, string>> {
  return pagina
    .locator('section dl.filas > div')
    .evaluateAll((divs) => Object.fromEntries(divs.map((d) => [d.querySelector('dt')?.textContent ?? '', d.querySelector('dd')?.textContent ?? ''])));
}

const h1 = (nombre: string | RegExp) => pagina.getByRole('heading', { name: nombre, exact: true, level: 1 });
const enInicio = () => h1(/^(Inicio|Te esperan \(\d+\))$/).waitFor({ timeout: ESPERA });

/** Con el detalle a la vista, aprueba con la huella y vuelve cuando la pantalla de resultado esta a la vista. */
async function tocarAprobar(): Promise<void> {
  await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).click();
  await h1('Aprobado').waitFor({ timeout: ESPERA });
}

/** Con el detalle a la vista, dice que no y vuelve cuando la pantalla de resultado esta a la vista. */
async function tocarNoFuiYo(): Promise<void> {
  await pagina.getByRole('button', { name: 'No fui yo', exact: true }).click();
  await h1('No se aprobó nada').waitFor({ timeout: ESPERA });
}

/** «Listo» en la pantalla de resultado: lleva al inicio. */
async function listo(): Promise<void> {
  await pagina.getByRole('button', { name: 'Listo', exact: true }).click();
  await enInicio();
}

const aprobar = async (): Promise<void> => (await tocarAprobar(), await listo());
const rechazar = async (): Promise<void> => (await tocarNoFuiYo(), await listo());

/** Un autenticador virtual con PRF para esa pagina. */
async function autenticador(p: Page): Promise<{ cdp: CDPSession; id: string }> {
  const c = await p.context().newCDPSession(p);
  await c.send('WebAuthn.enable', { enableUI: false });
  const v = await c.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
    },
  });
  return { cdp: c, id: v.authenticatorId };
}

function vigilar(p: Page): void {
  p.on('pageerror', (e) => erroresPagina.push(`pageerror: ${e.message}`));
  p.on('console', (m) => {
    if (m.type() === 'error') erroresPagina.push(`console: ${m.text()}`);
  });
}

/** Corre `santo emparejar` y devuelve el enlace que imprime; `preguntar` contesta el codigo. */
async function correrEmparejar(nombre: string, preguntar: (p: string) => Promise<string>) {
  let alEnlace!: (e: string) => void;
  const enlaceP = new Promise<string>((ok) => (alEnlace = ok));
  const salida = new (class extends Recolector {
    override _write(c: Buffer | string, e: BufferEncoding, cb: () => void) {
      super._write(c, e, cb);
      const m = /https:\/\/app\.santoysena\.app\/app\/#p=\S+/.exec(this.texto());
      if (m) alEnlace(m[0]);
    }
  })();
  const x = io({ salida, preguntar });
  const corre = principal(['emparejar', nombre], x);
  const enlace = await Promise.race([
    enlaceP,
    corre.then((c) => {
      throw new Error(`santo emparejar termino antes del enlace (${c}): ${x.error.texto()}`);
    }),
  ]);
  return { enlace, corre, x };
}

type ResultadoMcp = { content: { text: string }[]; isError?: boolean };
/** La IA usa una credencial http por MCP. */
const usarMcp = (alias: string, ruta: string) =>
  mcp!.callTool({ name: 'http', arguments: { alias, metodo: 'GET', ruta } }) as Promise<ResultadoMcp>;

/** La politica de un alias segun `lista` (boveda abierta); null si no tiene. */
async function politicaDe(alias: string): Promise<unknown> {
  const l = (await op({ op: 'lista' })) as { ok: boolean; datos: Array<{ alias: string; politica: unknown }> };
  expect(l.ok).toBe(true);
  return l.datos.find((f) => f.alias === alias)?.politica ?? null;
}

// ---------- arranque y limpieza ----------

beforeAll(async () => {
  expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'app.js'))).toBe(true);
  expect(existsSync(CHROMIUM)).toBe(true);
  opcionesArgon.m = 1024;
  tmp = mkdtempSync(join(tmpdir(), 'santo-e2e-'));

  // certificado de un dia para app.santoysena.app; Chromium confia en esa llave publica por su huella
  const llaveArch = join(tmp, 'llave.pem');
  const certArch = join(tmp, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=app.santoysena.app',
      '-addext', 'subjectAltName=DNS:app.santoysena.app', '-days', '1', '-keyout', llaveArch, '-out', certArch,
    ],
    { stdio: 'ignore' },
  );
  const cert = readFileSync(certArch);
  const spki = createPublicKey(cert).export({ type: 'spki', format: 'der' });
  const huella = createHash('sha256').update(spki).digest('base64');

  const puertoRelevo = await levantarRelevo(join(tmp, 'buzones.json'));
  const puertoHttps = await levantarProxy(readFileSync(llaveArch), cert, puertoRelevo);

  // agente real en un directorio temporal; habla con el relevo por http directo
  const estadoDir = join(tmp, 'estado');
  r = {
    estado: estadoDir,
    boveda: join(estadoDir, 'boveda.syb'),
    registro: join(estadoDir, 'registro.jsonl'),
    socket: join(estadoDir, 'agente.sock'),
    dispositivo: join(estadoDir, 'dispositivo.json'),
    telefonos: join(estadoDir, 'telefonos.json'),
    relevo: `http://127.0.0.1:${puertoRelevo}`,
  };
  mkdirSync(estadoDir, { mode: 0o700 });
  // el relevo solo admite a un agente nuevo con un codigo de alta; en un servidor lo deja instalar.sh
  writeFileSync(join(estadoDir, 'alta.codigo'), codigoDeAlta(tmp), { mode: 0o600 });
  for (const [k, v] of Object.entries({ SANTO_SOCKET: r.socket, SANTO_ESTADO: estadoDir, SANTO_RELEVO: r.relevo })) {
    entornoPrevio[k] = process.env[k];
    process.env[k] = v;
  }
  agente = new Agente({ rutas: r, ejecutores, reloj: () => Date.now() + desfase });
  await agente.escuchar();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  for (const e of [http('api'), http('web')]) expect((await op({ op: 'agregar', frase: FRASE, entrada: e })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);

  // cliente MCP contra el servidor MCP del agente (lo que usaria la IA)
  const [a, b] = InMemoryTransport.createLinkedPair();
  await crearServidorMcp(r.socket).connect(a);
  mcp = new Client({ name: 'e2e', version: '1.0.0' });
  await mcp.connect(b);

  navegador = await chromium.launch({
    executablePath: CHROMIUM,
    headless: true,
    args: [
      `--host-resolver-rules=MAP app.santoysena.app 127.0.0.1:${puertoHttps}`,
      `--ignore-certificate-errors-spki-list=${huella}`,
    ],
  });
  pagina = await navegador.newPage();
  vigilar(pagina);
  ({ cdp, id: idAutenticador } = await autenticador(pagina));
});

afterAll(async () => {
  await mcp?.close().catch(() => undefined);
  await navegador?.close().catch(() => undefined);
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise<void>((ok) => proxy!.close(() => ok()));
  }
  await cerrarRelevo?.().catch(() => undefined);
  await agente?.cerrar().catch(() => undefined);
  for (const [k, v] of Object.entries(entornoPrevio)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// ---------- el recorrido (en orden: cada paso usa lo que dejo el anterior) ----------

describe('telefono en Chromium con autenticador virtual', () => {
  let idTel = '';

  it('emparejar: el codigo de la pagina se escribe en santo emparejar', async () => {
    let alCodigo!: (c: string) => void;
    const codigoP = new Promise<string>((ok) => (alCodigo = ok));
    const preguntas: string[] = [];
    const { enlace, corre, x } = await correrEmparejar('Teléfono de prueba', async (p) => (preguntas.push(p), codigoP));

    await pagina.goto(enlace);
    await pagina.getByText('Paso 1 de 4', { exact: true }).waitFor({ timeout: ESPERA });
    await pagina.getByRole('button', { name: 'Crear mi llave' }).click();
    const nodo = pagina.locator('p.codigo');
    await nodo.waitFor({ timeout: ESPERA });
    await pagina.getByText('Paso 2 de 4', { exact: true }).waitFor({ timeout: ESPERA });
    // el secreto del enlace ya no esta en la barra
    expect(pagina.url()).toBe(`${ORIGEN}/app/`);
    const codigo = ((await nodo.textContent()) ?? '').trim();
    expect(codigo).toMatch(/^\d{6}$/);
    alCodigo(codigo);

    expect(await corre).toBe(0);
    expect(preguntas).toEqual(['Escribe el código de 6 dígitos que ves en el teléfono: ']);
    expect(x.salida.texto()).toContain('Teléfono emparejado: «Teléfono de prueba»');
    expect(x.error.texto()).toBe('');

    // la K_tel llega por el buzon y la PWA la guarda con el PRF de la creacion
    await terminarConexion(pagina, ESPERA);
    await h1('Inicio').waitFor({ timeout: ESPERA });

    const tels = JSON.parse(readFileSync(r.telefonos, 'utf8')) as Array<{ id: string; credId: string; nombre: string }>;
    expect(tels).toHaveLength(1);
    idTel = tels[0]!.id;
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: idTel }]);
    // la passkey que guardo el agente es la del autenticador virtual, residente y del rp app.santoysena.app
    const creds = await credencialesVirtuales();
    expect(creds).toHaveLength(1);
    expect(creds[0]!.rpId).toBe('app.santoysena.app');
    expect(creds[0]!.isResidentCredential).toBe(true);
    expect(Buffer.from(creds[0]!.credentialId, 'base64').toString('base64url')).toBe(tels[0]!.credId);
  });

  it('atras: de «Más» vuelve a Inicio, y despues de recargar no saca de la app ni la deja en blanco', async () => {
    const inicio = pagina.getByRole('heading', { name: 'Inicio', exact: true, level: 1 });
    const mas = pagina.getByRole('heading', { name: 'Más', exact: true, level: 1 });
    const pestanaMas = pagina.getByRole('navigation', { name: 'Secciones' }).getByRole('button', { name: 'Más' });
    // sin lo que hubiera antes de la app en la pestana: desde su primera entrada atras no tiene adonde ir
    await cdp.send('Page.resetNavigationHistory');

    await pestanaMas.click();
    await mas.waitFor({ timeout: ESPERA });
    await pagina.goBack();
    await inicio.waitFor({ timeout: ESPERA });
    expect(pagina.url()).toBe(`${ORIGEN}/app/`);

    await pestanaMas.click();
    await mas.waitFor({ timeout: ESPERA });
    await pagina.reload();
    await inicio.waitFor({ timeout: ESPERA });
    // la app rebobina hasta su primera entrada: no queda ningun atras muerto
    await hasta(() => pagina.evaluate(() => (history.state as { n?: number } | null)?.n === 0));
    await pagina.goBack();
    expect(pagina.url()).toBe(`${ORIGEN}/app/`);
    await inicio.waitFor({ timeout: ESPERA });
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('vencida: la solicitud solo ofrece «Quitar de la lista» y, quitada, no vuelve', async () => {
    const antes = desfase;
    // nace con el reloj del agente atrasado: al telefono le quedan unos segundos de vigencia
    desfase = antes - (VIGENCIA_LOCAL_MS - 15_000);
    let llamada: Promise<ResultadoMcp>;
    try {
      llamada = usarMcp('web', '/v1/v');
      await abrirSolicitud('Usar «web» (http · https://web.ejemplo.test/v1)');
      await pagina
        .getByText('Esta solicitud venció. Si todavía hace falta, hay que pedirla otra vez.', { exact: true })
        .waitFor({ timeout: ESPERA });
      expect(await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).count()).toBe(0);
      expect(await pagina.getByRole('button', { name: 'No fui yo' }).count()).toBe(0);
    } finally {
      desfase = antes;
    }
    // con su reloj otra vez en hora, el agente tambien la da por vencida y el uso no corre
    expect((await llamada).isError).toBe(true);
    expect(usos).toEqual([]);

    await pagina.getByRole('button', { name: 'Quitar de la lista' }).click();
    await h1('Inicio').waitFor({ timeout: ESPERA });
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
    expect(await pagina.locator('div.espera').count()).toBe(0);
    // tampoco reaparece al recargar
    await pagina.reload();
    await h1('Inicio').waitFor({ timeout: ESPERA });
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
    expect(await pagina.locator('div.espera').count()).toBe(0);
  });

  it('desbloquear: santo desbloquear sin frase, aprobado con la huella', async () => {
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    // la pantalla muestra la boveda bloqueada en cuanto llega el estado
    await pagina.locator('span.est', { hasText: 'cerrada' }).waitFor({ timeout: ESPERA });

    const preguntas: string[] = [];
    const x = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    const corre = principal(['desbloquear'], x);
    await abrirSolicitud('Abrir la bóveda');
    await aprobar();

    expect(await corre).toBe(0);
    expect(preguntas).toEqual([]);
    expect(x.error.texto()).toContain(ESPERANDO_TELEFONO);
    expect(x.salida.texto()).toContain('Bóveda desbloqueada.');
    expect((await estado()).desbloqueada).toBe(true);
    expect(registro().filter((f) => f.resultado === 'aprobada')).toMatchObject([{ uso: 'desbloquear', destino: `tel:${idTel}`, origen: 'cli' }]);
    await pagina.locator('span.est', { hasText: 'abierta' }).waitFor({ timeout: ESPERA });
  });

  it('permiso: la IA usa «api» por MCP y el telefono lo aprueba', async () => {
    const llamada = mcp!.callTool({ name: 'http', arguments: { alias: 'api', metodo: 'GET', ruta: '/v1/x' } }) as Promise<{
      content: { text: string }[];
      isError?: boolean;
    }>;
    await abrirSolicitud('Usar «api» (http · https://api.ejemplo.test/v1)');
    await pagina.getByText('Dice ser la IA (', { exact: false }).waitFor({ timeout: ESPERA });
    await pagina.getByText('Esto lo dice quien pide: el teléfono no puede comprobarlo.').waitFor({ timeout: ESPERA });
    // mientras la solicitud esta abierta, nada corrio
    expect(usos).toEqual([]);
    await aprobar();

    const res = await llamada;
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain('hecho-api');
    expect(usos).toEqual([{ alias: 'api', args: ['GET', '/v1/x'] }]);
    expect((await estado()).permisos.map((p) => p.alias)).toEqual(['api']);
    expect(registro().filter((f) => f.resultado === 'aprobada').at(-1)).toMatchObject({ alias: 'api', uso: 'permiso', origen: 'mcp' });
    // la pantalla de inicio muestra el permiso vigente
    await pagina.locator('div.permiso', { hasText: 'api' }).waitFor({ timeout: ESPERA });
  });

  it('rechazo: la IA usa «web» y el telefono lo rechaza sin huella', async () => {
    const firmasAntes = (await credencialesVirtuales())[0]!.signCount;
    const llamada = mcp!.callTool({ name: 'http', arguments: { alias: 'web', metodo: 'GET', ruta: '/v1/y' } }) as Promise<{
      content: { text: string }[];
      isError?: boolean;
    }>;
    await abrirSolicitud('Usar «web» (http · https://web.ejemplo.test/v1)');
    await tocarNoFuiYo();
    await pagina.getByText('Si no sabes quién lo pidió, cierra la bóveda y revisa tu servidor.', { exact: true }).waitFor({ timeout: ESPERA });
    await listo();

    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Rechazaste el uso de «web» en el teléfono.');
    expect(usos.map((u) => u.alias)).toEqual(['api']);
    expect(registro().filter((f) => f.resultado === 'rechazada')).toMatchObject([{ alias: 'web', uso: 'permiso', origen: 'mcp' }]);
    // rechazar no usa la passkey
    expect((await credencialesVirtuales())[0]!.signCount).toBe(firmasAntes);
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('revocar desde el telefono quita el permiso de «api»', async () => {
    await pagina.locator('div.permiso', { hasText: 'api' }).getByRole('button', { name: 'Quitar' }).click();
    await pagina.getByRole('button', { name: 'Sí, quitar' }).click();
    await hasta(async () => (await estado()).permisos.length === 0);
    expect(registro().filter((f) => f.uso === 'revocar' && f.resultado === 'ok')).toMatchObject([{ alias: 'api', origen: 'tel' }]);
    // sin permisos, la seccion «Abierto ahora» desaparece entera
    await pagina.getByRole('heading', { name: 'Abierto ahora' }).waitFor({ state: 'detached', timeout: ESPERA });
    expect(await pagina.locator('div.permiso').count()).toBe(0);
    expect((await estado()).desbloqueada).toBe(true);

    // el efecto se sostiene: un uso nuevo de «api» vuelve a pedir aprobacion y no corre mientras tanto
    saltarAntifatiga();
    const antes = usos.length;
    const llamada = mcp!.callTool({ name: 'http', arguments: { alias: 'api', metodo: 'GET', ruta: '/v1/z' } }) as Promise<{
      content: { text: string }[];
      isError?: boolean;
    }>;
    await abrirSolicitud('Usar «api» (http · https://api.ejemplo.test/v1)');
    await dormir(500);
    expect(usos.length).toBe(antes);
    await rechazar();
    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Rechazaste el uso de «api» en el teléfono.');
    expect(usos.length).toBe(antes);
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('bloquear desde el telefono cierra la boveda', async () => {
    await pagina.getByRole('button', { name: 'Cerrar la bóveda' }).click();
    await pagina.getByRole('button', { name: 'Sí, cerrar' }).click();
    await hasta(async () => (await estado()).desbloqueada === false);
    expect(registro().some((f) => f.uso === 'bloquear' && f.resultado === 'ok')).toBe(true);
    await pagina.locator('span.est', { hasText: 'cerrada' }).waitFor({ timeout: ESPERA });

    // el efecto se sostiene: con la boveda bloqueada un uso no corre; pide abrirla y, rechazado, falla
    saltarAntifatiga();
    const antes = usos.length;
    const llamada = mcp!.callTool({ name: 'http', arguments: { alias: 'web', metodo: 'GET', ruta: '/v1/w' } }) as Promise<{
      content: { text: string }[];
      isError?: boolean;
    }>;
    await abrirSolicitud('Abrir la bóveda y permitir usar «web»');
    await dormir(500);
    expect(usos.length).toBe(antes);
    expect((await estado()).desbloqueada).toBe(false);
    await tocarNoFuiYo();
    // cerrar la boveda se ofrece siempre: el telefono no sabe con certeza si esta abierta
    await pagina.getByText('Si no sabes quién lo pidió, cierra la bóveda y revisa tu servidor.', { exact: true }).waitFor({ timeout: ESPERA });
    expect(await pagina.getByRole('button', { name: 'Cerrar la bóveda' }).count()).toBe(1);
    await listo();
    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(usos.length).toBe(antes);
    expect((await estado()).desbloqueada).toBe(false);
  });

  // ---- politicas por credencial (seccion 18) ----

  it('politica: cambiarla sin frase la aprueba el telefono, y santo politica la muestra', async () => {
    // los tres rechazos de arriba pusieron las aprobaciones en pausa (11.7): el reloj del agente salta la pausa
    desfase += PAUSA_MS + 1000;
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(readFileSync(r.boveda).subarray(0, 5).toString()).toBe('SYSB2');

    const preguntas: string[] = [];
    const x = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    const corre = principal(['politica', 'web', '--tope', '2'], x);
    await abrirSolicitud('Cambiar cuándo se pide permiso para «web»');
    expect(await filasDetalle()).toMatchObject({ Queda: 'hasta 2 usos por hora', Antes: 'sin política' });
    // mientras espera, la politica no cambio
    expect(await politicaDe('web')).toBeNull();
    await aprobar();

    expect(await corre).toBe(0);
    // con el telefono no se pidio la frase
    expect(preguntas).toEqual([]);
    expect(x.error.texto()).toContain(ESPERANDO_TELEFONO);
    expect(x.salida.texto()).toContain('Política de «web»: hasta 2 usos por hora');
    expect(registro().filter((f) => f.resultado === 'aprobada').at(-1)).toMatchObject({ alias: 'web', uso: 'politica', origen: 'cli' });
    // la boveda con alguna politica se escribe con la magia v3 (18.1)
    expect(readFileSync(r.boveda).subarray(0, 5).toString()).toBe('SYSB3');

    const y = io();
    expect(await principal(['politica', 'web'], y)).toBe(0);
    expect(y.salida.texto()).toBe('Política de «web»: hasta 2 usos por hora\n');
    expect(await politicaDe('web')).toEqual({ tope: 2 });
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('politica: con tope 2, dos usos corren y el tercero pide otra tanda al telefono', async () => {
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'web', minutos: 60 })).ok).toBe(true);
    const antes = usos.length;
    for (const ruta of ['/v1/t1', '/v1/t2']) {
      const res = await usarMcp('web', ruta);
      expect(res.isError).toBeFalsy();
      expect(res.content[0]!.text).toContain('hecho-web');
    }
    expect(usos.slice(antes)).toEqual([
      { alias: 'web', args: ['GET', '/v1/t1'] },
      { alias: 'web', args: ['GET', '/v1/t2'] },
    ]);

    // el tercero: el telefono muestra el aviso de tope y el uso no corre mientras tanto
    saltarAntifatiga();
    const llamada = usarMcp('web', '/v1/t3');
    await abrirSolicitud('«web» pasó de su tope (http · https://web.ejemplo.test/v1)');
    expect(await filasDetalle()).toMatchObject({ Tope: '2 usos por hora', Lleva: '2 en la última hora', 'Al aprobar': 'se permiten otros 2' });
    await dormir(500);
    expect(usos.length).toBe(antes + 2);
    await aprobar();

    const res = await llamada;
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain('hecho-web');
    expect(usos.at(-1)).toEqual({ alias: 'web', args: ['GET', '/v1/t3'] });
    expect(registro().filter((f) => f.resultado === 'aprobada').at(-1)).toMatchObject({ alias: 'web', uso: 'tope', origen: 'mcp' });

    // la aprobacion dio una tanda nueva de 2: el uso aprobado fue el primero y el siguiente corre sin preguntar
    const otro = await usarMcp('web', '/v1/t4');
    expect(otro.isError).toBeFalsy();
    expect(usos.at(-1)).toEqual({ alias: 'web', args: ['GET', '/v1/t4'] });
    expect(usos.length).toBe(antes + 4);
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('politica: con «pedir siempre», cada uso pide «solo este uso» y no deja permiso', async () => {
    saltarAntifatiga();
    const x = io();
    const corre = principal(['politica', 'api', '--siempre-telefono'], x);
    await abrirSolicitud('Cambiar cuándo se pide permiso para «api»');
    expect(await filasDetalle()).toMatchObject({ Queda: 'pide siempre al teléfono', Antes: 'sin política' });
    await aprobar();
    expect(await corre).toBe(0);
    expect(x.salida.texto()).toContain('Política de «api»: pide siempre al teléfono');

    // santo permitir se niega para esta credencial
    const p = await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 60 });
    expect(p.ok).toBe(false);
    expect((p as { mensaje: string }).mensaje).toContain('pide siempre al teléfono');

    saltarAntifatiga();
    const antes = usos.length;
    const llamada = usarMcp('api', '/v1/s1');
    await abrirSolicitud('Usar «api» (http · https://api.ejemplo.test/v1)');
    expect(await filasDetalle()).toMatchObject({ 'Vale para': 'solo este uso' });
    await dormir(500);
    expect(usos.length).toBe(antes);
    await aprobar();

    const res = await llamada;
    expect(res.isError).toBeFalsy();
    expect(usos.slice(antes)).toEqual([{ alias: 'api', args: ['GET', '/v1/s1'] }]);
    expect(registro().filter((f) => f.resultado === 'aprobada').at(-1)).toMatchObject({ alias: 'api', uso: 'uso', origen: 'mcp' });

    // no quedo permiso de «api»: ni en el estado del agente ni en lo que imprime santo estado
    expect((await estado()).permisos.map((q) => q.alias)).toEqual(['web']);
    const e = io();
    expect(await principal(['estado'], e)).toBe(0);
    expect(e.salida.texto()).toContain('Permisos vigentes:');
    expect(e.salida.texto()).toMatch(/^ {2}web\b/m);
    expect(e.salida.texto()).not.toMatch(/^ {2}api\b/m);

    // ni credito: el uso siguiente, antes de 20 s, choca con el freno de 11.7 y no corre
    const pronto = await usarMcp('api', '/v1/s2');
    expect(pronto.isError).toBe(true);
    expect(pronto.content[0]!.text).toContain('Se acaba de pedir «api» al teléfono; espera 20 s');
    expect(usos.length).toBe(antes + 1);

    // pasados los 20 s vuelve a pedir la huella; rechazado, no corre
    saltarAntifatiga();
    const otra = usarMcp('api', '/v1/s3');
    await abrirSolicitud('Usar «api» (http · https://api.ejemplo.test/v1)');
    expect(await filasDetalle()).toMatchObject({ 'Vale para': 'solo este uso' });
    await rechazar();
    const rech = await otra;
    expect(rech.isError).toBe(true);
    expect(rech.content[0]!.text).toContain('Rechazaste el uso de «api» en el teléfono.');
    expect(usos.length).toBe(antes + 1);
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('politica: fuera del horario el uso se rechaza sin sonar el telefono, tambien con la boveda bloqueada', async () => {
    // franja que deja fuera hoy y manana (dia del reloj del agente): vale a cualquier hora, tambien cerca de medianoche
    const hoy = new Date(Date.now() + desfase).getDay();
    const dias = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== hoy && d !== (hoy + 1) % 7);
    const c = await op({ op: 'politica', alias: 'web', frase: FRASE, cambio: { horario: { dias, desde: '00:00', hasta: '23:59' } } });
    expect(c.ok).toBe(true);
    expect(await politicaDe('web')).toEqual({ horario: { dias, desde: '00:00', hasta: '23:59' }, tope: 2 });
    // la copia de los horarios: solo alias y franja, ningun secreto
    const copia = readFileSync(join(r.estado, 'horarios.json'), 'utf8');
    expect(JSON.parse(copia)).toEqual({ web: { dias, desde: '00:00', hasta: '23:59' } });
    expect(copia).not.toContain('secreto-');

    const antes = usos.length;
    const filasAntes = registro().length;
    // con permiso vigente y la boveda abierta: muro
    saltarAntifatiga();
    const res = await usarMcp('web', '/v1/h1');
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('«web» solo se puede usar');
    expect(res.content[0]!.text).toContain('hora del servidor');
    expect(res.content[0]!.text).toContain('no se pidió aprobación al teléfono');
    expect(registro().slice(filasAntes)).toMatchObject([{ alias: 'web', resultado: 'horario', origen: 'mcp' }]);

    // con la boveda bloqueada la copia decide: no se pide abrirla
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const bloq = await usarMcp('web', '/v1/h2');
    expect(bloq.isError).toBe(true);
    expect(bloq.content[0]!.text).toContain('no se pidió aprobación al teléfono');
    expect(registro().slice(filasAntes).map((f) => f.resultado)).toEqual(['horario', 'horario']);
    expect((await estado()).desbloqueada).toBe(false);
    expect(usos.length).toBe(antes);
    // el telefono no recibio nada que aprobar
    await dormir(1500);
    expect(await pagina.locator('div.espera').count()).toBe(0);
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  // ---- la pantalla de resultado (api pide siempre: cada uso es una solicitud y no queda permiso) ----

  const TITULO_API = 'Usar «api» (http · https://api.ejemplo.test/v1)';

  it('aprobar termina en «Aprobado» y «Listo» lleva al inicio', async () => {
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    saltarAntifatiga();
    const llamada = usarMcp('api', '/v1/r1');
    await abrirSolicitud(TITULO_API);
    await tocarAprobar();
    await pagina.getByText('Aprobaste usar la clave «api». Ya se lo dijimos a tu servidor.', { exact: true }).waitFor({ timeout: ESPERA });
    expect((await llamada).isError).toBeFalsy();
    // se queda en pantalla hasta que la persona toca «Listo»
    await dormir(1500);
    expect(await h1('Aprobado').count()).toBe(1);
    await listo();
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
  });

  it('despues de aprobar, «atras» no vuelve al detalle: queda en el inicio', async () => {
    saltarAntifatiga();
    const llamada = usarMcp('api', '/v1/r2');
    await abrirSolicitud(TITULO_API);
    await tocarAprobar();
    expect((await llamada).isError).toBeFalsy();
    await pagina.goBack();
    await h1('Inicio').waitFor({ timeout: ESPERA });
    await pagina.getByText(NADA_ESPERA).waitFor({ timeout: ESPERA });
    expect(pagina.url()).toBe(`${ORIGEN}/app/`);
    expect(await h1(TITULO_API).count()).toBe(0);
    expect(await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).count()).toBe(0);
  });

  it('«No fui yo» con la boveda abierta ofrece «Cerrar la bóveda», que pide confirmacion', async () => {
    saltarAntifatiga();
    const llamada = usarMcp('api', '/v1/r3');
    await abrirSolicitud(TITULO_API);
    await tocarNoFuiYo();
    expect((await llamada).isError).toBe(true);
    const cerrar = pagina.getByRole('button', { name: 'Cerrar la bóveda', exact: true });
    const hoja = pagina.getByRole('alertdialog', { name: '¿Cerrar la bóveda?' });
    await cerrar.click();
    await hoja.waitFor({ timeout: ESPERA });
    expect((await estado()).desbloqueada).toBe(true);
    await pagina.getByRole('button', { name: 'No, dejarla abierta' }).click();
    await hoja.waitFor({ state: 'hidden', timeout: ESPERA });
    expect((await estado()).desbloqueada).toBe(true);
    expect(await h1('No se aprobó nada').count()).toBe(1);

    // el agente solo atiende ordenes del telefono de hace menos de 2 minutos y su reloj va adelantado por las pruebas
    // de arriba: vuelve a la hora real
    desfase = 0;
    await cerrar.click();
    await pagina.getByRole('button', { name: 'Sí, cerrar' }).click();
    await hasta(async () => (await estado()).desbloqueada === false);
    await enInicio();
  });

  it('un segundo telefono que cancela en el paso 2 queda en la portada, sin conectar, tambien al recargar', async () => {
    const telefonos = () => (JSON.parse(readFileSync(r.telefonos, 'utf8')) as unknown[]).length;
    const antes = telefonos();
    let alCodigo!: (c: string) => void;
    const codigoP = new Promise<string>((ok) => (alCodigo = ok));
    const { enlace, corre } = await correrEmparejar('Otro teléfono', () => codigoP);
    const ctx = await navegador!.newContext();
    try {
      const otro = await ctx.newPage();
      vigilar(otro);
      await autenticador(otro);
      await otro.goto(enlace);
      await otro.getByText('Paso 1 de 4', { exact: true }).waitFor({ timeout: ESPERA });
      await otro.getByRole('button', { name: 'Crear mi llave' }).click();
      await otro.getByText('Paso 2 de 4', { exact: true }).waitFor({ timeout: ESPERA });
      const codigo = ((await otro.locator('p.codigo').textContent()) ?? '').trim();

      await otro.getByRole('button', { name: 'Cancelar', exact: true }).click();
      await otro.getByRole('alertdialog', { name: '¿Cancelar la conexión?' }).waitFor({ timeout: ESPERA });
      await otro.getByRole('button', { name: 'Sí, cancelar' }).click();
      const portada = otro.getByRole('heading', { name: '¿Qué quieres hacer?', exact: true, level: 1 });
      const conectar = otro.getByRole('button', { name: 'Conectar este teléfono', exact: true });
      await portada.waitFor({ timeout: ESPERA });
      await conectar.waitFor({ timeout: ESPERA });
      await otro.reload();
      await portada.waitFor({ timeout: ESPERA });
      await conectar.waitFor({ timeout: ESPERA });
      expect(await otro.getByRole('heading', { name: 'La conexión quedó a medias' }).count()).toBe(0);

      // aunque el codigo se escriba despues en el servidor, el telefono no queda conectado
      alCodigo(codigo);
      await corre;
      await otro.reload();
      await portada.waitFor({ timeout: ESPERA });
      expect(telefonos()).toBe(antes);
    } finally {
      alCodigo('000000');
      await ctx.close();
    }
  });

  it('la pagina no tuvo errores ni violaciones de CSP', () => {
    expect(erroresPagina).toEqual([]);
  });
});
