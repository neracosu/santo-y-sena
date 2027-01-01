// Enlaces persona a persona de punta a punta (fase 2): el relevo real (relevo/src) con los enlaces encendidos sirve
// la PWA construida (pwa/dist) en https://app.santoysena.app, y un Chromium sin ventana hace de las dos personas en
// contextos separados: quien envia (la app, /app/) y quien recibe (la pagina /i/<id>#...). Ver LEEME.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server as ServidorHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { cerrarServidor, certificadoDe, levantarTerminador } from './comun.js';

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const ESPERA = 30_000;
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

let tmp = '';
let archivo = '';
let puertoRelevo = 0;
let cerrarRelevo: (() => Promise<void>) | undefined;
let tls: ServidorHttps | undefined;
let navegador: Browser | undefined;
let ctxE: BrowserContext;
let pagE: Page;
const errores: string[] = [];
/** Todo lo que los navegadores de quienes reciben mandaron por la red: URL y cuerpo. */
const pedidosR: string[] = [];

function vigilar(p: Page, quien: string, admitidos: RegExp[] = []): void {
  p.on('pageerror', (e) => errores.push(`${quien} pageerror: ${e.message}`));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (!admitidos.some((r) => r.test(t))) errores.push(`${quien} console: ${t}`);
  });
}

/** Una persona que recibe: contexto nuevo (sin nada guardado) y la pagina del enlace. */
async function recibir(enlace: string, quien: string, admitidos: RegExp[] = []): Promise<Page> {
  const ctx = await navegador!.newContext({ userAgent: UA_ANDROID });
  const p = await ctx.newPage();
  vigilar(p, quien, admitidos);
  p.on('request', (r) => pedidosR.push(`${r.method()} ${r.url()} ${r.postData() ?? ''} ${JSON.stringify(r.headers())}`));
  await p.goto(enlace);
  return p;
}

/** E crea un enlace desde la portada o desde su lista y devuelve el enlace que la app le muestra. */
async function crear(secreto: string, nota: string): Promise<{ enlace: string; id: string }> {
  const otra = pagE.getByRole('button', { name: 'Enviar otra clave' });
  await ((await otra.count()) > 0 ? otra : pagE.getByRole('button', { name: 'Enviar una clave' })).click();
  await pagE.locator('.campo-secreto').fill(secreto);
  await pagE.locator('.campo-nota').fill(nota);
  await pagE.getByRole('button', { name: 'Crear el enlace' }).click();
  const caja = pagE.locator('.enlace-creado');
  await caja.waitFor({ timeout: ESPERA });
  const enlace = (await caja.textContent()) ?? '';
  await pagE.getByText('Mándale el enlace. Cuando lo abra te va a aparecer aquí: llámalo y escribe el código que te dicte.').waitFor();
  await pagE.getByRole('button', { name: 'Ir a mis enlaces' }).click();
  // no se copio ni se compartio: la app pregunta antes de salir
  await pagE.getByRole('button', { name: 'Sí, salir' }).click();
  await pagE.getByRole('heading', { name: 'Mis enlaces' }).waitFor({ timeout: ESPERA });
  const m = /^https:\/\/app\.santoysena\.app\/i\/([A-Za-z0-9_-]{22})#[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{22}$/.exec(enlace);
  expect(m, 'la app muestra un enlace con la forma de la especificacion').not.toBeNull();
  return { enlace, id: m![1]! };
}

const fila = (nota: string) => pagE.locator('li.enlace', { hasText: nota });

/** E abre la solicitud de ese enlace y espera a que se pueda teclear el codigo. */
async function abrirSolicitud(nota: string): Promise<void> {
  await fila(nota).getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
  await pagE.locator('.campo-codigo').waitFor({ timeout: ESPERA });
}

