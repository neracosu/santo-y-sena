// Generar usuarios MySQL por cPanel (Task 9): agente real, relevo real y el telefono de la PWA; cPanel es un fetch
// de mentira que anota las peticiones (nunca se contacta un cPanel real).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { leerEnlace } from '../../pwa/src/logica.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { Aprobaciones } from '../src/aprobaciones.js';
import { b64u, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import type { TelefonoGuardado } from '../src/telefonos.js';
import { abrirConFrase, opcionesArgon, type Entrada } from '../src/boveda.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro, type FilaRegistro } from '../src/registro.js';
import { crearServidorMcp } from '../src/mcp.js';
import { principal, type Io } from '../src/cli.js';
import { claveAlAzar, generarMysql, prepararNombres } from '../src/generar.js';
import { comoDeAntes, darDeAlta, relevoDePrueba, telefonoNuevo } from './fijos/telefono.js';

vi.setConfig({ testTimeout: 30_000 });

// de 65 bytes y con su primer byte: basta para calcular el buzon
const P256_FALSA = b64u(new Uint8Array(65).fill(4));
const FRASE = 'frase de prueba larga';
const TOKEN = 'TOKENCPANELINVENTADO0123456789ABCDEF';
const utf8 = (s: string) => new TextEncoder().encode(s);
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cp = (alias = 'cp', usuario = 'micuenta'): Entrada & { tipo: 'http' } => ({
  alias,
  tipo: 'http',
  secreto: TOKEN,
  plantilla: { base: 'https://cpanel.ejemplo.test:2083', auth: { forma: 'cpanel', usuario } },
});
const ENTRADAS: Entrada[] = [
  cp(),
  { alias: 'bearer', tipo: 'http', secreto: 'tok-bearer-inventado-111', plantilla: { base: 'https://x.ejemplo.test/v1', auth: { forma: 'bearer' } } },
];

type Llamada = { url: string; metodo: string; cabeceras: Record<string, string>; cuerpo: string };
type Guion = { create?: object | (() => Promise<object>); priv?: object; borrar?: object };
const cpanel = {
  llamadas: [] as Llamada[],
  guion: {} as Guion,
  fetch: (async (u: URL | string, init?: RequestInit) => {
    const url = String(u);
    cpanel.llamadas.push({
      url,
      metodo: init?.method ?? 'GET',
      cabeceras: Object.fromEntries(new Headers(init?.headers).entries()),
      cuerpo: String(init?.body ?? ''),
    });
    const g = cpanel.guion;
    const fin = url.split('/').pop();
    let j: object = { status: 1, errors: null, data: null };
    if (fin === 'create_user' && g.create) j = typeof g.create === 'function' ? await g.create() : g.create;
    if (fin === 'set_privileges_on_database' && g.priv) j = g.priv;
    if (fin === 'delete_user' && g.borrar) j = g.borrar;
    return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch,
};
const form = (l: Llamada) => Object.fromEntries(new URLSearchParams(l.cuerpo).entries());
const uapiFallo = (e: string) => ({ status: 0, errors: [e], data: null });

// ---------- relevo real ----------

let base = '';
let dirRelevo = '';
let cerrarRelevo: () => Promise<void>;
beforeAll(async () => {
  const x = await relevoDePrueba();
  base = x.base;
  dirRelevo = x.dir;
  cerrarRelevo = x.cerrar;
});
afterAll(async () => {
  await cerrarRelevo();
});

// ---------- agente ----------

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
let dir: string;
let r: Rutas;
let ahora: number;
let agente: Agente | undefined;
let usos: Array<{ alias: string; args: string[] }>;
const abiertas: Socket[] = [];

const ejecutor = async (e: Entrada, args: string[], f: { salida(b: Uint8Array): void }) => {
  usos.push({ alias: e.alias, args });
  f.salida(utf8(`hecho-${e.alias}`));
  return 0;
};
const ejecutores: Ejecutores = { ssh: ejecutor, 'ssh-envoltura': ejecutor, mysql: ejecutor, mysqldump: ejecutor, http: ejecutor };

async function crearAgente(o: { espera?: number; relevo?: string; antesDeAbrir?: () => Promise<void> } = {}) {
  agente = new Agente({
    rutas: { ...r, relevo: o.relevo ?? r.relevo },
    reloj: () => ahora,
    ejecutores,
    esperaAprobacionMs: o.espera ?? 8000,
    fetch: cpanel.fetch,
    ...(o.antesDeAbrir ? { antesDeAbrirConTelefono: o.antesDeAbrir } : {}),
  });
  await agente.escuchar();
}

/** Cierra el agente y crea otro sobre el mismo estado (bloqueado, como tras un reinicio); con `abrir`, lo abre con la frase. */
async function reiniciar(o: { espera?: number; relevo?: string; abrir?: boolean; antesDeAbrir?: () => Promise<void> } = {}) {
  await agente?.cerrar();
  await crearAgente(o);
  if (o.abrir !== false) expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
}

beforeEach(async () => {
  opcionesArgon.m = 1024;
  usos = [];
  dir = mkdtempSync(join(tmpdir(), 'santo-aprob-'));
  r = {
    estado: dir,
    boveda: join(dir, 'boveda.syb'),
    registro: join(dir, 'registro.jsonl'),
    socket: join(dir, 'agente.sock'),
    dispositivo: join(dir, 'dispositivo.json'),
    telefonos: join(dir, 'telefonos.json'),
    relevo: base,
  };
  ahora = Date.now();
  darDeAlta(dir, dirRelevo);
  await crearAgente();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  for (const entrada of ENTRADAS) expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);
const registro = (): FilaRegistro[] => leerRegistro(r.registro, 100_000);
type Estado = { desbloqueada: boolean; permisos: Array<{ alias: string; vence: string | null }>; telefonos: number; pausaHasta: string | null };
const estado = async () => (await op({ op: 'estado' }) as { datos: Estado }).datos;

type Msg = { t: string; [k: string]: unknown };

/** Abre una conexion, manda el pedido y junta lo que llega hasta el mensaje final. */
async function conexion(p: Record<string, unknown>, finEntrada = false) {
  const s = await new Promise<Socket>((res, rej) => {
    const c = connect(r.socket);
    c.once('connect', () => res(c));
    c.once('error', rej);
  });
  abiertas.push(s);
  s.on('error', () => {});
  enviar(s, p);
  if (finEntrada) enviar(s, { t: 'fin-entrada' });
  const mensajes: Msg[] = [];
  const fin = (async () => {
    try {
      for await (const m of lineas(s)) {
        mensajes.push(m as Msg);
        const t = (m as Msg).t;
        if (t === 'respuesta' || t === 'codigo') break;
      }
    } catch {
      // cortada
    }
    return mensajes;
  })();
  return { s, mensajes, fin };
}

const usar = (alias: string, origen: 'cli' | 'mcp' = 'cli', uso = alias === 'bd' ? 'mysql' : 'http') =>
  conexion({ op: 'usar', alias, uso, args: ['GET', '/x'], origen }, true);

/** Lee el buzon del telefono hasta que llegue un evento que cumpla `pred`. */
async function esperarEvento(tel: Telefono, pred: (e: Evento) => boolean, vueltas = 20): Promise<Evento> {
  for (let i = 0; i < vueltas; i++) {
    const ev = await tel.recibir(1);
    const e = ev.find(pred);
    if (e) return e;
  }
  throw new Error('no llego el evento esperado');
}

const solicitudNueva = async (tel: Telefono) => {
  const e = await esperarEvento(tel, (x) => x.t === 'solicitud');
  const p = await tel.solicitud((e as { id: string }).id);
  return p!;
};

/** Espera hasta que `f` de true. */
async function hasta(f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return;
    await dormir(25);
  }
  throw new Error('no se cumplio a tiempo');
}

/** Empareja un telefono de punta a punta (y deja la boveda como estaba). */
async function emparejar(o: { contador?: () => number } = {}) {
  const t = telefonoNuevo(base, o);
  const d = await conexion({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
  await hasta(() => d.mensajes.some((m) => m.t === 'enlace'));
  const enlace = d.mensajes.find((m) => m.t === 'enlace')!.enlace as string;
  const { codigo } = await t.tel.emparejar(leerEnlace(enlace), 'x');
  await hasta(() => d.mensajes.some((m) => m.t === 'codigo-pedido'));
  enviar(d.s, { t: 'codigo', codigo });
  const fin = (await d.fin).at(-1) as unknown as Respuesta;
  expect(fin.ok).toBe(true);
  await esperarEvento(t.tel, (e) => e.t === 'emparejado');
  comoDeAntes(r.telefonos);
  expect(await t.tel.fase()).toBe('listo');
  return { ...t, id: (fin as { datos: { id: string } }).datos.id };
}

const final = (m: Msg[]) => m.at(-1) as Msg;

const generarPedido = (o: Record<string, unknown> = {}) => ({
  op: 'generar', tipo: 'mysql', admin: 'cp', nuevo: 'tienda_rw', usuario: 'tienda', base: 'tienda', soloLectura: false, origen: 'cli', ...o,
});

// ---------- el nucleo, sin agente ----------

describe('generarMysql', () => {
  beforeEach(() => {
    cpanel.llamadas = [];
    cpanel.guion = {};
  });
  const pedirGenerar = (o: Partial<Parameters<typeof generarMysql>[0]> = {}) =>
    generarMysql({ admin: cp(), alias: 'nueva', usuario: 'app', base: 'app', soloLectura: false, fetch: cpanel.fetch, ...o });

  it('una credencial que no es http con forma cpanel se rechaza sin llamar a nadie', async () => {
    const bearer = ENTRADAS[1] as Entrada & { tipo: 'http' };
    await expect(pedirGenerar({ admin: bearer })).rejects.toThrow(/cpanel/);
    const mysql: Entrada = { alias: 'bd', tipo: 'mysql', secreto: 'x'.repeat(10), plantilla: { usuario: 'u', bases: [], permiteDump: false } };
    await expect(pedirGenerar({ admin: mysql as never })).rejects.toThrow(/cpanel/);
    expect(cpanel.llamadas).toEqual([]);
  });

  it('agrega el prefijo de la cuenta si falta y no lo duplica; el prefijo sale del usuario cpanel de la credencial', () => {
    expect(prepararNombres(cp(), 'app', 'app')).toEqual({ prefijo: 'micuenta_', usuario: 'micuenta_app', base: 'micuenta_app' });
    expect(prepararNombres(cp(), 'micuenta_app', 'micuenta_bd')).toMatchObject({ usuario: 'micuenta_app', base: 'micuenta_bd' });
    expect(prepararNombres(cp('cp', 'otro'), 'app', 'app').usuario).toBe('otro_app');
  });

  it('nombres con caracteres fuera de [a-z0-9_] o demasiado largos se rechazan', () => {
    for (const malo of ['App', 'a-b', 'a b', "a'b", 'a;b', 'ñu', 'a/b', '..']) {
      expect(() => prepararNombres(cp(), malo, 'ok'), malo).toThrow(/solo puede llevar/);
      expect(() => prepararNombres(cp(), 'ok', malo), malo).toThrow(/solo puede llevar/);
    }
    expect(() => prepararNombres(cp(), 'a'.repeat(30), 'ok')).toThrow(/32/);
  });

  it('llamada 1: create_user con name y password en el cuerpo form, nunca en la URL; llamada 2: privilegios', async () => {
    const r = await pedirGenerar({ usuario: 'app', base: 'app' });
    expect(cpanel.llamadas).toHaveLength(2);
    const [c1, c2] = cpanel.llamadas as [Llamada, Llamada];
    expect(c1.url).toBe('https://cpanel.ejemplo.test:2083/execute/Mysql/create_user');
    expect(c1.metodo).toBe('POST');
    expect(c1.cabeceras['content-type']).toBe('application/x-www-form-urlencoded');
    expect(c1.cabeceras.authorization).toBe(`cpanel micuenta:${TOKEN}`);
    expect(form(c1)).toEqual({ name: 'micuenta_app', password: r.clave });
    expect(c1.url).not.toContain(r.clave);
    expect(c2.url).toBe('https://cpanel.ejemplo.test:2083/execute/Mysql/set_privileges_on_database');
    expect(c2.cuerpo).not.toContain(r.clave);
    expect(form(c2)).toEqual({ user: 'micuenta_app', database: 'micuenta_app', privileges: 'SELECT,INSERT,UPDATE,DELETE' });
  });

  it('con solo lectura el permiso es SELECT; nunca ALL', async () => {
    await pedirGenerar({ soloLectura: true });
    expect(form(cpanel.llamadas[1]!).privileges).toBe('SELECT');
    for (const l of cpanel.llamadas) expect(l.cuerpo).not.toMatch(/ALL/);
  });

  it('la clave tiene 24 caracteres [A-Za-z0-9] y es distinta cada vez; la entrada queda con bases y sin dump', async () => {
    const a = await pedirGenerar();
    const b = await pedirGenerar();
    expect(a.clave).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(a.clave).not.toBe(b.clave);
    expect(a.entrada).toEqual({
      alias: 'nueva',
      tipo: 'mysql',
      secreto: a.clave,
      plantilla: { host: 'localhost', usuario: 'micuenta_app', bases: ['micuenta_app'], permiteDump: false },
    });
    // todos los simbolos del alfabeto aparecen con frecuencia parecida (sin sesgo evidente)
    const cuenta = new Map<string, number>();
    for (let i = 0; i < 3000; i++) for (const c of claveAlAzar()) cuenta.set(c, (cuenta.get(c) ?? 0) + 1);
    expect(cuenta.size).toBe(62);
    const n = [...cuenta.values()];
    expect(Math.max(...n) / Math.min(...n)).toBeLessThan(1.4);
  });

  it('si cPanel rechaza create_user, sale el error sin la clave ni el token y no sigue', async () => {
    let clave = '';
    const f: typeof fetch = async (u, init) => {
      clave = new URLSearchParams(String(init?.body)).get('password') ?? clave;
      await cpanel.fetch(u, init);
      return new Response(JSON.stringify(uapiFallo(`El usuario ya existe (${clave}) con ${TOKEN}`)), { status: 200 });
    };
    const e = await pedirGenerar({ fetch: f }).catch((x: Error) => x);
    expect(e).toBeInstanceOf(Error);
    const msg = (e as Error).message;
    expect(msg).toContain('El usuario ya existe');
    expect(msg).not.toContain(clave);
    expect(msg).not.toContain(TOKEN);
    expect(msg).toContain('****');
    expect(cpanel.llamadas.map((l) => l.url.split('/').pop())).toEqual(['create_user']);
  });

  it('si fallan los privilegios, borra el usuario y informa el error; no queda nada a medias', async () => {
    cpanel.guion = { priv: uapiFallo('La base no existe') };
    const e = await pedirGenerar().catch((x: Error) => x);
    expect((e as Error).message).toContain('La base no existe');
    expect(cpanel.llamadas.map((l) => l.url.split('/').pop())).toEqual(['create_user', 'set_privileges_on_database', 'delete_user']);
    expect(form(cpanel.llamadas[2]!)).toEqual({ name: 'micuenta_app' });
  });
});


// ---------- con el agente y el telefono ----------

const llamadasA = (fin: string) => cpanel.llamadas.filter((l) => l.url.endsWith(`/${fin}`));

describe('generar con la aprobacion del telefono', () => {
  beforeEach(() => {
    cpanel.llamadas = [];
    cpanel.guion = {};
  });

  it('sin telefono emparejado se rechaza con un mensaje claro y no se llama a cPanel', async () => {
    const m = await op(generarPedido());
    expect(m).toMatchObject({ ok: false, motivo: 'sin-telefono' });
    expect((m as { mensaje: string }).mensaje).toContain('teléfono');
    expect(cpanel.llamadas).toEqual([]);
  });

  it('horario: con la credencial de cPanel fuera de su horario, generar falla sin solicitud ni llamada a cPanel', async () => {
    const t = await emparejar();
    // solo el dia de manana: ahora queda fuera
    const fuera = { dias: [(new Date(ahora).getDay() + 1) % 7], desde: '00:00', hasta: '23:59' };
    expect((await op({ op: 'politica', alias: 'cp', cambio: { horario: fuera }, frase: FRASE })).ok).toBe(true);
    const m = await op(generarPedido());
    expect(m).toMatchObject({ ok: false });
    expect((m as { mensaje: string }).mensaje).toContain('hora del servidor');
    expect((m as { mensaje: string }).mensaje).toContain('no se pidió aprobación');
    expect(await t.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
    expect(cpanel.llamadas).toEqual([]);
    const filas = readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; uso: string; resultado: string });
    expect(filas.at(-1)).toMatchObject({ alias: 'cp', uso: 'generar', resultado: 'horario' });
  });

  it('horario: si la franja de cPanel se cierra mientras espera la aprobacion, no se crea nada y se anota horario', async () => {
    const t = await emparejar();
    const d = await conexion(generarPedido());
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('generar');
    // mientras espera, la politica deja fuera la hora actual (solo el dia de manana)
    const fuera = { dias: [(new Date(ahora).getDay() + 1) % 7], desde: '00:00', hasta: '23:59' };
    expect((await op({ op: 'politica', alias: 'cp', cambio: { horario: fuera }, frase: FRASE })).ok).toBe(true);
    await t.tel.aprobar(p.id);
    const m = (await d.fin).at(-1) as unknown as { ok: boolean; mensaje: string };
    expect(m.ok).toBe(false);
    expect(m.mensaje).toContain('hora del servidor');
    // al telefono si se le pregunto: el mensaje no dice lo contrario
    expect(m.mensaje).not.toContain('no se pidió aprobación');
    expect(cpanel.llamadas).toEqual([]);
    const filas = readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; uso: string; resultado: string });
    expect(filas).toContainEqual(expect.objectContaining({ alias: 'cp', uso: 'generar', resultado: 'horario' }));
  });

  it('la boveda bloqueada, un alias repetido y una credencial que no es cpanel se rechazan sin pedir nada', async () => {
    const t = await emparejar();
    expect(await op(generarPedido({ admin: 'bearer' }))).toMatchObject({ ok: false });
    expect(await op(generarPedido({ admin: 'noexiste' }))).toMatchObject({ ok: false });
    expect(await op(generarPedido({ nuevo: 'bearer' }))).toMatchObject({ ok: false, mensaje: expect.stringContaining('Ya existe') });
    expect(await op(generarPedido({ usuario: 'Mal-Nombre' }))).toMatchObject({ ok: false });
    expect(await t.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
    await op({ op: 'bloquear' });
    expect(await op(generarPedido())).toMatchObject({ ok: false, motivo: 'bloqueada' });
    expect(cpanel.llamadas).toEqual([]);
  });

  it('sin aprobacion no se llama a cPanel: rechazada o sin responder', async () => {
    const t = await emparejar();
    const d = await conexion(generarPedido());
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('generar');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({
      alias: 'tienda_rw', admin: 'cp', usuario: 'micuenta_tienda', base: 'micuenta_tienda', permisos: 'SELECT, INSERT, UPDATE, DELETE',
    });
    expect(cpanel.llamadas).toEqual([]);
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, mensaje: 'Rechazaste generar «tienda_rw» en el teléfono.' });
    expect(cpanel.llamadas).toEqual([]);
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'tienda_rw')).toBe(false);
  });

  it('aprobada: crea el usuario, lo guarda, la IA solo recibe el alias y el telefono lee la clave tras la huella', async () => {
    const t = await emparejar();
    const d = await conexion(generarPedido({ soloLectura: true, origen: 'mcp' }));
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.quien).toMatch(/^mcp@/);
    expect(JSON.parse(p.solicitud.detalle).permisos).toBe('SELECT');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(final(m)).toEqual({ t: 'respuesta', ok: true, datos: { alias: 'tienda_rw' } });
    const clave = form(llamadasA('create_user')[0]!).password!;
    expect(clave).toMatch(/^[A-Za-z0-9]{24}$/);
    // nada de lo que ve quien pidio lleva la clave
    expect(JSON.stringify(m)).not.toContain(clave);
    expect(JSON.stringify(registro())).not.toContain(clave);
    expect(form(llamadasA('set_privileges_on_database')[0]!).privileges).toBe('SELECT');
    // la boveda la guardo
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas.find((e) => e.alias === 'tienda_rw')).toEqual({
      alias: 'tienda_rw', tipo: 'mysql', secreto: clave,
      plantilla: { host: 'localhost', usuario: 'micuenta_tienda', bases: ['micuenta_tienda'], permiteDump: false },
    });
    // el telefono la recibe una vez y la abre tras una huella
    const ev = await esperarEvento(t.tel, (e) => e.t === 'generada');
    let huellas = 0;
    const original = t.cred.c.get.bind(t.cred.c);
    t.cred.c.get = async (o) => (huellas++, original(o));
    expect(await t.tel.verGenerada((ev as { id: string }).id)).toBe(clave);
    expect(huellas).toBe(1);
    // y la aprobacion quedo en el registro sin la clave
    expect(registro().filter((f) => f.resultado === 'aprobada')).toMatchObject([{ uso: 'generar', alias: 'tienda_rw' }]);
  });

  it('tope: un generar aprobado cuenta como uso de la credencial de cPanel', async () => {
    const t = await emparejar();
    expect((await op({ op: 'politica', alias: 'cp', cambio: { tope: 2 }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'cp', minutos: 60 })).ok).toBe(true);
    const usarCp = { op: 'usar', alias: 'cp', uso: 'http', args: ['GET', '/x'], origen: 'cli' };
    expect(final(await (await conexion(usarCp)).fin)).toEqual({ t: 'codigo', n: 0 });
    const d = await conexion(generarPedido());
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('generar');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: true });
    // 1 uso + el generar = 2: el siguiente uso de cp pide otra tanda
    const u = await conexion(usarCp);
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('tope');
    expect(JSON.parse(p2.solicitud.detalle)).toMatchObject({ alias: 'cp', tope: 2, usos: 2 });
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    expect(final(await u.fin)).toMatchObject({ ok: false });
    expect(usos.filter((x) => x.alias === 'cp')).toHaveLength(1);
  });

  it('si cPanel falla tras aprobar, quien pidio ve el error (sin la clave) y no se guarda nada', async () => {
    cpanel.guion = { priv: uapiFallo('La base no existe') };
    const t = await emparejar();
    const d = await conexion(generarPedido());
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    const f = final(await d.fin);
    expect(f).toMatchObject({ ok: false, motivo: 'fallo' });
    expect(f.mensaje as string).toContain('La base no existe');
    expect(llamadasA('delete_user')).toHaveLength(1);
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'tienda_rw')).toBe(false);
    expect(await t.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'generada' }));
  });

  it('si la boveda se bloquea mientras cPanel responde, no se guarda y se borra el usuario', async () => {
    let suelta!: () => void;
    const espera = new Promise<void>((res) => (suelta = res));
    let llego!: () => void;
    const enCreate = new Promise<void>((res) => (llego = res));
    cpanel.guion = { create: async () => (llego(), await espera, { status: 1, errors: null, data: null }) };
    const t = await emparejar();
    const d = await conexion(generarPedido());
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    await enCreate;
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    suelta();
    const f = final(await d.fin);
    expect(f).toMatchObject({ ok: false });
    expect(llamadasA('delete_user')).toHaveLength(1);
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'tienda_rw')).toBe(false);
    expect(await t.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'generada' }));
  });

  it('si el telefono no puede recibir la clave (relevo caido al entregar), se borra el usuario y no se guarda', async () => {
    const x = await relevoDePrueba();
    const baseVieja = base;
    try {
      base = x.base;
      darDeAlta(dir, x.dir);
      await reiniciar({ relevo: x.base });
      const t = await emparejar();
      cpanel.guion = { create: async () => (await x.cerrar(), { status: 1, errors: null, data: null }) };
      const d = await conexion(generarPedido());
      expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
      const f = final(await d.fin);
      expect(f).toMatchObject({ ok: false, mensaje: expect.stringContaining('No se pudo entregar la clave') });
      expect(llamadasA('delete_user')).toHaveLength(1);
      expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'tienda_rw')).toBe(false);
    } finally {
      base = baseVieja;
      await x.cerrar().catch(() => {});
    }
  });
});

