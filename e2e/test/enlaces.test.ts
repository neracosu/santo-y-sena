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
import { aprobarConCodigo, enlaceDeLaPantalla, salirSinEnviar, secretoDe as secretoEn } from './pantallas.js';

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

/** E llena «¿Qué quieres mandar?», desde Inicio o desde su lista, y queda en «Tu enlace está listo». */
async function llenarYCrear(secreto: string, nota: string): Promise<void> {
  const otra = pagE.getByRole('button', { name: 'Mandar otra cosa' });
  await ((await otra.count()) > 0 ? otra : pagE.getByRole('button', { name: 'Enviar una clave' })).click();
  await pagE.getByRole('heading', { name: '¿Qué quieres mandar?' }).waitFor({ timeout: ESPERA });
  await pagE.locator('.campo-secreto').fill(secreto);
  // el nombre va plegado en «Más opciones»
  expect(await pagE.locator('.campo-nota').isVisible()).toBe(false);
  await pagE.locator('.mas-opciones summary').click();
  await pagE.locator('.campo-nota').fill(nota);
  await pagE.getByRole('button', { name: 'Crear enlace', exact: true }).click();
  await pagE.getByRole('heading', { name: 'Tu enlace está listo' }).waitFor({ timeout: ESPERA });
}

/** E crea un enlace, lo lee de la pantalla y sale a su lista sin enviarlo. */
async function crear(secreto: string, nota: string): Promise<{ enlace: string; id: string }> {
  await llenarYCrear(secreto, nota);
  const r = await enlaceDeLaPantalla(pagE, ESPERA);
  await salirSinEnviar(pagE, ESPERA);
  return r;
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

const secretoDe = (p: Page): Promise<string> => secretoEn(p, ESPERA);

/** Lo que S tiene guardado de esa invitacion. */
function enDisco(id: string): { c: string | null; nonce: string | null; fallos: number; fin: string | null } | undefined {
  const j = JSON.parse(readFileSync(archivo, 'utf8')) as { invitaciones: Record<string, { c: string | null; nonce: string | null; fallos: number; fin: string | null }> };
  return j.invitaciones[id];
}

const PEDIR_OTRO = 'Hola. El enlace que me mandaste por Santo y Seña ya no sirve. ¿Me puedes mandar uno nuevo?';

/** La plantilla de error de quien recibe: un solo boton destacado, que copia el mensaje para pedir otro enlace. */
async function plantillaDeError(p: Page): Promise<void> {
  expect(await p.locator('section p.lede').count()).toBe(1);
  expect(await p.locator('button[class="btn"]').allTextContents()).toEqual(['Copiar mensaje para pedir otro enlace']);
  await p.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      configurable: true, value: async (t: string) => { (window as unknown as { copiado: string }).copiado = t; },
    });
  });
  await p.getByRole('button', { name: 'Copiar mensaje para pedir otro enlace' }).click();
  await p.getByRole('button', { name: 'Copiado. Pégalo en el chat con quien te lo mandó.' }).waitFor({ timeout: ESPERA });
  expect(await p.evaluate(() => (window as unknown as { copiado: string }).copiado)).toBe(PEDIR_OTRO);
}

/**
 * Cambia en la pagina de E el portapapeles (y, segun `conCompartir`, la hoja de compartir) por unos que anotan lo que
 * reciben: el Chromium sin ventana no trae hoja de compartir.
 */
async function anotarLoQueSale(conCompartir: boolean): Promise<() => Promise<string[]>> {
  await pagE.evaluate((compartir) => {
    const salio: string[] = [];
    (window as unknown as { salio: string[] }).salio = salio;
    Object.defineProperty(navigator, 'share', {
      configurable: true, value: compartir ? async (d: { text: string }) => { salio.push(d.text); } : undefined,
    });
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (t: string) => { salio.push(t); } });
  }, conCompartir);
  return () => pagE.evaluate(() => (window as unknown as { salio: string[] }).salio);
}

