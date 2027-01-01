// Archivos adjuntos en los enlaces persona a persona, de punta a punta: el relevo real (relevo/src) con archivos
// encendidos sirve la PWA construida (pwa/dist) y un Chromium sin ventana hace de quien envia y de quien recibe, en
// contextos separados. El caso con pase carga el servidor de equipos, que es cerrado: solo corre si SANTO_EQUIPOS
// apunta a su carpeta. Ver LEEME.md.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as ServidorHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Download, type Page, type Route } from 'playwright-core';
import { emitirPase } from '../../nucleo/src/equipos.js';
import { b64u, deB64u, firmaNueva } from '../../nucleo/src/primitivas.js';
import type { Extension, OpcionesExtension } from '../../relevo/src/extensiones.js';
import { ejecutar } from '../../relevo/src/operador.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { cerrarServidor, certificadoDe, levantarTerminador } from './comun.js';
import { aprobarConCodigo, enlaceDeLaPantalla, salirSinEnviar } from './pantallas.js';

const CERRADO = process.env.SANTO_EQUIPOS ?? '';
const MODULO = CERRADO === '' ? '' : join(CERRADO, 'src', 'extension.ts');
const hayServidor = MODULO !== '' && existsSync(MODULO);

const CHROMIUM = join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1243/chrome-linux64/chrome');
const DIST = fileURLToPath(new URL('../../pwa/dist', import.meta.url));
const ORIGEN = 'https://app.santoysena.app';
const ESPERA = 60_000;
/** Subir o bajar 12 MiB (48 trozos, cada uno con su fsync) con el servidor cargado. */
const ESPERA_GRANDE = 150_000;
const MIB = 1_048_576;
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const TEXTO_NO_COINCIDE = 'El archivo no coincide con el que te mandaron. No se guardó nada.';
/** El PUT de cualquier trozo. */
const RUTA_TROZO = /\/api\/enlaces\/[A-Za-z0-9_-]{22}\/archivo\/\d+$/;

interface Archivo { name: string; mimeType: string; buffer: Buffer }
const archivoDe = (name: string, buffer: Buffer, mimeType = 'application/octet-stream'): Archivo => ({ name, mimeType, buffer });
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

// ---------- lo que se anota de todas las paginas, para los dos ultimos casos ----------

const errores: string[] = [];
let paginasVigiladas = 0;
/** Todo lo que los navegadores de quienes reciben mandaron por la red: URL, cuerpo y cabeceras. */
const pedidosR: string[] = [];
/** De esos, los POST que llevaban cuerpo: que de verdad se ven los cuerpos, y no solo las URL. */
const cuerposR: Array<{ url: string; cuerpo: string }> = [];
/** Lo que no puede salir de ahi: los fragmentos de los enlaces y los nombres de los archivos. */
const enlacesAbiertos: string[] = [];
const nombresEnviados: string[] = [];

/** `admitidos`: los errores de consola («texto url») que ese caso provoca a proposito. */
async function vigilar(p: Page, quien: string, admitidos: RegExp[] = []): Promise<void> {
  paginasVigiladas++;
  p.on('pageerror', (e) => errores.push(`${quien} pageerror: ${e.message}`));
  p.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = `${m.text()} ${m.location().url}`;
    if (!admitidos.some((r) => r.test(t))) errores.push(`${quien} console: ${t}`);
  });
  await p.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => console.error(`securitypolicyviolation ${e.violatedDirective} ${e.blockedURI}`));
  });
}

// ---------- las piezas reales ----------

interface Puesto {
  tmp: string;
  /** la carpeta de los trozos: <archivos>/<id>/<n> */
  archivos: string;
  puertoRelevo: number;
  navegador: Browser;
  /** quien envia */
  ctxE: BrowserContext;
  cerrar(): Promise<void>;
}

