// Telefono simulado de punta a punta: agente real (local/src), relevo real (relevo/src) que sirve la PWA
// construida (pwa/dist) y un Chromium sin ventana con un autenticador WebAuthn virtual (CDP) que hace de
// telefono en el origen https://app.santoysena.app. Ver LEEME.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createPublicKey, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { Agente, ESPERANDO_TELEFONO, type Ejecutores } from '../../local/src/agente.js';
import { ENTRE_ALIAS_MS } from '../../local/src/aprobaciones.js';
import { opcionesArgon, ranuras, type Entrada } from '../../local/src/boveda.js';
import { pedir, type Pedido, type Respuesta } from '../../local/src/protocolo.js';
import { leerRegistro } from '../../local/src/registro.js';
import { crearServidorMcp } from '../../local/src/mcp.js';
import { principal, type Io } from '../../local/src/cli.js';

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const FRASE = 'frase de prueba larga';
const ESPERA = 30_000;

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
    const p = pedirHttp(
      { host: '127.0.0.1', port: puertoRelevo, method: req.method, path: req.url, headers: req.headers },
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

/** Abre la tarjeta de la solicitud con ese titulo y devuelve cuando el detalle esta a la vista. */
async function abrirSolicitud(titulo: string) {
  const tarjeta = pagina.locator('button.tarjeta', { hasText: titulo });
  await tarjeta.waitFor({ timeout: ESPERA });
  await tarjeta.click();
  await pagina.getByRole('heading', { name: titulo }).waitFor({ timeout: ESPERA });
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
  pagina.on('pageerror', (e) => erroresPagina.push(`pageerror: ${e.message}`));
  pagina.on('console', (m) => {
    if (m.type() === 'error') erroresPagina.push(`console: ${m.text()}`);
  });
  cdp = await pagina.context().newCDPSession(pagina);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const v = await cdp.send('WebAuthn.addVirtualAuthenticator', {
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
  idAutenticador = v.authenticatorId;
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
    const preguntas: string[] = [];
    const x = io({ salida, preguntar: async (p) => (preguntas.push(p), codigoP) });
    const corre = principal(['emparejar', 'Teléfono de prueba'], x);
    const enlace = await Promise.race([
      enlaceP,
      corre.then((c) => {
        throw new Error(`santo emparejar termino antes del enlace (${c}): ${x.error.texto()}`);
      }),
    ]);

    await pagina.goto(enlace);
    await pagina.getByRole('button', { name: 'Crear la llave' }).click();
    const nodo = pagina.locator('p.codigo');
    await nodo.waitFor({ timeout: ESPERA });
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
    await pagina.getByRole('heading', { name: 'Listo: este teléfono ya aprueba' }).waitFor({ timeout: ESPERA });
    await pagina.getByRole('button', { name: 'Ir a las solicitudes' }).click();
    await pagina.getByRole('heading', { name: 'Solicitudes' }).waitFor({ timeout: ESPERA });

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

  it('desbloquear: santo desbloquear sin frase, aprobado con la huella', async () => {
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    // la pantalla muestra la boveda bloqueada en cuanto llega el estado
    await pagina.locator('span.est', { hasText: 'bloqueada' }).waitFor({ timeout: ESPERA });

    const preguntas: string[] = [];
    const x = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    const corre = principal(['desbloquear'], x);
    await abrirSolicitud('Abrir la bóveda');
    await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).click();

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
    await pagina.getByText('Dice venir de la IA (', { exact: false }).waitFor({ timeout: ESPERA });
    await pagina.getByText('Este origen lo declara quien pide; si no lo esperabas, rechaza.').waitFor({ timeout: ESPERA });
    // mientras la solicitud esta abierta, nada corrio
    expect(usos).toEqual([]);
    await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).click();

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
    await pagina.getByRole('button', { name: 'Rechazar' }).click();

    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Rechazaste el uso de «web» en el teléfono.');
    expect(usos.map((u) => u.alias)).toEqual(['api']);
    expect(registro().filter((f) => f.resultado === 'rechazada')).toMatchObject([{ alias: 'web', uso: 'permiso', origen: 'mcp' }]);
    // rechazar no usa la passkey
    expect((await credencialesVirtuales())[0]!.signCount).toBe(firmasAntes);
    await pagina.getByText('No hay nada que aprobar ahora.').waitFor({ timeout: ESPERA });
  });

  it('revocar desde el telefono quita el permiso de «api»', async () => {
    await pagina.locator('div.permiso', { hasText: 'api' }).getByRole('button', { name: 'Revocar' }).click();
    await hasta(async () => (await estado()).permisos.length === 0);
    expect(registro().filter((f) => f.uso === 'revocar' && f.resultado === 'ok')).toMatchObject([{ alias: 'api', origen: 'tel' }]);
    await pagina.getByText('No hay permisos vigentes.').waitFor({ timeout: ESPERA });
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
    await pagina.getByRole('button', { name: 'Rechazar' }).click();
    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('Rechazaste el uso de «api» en el teléfono.');
    expect(usos.length).toBe(antes);
    await pagina.getByText('No hay nada que aprobar ahora.').waitFor({ timeout: ESPERA });
  });

  it('bloquear desde el telefono cierra la boveda', async () => {
    await pagina.getByRole('button', { name: 'Bloquear bóveda' }).click();
    await hasta(async () => (await estado()).desbloqueada === false);
    expect(registro().some((f) => f.uso === 'bloquear' && f.resultado === 'ok')).toBe(true);
    await pagina.locator('span.est', { hasText: 'bloqueada' }).waitFor({ timeout: ESPERA });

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
    await pagina.getByRole('button', { name: 'Rechazar' }).click();
    const res = await llamada;
    expect(res.isError).toBe(true);
    expect(usos.length).toBe(antes);
    expect((await estado()).desbloqueada).toBe(false);
  });

  it('la pagina no tuvo errores ni violaciones de CSP', () => {
    expect(erroresPagina).toEqual([]);
  });
});