async function codigoDe(p: Page): Promise<string> {
  const c = p.locator('p.codigo');
  await c.waitFor({ timeout: ESPERA });
  const codigo = (await c.textContent()) ?? '';
  expect(codigo).toMatch(/^[0-9]{4}$/);
  return codigo;
}

async function secretoDe(p: Page): Promise<string> {
  await p.getByText('Ya se borró del servidor. Si cierras esta página no podrás volver a verlo.').waitFor({ timeout: ESPERA });
  await p.getByRole('button', { name: 'Mostrar' }).click();
  return (await p.locator('.secreto').textContent()) ?? '';
}

/** Lo que S tiene guardado de esa invitacion. */
function enDisco(id: string): { c: string | null; nonce: string | null; fallos: number; fin: string | null } | undefined {
  const j = JSON.parse(readFileSync(archivo, 'utf8')) as { invitaciones: Record<string, { c: string | null; nonce: string | null; fallos: number; fin: string | null }> };
  return j.invitaciones[id];
}

const otroCodigo = (c: string): string => String((Number(c) + 1) % 10000).padStart(4, '0');

beforeAll(async () => {
  expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'recibir.html')) && existsSync(join(DIST, 'recibir.js'))).toBe(true);
  expect(existsSync(CHROMIUM)).toBe(true);
  tmp = mkdtempSync(join(tmpdir(), 'santo-e2e-enlaces-'));
  archivo = join(tmp, 'enlaces.json');
  for (let intento = 0; ; intento++) {
    puertoRelevo = 20000 + Math.floor(Math.random() * 20000);
    // las dos personas salen de la misma IP: el tope de solicitudes por minuto se sube
    const x = crearRelevo({ datos: join(tmp, 'buzones.json'), puerto: puertoRelevo, dirPwa: DIST, enlaces: archivo, topesEnlaces: { solicitudesPorIpMin: 1000 } });
    try {
      await x.escuchar();
      cerrarRelevo = x.cerrar;
      break;
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
  const cert = certificadoDe(process.env.SANTO_E2E_LLAVE!, process.env.SANTO_E2E_CERT!);
  tls = await levantarTerminador(cert.llave, cert.cert, puertoRelevo);
  const puertoTls = (tls.address() as { port: number }).port;
  navegador = await chromium.launch({
    executablePath: CHROMIUM,
    headless: true,
    args: [`--host-resolver-rules=MAP app.santoysena.app 127.0.0.1:${puertoTls}`, `--ignore-certificate-errors-spki-list=${cert.huella}`],
  });
  ctxE = await navegador.newContext();
  pagE = await ctxE.newPage();
  vigilar(pagE, 'E');
  await pagE.goto(`${ORIGEN}/app/`);
});