async function levantar(extensiones?: (tmp: string) => Promise<Extension[]>): Promise<Puesto> {
  expect(existsSync(join(DIST, 'index.html')) && existsSync(join(DIST, 'recibir.js'))).toBe(true);
  expect(existsSync(CHROMIUM)).toBe(true);
  const tmp = mkdtempSync(join(tmpdir(), 'santo-e2e-archivos-'));
  const archivos = join(tmp, 'archivos');
  let cerrarRelevo: (() => Promise<void>) | undefined;
  let tls: ServidorHttps | undefined;
  let navegador: Browser | undefined;
  const cerrar = async (): Promise<void> => {
    await navegador?.close().catch(() => undefined);
    await cerrarServidor(tls);
    await cerrarRelevo?.().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  };
  try {
    let puertoRelevo = 0;
    for (let intento = 0; ; intento++) {
      puertoRelevo = 20000 + Math.floor(Math.random() * 20000);
      const x = crearRelevo({
        datos: join(tmp, 'buzones.json'), puerto: puertoRelevo, dirPwa: DIST, enlaces: join(tmp, 'enlaces.json'), archivos,
        // todas las personas salen de la misma IP: se suben los topes de ritmo por IP. Los de tamano, los de siempre
        topesEnlaces: { solicitudesPorIpMin: 1000, creacionesPorIpHora: 1000 },
        topesArchivos: { porIpHora: 1000 },
        ...(extensiones ? { extensiones: await extensiones(tmp) } : {}),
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
    return { tmp, archivos, puertoRelevo, navegador, ctxE: await navegador.newContext(), cerrar };
  } catch (e) {
    await cerrar();
    throw e;
  }
}

/** Lo que S tiene guardado de cada enlace. */
interface EnDisco {
  c: string | null;
  fin: string | null;
  acusada: string | null;
  archivo?: { trozos: number; bytes: number; completo: boolean; cuenta: string | null };
}
function enDisco(s: Puesto): Record<string, EnDisco> {
  const ruta = join(s.tmp, 'enlaces.json');
  return existsSync(ruta) ? (JSON.parse(readFileSync(ruta, 'utf8')) as { invitaciones: Record<string, EnDisco> }).invitaciones : {};
}
const trozosEnDisco = (s: Puesto, id: string): string[] => (existsSync(join(s.archivos, id)) ? readdirSync(join(s.archivos, id)).sort() : []);
/** Todo lo que hay en S: si una subida no dejo nada, es igual que antes de empezarla. */
const todoEnS = (s: Puesto): { enlaces: string[]; carpetas: string[] } => ({ enlaces: Object.keys(enDisco(s)).sort(), carpetas: readdirSync(s.archivos).sort() });

// ---------- quien envia ----------

/** La pestana «Archivo» sale cuando llega el tope; dentro queda el boton de adjuntar. */
async function pestanaArchivo(p: Page): Promise<void> {
  await p.getByRole('tab', { name: 'Archivo' }).click({ timeout: ESPERA });
  await p.getByRole('button', { name: 'Adjuntar un archivo' }).waitFor({ timeout: ESPERA });
}

/** Quien envia abre la app (misma identidad, pagina nueva) y queda en el formulario, con el boton de adjuntar a la vista. */
async function abrirFormulario(s: Puesto, quien: string, admitidos: RegExp[] = []): Promise<Page> {
  const p = await s.ctxE.newPage();
  await vigilar(p, quien, admitidos);
  await p.goto(`${ORIGEN}/app/`);
  await p.getByRole('button', { name: 'Enviar una clave' }).click({ timeout: ESPERA });
  await pestanaArchivo(p);
  return p;
}

const botonCrear = (p: Page) => p.getByRole('button', { name: 'Crear enlace', exact: true });

async function llenar(p: Page, a: Archivo, etiqueta: string, nota = ''): Promise<void> {
  nombresEnviados.push(a.name);
  await p.locator('.campo-archivo').setInputFiles(a);
  await p.locator('.archivo-elegido .t', { hasText: a.name }).waitFor();
  // el mensaje y el nombre van plegados en «Más opciones»
  await p.locator('.mas-opciones summary').click();
  await p.locator('.campo-mensaje').fill(nota);
  await p.locator('.campo-nota').fill(etiqueta);
}

/** Espera a que la subida termine y pasa a la lista. Devuelve el enlace que la app muestra. */
async function enlaceCreado(p: Page, espera = ESPERA): Promise<{ enlace: string; id: string }> {
  const r = await enlaceDeLaPantalla(p, espera);
  await salirSinEnviar(p, ESPERA);
  return r;
}

const fila = (p: Page, etiqueta: string) => p.locator('li.enlace', { hasText: etiqueta });

/** Detiene los PUT de los trozos desde `desde` en adelante, y espera a que la subida este ahi. */
async function detenerSubida(p: Page, desde: number): Promise<{ detenida: () => Promise<void>; soltar: () => Promise<void>; seguir: () => Promise<void> }> {
  const retenidos: Route[] = [];
  let libre = false;
  const manejador = async (r: Route): Promise<void> => {
    if (libre || Number(r.request().url().split('/').pop()) < desde) return r.continue();
    retenidos.push(r);
  };
  await p.route(RUTA_TROZO, manejador);
  return {
    detenida: async () => {
      await p.locator(`section.subiendo progress.avance[value="${desde}"]`).waitFor({ timeout: ESPERA });
      await expect.poll(() => retenidos.length, { timeout: ESPERA }).toBe(1);
    },
    soltar: async () => {
      await p.unroute(RUTA_TROZO, manejador);
      // la app ya aborto esas peticiones: no queda a quien contestarle
      for (const r of retenidos) await r.abort().catch(() => undefined);
    },
    // la subida sigue viva: lo retenido continua hacia S
    seguir: async () => {
      libre = true;
      for (const r of retenidos) await r.continue();
    },
  };
}

// ---------- quien recibe ----------

interface Receptor { p: Page; descargas: Download[]; paginasNuevas: Page[] }

/** Quien recibe abre el enlace en un contexto nuevo, dicta el codigo y quien envia aprueba. */
async function abrirYAprobar(s: Puesto, pagE: Page, enlace: string, etiqueta: string, quien: string): Promise<Receptor> {
  enlacesAbiertos.push(enlace);
  const ctx = await s.navegador.newContext({ userAgent: UA_ANDROID, acceptDownloads: true });
  const p = await ctx.newPage();
  await vigilar(p, quien);
  const descargas: Download[] = [];
  const paginasNuevas: Page[] = [];
  p.on('download', (d) => descargas.push(d));
  ctx.on('page', (x) => paginasNuevas.push(x));
  ctx.on('request', (r) => {
    const cuerpo = r.postData() ?? '';
    pedidosR.push(`${r.method()} ${r.url()} ${cuerpo} ${JSON.stringify(r.headers())}`);
    if (r.method() === 'POST' && cuerpo !== '') cuerposR.push({ url: r.url(), cuerpo });
  });
  await p.goto(enlace);
  const c = p.locator('p.codigo');
  await c.waitFor({ timeout: ESPERA });
  const codigo = (await c.textContent()) ?? '';
  expect(codigo).toMatch(/^[0-9]{4}$/);
  await fila(pagE, etiqueta).getByRole('button', { name: 'Revisar y aprobar' }).click({ timeout: ESPERA });
  await aprobarConCodigo(pagE, codigo, ESPERA);
  return { p, descargas, paginasNuevas };
}

/** Espera el archivo verificado, lo guarda y comprueba que es el mismo, y que S ya no lo tiene. */
async function guardarYComparar(s: Puesto, r: Receptor, id: string, a: Archivo, espera = ESPERA): Promise<void> {
  await r.p.getByRole('heading', { name: 'Esto es lo que te mandaron' }).waitFor({ timeout: espera });
  expect(await r.p.locator('.ficha-archivo .t').textContent()).toBe(a.name);
  await r.p.getByText('Ya no queda copia en ningún otro lado.').waitFor({ timeout: ESPERA });
  // nada se guarda solo: hace falta el toque
  expect(r.descargas).toHaveLength(0);
  const [d] = await Promise.all([r.p.waitForEvent('download', { timeout: ESPERA }), r.p.getByRole('button', { name: 'Guardar archivo' }).click()]);
  expect(d.suggestedFilename()).toBe(a.name);
  const bajado = readFileSync(await d.path());
  expect(bajado.length).toBe(a.buffer.length);
  expect(sha(bajado)).toBe(sha(a.buffer));
  expect(enDisco(s)[id]).toMatchObject({ c: null, fin: 'usada' });
  expect(trozosEnDisco(s, id)).toEqual([]);
}

async function cerrarPaginas(s: Puesto | undefined): Promise<void> {
  for (const ctx of s?.navegador.contexts() ?? []) {
    if (ctx === s!.ctxE) for (const p of ctx.pages()) await p.close();
    else await ctx.close();
  }
}

// ---------- sin cuenta ----------

describe('archivos adjuntos de punta a punta, sin cuenta', () => {
  let s: Puesto;
  beforeAll(async () => {
    s = await levantar();
  });
  afterEach(() => cerrarPaginas(s));
  afterAll(() => s?.cerrar());

  it('1. un archivo de 1 MiB llega igual y con su nombre', async () => {
    const a = archivoDe('Planos de la casa Ñandú.pdf', randomBytes(MIB), 'application/pdf');
    const e = await abrirFormulario(s, 'E1');
    await e.getByText('Hasta 1 MB por archivo.').waitFor();
    await llenar(e, a, 'caso uno', 'La página 3 es la buena');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    expect(enDisco(s)[id]!.archivo).toMatchObject({ trozos: 4, completo: true, cuenta: null });
    expect(trozosEnDisco(s, id)).toEqual(['0', '1', '2', '3']);

    const r = await abrirYAprobar(s, e, enlace, 'caso uno', 'R1');
    await guardarYComparar(s, r, id, a);
    expect(await r.p.locator('.nota-archivo').textContent()).toBe('La página 3 es la buena');
    await fila(e, 'caso uno').getByText('Entregado', { exact: true }).waitFor({ timeout: ESPERA });
  });

  it('3. la subida se corta dos veces en el trozo 2, se retoma ahi y el archivo llega igual', async () => {
    const a = archivoDe('respaldo.zip', randomBytes(MIB - 777));
    const e = await abrirFormulario(s, 'E3', [/ERR_FAILED.*\/archivo\/2$/]);
    const intentos: Record<string, number> = {};
    await e.route(RUTA_TROZO, async (r) => {
      const n = r.request().url().split('/').pop()!;
      intentos[n] = (intentos[n] ?? 0) + 1;
      return n === '2' && intentos[n] <= 2 ? r.abort() : r.continue();
    });
    await llenar(e, a, 'caso tres');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    // lo que ya habia llegado no se vuelve a mandar
    expect(intentos).toEqual({ '0': 1, '1': 1, '2': 3, '3': 1 });

    await guardarYComparar(s, await abrirYAprobar(s, e, enlace, 'caso tres', 'R3'), id, a);
  });

  it('4. con un byte cambiado en el servidor no se guarda nada ni se acusa, y se puede enviar de nuevo', async () => {
    const e = await abrirFormulario(s, 'E4');
    await llenar(e, archivoDe('contrato.pdf', randomBytes(700_000)), 'caso cuatro');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    const ruta = join(s.archivos, id, '1');
    const trozo = readFileSync(ruta);
    trozo[1000]! ^= 1;
    writeFileSync(ruta, trozo);

    const r = await abrirYAprobar(s, e, enlace, 'caso cuatro', 'R4');
    await r.p.getByRole('heading', { name: 'No se pudo abrir el archivo' }).waitFor({ timeout: ESPERA });
    expect(await r.p.locator('section p.lede').textContent()).toBe(TEXTO_NO_COINCIDE);
    await r.p.getByText('Pide que te lo manden de nuevo.').waitFor();
    await r.p.getByRole('button', { name: 'Copiar mensaje para pedir otro enlace' }).waitFor();
    await r.p.getByRole('button', { name: 'Reportar este enlace' }).waitFor();
    expect(await r.p.getByRole('button', { name: 'Guardar archivo' }).count()).toBe(0);
    await fila(e, 'caso cuatro').getByText('Aprobado: todavía lo están bajando').waitFor({ timeout: ESPERA });
    await r.p.waitForTimeout(1500);
    expect(r.descargas).toHaveLength(0);
    // ningun acuse: ni salio, ni S lo anoto
    expect(pedidosR.filter((x) => x.includes(id) && /\/acuse\b/.test(x))).toEqual([]);
    expect(enDisco(s)[id]).toMatchObject({ fin: null, acusada: null, archivo: { completo: true } });
    expect(enDisco(s)[id]!.c).not.toBeNull();

    // quien envia lo cancela y queda en el formulario para mandarlo otra vez
    await fila(e, 'caso cuatro').getByRole('button', { name: 'Anular y enviar de nuevo' }).click();
    await e.getByRole('button', { name: 'Sí, anular' }).click();
    await pestanaArchivo(e);
    expect(enDisco(s)[id]).toBeUndefined();
    expect(trozosEnDisco(s, id)).toEqual([]);
  });

  it('5. un HTML se descarga como archivo: no se ejecuta, no navega y no abre nada', async () => {
    const a = archivoDe('pagina.html', Buffer.from("<!doctype html><script>document.title='EJECUTADO'</script>"), 'text/html');
    const e = await abrirFormulario(s, 'E5');
    await llenar(e, a, 'caso cinco');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    const r = await abrirYAprobar(s, e, enlace, 'caso cinco', 'R5');
    const titulo = await r.p.title();
    await guardarYComparar(s, r, id, a);
    expect(r.descargas.map((d) => d.suggestedFilename())).toEqual(['pagina.html']);
    await r.p.waitForTimeout(1000);
    expect(r.p.url()).toBe(`${ORIGEN}/i/${id}`);
    expect(titulo).toBe('Santo y Seña · Alguien te mandó algo privado');
    expect(await r.p.title()).toBe(titulo);
    expect(r.paginasNuevas).toHaveLength(0);
    expect(r.p.context().pages()).toHaveLength(1);
  });

  it('a. cancelar a media subida devuelve el formulario como estaba, y desde ahi se envia', async () => {
    const a = archivoDe('fotos.tar', randomBytes(600_000));
    const e = await abrirFormulario(s, 'Ea');
    const antes = todoEnS(s);
    await llenar(e, a, 'caso a', 'Son las del viaje');
    const freno = await detenerSubida(e, 1);
    await botonCrear(e).click();
    await freno.detenida();
    expect(todoEnS(s).enlaces).toHaveLength(antes.enlaces.length + 1);
    await e.getByRole('heading', { name: 'Subiendo tu archivo…' }).waitFor();
    await e.locator('.subida-nombre', { hasText: 'fotos.tar' }).waitFor();
    await e.getByRole('button', { name: 'Detener la subida' }).click();
    await e.getByRole('button', { name: 'Sí, detener' }).click();

    await e.getByRole('alert').filter({ hasText: 'Subida detenida.' }).waitFor({ timeout: ESPERA });
    expect(await e.locator('.archivo-elegido .t').textContent()).toBe('fotos.tar');
    expect(await e.locator('.campo-mensaje').inputValue()).toBe('Son las del viaje');
    expect(await e.locator('.campo-nota').inputValue()).toBe('caso a');
    expect(todoEnS(s)).toEqual(antes);

    await freno.soltar();
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    const r = await abrirYAprobar(s, e, enlace, 'caso a', 'Ra');
    await guardarYComparar(s, r, id, a);
    expect(await r.p.locator('.nota-archivo').textContent()).toBe('Son las del viaje');
  });

  it('b. salir de la pantalla de avance a media subida la corta y no deja nada en el servidor', async () => {
    const e = await abrirFormulario(s, 'Eb');
    const antes = todoEnS(s);
    await llenar(e, archivoDe('video.mp4', randomBytes(600_000)), 'caso b');
    const freno = await detenerSubida(e, 1);
    await botonCrear(e).click();
    await freno.detenida();
    expect(todoEnS(s).enlaces).toHaveLength(antes.enlaces.length + 1);
    // abrir un enlace de la app en la misma ventana es la unica salida de esa pantalla dentro de la app, aparte de «Cancelar»
    await e.evaluate(() => {
      location.hash = '#otra-cosa';
    });
    await e.locator('section.subiendo').waitFor({ state: 'detached', timeout: ESPERA });
    await e.locator('.toast', { hasText: 'Subida detenida.' }).waitFor({ timeout: ESPERA });
    expect(todoEnS(s)).toEqual(antes);
    await freno.soltar();
  });

  it('b2. «atras» del navegador a media subida pregunta, y con «No, seguir» la subida termina', async () => {
    const a = archivoDe('audio.ogg', randomBytes(600_000));
    const e = await abrirFormulario(s, 'Eb2');
    await llenar(e, a, 'caso b2');
    const freno = await detenerSubida(e, 1);
    await botonCrear(e).click();
    await freno.detenida();
    await e.goBack();
    const hoja = e.getByRole('alertdialog', { name: '¿Detener la subida?' });
    await hoja.waitFor({ timeout: ESPERA });
    expect(e.url()).toBe(`${ORIGEN}/app/`);
    await hoja.getByRole('button', { name: 'No, seguir' }).click();
    await hoja.waitFor({ state: 'detached', timeout: ESPERA });
    await e.getByRole('heading', { name: 'Subiendo tu archivo…' }).waitFor();
    await e.locator('.subida-nombre', { hasText: 'audio.ogg' }).waitFor();

    await freno.seguir();
    const { enlace, id } = await enlaceCreado(e);
    await guardarYComparar(s, await abrirYAprobar(s, e, enlace, 'caso b2', 'Rb2'), id, a);
  });

  it('b3. «atras» del navegador a media subida y «Sí, detener»: la corta, vuelve el formulario y no queda nada en el servidor', async () => {
    const e = await abrirFormulario(s, 'Eb3');
    const antes = todoEnS(s);
    await llenar(e, archivoDe('voz.ogg', randomBytes(600_000)), 'caso b3');
    const freno = await detenerSubida(e, 1);
    await botonCrear(e).click();
    await freno.detenida();
    await e.goBack();
    const hoja = e.getByRole('alertdialog', { name: '¿Detener la subida?' });
    await hoja.getByRole('button', { name: 'Sí, detener' }).click({ timeout: ESPERA });
    await e.getByRole('alert').filter({ hasText: 'Subida detenida.' }).waitFor({ timeout: ESPERA });
    expect(await e.locator('.archivo-elegido .t').textContent()).toBe('voz.ogg');
    expect(await e.locator('.campo-nota').inputValue()).toBe('caso b3');
    expect(todoEnS(s)).toEqual(antes);
    await freno.soltar();
  });

  it('b4. la pagina muere a media subida: nadie puede abrir ese enlace, y al volver la app lo muestra para cancelarlo', async () => {
    let e = await abrirFormulario(s, 'Eb4');
    const antes = todoEnS(s);
    await llenar(e, archivoDe('disco.iso', randomBytes(600_000)), 'caso b4');
    const freno = await detenerSubida(e, 1);
    await botonCrear(e).click();
    await freno.detenida();
    // cerrar la pestana: la app no llega a avisar al servidor
    await e.close();

    // la pagina murio sin poder avisar: S lo conserva a medias (lo borra a la hora), pero no se lo sirve a nadie
    const nuevos = todoEnS(s).enlaces.filter((x) => !antes.enlaces.includes(x));
    expect(nuevos).toHaveLength(1);
    expect(enDisco(s)[nuevos[0]!]!.archivo!.completo).toBe(false);
    expect((await fetch(`http://127.0.0.1:${s.puertoRelevo}/api/enlaces/${nuevos[0]}`)).status).toBe(404);

    e = await s.ctxE.newPage();
    await vigilar(e, 'Eb4 (vuelve)');
    await e.goto(`${ORIGEN}/app/`);
    await e.locator('nav.barra').getByRole('button', { name: 'Enviar', exact: true }).click({ timeout: ESPERA });
    await fila(e, 'caso b4').getByText('La subida no terminó').waitFor({ timeout: ESPERA });
    await fila(e, 'caso b4').getByRole('button', { name: 'Anular el enlace' }).click();
    await e.getByRole('button', { name: 'Sí, anular' }).click();
    await fila(e, 'caso b4').waitFor({ state: 'detached', timeout: ESPERA });
    expect(todoEnS(s)).toEqual(antes);
  });

  it('c. un archivo que pasa el tope por poco no se puede enviar, y el mensaje dice el maximo', async () => {
    const e = await abrirFormulario(s, 'Ec');
    for (const deMas of [1, 40_000]) {
      await e.locator('.campo-archivo').setInputFiles(archivoDe(`grande-${deMas}.bin`, Buffer.alloc(MIB + deMas, 7)));
      await e.locator('.archivo-elegido .t', { hasText: `grande-${deMas}.bin` }).waitFor();
      // el texto ya no dice cuanto pesa: solo el maximo (el tamano del archivo se lee en su ficha)
      expect(await e.locator('.adjunto [role=alert]').textContent()).toBe('Este archivo es demasiado grande. El máximo es 1 MB.');
      expect(await botonCrear(e).isDisabled()).toBe(true);
    }
    await e.getByRole('button', { name: 'Quitar' }).click();
    expect(await botonCrear(e).isDisabled()).toBe(false);
  });

  it('d. si el servidor falla con todos los trozos, vuelve el formulario con el motivo y no queda nada en el servidor', async () => {
    const e = await abrirFormulario(s, 'Ed', [/status of 500.*\/archivo\/\d+$/]);
    const antes = todoEnS(s);
    let intentos = 0;
    await e.route(RUTA_TROZO, (r) => {
      intentos++;
      return r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
    });
    await llenar(e, archivoDe('informe.docx', randomBytes(600_000)), 'caso d');
    await botonCrear(e).click();
    await e.getByRole('heading', { name: 'Subiendo tu archivo…' }).waitFor({ timeout: ESPERA });
    await e.locator('.subida-nombre', { hasText: 'informe.docx' }).waitFor();
    await e.getByRole('alert').filter({ hasText: 'No se pudo subir el archivo. Inténtalo de nuevo.' }).waitFor({ timeout: 90_000 });
    expect(intentos).toBeGreaterThan(1);
    expect(await e.locator('.archivo-elegido .t').textContent()).toBe('informe.docx');
    expect(await botonCrear(e).isDisabled()).toBe(false);
    expect(todoEnS(s)).toEqual(antes);
  });

  it('e. quien recibe reporta el enlace con un motivo y el operador lo ve', async () => {
    const a = archivoDe('oferta.exe', randomBytes(5_000));
    const e = await abrirFormulario(s, 'Ee');
    await llenar(e, a, 'caso e');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e);
    const r = await abrirYAprobar(s, e, enlace, 'caso e', 'Re');
    await guardarYComparar(s, r, id, a);
    await r.p.getByRole('button', { name: 'Reportar este enlace' }).click();
    await r.p.getByLabel('Cuéntanos qué pasó (opcional)').fill('No conozco a quien lo mandó');
    await r.p.getByRole('button', { name: 'Enviar el reporte' }).click();
    await r.p.getByText('Gracias. Recibimos tu reporte.').waitFor({ timeout: ESPERA });

    const lineas: string[] = [];
    const fallos: string[] = [];
    expect(ejecutar(['denuncias'], { dir: s.tmp, ahora: () => Date.now(), decir: (x) => lineas.push(x), error: (x) => fallos.push(x) })).toBe(0);
    expect(fallos).toEqual([]);
    expect(lineas).toHaveLength(1);
    expect(lineas[0]).toContain(`enlace ${id} `);
    expect(lineas[0]).toContain('sin cuenta');
    expect(lineas[0]).toContain('«No conozco a quien lo mandó»');
  });
});

// ---------- con pase ----------

describe('archivos adjuntos de punta a punta, con el pase de un equipo', () => {
  let s: Puesto | undefined;
  // la llave de quien cobra: solo existe en esta prueba
  const emision = firmaNueva();
  beforeAll(async () => {
    if (!hayServidor) return;
    const modulo = (await import(/* @vite-ignore */ pathToFileURL(MODULO).href)) as { crearExtension(o: OpcionesExtension): Extension };
    s = await levantar(async (tmp) => [modulo.crearExtension({ env: { EQUIPOS_DATOS: join(tmp, 'equipos'), EQUIPOS_LLAVE_EMISION: b64u(emision.publica) } })]);
  });
  afterEach(() => cerrarPaginas(s));
  afterAll(() => s?.cerrar());

  it.skipIf(!hayServidor)('2. con un pase vigente, un archivo de 12 MiB sube a cargo del equipo y llega igual', async () => {
    const x = s!;
    const p = await x.ctxE.newPage();
    await vigilar(p, 'E2 (equipo)');
    let equipo = '';
    p.on('request', (r) => {
      equipo = /\/api\/equipos\/([A-Za-z0-9_-]{22})(?:\/|$)/.exec(new URL(r.url()).pathname)?.[1] ?? equipo;
    });
    await p.goto(`${ORIGEN}/app/`);
    // lo de equipos vive en la pestana «Más», que sale cuando el servidor dice que los ofrece
    await p.locator('nav.barra').getByRole('button', { name: 'Más', exact: true }).click({ timeout: ESPERA });
    await p.getByRole('button', { name: 'Crear un equipo o unirme a uno' }).click({ timeout: ESPERA });
    await p.locator('.campo-nombre').fill('Ana');
    await p.getByRole('button', { name: 'Crear un equipo', exact: true }).click();
    await p.getByRole('heading', { name: 'Mi equipo' }).waitFor({ timeout: ESPERA });
    await expect.poll(() => equipo, { timeout: ESPERA }).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const ahora = Math.floor(Date.now() / 1000);
    const pase = emitirPase({ equipo: deB64u(equipo), plan: 'equipo', cupo: 5, desde: ahora - 60, hasta: ahora + 86_400 }, emision.privada);
    await p.locator('.campo-pase').fill(b64u(pase));
    await p.getByRole('button', { name: 'Registrar el pase' }).click();
    await p.locator('.toast', { hasText: 'Pase registrado.' }).waitFor({ timeout: ESPERA });
    await p.close();

    const a = archivoDe('Presentación final.key', randomBytes(12 * MIB));
    const e = await abrirFormulario(x, 'E2');
    await e.getByText('plan de tu equipo').waitFor();
    await llenar(e, a, 'caso dos');
    await botonCrear(e).click();
    const { enlace, id } = await enlaceCreado(e, ESPERA_GRANDE);
    expect(enDisco(x)[id]!.archivo).toMatchObject({ trozos: 48, completo: true, cuenta: `equipo:${equipo}` });
    await guardarYComparar(x, await abrirYAprobar(x, e, enlace, 'caso dos', 'R2'), id, a, ESPERA_GRANDE);
  }, 420_000);
});

// ---------- lo que se vio en todos los casos ----------

describe('en todos los recorridos de arriba', () => {
  it('6. nada de lo que mando el navegador de quien recibe trae el fragmento del enlace ni el nombre del archivo', () => {
    const todo = pedidosR.join('\n');
    // de verdad se miro a quienes bajaron algo
    expect(enlacesAbiertos.length).toBeGreaterThanOrEqual(6);
    for (const enlace of enlacesAbiertos) {
      const { pathname, hash } = new URL(enlace);
      const id = pathname.split('/').pop()!;
      // y se miraron sus cuerpos: el de su solicitud nombra el enlace
      expect(cuerposR.filter((x) => x.url === `${ORIGEN}/api/enlaces/${id}/solicitud` && x.cuerpo.includes(id))).not.toHaveLength(0);
      expect(todo).toMatch(new RegExp(`GET ${ORIGEN}/api/enlaces/${id}/solicitud/[A-Za-z0-9_-]{22}/archivo/0 `));
      const [kEnlace, huella] = hash.slice(1).split('.') as [string, string];
      for (const prohibido of [hash.slice(1), kEnlace, huella]) expect(todo).not.toContain(prohibido);
    }
    expect(nombresEnviados.length).toBeGreaterThanOrEqual(6);
    for (const nombre of nombresEnviados) {
      const b = Buffer.from(nombre);
      const formas = [nombre, encodeURIComponent(nombre), encodeURI(nombre), b.toString('base64').replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')];
      for (const forma of formas) expect(todo).not.toContain(forma);
    }
  });

  it('7. ninguna pagina tuvo errores ni violaciones de CSP', () => {
    expect(errores).toEqual([]);
    expect(paginasVigiladas).toBeGreaterThan(10);
  });
});
