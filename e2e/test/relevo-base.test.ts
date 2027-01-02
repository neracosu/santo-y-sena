// Lo que puede salir mal entre el servidor y el telefono, con las piezas reales: el agente (local/src), el relevo
// (relevo/src) que sirve la PWA construida (pwa/dist) y un Chromium sin ventana con un autenticador virtual. El relevo se
// corta, se reinicia, se actualiza con un telefono ya conectado y pierde un buzon. Ver LEEME.md.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as ServidorHttps } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
// el cliente MCP sale del mismo paquete que usa el servidor MCP del agente
import { Client } from '../../local/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../local/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { Agente, type Ejecutores } from '../../local/src/agente.js';
import { opcionesArgon, type Entrada } from '../../local/src/boveda.js';
import { principal, type Io } from '../../local/src/cli.js';
import { crearServidorMcp } from '../../local/src/mcp.js';
import { pedir, type Pedido, type Respuesta } from '../../local/src/protocolo.js';
import { idBuzonTelefono } from '../../nucleo/src/buzon.js';
import { azar, b64u, deB64u } from '../../nucleo/src/primitivas.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { ClienteViejo, codigoDeAlta, horaQueCrece } from '../../relevo/test/ayuda.js';
import { aV1, cerrarServidor, certificadoDe, levantarTerminador, terminarConexion, type RespuestaVista } from './comun.js';

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const APP = 'https://app.santoysena.app/app/';
const FRASE = 'frase de prueba larga';
const ESPERA = 30_000;
// un alias por solicitud: el permiso que deja una no responde por la siguiente, y no hay que esperar la antifatiga
const ALIAS = ['uno', 'dos', 'tres', 'cuatro'] as const;
const titulo = (alias: string) => `Usar «${alias}» (http · https://${alias}.ejemplo.test/v1)`;

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function hasta(f: () => boolean | Promise<boolean>, que: string, ms = ESPERA): Promise<void> {
  for (const fin = Date.now() + ms; !(await f()); await dormir(50)) if (Date.now() > fin) throw new Error(`no se cumplio a tiempo: ${que}`);
}

class Recolector extends Writable {
  private partes: string[] = [];
  override _write(c: Buffer | string, _e: BufferEncoding, cb: () => void) {
    this.partes.push(c.toString());
    cb();
  }
  texto() {
    return this.partes.join('');
  }
}

// ---------- las piezas ----------

let tmp = '';
/** la carpeta de datos del relevo */
let dirRelevo = '';
let r: ConstructorParameters<typeof Agente>[0]['rutas'];
let agente: Agente | undefined;
let puerto = 0;
let cerrarRelevo: (() => Promise<void>) | undefined;
/** el reloj del relevo respecto al de verdad */
let desfaseRelevo = 0;
let proxy: ServidorHttps | undefined;
let navegador: Browser | undefined;
let pagina: Page;
let passkeys: () => Promise<string[]>;
let mcp: Client | undefined;
const usos: string[] = [];
const entornoPrevio: Record<string, string | undefined> = {};

/** Lo que el relevo le contesto al telefono, en orden. `cortar` decide cual no llega. */
const vistas: RespuestaVista[] = [];
let cortar: (v: RespuestaVista) => boolean = () => false;

/** Mientras no sea null, la lista de telefonos que manda el agente espera aqui antes de salir. */
let retenida: Promise<void> | null = null;
/** rutas que pidio el agente */
let delAgente: string[] = [];
let listasRetenidas = 0;
const fetchReal = globalThis.fetch;

/** El relevo real, siempre en el mismo puerto y con los mismos archivos. */
async function levantarRelevo(): Promise<void> {
  for (let intento = 0; ; intento++) {
    const p = puerto || 20000 + Math.floor(Math.random() * 20000);
    const x = crearRelevo({ datos: join(dirRelevo, 'buzones.json'), puerto: p, dirPwa: DIST, reloj: () => Date.now() + desfaseRelevo });
    try {
      await x.escuchar();
    } catch (e) {
      if (intento > 5) throw e;
      await dormir(200);
      continue;
    }
    puerto = p;
    cerrarRelevo = x.cerrar;
    return;
  }
}

/** Apaga el relevo, hace `enMedio` con sus archivos y lo enciende otra vez. */
async function reiniciarRelevo(enMedio: () => void = () => undefined): Promise<void> {
  await cerrarRelevo!();
  cerrarRelevo = undefined;
  enMedio();
  await levantarRelevo();
}