async function dejarDeAnotar(): Promise<void> {
  await pagE.evaluate(() => {
    delete (navigator as unknown as { share?: unknown }).share;
    delete (navigator.clipboard as unknown as { writeText?: unknown }).writeText;
  });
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
  it('sin conectar nada, la app ofrece «Enviar una clave» y sigue explicando como conectar', async () => {
    await pagE.getByRole('button', { name: 'Enviar una clave' }).waitFor({ timeout: ESPERA });
    // como conectar se explica tras «Conectar este teléfono»
    await pagE.getByRole('button', { name: 'Conectar este teléfono' }).click();
    await pagE.getByRole('heading', { name: 'Necesitas el código QR de tu servidor' }).waitFor({ timeout: ESPERA });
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
    await fila('para Santiago').getByText('Todavía nadie lo ha abierto').waitFor({ timeout: ESPERA });
    expect(enDisco(id)!.c).not.toBeNull();

    const pagR = await recibir(enlace, 'R');
    const codigo = await codigoDe(pagR);
    await pagR.getByRole('heading', { name: 'Llama a quien te lo mandó y díctale este código' }).waitFor();
    await pagR.getByText('Díctaselo de viva voz: no lo mandes por chat.').waitFor();
    // el fragmento salio de la barra
    expect(pagR.url()).toBe(`${ORIGEN}/i/${id}`);

    await abrirSolicitud('para Santiago');
    await pagE.getByRole('heading', { name: 'Ya abrieron tu enlace' }).waitFor();
    await pagE.getByText('Chrome en Android (dato sin confirmar)').waitFor();
    await pagE.getByText('Escribe el código que te dicte por teléfono. Si no te ha llamado, no apruebes.').waitFor();
    await pagE.getByText('Si te lo manda por chat, no lo aceptes: pídeselo de viva voz.').waitFor();
    const aprobar = pagE.getByRole('button', { name: 'Aprobar y entregar', exact: true });
    expect(await aprobar.isDisabled()).toBe(true);
    await pagE.locator('.campo-codigo').fill(codigo);
    expect((await pagE.locator('.digito').allTextContents()).join('')).toBe(codigo);
    await aprobar.click();

    // el resultado se queda hasta «Listo», sin afirmar todavia «Entregado»
    await pagE.getByRole('heading', { name: 'Aprobado', exact: true }).waitFor({ timeout: ESPERA });
    await pagE.getByText('La otra persona ya puede verlo. Cuando termine de abrirlo, en «Mis enlaces» dirá «Entregado».').waitFor();
    expect(await secretoDe(pagR)).toBe(secreto);
    // el «atras» del navegador no vuelve al codigo
    await pagE.goBack();
    await pagE.getByRole('heading', { name: 'Mis enlaces' }).waitFor({ timeout: ESPERA });
    expect(await pagE.locator('.campo-codigo').count()).toBe(0);
    expect(await pagE.getByRole('heading', { name: 'Ya abrieron tu enlace' }).count()).toBe(0);
    await fila('para Santiago').getByText('Entregado', { exact: true }).waitFor({ timeout: ESPERA });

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

  it('codigo equivocado: cuenta un fallo, R ve «No te lo entregaron» y al intentar de nuevo si abre', async () => {
    const { enlace, id } = await crear('otra-clave-123', 'para Beto');
    const pagR = await recibir(enlace, 'R2');
    const codigo = await codigoDe(pagR);

    await abrirSolicitud('para Beto');
    await pagE.locator('.campo-codigo').fill(otroCodigo(codigo));
    await pagE.getByRole('button', { name: 'Aprobar y entregar', exact: true }).click();
    await pagE.locator('.toast', { hasText: 'El código no coincide. Quedan 4 intentos.' }).waitFor({ timeout: ESPERA });
    await fila('para Beto').getByText('1 de 5 intentos fallidos').waitFor({ timeout: ESPERA });
    await pagR.getByRole('heading', { name: 'No te lo entregaron' }).waitFor({ timeout: ESPERA });
    expect(enDisco(id)).toMatchObject({ fallos: 1, fin: null });
    expect(enDisco(id)!.c).not.toBeNull();

    await pagR.getByRole('button', { name: 'Intentar de nuevo' }).click();
    const nuevo = await codigoDe(pagR);
    await abrirSolicitud('para Beto');
    await aprobarConCodigo(pagE, nuevo, ESPERA);
    expect(await secretoDe(pagR)).toBe('otra-clave-123');
    expect(enDisco(id)).toMatchObject({ c: null, fin: 'usada', fallos: 1 });
    await pagR.context().close();
  });

  it('dos aparatos: sale su pantalla sola, «Pedirle que lo abra de nuevo» la limpia y al anular ya no sirve', async () => {
    const { enlace, id } = await crear('clave-filtrada', 'para Carla');
    // Chromium anota en la consola cada respuesta 4xx: el 409 de la segunda solicitud y el 404 tras cancelar son a proposito
    const uno = await recibir(enlace, 'R3', [/404/]);
    await codigoDe(uno);
    const dos = await recibir(enlace, 'R4', [/409/, /404/]);
    await dos.getByRole('heading', { name: 'Este enlace ya se está abriendo en otro lado' }).waitFor({ timeout: ESPERA });
    expect(await dos.locator('button[class="btn"]').allTextContents()).toEqual(['Intentar de nuevo']);

    const aviso = pagE.getByRole('heading', { name: 'Dos aparatos intentaron abrir este enlace' });
    await fila('para Carla').getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
    await aviso.waitFor({ timeout: ESPERA });
    // sola: sin codigo ni boton de aprobar, y lo destacado es anular
    await pagE.getByText('Puede que el enlace le haya llegado a otra persona.').waitFor();
    expect(await pagE.locator('.campo-codigo').count()).toBe(0);
    expect(await pagE.getByRole('button', { name: 'Aprobar y entregar' }).count()).toBe(0);
    expect(await pagE.locator('section button[class="btn"]').allTextContents()).toEqual(['Anular el enlace']);
    await pagE.getByRole('button', { name: 'Seguir: estoy hablando con la persona correcta' }).click();
    await pagE.getByRole('heading', { name: 'Ya abrieron tu enlace' }).waitFor();
    await pagE.getByRole('button', { name: 'Pedirle que lo abra de nuevo' }).click();
    await pagE.locator('.toast', { hasText: 'Listo. Cuando lo abra de nuevo, lo verás en «Mis enlaces».' }).waitFor({ timeout: ESPERA });
    await fila('para Carla').getByText('Todavía nadie lo ha abierto').waitFor({ timeout: ESPERA });
    await uno.getByRole('heading', { name: 'No te lo entregaron' }).waitFor({ timeout: ESPERA });
    expect(enDisco(id)).toMatchObject({ fallos: 0, fin: null });

    // la marca quedo limpia: el siguiente intento entra por la pantalla normal
    await uno.getByRole('button', { name: 'Intentar de nuevo' }).click();
    await codigoDe(uno);
    await abrirSolicitud('para Carla');
    expect(await aviso.count()).toBe(0);
    await pagE.getByRole('button', { name: '‹ Volver' }).click();

    // E anula el enlace: S lo borra entero y quien lo tenga ya no puede pedirlo
    await fila('para Carla').getByRole('button', { name: 'Anular el enlace' }).click();
    await pagE.getByRole('button', { name: 'Sí, anular' }).click();
    await fila('para Carla').waitFor({ state: 'detached', timeout: ESPERA });
    expect(enDisco(id)).toBeUndefined();
    await dos.getByRole('button', { name: 'Intentar de nuevo' }).click();
    await dos.getByRole('heading', { name: 'Este enlace ya no sirve' }).waitFor({ timeout: ESPERA });
    await plantillaDeError(dos);
    await uno.context().close();
    await dos.context().close();
  });

  it('un enlace incompleto o con otra huella no llega a pedir codigo', async () => {
    const { enlace, id } = await crear('clave-intacta', 'para Dora');
    const corto = await recibir(enlace.slice(0, -3), 'R5');
    await corto.getByRole('heading', { name: 'Este enlace está incompleto' }).waitFor({ timeout: ESPERA });
    const ultima = enlace.at(-2) === 'A' ? 'B' : 'A';
    const ajeno = await recibir(`${enlace.slice(0, -2)}${ultima}${enlace.slice(-1)}`, 'R6');
    await ajeno.getByRole('heading', { name: 'Este enlace no se puede abrir' }).waitFor({ timeout: ESPERA });
    expect(await ajeno.locator('p.codigo').count()).toBe(0);
    await plantillaDeError(corto);
    await plantillaDeError(ajeno);
    await pagE.waitForTimeout(1500);
    await fila('para Dora').getByText('Todavía nadie lo ha abierto').waitFor();
    expect(enDisco(id)).toMatchObject({ fallos: 0, fin: null });
    await corto.context().close();
    await ajeno.context().close();
  });

  it('con hoja de compartir: sale el mensaje con el enlace al final, y «Ver completo» muestra la direccion', async () => {
    const salio = await anotarLoQueSale(true);
    await llenarYCrear('clave-compartida', 'nombre que no viaja');
    const { enlace } = await enlaceDeLaPantalla(pagE, ESPERA);
    await pagE.getByRole('button', { name: 'Ver menos', exact: true }).click();
    expect(await pagE.locator('p.ruta').textContent()).not.toContain('#');

    await pagE.getByRole('button', { name: 'Enviar por WhatsApp u otra app' }).click();
    await pagE.getByRole('button', { name: 'Copiar enlace', exact: true }).click();
    await pagE.getByRole('button', { name: 'Copiado', exact: true }).waitFor();
    const [compartido, copiado] = await salio();
    expect(compartido!.startsWith('Te mando algo privado por Santo y Seña.\n')).toBe(true);
    expect(compartido!.endsWith(`\n\n${enlace}`)).toBe(true);
    expect(compartido).not.toContain('nombre que no viaja');
    expect(copiado).toBe(compartido);

    // lo que la persona cambie en el mensaje es lo que sale, con el enlace al final
    await pagE.getByText('Ver o cambiar el mensaje').click();
    await pagE.locator('.campo-acompanante').fill('Hola, soy yo.');
    await pagE.getByRole('button', { name: 'Enviar por WhatsApp u otra app' }).click();
    await expect.poll(async () => (await salio()).at(-1)).toBe(`Hola, soy yo.\n\n${enlace}`);

    // ya se mando: salir no pregunta
    await pagE.getByRole('button', { name: 'Listo, ya lo mandé' }).click();
    await pagE.getByRole('heading', { name: 'Mis enlaces' }).waitFor({ timeout: ESPERA });
    await dejarDeAnotar();
  });

  it('sin hoja de compartir: «Copiar enlace con mensaje» y «Copiar solo el enlace»', async () => {
    const salio = await anotarLoQueSale(false);
    await llenarYCrear('clave-copiada', 'otro nombre privado');
    expect(await pagE.getByRole('button', { name: 'Enviar por WhatsApp u otra app' }).count()).toBe(0);
    await pagE.getByRole('button', { name: 'Copiar enlace con mensaje' }).click();
    await pagE.getByRole('button', { name: 'Copiar solo el enlace' }).click();
    await expect.poll(async () => (await salio()).length).toBe(2);
    const [conMensaje, solo] = await salio();
    const { enlace } = await enlaceDeLaPantalla(pagE, ESPERA);
    expect(solo).toBe(enlace);
    expect(conMensaje!.startsWith('Te mando algo privado por Santo y Seña.\n')).toBe(true);
    expect(conMensaje!.endsWith(`\n\n${enlace}`)).toBe(true);
    expect(conMensaje).not.toContain('otro nombre privado');
    await pagE.getByRole('button', { name: 'Listo, ya lo mandé' }).click();
    await pagE.getByRole('heading', { name: 'Mis enlaces' }).waitFor({ timeout: ESPERA });
    await dejarDeAnotar();
  });

  it('quien recibe lee la presentacion antes del codigo, tambien mientras el programa no ha cargado', async () => {
    const { enlace } = await crear('clave-presentada', 'para Elena');
    const ctx = await navegador!.newContext({ userAgent: UA_ANDROID });
    const p = await ctx.newPage();
    vigilar(p, 'R7');
    let soltarPrograma!: () => void;
    let soltarRelevo!: () => void;
    const programa = new Promise<void>((ok) => (soltarPrograma = ok));
    const relevo = new Promise<void>((ok) => (soltarRelevo = ok));
    let preguntas = 0;
    await p.route('**/app/recibir.js', async (r) => { await programa; await r.continue(); });
    await p.route('**/api/enlaces/**', async (r) => { preguntas++; await relevo; await r.continue(); });

    const presentada = async (): Promise<void> => {
      await p.getByRole('heading', { name: 'Alguien te mandó algo privado' }).waitFor({ timeout: ESPERA });
      expect(await p.locator('ol.pasos li').allTextContents()).toEqual([
        'Esperas un código de 4 números', 'Llamas a quien te lo mandó y se lo dictas', 'Aparece lo que te mandó',
      ]);
      await p.getByText('Nunca te vamos a pedir una contraseña.').waitFor();
      await p.getByText('¿No sabes quién te lo mandó? No sigas.').waitFor();
      expect(await p.locator('p.codigo').count()).toBe(0);
    };
    await p.goto(enlace, { waitUntil: 'commit' });
    await presentada();
    expect(preguntas).toBe(0);
    soltarPrograma();
    await expect.poll(() => preguntas, { timeout: ESPERA }).toBeGreaterThan(0);
    await presentada();
    soltarRelevo();
    await codigoDe(p);
    expect(await p.title()).toBe('Santo y Seña · Alguien te mandó algo privado');
    await ctx.close();
  });

  it('ninguna pagina tuvo errores ni violaciones de CSP', () => {
    expect(errores).toEqual([]);
  });
});
