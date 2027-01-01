// Equipos y aprobadores de respaldo de punta a punta (fase 3), con tres navegadores: la administradora crea el
// equipo e invita; el companero se une y ella lo incorpora; ella crea un enlace y lo nombra respaldo; quien recibe
// abre el enlace y ve el codigo; el RESPALDO lo teclea y aprueba; quien recibe ve el secreto y que lo aprobo un
// respaldo.
//
// El servidor de equipos es de codigo cerrado y no esta en este repositorio. Esta prueba solo corre si la variable
// SANTO_EQUIPOS apunta a su carpeta (se carga su `src/extension.ts` como extension del relevo); si no, se salta.
// La app que se prueba es la construida (pwa/dist). Ver LEEME.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server as ServidorHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { Extension, OpcionesExtension } from '../../relevo/src/extensiones.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { cerrarServidor, certificadoDe, levantarTerminador } from './comun.js';

const CERRADO = process.env.SANTO_EQUIPOS ?? '';
const MODULO = CERRADO === '' ? '' : join(CERRADO, 'src', 'extension.ts');
const hayServidor = MODULO !== '' && existsSync(MODULO);

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const ESPERA = 40_000;
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const SECRETO = 'Clave de la caja: Ñandú-42\nsegunda línea';

let tmp = '';
let cerrarRelevo: (() => Promise<void>) | undefined;
let tls: ServidorHttps | undefined;
let navegador: Browser | undefined;
let ctxA: BrowserContext;
let ctxB: BrowserContext;
let pagA: Page;
let pagB: Page;
let pagR: Page;
let enlaceClave = '';
const errores: string[] = [];
/** Todo lo que salio por la red desde los tres navegadores: URL y cuerpo. */
const pedidos: string[] = [];

function vigilar(p: Page, quien: string, admitidos: RegExp[] = []): void {
  p.on('pageerror', (e) => errores.push(`${quien} pageerror: ${e.message}`));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = `${m.text()} ${m.location().url}`;
    if (!admitidos.some((r) => r.test(t))) errores.push(`${quien} console: ${t}`);
  });
  p.on('request', (r) => pedidos.push(`${r.method()} ${r.url()} ${r.postData() ?? ''}`));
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

const pestana = (p: Page, nombre: RegExp) => p.locator('nav.barra').getByRole('button', { name: nombre });

/** Abre la app y espera a que sepa que el servidor ofrece equipos (aparece la pestana «Más»). Queda en Inicio. */
const aPortada = async (p: Page): Promise<void> => {
  await p.goto(`${ORIGEN}/app/`);
  await pestana(p, /^Más$/).waitFor({ timeout: ESPERA });
};

/** La pestana «Más», donde viven los companeros de respaldo. */
const aMas = async (p: Page): Promise<void> => {
  await pestana(p, /^Más$/).click({ timeout: ESPERA });
  await p.getByRole('heading', { name: 'Compañeros de respaldo' }).waitFor({ timeout: ESPERA });
};