const leerJson = <T>(ruta: string) => JSON.parse(readFileSync(ruta, 'utf8')) as T;
type BuzonGuardado = { tipo: string; agente?: string; mensajes: Array<{ cuerpo: { t?: string } }> };
type ArchivoBuzones = { version: number; buzones: Record<string, BuzonGuardado>; alias?: Record<string, string> };
const archivoBuzones = () => leerJson<ArchivoBuzones>(join(dirRelevo, 'buzones.json'));
const buzonesDeTelefono = () => Object.entries(archivoBuzones().buzones).filter(([, b]) => b.tipo === 'p256').map(([id]) => id);
const idAgente = () => leerJson<{ buzon: string }>(r.dispositivo).buzon;
/** La lista que el relevo tiene de ese agente. */
const listaDelRelevo = () => leerJson<{ agentes: Record<string, { telefonos: string[] }> }>(join(dirRelevo, 'agentes.json')).agentes[idAgente()]!.telefonos;
type TelGuardado = { id: string; credId: string; buzonTel: string; pkLecturaP256: string };
const telefonos = () => leerJson<TelGuardado[]>(r.telefonos);

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);
const bovedaAbierta = async () => ((await op({ op: 'estado' })) as { datos: { desbloqueada: boolean } }).datos.desbloqueada;

/** La IA usa una credencial por el servidor MCP del agente. */
const usar = (alias: string) =>
  mcp!.callTool({ name: 'http', arguments: { alias, metodo: 'GET', ruta: '/v1/x' } }) as Promise<{ content: { text: string }[]; isError?: boolean }>;

/** Corre una orden de `santo`. */
async function santo(args: string[], o: Partial<Io> = {}) {
  const salida = new Recolector();
  const error = new Recolector();
  const codigo = await principal(args, { entrada: process.stdin, salida, error, leerOculto: async () => FRASE, preguntar: async () => '', ...o } as Io);
  return { codigo, salida: salida.texto(), error: error.texto() };
}

/** `santo emparejar`: el enlace del QR, y `escribir` teclea el codigo en la terminal. */
async function santoEmparejar(nombre: string) {
  let alEnlace!: (e: string) => void;
  const enlaceP = new Promise<string>((ok) => (alEnlace = ok));
  let escribir!: (c: string) => void;
  const codigoP = new Promise<string>((ok) => (escribir = ok));
  const salida = new (class extends Recolector {
    override _write(c: Buffer | string, e: BufferEncoding, cb: () => void) {
      super._write(c, e, cb);
      const m = /https:\/\/app\.santoysena\.app\/app\/#p=\S+/.exec(this.texto());
      if (m) alEnlace(m[0]);
    }
  })();
  const corre = santo(['emparejar', nombre], { salida, preguntar: async () => codigoP } as Partial<Io>);
  const enlace = await Promise.race([
    enlaceP,
    corre.then((c) => {
      throw new Error(`santo emparejar termino antes del enlace (${c.codigo}): ${c.error}`);
    }),
  ]);
  return { enlace, escribir, corre };
}

// ---------- el telefono ----------

// Chromium anota en la consola cada respuesta 4xx o 5xx y cada conexion cortada. Solo se admiten las del buzon que provoca
// la prueba que corre; todo lo demas (errores de pagina, CSP) es un fallo.
let admitidos: RegExp | null = null;
const erroresPagina: string[] = [];
function vigilar(p: Page): void {
  p.on('pageerror', (e) => erroresPagina.push(`pageerror: ${e.message}`));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const deRed = m.text().startsWith('Failed to load resource') && m.location().url.startsWith('https://app.santoysena.app/api/buzon');
    if (!deRed || !admitidos?.test(m.text())) erroresPagina.push(`console: ${m.text()} ${m.location().url}`);
  });
}
const CORTADO = /status of 502|net::ERR_/;

/** Un autenticador virtual con PRF para esa pagina. Devuelve las passkeys que tiene. */
async function autenticador(p: Page): Promise<() => Promise<string[]>> {
  const c: CDPSession = await p.context().newCDPSession(p);
  await c.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await c.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true,
    },
  });
  return async () =>
    (await c.send('WebAuthn.getCredentials', { authenticatorId })).credentials.map((x) => Buffer.from(x.credentialId, 'base64').toString('base64url')).sort();
}