afterAll(async () => {
  await navegador?.close().catch(() => undefined);
  await cerrarServidor(tls);
  await cerrarRelevo?.().catch(() => undefined);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe('enlaces de punta a punta', () => {
  it('sin emparejar nada, la app ofrece «Enviar una clave» y sigue explicando como emparejar', async () => {
    await pagE.getByRole('button', { name: 'Enviar una clave' }).waitFor({ timeout: ESPERA });
    // como emparejar se explica tras «Conectar este teléfono»
    await pagE.getByRole('button', { name: 'Conectar este teléfono' }).click();
    await pagE.getByRole('heading', { name: 'Este teléfono todavía no está emparejado' }).waitFor({ timeout: ESPERA });
    await pagE.getByRole('button', { name: '‹ Volver' }).click();
    await pagE.getByRole('button', { name: 'Enviar una clave' }).waitFor({ timeout: ESPERA });
    // este relevo no tiene servidor de equipos: la app se lo pregunta al arrancar y no muestra nada de equipos
    const [salud] = await Promise.all([pagE.waitForResponse((r) => r.url().endsWith('/api/salud'), { timeout: ESPERA }), pagE.reload()]);
    expect(await salud.json()).toEqual({ ok: true });
    await pagE.getByRole('button', { name: 'Enviar una clave' }).waitFor({ timeout: ESPERA });
    await pagE.waitForTimeout(500);
    expect(await pagE.getByRole('heading', { name: 'Compañeros de respaldo' }).count()).toBe(0);
    // lo de equipos vive en «Más»: sin servidor de equipos (y sin nada enviado) no hay ni pestanas
    expect(await pagE.getByRole('button', { name: 'Más', exact: true }).count()).toBe(0);
    expect(await pagE.getByText(/equipo o unirme/).count()).toBe(0);
  });

  it('E crea, R ve el codigo, E lo teclea y aprueba, R ve el secreto y S ya no tiene c', async () => {
    const secreto = 'Clave del wifi: Ñandú-42\nsegunda línea';
    const { enlace, id } = await crear(secreto, 'para Santiago');
    await fila('para Santiago').getByText('Nadie lo ha abierto').waitFor({ timeout: ESPERA });
    expect(enDisco(id)!.c).not.toBeNull();

    const pagR = await recibir(enlace, 'R');
    const codigo = await codigoDe(pagR);
    await pagR.getByRole('heading', { name: 'Llama a quien te lo envió y díctale este código' }).waitFor();
    await pagR.getByText('No lo escribas en el mismo chat donde recibiste el enlace.').waitFor();
    // el fragmento salio de la barra
    expect(pagR.url()).toBe(`${ORIGEN}/i/${id}`);

    await abrirSolicitud('para Santiago');
    await pagE.getByText('Navegador (según el servidor)').waitFor();
    await pagE.getByText('Chrome en Android').waitFor();
    await pagE.getByText('El código prueba qué aparato abrió el enlace. Pídelo por llamada, no por el mismo chat donde mandaste el enlace.').waitFor();
    await pagE.locator('.campo-codigo').fill(codigo);
    await pagE.getByRole('button', { name: 'Aprobar', exact: true }).click();

    expect(await secretoDe(pagR)).toBe(secreto);
    await fila('para Santiago').getByText('Abierto y borrado del servidor').waitFor({ timeout: ESPERA });

    // S ya no tiene el cifrado ni lo sirve
    expect(enDisco(id)).toMatchObject({ c: null, nonce: null, fin: 'usada', fallos: 0 });
    expect((await fetch(`http://127.0.0.1:${puertoRelevo}/api/enlaces/${id}`)).status).toBe(404);

    // la pagina de R no guardo nada y el fragmento nunca viajo
    const guardado = await pagR.evaluate(async () => ({
      local: localStorage.length, sesion: sessionStorage.length, cookies: document.cookie, bases: (await indexedDB.databases()).length,
      sw: (await navigator.serviceWorker.getRegistrations()).length,
    }));
    expect(guardado).toEqual({ local: 0, sesion: 0, cookies: '', bases: 0, sw: 0 });
    const fragmento = enlace.slice(enlace.indexOf('#') + 1);
    const [kEnlace, huella] = fragmento.split('.') as [string, string];
    expect(pedidosR.length).toBeGreaterThan(5);
    for (const prohibido of [fragmento, kEnlace, huella]) expect(pedidosR.join('\n')).not.toContain(prohibido);
    await pagR.context().close();
  });

  it('codigo equivocado: cuenta un fallo, R ve «no fue concedida» y al intentar de nuevo si abre', async () => {
    const { enlace, id } = await crear('otra-clave-123', 'para Beto');
    const pagR = await recibir(enlace, 'R2');
    const codigo = await codigoDe(pagR);

    await abrirSolicitud('para Beto');
    await pagE.locator('.campo-codigo').fill(otroCodigo(codigo));
    await pagE.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await pagE.locator('.toast', { hasText: 'El código no coincide. Quedan 4 intentos.' }).waitFor({ timeout: ESPERA });
    await fila('para Beto').getByText('1 de 5 intentos fallidos').waitFor({ timeout: ESPERA });
    await pagR.getByRole('heading', { name: 'La aprobación no fue concedida' }).waitFor({ timeout: ESPERA });
    expect(enDisco(id)).toMatchObject({ fallos: 1, fin: null });
    expect(enDisco(id)!.c).not.toBeNull();

    await pagR.getByRole('button', { name: 'Intentar de nuevo' }).click();
    const nuevo = await codigoDe(pagR);
    await abrirSolicitud('para Beto');
    await pagE.locator('.campo-codigo').fill(nuevo);
    await pagE.getByRole('button', { name: 'Aprobar', exact: true }).click();
    expect(await secretoDe(pagR)).toBe('otra-clave-123');
    expect(enDisco(id)).toMatchObject({ c: null, fin: 'usada', fallos: 1 });
    await pagR.context().close();
  });

  it('enlace filtrado: un segundo navegador no entra, E recibe el aviso y al descartar se puede empezar de nuevo', async () => {
    const { enlace, id } = await crear('clave-filtrada', 'para Carla');
    const uno = await recibir(enlace, 'R3');
    await codigoDe(uno);
    // Chromium anota en la consola cada respuesta 4xx: el 409 de la segunda solicitud y el 404 tras cancelar son a proposito
    const dos = await recibir(enlace, 'R4', [/409/, /404/]);
    await dos.getByRole('heading', { name: 'Este enlace ya se está abriendo en otro lugar' }).waitFor({ timeout: ESPERA });

    await fila('para Carla').getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
    await pagE.getByText('Alguien más intentó abrir este enlace mientras esperabas. Puede que el enlace se haya filtrado.').waitFor({ timeout: ESPERA });
    await pagE.getByRole('button', { name: 'Descartar esta solicitud' }).click();
    await fila('para Carla').getByText('Nadie lo ha abierto').waitFor({ timeout: ESPERA });
    await uno.getByRole('heading', { name: 'La aprobación no fue concedida' }).waitFor({ timeout: ESPERA });
    expect(enDisco(id)).toMatchObject({ fallos: 0, fin: null });

    // E cancela el enlace: S lo borra entero y quien lo tenga ya no puede pedirlo
    await fila('para Carla').getByRole('button', { name: 'Anular el enlace' }).click();
    await pagE.getByRole('button', { name: 'Sí, anular' }).click();
    await fila('para Carla').waitFor({ state: 'detached', timeout: ESPERA });
    expect(enDisco(id)).toBeUndefined();
    await dos.getByRole('button', { name: 'Intentar de nuevo' }).click();
    await dos.getByRole('heading', { name: 'Este enlace ya no está disponible' }).waitFor({ timeout: ESPERA });
    await uno.context().close();
    await dos.context().close();
  });

  it('un enlace incompleto o con otra huella no llega a pedir codigo', async () => {
    const { enlace, id } = await crear('clave-intacta', 'para Dora');
    const corto = await recibir(enlace.slice(0, -3), 'R5');
    await corto.getByRole('heading', { name: 'Este enlace no es válido o está incompleto' }).waitFor({ timeout: ESPERA });
    const ultima = enlace.at(-2) === 'A' ? 'B' : 'A';
    const ajeno = await recibir(`${enlace.slice(0, -2)}${ultima}${enlace.slice(-1)}`, 'R6');
    await ajeno.getByRole('heading', { name: 'Este enlace no se puede abrir' }).waitFor({ timeout: ESPERA });
    expect(await ajeno.locator('p.codigo').count()).toBe(0);
    await pagE.waitForTimeout(1500);
    await fila('para Dora').getByText('Nadie lo ha abierto').waitFor();
    expect(enDisco(id)).toMatchObject({ fallos: 0, fin: null });
    await corto.context().close();
    await ajeno.context().close();
  });

  it('ninguna pagina tuvo errores ni violaciones de CSP', () => {
    expect(errores).toEqual([]);
  });
});