describe('generar: deshacer con verdad, alias libre y espera', () => {
  beforeEach(() => {
    cpanel.llamadas = [];
    cpanel.guion = {};
  });

  it('si la entrega falla y delete_user tambien, el mensaje dice que hay que borrarlo a mano', async () => {
    const x = await relevoDePrueba();
    const baseVieja = base;
    try {
      base = x.base;
      darDeAlta(dir, x.dir);
      await reiniciar({ relevo: x.base });
      const t = await emparejar();
      cpanel.guion = { create: async () => (await x.cerrar(), { status: 1, errors: null, data: null }), borrar: uapiFallo('No se pudo') };
      const d = await conexion(generarPedido());
      expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
      const f = final(await d.fin);
      expect(f.ok).toBe(false);
      expect(f.mensaje as string).toContain('No se pudo borrar el usuario «micuenta_tienda» de cPanel; bórralo a mano.');
      expect(f.mensaje as string).not.toContain('Se borró el usuario creado');
    } finally {
      base = baseVieja;
      await x.cerrar().catch(() => {});
    }
  });

  it('si el bloqueo llega con delete_user fallando, tampoco dice que se borro', async () => {
    let suelta!: () => void;
    const espera = new Promise<void>((res) => (suelta = res));
    let llego!: () => void;
    const enCreate = new Promise<void>((res) => (llego = res));
    cpanel.guion = { create: async () => (llego(), await espera, { status: 1, errors: null, data: null }), borrar: uapiFallo('No se pudo') };
    const t = await emparejar();
    const d = await conexion(generarPedido());
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    await enCreate;
    await op({ op: 'bloquear' });
    suelta();
    const f = final(await d.fin);
    expect(f.mensaje as string).toContain('bórralo a mano');
  });

  it('si el alias se ocupa mientras se espera la aprobacion, no se llama a cPanel', async () => {
    const t = await emparejar();
    const d = await conexion(generarPedido());
    const p = await solicitudNueva(t.tel);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { ...ENTRADAS[1]!, alias: 'tienda_rw' } })).ok).toBe(true);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const f = final(await d.fin);
    expect(f.ok).toBe(false);
    expect(f.mensaje as string).toContain('Ya existe una credencial con el alias «tienda_rw»');
    expect(cpanel.llamadas).toEqual([]);
  });

  it('si el alias lo ocupa una credencial de programa mientras se espera la aprobacion, tampoco se llama a cPanel', async () => {
    const t = await emparejar();
    const d = await conexion(generarPedido());
    const p = await solicitudNueva(t.tel);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { alias: 'tienda_rw', tipo: 'programa', secreto: 'valor-de-programa-inventado' } })).ok).toBe(true);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const f = final(await d.fin);
    expect(f.ok).toBe(false);
    expect(f.mensaje as string).toContain('Ya existe una credencial con el alias «tienda_rw»; no se creó nada.');
    expect(cpanel.llamadas).toEqual([]);
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas.some((e) => e.alias === 'tienda_rw')).toBe(false);
  });

  it('quien espera no se cansa mientras se ejecuta lo aprobado', async () => {
    const lect = await hpkeNuevo();
    const ag = await hpkeNuevo();
    const a = new Aprobaciones({
      reloj: () => Date.now(),
      relevo: async () => ({ disp: { parAgente: ag.par } as never, cliente: { mandar: async () => {} } as never }),
      telefonos: () => [{ id: 't1', pkLecturaX25519: b64u(lect.publica), pkLecturaP256: P256_FALSA, buzonTel: 'b' } as TelefonoGuardado],
      guardarContador: async () => {},
      actuar: async () => true,
      anotar: () => {},
      alCambiar: () => {},
    });
    const ac = new AbortController();
    const p = a.pedir('generar', { alias: 'x' }, 'cli@h', 150, ac.signal, { alias: 'x' });
    await dormir(30);
    // lo que hace aprobar() justo despues de resolver la solicitud
    const internos = a as unknown as { vivas: Map<string, { ejecutando?: boolean; esperas: Array<(r: unknown) => void> }> };
    const v = [...internos.vivas.values()][0]!;
    v.ejecutando = true;
    await dormir(350);
    let termino = false;
    void p.then(() => (termino = true));
    await dormir(20);
    expect(termino).toBe(false);
    for (const f of [...v.esperas]) f({ ok: true, telId: 't1' });
    expect(await p).toEqual({ ok: true, telId: 't1' });
    a.cerrar();
  });
});