const h1 = (p: Page, nombre: string | RegExp) => p.getByRole('heading', { name: nombre, exact: true, level: 1 });
const enInicio = () => h1(pagina, /^(Inicio|Te esperan \(\d+\))$/).waitFor({ timeout: ESPERA });
const tarjeta = (alias: string) => pagina.locator('div.espera', { hasText: titulo(alias) });

/** Del enlace al codigo de 6 digitos en pantalla (paso 2). */
async function hastaElCodigo(p: Page, enlace: string): Promise<string> {
  await p.goto(enlace);
  await p.getByText('Paso 1 de 4', { exact: true }).waitFor({ timeout: ESPERA });
  await p.getByRole('button', { name: 'Crear mi llave' }).click();
  await p.getByText('Paso 2 de 4', { exact: true }).waitFor({ timeout: ESPERA });
  const codigo = ((await p.locator('p.codigo').textContent()) ?? '').trim();
  expect(codigo).toMatch(/^\d{6}$/);
  return codigo;
}

/** Abre la tarjeta de ese alias, aprueba con la huella y vuelve al inicio. */
async function aprobar(alias: string): Promise<void> {
  await tarjeta(alias).getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
  await pagina.getByRole('heading', { name: titulo(alias) }).waitFor({ timeout: ESPERA });
  await pagina.getByRole('button', { name: 'Aprobar con mi huella' }).click();
  await h1(pagina, 'Aprobado').waitFor({ timeout: ESPERA });
  await pagina.getByRole('button', { name: 'Listo', exact: true }).click();
  await enInicio();
}

/** Lo que la app tiene guardado de su conexion; con `buzonTel`, antes la deja con ese id y sin marca de lectura, como la app de antes. */
const conexionGuardada = (buzonTel?: string) =>
  pagina.evaluate(
    (nuevo) =>
      new Promise<{ buzonTel: string; conKtel: boolean }>((ok, mal) => {
        const abre = indexedDB.open('santo-y-sena', 1);
        abre.onerror = () => mal(abre.error);
        abre.onsuccess = () => {
          const db = abre.result;
          const tx = db.transaction('kv', 'readwrite');
          const kv = tx.objectStore('kv');
          const lee = kv.get('tel');
          let tel: { buzonTel: string; ktel: unknown };
          lee.onsuccess = () => {
            tel = lee.result as typeof tel;
            if (nuevo === undefined) return;
            tel = { ...tel, buzonTel: nuevo };
            kv.put(tel, 'tel');
            kv.delete('leidoBuzon');
          };
          tx.onerror = () => mal(tx.error);
          tx.oncomplete = () => {
            db.close();
            ok({ buzonTel: tel.buzonTel, conKtel: !!tel.ktel });
          };
        };
      }),
    buzonTel,
  );

// ---------- arranque y limpieza ----------