describe.skipIf(!hayServidor)('equipos y aprobadores de respaldo de punta a punta', () => {
  beforeAll(async () => {
    expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'recibir.js'))).toBe(true);
    expect(existsSync(CHROMIUM)).toBe(true);
    tmp = mkdtempSync(join(tmpdir(), 'santo-e2e-respaldo-'));
    const modulo = (await import(/* @vite-ignore */ pathToFileURL(MODULO).href)) as { crearExtension(o: OpcionesExtension): Extension };
    let puertoRelevo = 0;
    for (let intento = 0; ; intento++) {
      puertoRelevo = 20000 + Math.floor(Math.random() * 20000);
      const x = crearRelevo({
        datos: join(tmp, 'buzones.json'), puerto: puertoRelevo, dirPwa: DIST, enlaces: join(tmp, 'enlaces.json'),
        // las tres personas salen de la misma IP: el tope de solicitudes por minuto se sube
        topesEnlaces: { solicitudesPorIpMin: 1000 },
        extensiones: [modulo.crearExtension({ env: { EQUIPOS_DATOS: join(tmp, 'equipos') } })],
      });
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
    ctxA = await navegador.newContext();
    ctxB = await navegador.newContext();
    pagA = await ctxA.newPage();
    vigilar(pagA, 'Ana');
    pagB = await ctxB.newPage();
    // mientras Beto espera a que lo incorporen, el servidor le contesta 404 a proposito (no dice si el equipo existe)
    vigilar(pagB, 'Beto', [/status of 404.*\/api\/equipos\/[A-Za-z0-9_-]{22}\/nominas\?desde=1$/]);
  });

  afterAll(async () => {
    await navegador?.close().catch(() => undefined);
    await cerrarServidor(tls);
    await cerrarRelevo?.().catch(() => undefined);
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it('1. la administradora crea el equipo y la invitacion viaja por un enlace', async () => {
    await aPortada(pagA);
    await aMas(pagA);
    await pagA.getByRole('button', { name: 'Crear un equipo o unirme a uno' }).click();
    await pagA.locator('.campo-nombre').fill('Ana');
    await pagA.getByRole('button', { name: 'Crear un equipo', exact: true }).click();
    await pagA.getByRole('heading', { name: 'Mi equipo' }).waitFor({ timeout: ESPERA });
    await pagA.locator('li.miembro', { hasText: 'Ana (tú)' }).getByText('Administrador').waitFor({ timeout: ESPERA });
    // el plan y sus topes se muestran como los dijo el servidor
    await pagA.locator('.plan').getByText(/^Plan: /).waitFor();

    await pagA.getByRole('button', { name: 'Invitar a alguien' }).click();
    await pagA.getByRole('heading', { name: 'Invitación creada' }).waitFor({ timeout: ESPERA });
    const enlace = (await pagA.locator('.enlace-creado').textContent()) ?? '';
    expect(enlace).toMatch(/^https:\/\/app\.santoysena\.app\/i\/[A-Za-z0-9_-]{22}#/);
    await pagA.getByRole('button', { name: 'Ir a mis enlaces' }).click();
    await pagA.getByRole('button', { name: 'Sí, salir' }).click();

    // Beto abre el enlace en su navegador; Ana aprueba con el codigo, como cualquier enlace
    const inv = await ctxB.newPage();
    vigilar(inv, 'Beto (invitacion)');
    await inv.goto(enlace);
    const codigo = await codigoDe(inv);
    await pagA.locator('li.enlace', { hasText: 'Invitación al equipo' }).getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
    await pagA.locator('.campo-codigo').fill(codigo);
    await pagA.getByRole('button', { name: 'Aprobar', exact: true }).click();
    await inv.locator('.es-invitacion').waitFor({ timeout: ESPERA });
    const invitacion = await secretoDe(inv);
    expect(invitacion).toMatch(/^sys-equipo\.1\./);
    await inv.close();

    // Beto pega la invitacion en su app y queda esperando a la administradora
    await aPortada(pagB);
    await aMas(pagB);
    await pagB.getByRole('button', { name: 'Crear un equipo o unirme a uno' }).click();
    await pagB.locator('.campo-nombre').fill('Beto');
    await pagB.locator('.campo-invitacion').fill(invitacion);
    await pagB.getByRole('button', { name: 'Unirme con la invitación' }).click();
    await pagB.getByText('Falta que un administrador del equipo te incorpore').waitFor({ timeout: ESPERA });
  });

  it('2. la administradora ve el alta con el nombre y lo incorpora; el companero ve la lista verificada', async () => {
    await aPortada(pagA);
    // el alta se anuncia en Inicio y en «Más»
    await pagA.getByText('1 persona quiere entrar a tu grupo').waitFor({ timeout: ESPERA });
    await aMas(pagA);
    await pagA.getByText('Hay 1 persona esperando para entrar al equipo.').waitFor({ timeout: ESPERA });
    await pagA.getByRole('button', { name: 'Mi equipo (1)' }).click();
    const alta = pagA.locator('li.alta', { hasText: 'Beto' });
    await alta.getByRole('button', { name: 'Incorporar' }).click({ timeout: ESPERA });
    await pagA.getByRole('button', { name: 'Sí, incorporar' }).click();
    await pagA.locator('li.miembro', { hasText: 'Beto' }).getByText('Miembro').waitFor({ timeout: ESPERA });

    await pagB.getByRole('button', { name: 'Volver a comprobar' }).click();
    await pagB.locator('li.miembro', { hasText: 'Beto (tú)' }).waitFor({ timeout: ESPERA });
    await pagB.locator('li.miembro', { hasText: 'Ana' }).getByText('Administrador').waitFor();
    // quien no administra no tiene las acciones de administrar
    expect(await pagB.getByRole('button', { name: 'Invitar a alguien' }).count()).toBe(0);
  });

  it('3. la administradora crea un enlace y nombra respaldo a su companero', async () => {
    await aPortada(pagA);
    await pagA.getByRole('button', { name: 'Enviar una clave' }).click();
    await pagA.locator('.campo-secreto').fill(SECRETO);
    await pagA.locator('.campo-nota').fill('para el contador');
    // apagado por omision
    expect(await pagA.locator('.campo-respaldo').isChecked()).toBe(false);
    expect(await pagA.locator('.respaldos').isVisible()).toBe(false);
    await pagA.locator('.campo-respaldo').check();
    await pagA.getByText('Un respaldo es una persona más que puede aprobar este enlace').waitFor();
    await pagA.getByText('el servidor lleva la cuenta de los intentos').waitFor();
    await pagA.locator('label.casilla', { hasText: 'Beto' }).locator('input').check();
    await pagA.getByRole('button', { name: 'Crear el enlace' }).click();
    const caja = pagA.locator('.enlace-creado');
    await caja.waitFor({ timeout: ESPERA });
    enlaceClave = (await caja.textContent()) ?? '';
    await pagA.getByRole('button', { name: 'Ir a mis enlaces' }).click();
    await pagA.getByRole('button', { name: 'Sí, salir' }).click();
    await pagA.locator('li.enlace', { hasText: 'para el contador' }).getByText('Puede aprobarlo 1 compañero de respaldo').waitFor({ timeout: ESPERA });
    // Ana no esta disponible: cierra la app
    await pagA.close();

    // a Beto le aparece el enlace de Ana, sin nada de su contenido
    await aPortada(pagB);
    await aMas(pagB);
    await pagB.getByRole('button', { name: 'Enlaces de mis compañeros (1)' }).click({ timeout: ESPERA });
    await pagB.locator('li.custodia', { hasText: 'Enlace de Ana' }).getByText('Nadie lo ha abierto').waitFor({ timeout: ESPERA });
  });

  it('4. quien recibe abre y ve el codigo; el RESPALDO lo teclea y aprueba; quien recibe ve el secreto y quien aprobo', async () => {
    const ctxR = await navegador!.newContext({ userAgent: UA_ANDROID });
    pagR = await ctxR.newPage();
    vigilar(pagR, 'R');
    await pagR.goto(enlaceClave);
    await pagR.getByText('Esperando su teléfono…').waitFor({ timeout: ESPERA });

    const fila = pagB.locator('li.custodia', { hasText: 'Enlace de Ana' });
    await fila.getByRole('button', { name: 'Atender' }).click({ timeout: ESPERA });
    // la misma pantalla de aprobar de quien envia, diciendo por quien
    // junto al nombre va la huella corta de la llave de quien envio
    await pagB.getByText(/Vas a aprobar por Ana \(llave [0-9A-F]{4} [0-9A-F]{4}\)\./).waitFor({ timeout: ESPERA });
    await pagB.getByRole('heading', { name: 'Alguien abrió un enlace de Ana' }).waitFor();
    await pagB.getByText('Chrome en Android').waitFor();

    const codigo = await codigoDe(pagR);
    await pagB.locator('.campo-codigo').fill(codigo, { timeout: ESPERA });
    await pagB.getByRole('button', { name: 'Aprobar', exact: true }).click();

    await pagR.locator('.por-respaldo').waitFor({ timeout: ESPERA });
    expect(await pagR.locator('.por-respaldo').textContent()).toBe('Aprobado por un respaldo de quien te lo envió');
    expect(await secretoDe(pagR)).toBe(SECRETO);
    // al respaldo ya no le queda nada de ese enlace
    await pagB.getByText('Ningún compañero te ha nombrado respaldo de un enlace.').waitFor({ timeout: ESPERA });
  });

  it('5. quien envio lo ve en su lista al volver, y la auditoria dice quien aprobo (nunca que)', async () => {
    pagA = await ctxA.newPage();
    vigilar(pagA, 'Ana');
    await aPortada(pagA);
    await pestana(pagA, /^Enviar$/).click();
    await pagA.locator('li.enlace', { hasText: 'para el contador' }).getByText('Abierto con la aprobación de un respaldo y borrado del servidor').waitFor({ timeout: ESPERA });
    await aMas(pagA);
    await pagA.getByRole('button', { name: 'Mi equipo (2)' }).click();
    await pagA.getByRole('button', { name: 'Ver la auditoría' }).click({ timeout: ESPERA });
    const aprobacion = pagA.locator('li.registro', { hasText: 'Aprobó un enlace' }).first();
    await aprobacion.waitFor({ timeout: ESPERA });
    expect(await aprobacion.textContent()).toContain('Beto');
    await pagA.locator('li.registro', { hasText: 'Nombró un respaldo para un enlace' }).getByText('Ana → Beto').waitFor();
    await pagA.getByRole('button', { name: 'Exportar (CSV)' }).waitFor();
  });

  it('6. ni el secreto ni los nombres salieron por la red, y ninguna pagina tuvo errores ni violaciones de CSP', () => {
    const todo = pedidos.join('\n');
    for (const texto of ['Ñandú', 'andú-42', 'segunda línea', 'para el contador', 'Beto', '"Ana"']) expect(todo).not.toContain(texto);
    expect(pedidos.some((p) => /\/api\/equipos\/[A-Za-z0-9_-]{22}\/respaldo\/[A-Za-z0-9_-]{22}\/aprobacion/.test(p))).toBe(true);
    expect(errores).toEqual([]);
  });
});