describe('generar por la CLI y el MCP', () => {
  beforeEach(() => {
    cpanel.llamadas = [];
    cpanel.guion = {};
  });
  const conSocket = async <T>(f: () => Promise<T>): Promise<T> => {
    const previo = process.env.SANTO_SOCKET;
    process.env.SANTO_SOCKET = r.socket;
    try {
      return await f();
    } finally {
      if (previo === undefined) delete process.env.SANTO_SOCKET;
      else process.env.SANTO_SOCKET = previo;
    }
  };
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
  const io = (): Io & { salida: Recolector; error: Recolector } =>
    ({ entrada: process.stdin, salida: new Recolector(), error: new Recolector(), leerOculto: async () => FRASE, preguntar: async () => '' }) as never;

  it('santo generar mysql: espera al telefono y dice solo que la clave se ve alli', async () => {
    const t = await emparejar();
    const x = io();
    const corre = conSocket(() =>
      principal(['generar', 'mysql', 'cp', 'tienda_ro', '--usuario', 'lector', '--base', 'tienda', '--solo-lectura'], x),
    );
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toMatchObject({ alias: 'tienda_ro', usuario: 'micuenta_lector', permisos: 'SELECT' });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(await corre).toBe(0);
    expect(x.error.texto()).toContain('Esperando tu aprobación');
    expect(x.salida.texto()).toBe('Listo: credencial «tienda_ro» creada. La clave la ves una sola vez en tu teléfono.\n');
    expect(x.salida.texto() + x.error.texto()).not.toContain(form(llamadasA('create_user')[0]!).password!);
  });

  it('santo generar mysql <alias-cpanel> --usuario ... : el alias nuevo es el usuario tal como se escribio', async () => {
    const t = await emparejar();
    const x = io();
    const corre = conSocket(() => principal(['generar', 'mysql', 'cp', '--usuario', 'lector', '--base', 'tienda'], x));
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toMatchObject({ alias: 'lector', usuario: 'micuenta_lector', base: 'micuenta_tienda' });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(await corre).toBe(0);
    expect(x.salida.texto()).toBe('Listo: credencial «lector» creada. La clave la ves una sola vez en tu teléfono.\n');
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'lector')).toBe(true);
  });

  it('santo generar mal escrito da 2 y la ayuda lo lista', async () => {
    const x = io();
    expect(await principal(['generar', 'mysql', 'cp'], x)).toBe(2);
    expect(await principal(['generar', 'mysql', 'cp', 'a', 'b', '--usuario', 'u', '--base', 'b'], io())).toBe(2);
    expect(await principal(['generar', 'ssh', 'a', 'b'], io())).toBe(2);
    const y = io();
    await principal(['ayuda'], y);
    expect(y.salida.texto()).toContain('santo generar mysql');
  });

  it('MCP generar_mysql devuelve solo el alias; sin telefono, el error', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await crearServidorMcp(r.socket).connect(a);
    const c = new Client({ name: 'prueba', version: '1.0.0' });
    await c.connect(b);
    try {
      const sin = (await c.callTool({ name: 'generar_mysql', arguments: { admin: 'cp', nuevo: 'm1', usuario: 'm1', base: 'm1' } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      expect(sin.isError).toBe(true);
      expect(sin.content[0]!.text).toContain('teléfono emparejado');
      const t = await emparejar();
      const llamada = c.callTool({ name: 'generar_mysql', arguments: { admin: 'cp', nuevo: 'm1', usuario: 'm1', base: 'm1', solo_lectura: true } });
      expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
      const ok = (await llamada) as { content: { text: string }[]; isError?: boolean };
      expect(ok.isError).toBeUndefined();
      expect(ok.content[0]!.text).toBe('Listo: credencial «m1» creada. La clave la ves una sola vez en tu teléfono.');
    } finally {
      await c.close();
    }
  });
});