beforeAll(async () => {
  expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'app.js')), 'pwa/dist construida').toBe(true);
  expect(existsSync(CHROMIUM)).toBe(true);
  opcionesArgon.m = 1024;
  tmp = mkdtempSync(join(tmpdir(), 'santo-base-'));
  dirRelevo = join(tmp, 'relevo');
  const estado = join(tmp, 'estado');
  for (const d of [dirRelevo, estado]) mkdirSync(d, { mode: 0o700 });
  await levantarRelevo();

  r = {
    estado,
    boveda: join(estado, 'boveda.syb'),
    registro: join(estado, 'registro.jsonl'),
    socket: join(estado, 'agente.sock'),
    dispositivo: join(estado, 'dispositivo.json'),
    telefonos: join(estado, 'telefonos.json'),
    relevo: `http://127.0.0.1:${puerto}`,
  };
  for (const [k, v] of Object.entries({ SANTO_SOCKET: r.socket, SANTO_ESTADO: estado, SANTO_RELEVO: r.relevo })) {
    entornoPrevio[k] = process.env[k];
    process.env[k] = v;
  }
  // el agente corre en este proceso: su lista de telefonos se puede demorar, no cambiar
  globalThis.fetch = async (u, init) => {
    delAgente.push(String(u));
    if (init?.method === 'PUT' && String(u).endsWith('/telefonos') && retenida) {
      listasRetenidas++;
      await retenida;
    }
    return fetchReal(u, init);
  };
  writeFileSync(join(estado, 'alta.codigo'), codigoDeAlta(dirRelevo), { mode: 0o600 });
  const ejecutor: Ejecutores['http'] = async (e, _args, f) => {
    usos.push(e.alias);
    f.salida(new TextEncoder().encode(`hecho-${e.alias}`));
    return 0;
  };
  agente = new Agente({
    rutas: r,
    ejecutores: { ssh: ejecutor, 'ssh-envoltura': ejecutor, mysql: ejecutor, mysqldump: ejecutor, http: ejecutor },
    // con el relevo apagado a la mitad y el servidor cargado, el minuto de siempre queda justo
    esperaAprobacionMs: 150_000,
  });
  await agente.escuchar();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  for (const alias of ALIAS) {
    const entrada: Entrada = { alias, tipo: 'http', secreto: `secreto-${alias}-inventado-999`, plantilla: { base: `https://${alias}.ejemplo.test/v1`, auth: { forma: 'bearer' } } };
    expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
  }
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await crearServidorMcp(r.socket).connect(a);
  mcp = new Client({ name: 'e2e', version: '1.0.0' });
  await mcp.connect(b);

  const { llave, cert, huella } = certificadoDe(process.env.SANTO_E2E_LLAVE!, process.env.SANTO_E2E_CERT!);
  proxy = await levantarTerminador(llave, cert, () => puerto, (v) => (vistas.push(v), cortar(v)));
  navegador = await chromium.launch({
    executablePath: CHROMIUM,
    headless: true,
    args: [
      `--host-resolver-rules=MAP app.santoysena.app 127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      `--ignore-certificate-errors-spki-list=${huella}`,
    ],
  });
  pagina = await navegador.newPage();
  vigilar(pagina);
  passkeys = await autenticador(pagina);
});

afterAll(async () => {
  await mcp?.close().catch(() => undefined);
  await navegador?.close().catch(() => undefined);
  await cerrarServidor(proxy);
  await agente?.cerrar().catch(() => undefined);
  await cerrarRelevo?.().catch(() => undefined);
  globalThis.fetch = fetchReal;
  for (const [k, v] of Object.entries(entornoPrevio)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

// si un paso falla, lo que muestra la pantalla
afterEach(async (c) => {
  cortar = () => false;
  if (c.task.result?.state !== 'fail') return;
  const t = await pagina?.locator('body').innerText({ timeout: 2000 }).catch(() => '(sin lectura)');
  console.error(`--- pantalla (${pagina?.url()}):\n${String(t).slice(0, 1500)}\n--- ultimas respuestas:`, vistas.slice(-12).map((v) => `${v.metodo} ${v.ruta} ${v.estado}`));
});

// ---------- el recorrido (en orden: cada paso usa lo que dejo el anterior) ----------

describe('el relevo se corta, se reinicia y se actualiza', () => {
  it('cancelar en el paso 2 no deja un telefono fantasma', async () => {
    const { enlace, escribir, corre } = await santoEmparejar('Uno que se arrepiente');
    const ctx: BrowserContext = await navegador!.newContext();
    try {
      const otro = await ctx.newPage();
      vigilar(otro);
      await autenticador(otro);
      const codigo = await hastaElCodigo(otro, enlace);
      expect(buzonesDeTelefono()).toHaveLength(1);
      await otro.getByRole('button', { name: 'Cancelar', exact: true }).click();
      await otro.getByRole('button', { name: 'Sí, cancelar' }).click();
      await h1(otro, '¿Qué quieres hacer?').waitFor({ timeout: ESPERA });
      await hasta(() => buzonesDeTelefono().length === 0, 'el buzon del intento se borra');

      // en el servidor escriben el codigo igual, sin saber que se cancelo
      escribir(codigo);
      const c = await corre;
      expect(c.codigo).not.toBe(0);
      expect(c.salida).not.toContain('Teléfono emparejado');
    } finally {
      escribir('000000');
      await ctx.close();
    }
    const d = await santo(['dispositivos']);
    expect([d.codigo, d.salida.trim()]).toEqual([0, 'No hay teléfonos emparejados. Empareja uno con: santo emparejar']);
    await hasta(() => listaDelRelevo().length === 0, 'el relevo tampoco lo tiene');
  });

  it('reiniciar el relevo con el codigo en pantalla no rompe la conexion', async () => {
    const { enlace, escribir, corre } = await santoEmparejar('Teléfono de prueba');
    const codigo = await hastaElCodigo(pagina, enlace);
    admitidos = CORTADO;
    await reiniciarRelevo();
    escribir(codigo);
    const c = await corre;
    expect([c.codigo, c.error]).toEqual([0, '']);
    await terminarConexion(pagina, ESPERA);
    await enInicio();
    admitidos = null;
    expect(telefonos()).toHaveLength(1);
    expect(await passkeys()).toEqual([telefonos()[0]!.credId]);
    expect(listaDelRelevo()).toEqual([telefonos()[0]!.pkLecturaP256]);
  });

  it('el proxy corta un GET y la solicitud aparece una vez', async () => {
    const traeSolicitud = (v: RespuestaVista) => v.metodo === 'GET' && v.estado === 200 && v.cuerpo.includes('"t":"solicitud"');
    vistas.length = 0;
    let cortadas = 0;
    // Chromium repite por su cuenta un GET cortado, con la misma firma, y el relevo la rechaza (401): la app se registra y lee otra vez
    admitidos = /status of (401|502)|net::ERR_/;
    cortar = (v) => traeSolicitud(v) && cortadas++ === 0;
    const uso = usar('uno');
    await tarjeta('uno').waitFor({ timeout: ESPERA });
    admitidos = null;
    // la primera entrega no llego; la tarjeta sale de la segunda
    expect(vistas.filter(traeSolicitud).length).toBeGreaterThanOrEqual(2);
    await hasta(() => archivoBuzones().buzones[buzonesDeTelefono()[0]!]!.mensajes.length === 0, 'el telefono la acusa');
    await dormir(1000);
    expect(await pagina.locator('div.espera').count()).toBe(1);
    expect(usos).toEqual([]);
    await aprobar('uno');
    expect((await uso).content[0]!.text).toContain('hecho-uno');
    expect(usos).toEqual(['uno']);
    await pagina.reload();
    await enInicio();
    expect(await pagina.locator('div.espera').count()).toBe(0);
  });

  it('un telefono quitado en el servidor dice que espere y, a los 2 minutos, como conectarlo; conectado otra vez, sirve', async () => {
    const quitado = telefonos()[0]!;
    const o = await santo(['olvidar', quitado.id]);
    expect([o.codigo, o.error]).toEqual([0, '']);
    await hasta(() => listaDelRelevo().length === 0, 'el relevo recibe la lista sin el');
    admitidos = /status of (401|403)/;

    await pagina.getByRole('button', { name: 'Cerrar la bóveda', exact: true }).click();
    const si = pagina.getByRole('button', { name: 'Sí, cerrar' });
    await si.click();
    await pagina.getByText('No se pudo hablar con tu servidor. Espera un momento y vuelve a intentar.', { exact: true }).waitFor({ timeout: ESPERA });
    // dos minutos despues, en los dos lados a la vez
    desfaseRelevo = 121_000;
    await pagina.evaluate(() => {
      const real = Date.now.bind(Date);
      Date.now = () => real() + 121_000;
    });
    await si.click();
    await pagina
      .getByText('Tu servidor todavía no reconoce este teléfono. Si lo acabas de actualizar, espera unos minutos. Si sigue igual, entra en «Más» y conéctalo otra vez.', { exact: true })
      .waitFor({ timeout: ESPERA });
    const negadas = vistas.filter((v) => v.metodo === 'POST' && v.estado === 403);
    expect(negadas.length).toBeGreaterThan(0);
    expect(negadas.every((v) => v.cuerpo.includes('"codigo":"sin-respaldo"'))).toBe(true);
    expect(await bovedaAbierta()).toBe(true);
    await pagina.reload();
    desfaseRelevo = 0;
    await enInicio();

    // lo que dice el texto
    await pagina.getByRole('navigation', { name: 'Secciones' }).getByRole('button', { name: 'Más' }).click();
    await pagina.getByRole('button', { name: 'Conectar este teléfono otra vez' }).click();
    await h1(pagina, 'Necesitas el código QR de tu servidor').waitFor({ timeout: ESPERA });
    const { enlace, escribir, corre } = await santoEmparejar('Teléfono de prueba');
    escribir(await hastaElCodigo(pagina, enlace));
    expect((await corre).codigo).toBe(0);
    await terminarConexion(pagina, ESPERA);
    await enInicio();
    await hasta(() => buzonesDeTelefono().length === 1, 'el buzon de la conexion anterior se borra');
    admitidos = null;
    expect(telefonos().map((t) => t.id)).not.toContain(quitado.id);
  });

  it('un telefono migrado aprueba sin volver a emparejar', async () => {
    const antes = telefonos()[0]!;
    const passkeysAntes = await passkeys();
    const derivado = idBuzonTelefono(deB64u(antes.pkLecturaP256));
    const idViejo = b64u(azar(16));
    // el telefono, con lo que guardaba la app de antes, y la app cerrada
    await conexionGuardada(idViejo);
    await pagina.goto('about:blank');

    // una solicitud espera en el buzon mientras se actualiza el relevo
    const primera = usar('dos');
    await hasta(() => archivoBuzones().buzones[derivado]!.mensajes.some((m) => m.cuerpo.t === 'solicitud'), 'la solicitud llega al relevo');
    let soltar!: () => void;
    retenida = new Promise<void>((ok) => (soltar = ok));
    listasRetenidas = 0;
    vistas.length = 0;
    delAgente = [];
    await reiniciarRelevo(() => {
      aV1(dirRelevo, idViejo);
      expect(Object.keys(archivoBuzones().buzones).sort()).toEqual([idAgente(), idViejo].sort());
      writeFileSync(r.telefonos, JSON.stringify([{ ...antes, buzonTel: idViejo }]), { mode: 0o600 });
    });

    // ANTES de la primera lista del agente: la solicitud llega y la respuesta entra
    await pagina.goto(APP);
    await aprobar('dos');
    await hasta(() => listasRetenidas > 0, 'el agente quiere mandar su lista');
    expect(listaDelRelevo()).toEqual([]);
    expect(archivoBuzones().buzones[derivado]!.agente).toBeUndefined();
    expect(vistas.filter((v) => v.metodo === 'POST' && v.ruta === `/api/buzon/${idAgente()}/mensajes`).map((v) => v.estado)).toEqual([202]);
    soltar();
    retenida = null;
    expect((await primera).content[0]!.text).toContain('hecho-dos');

    // DESPUES: el relevo ya sabe de quien es
    await hasta(() => listaDelRelevo().length === 1, 'la lista llega al relevo');
    expect(listaDelRelevo()).toEqual([antes.pkLecturaP256]);
    expect(archivoBuzones().buzones[derivado]!.agente).toBe(idAgente());
    const segunda = usar('tres');
    await aprobar('tres');
    expect((await segunda).content[0]!.text).toContain('hecho-tres');
    expect(usos).toEqual(['uno', 'dos', 'tres']);

    // nada se conecto de nuevo: la misma passkey, y el id de antes sigue guardado en los dos lados
    expect(await passkeys()).toEqual(passkeysAntes);
    expect(telefonos()).toHaveLength(1);
    expect(telefonos()[0]).toMatchObject({ id: antes.id, credId: antes.credId, buzonTel: idViejo });
    expect(await conexionGuardada()).toEqual({ buzonTel: idViejo, conKtel: true });
    // el telefono habla por el id de su llave, y el relevo no le rechazo nada
    expect(vistas.some((v) => v.ruta.includes(idViejo))).toBe(false);
    // y el agente tambien: por el de antes entraria igual, pero solo mientras dure su alias
    expect(delAgente.some((u) => u.endsWith(`/api/buzon/${derivado}/mensajes`))).toBe(true);
    expect(delAgente.filter((u) => u.includes(idViejo))).toEqual([]);
    expect(vistas.filter((v) => v.estado >= 400)).toEqual([]);
  });

  it('si el relevo pierde el buzon del telefono, la app lo vuelve a crear y el agente le entrega', async () => {
    const derivado = idBuzonTelefono(deB64u(telefonos()[0]!.pkLecturaP256));
    admitidos = /status of (401|502)|net::ERR_/;
    vistas.length = 0;
    await reiniciarRelevo(() => {
      const j = archivoBuzones();
      expect(Object.values(j.alias ?? {})).toEqual([derivado]);
      delete j.buzones[derivado];
      writeFileSync(join(dirRelevo, 'buzones.json'), JSON.stringify({ ...j, alias: {} }), { mode: 0o600 });
    });
    await hasta(() => buzonesDeTelefono().length === 1, 'la app registra su buzon');
    expect(buzonesDeTelefono()).toEqual([derivado]);
    const uso = usar('cuatro');
    await aprobar('cuatro');
    admitidos = null;
    expect((await uso).content[0]!.text).toContain('hecho-cuatro');
    // «actualiza la app» es para la de antes, que ya no puede crear un buzon con un id al azar
    expect(vistas.filter((v) => v.estado === 426)).toEqual([]);
    expect((await new ClienteViejo({ base: r.relevo, ts: horaQueCrece() }).registrar()).status).toBe(426);
  });

  it('ninguna pagina tuvo errores de consola ni de CSP', () => {
    expect(erroresPagina).toEqual([]);
  });
});
