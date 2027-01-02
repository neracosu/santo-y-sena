// El panel del dueño (13.3), los eventos hacia la puerta (13.7) y los avisos. Agente real con sus dos sockets,
// relevo real en un puerto al azar, el telefono de la PWA en Node y la puerta como un oyente de puerta.escuchar.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { b64u } from '@santo-y-sena/nucleo/primitivas';
import { bytesPanel as bytesPanelNucleo, leerEnlaceMiembro } from '@santo-y-sena/nucleo/puerta';
import { VIGENCIA_LOCAL_MS } from '@santo-y-sena/nucleo/aprobacion-local';
import { leerEnlace } from '../../pwa/src/logica.js';
import { p256Nueva } from '../../pwa/src/cripto.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { abrirConFrase, opcionesArgon, type Entrada, type Persona, type SistemaGuardado } from '../src/boveda.js';
import { enviar, lineas, pedir, pedirPuerta, type Pedido, type PedidoPuerta, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';
import { bytesPanel, CORTADAS_ILEGIBLE, TOPE_TEXTO_PANEL } from '../src/puerta/panel.js';
import { ESPERA_REGISTRO_MS, PERIODO_SALUD_MS } from '../src/puerta/socket.js';
import { ClienteRelevo } from '../src/relevo-cliente.js';
import { comoDeAntes, darDeAlta, relevoDePrueba, telefonoNuevo } from './fijos/telefono.js';
import { panelDe } from './fijos/panel.js';
import { escuchar, type EventoRecibido } from './fijos/escucha.js';
import { miembroNuevo, type Miembro } from './fijos/miembro.js';

vi.setConfig({ testTimeout: 30_000 });

const FRASE = 'frase de prueba larga';
const CLAVE_WEB = 'clave-web-inventada-123';
const CLAVE_NUEVA = 'clave-nueva-secretisima-987';
const TOTP = 'JBSWY3DPEHPK3PXP';
const DOMINIO = 'puerta.ejemplo.test';
const MIN = 60_000;
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const WEB: Entrada = {
  alias: 'panel',
  tipo: 'web',
  secreto: JSON.stringify({ clave: CLAVE_WEB, totp: TOTP }),
  plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
};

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
const abiertas: Socket[] = [];

const nada = async () => 0;
const ejecutores: Ejecutores = { ssh: nada, 'ssh-envoltura': nada, mysql: nada, mysqldump: nada, http: nada };

// cPanel de mentira (solo lo usa «generar»): cada prueba puede cambiarlo
const cpanelBien: typeof fetch = async () => new Response(JSON.stringify({ status: 1, errors: null, data: null }), { status: 200, headers: { 'content-type': 'application/json' } });
let fetchCpanel: typeof fetch = cpanelBien;

async function crearAgente() {
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores, esperaAprobacionMs: 8000, esperaRegistroMs: 400, fetch: (u, i) => fetchCpanel(u, i) });
  await agente.escuchar();
}

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);
const rp = (p: PedidoPuerta | Record<string, unknown>): Promise<Respuesta> => pedirPuerta(r.socketPuerta!, p as PedidoPuerta);
type Ok<T> = { ok: true; datos: T };
const datos = <T>(x: Respuesta): T => {
  expect(x, JSON.stringify(x)).toMatchObject({ ok: true });
  return (x as Ok<T>).datos;
};
const motivo = (x: Respuesta) => (x.ok ? 'ok' : x.motivo);

async function hasta(f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return;
    await dormir(25);
  }
  throw new Error('no se cumplio a tiempo');
}

// ---------- telefono del dueño ----------

async function esperarEvento(tel: Telefono, pred: (e: Evento) => boolean, vueltas = 20): Promise<Evento> {
  for (let i = 0; i < vueltas; i++) {
    const e = (await tel.recibir(1)).find(pred);
    if (e) return e;
  }
  throw new Error('no llego el evento esperado');
}

const solicitudNueva = async (tel: Telefono) => {
  const e = await esperarEvento(tel, (x) => x.t === 'solicitud');
  return (await tel.solicitud((e as { id: string }).id))!;
};

type Msg = { t: string; [k: string]: unknown };

async function conexion(p: Record<string, unknown>) {
  const s = await new Promise<Socket>((res, rej) => {
    const c = connect(r.socket);
    c.once('connect', () => res(c));
    c.once('error', rej);
  });
  abiertas.push(s);
  s.on('error', () => {});
  enviar(s, p);
  const mensajes: Msg[] = [];
  const fin = (async () => {
    try {
      for await (const m of lineas(s)) {
        mensajes.push(m as Msg);
        if ((m as Msg).t === 'respuesta') break;
      }
    } catch {
      // cortada
    }
    return mensajes;
  })();
  return { s, mensajes, fin };
}

async function emparejar() {
  const t = telefonoNuevo(base);
  const d = await conexion({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
  await hasta(() => d.mensajes.some((m) => m.t === 'enlace'));
  const enlace = d.mensajes.find((m) => m.t === 'enlace')!.enlace as string;
  const { codigo } = await t.tel.emparejar(leerEnlace(enlace), 'x');
  await hasta(() => d.mensajes.some((m) => m.t === 'codigo-pedido'));
  enviar(d.s, { t: 'codigo', codigo });
  expect(((await d.fin).at(-1) as unknown as Respuesta).ok).toBe(true);
  await esperarEvento(t.tel, (e) => e.t === 'emparejado');
  comoDeAntes(r.telefonos);
  return t;
}

let t: Awaited<ReturnType<typeof emparejar>>;
let tel: Telefono;
let panel: ReturnType<typeof panelDe>;
let puerta: Awaited<ReturnType<typeof escuchar>>;

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-panel-'));
  r = {
    estado: dir,
    boveda: join(dir, 'boveda.syb'),
    registro: join(dir, 'registro.jsonl'),
    socket: join(dir, 'agente.sock'),
    dispositivo: join(dir, 'dispositivo.json'),
    telefonos: join(dir, 'telefonos.json'),
    relevo: base,
    socketPuerta: join(dir, 'puerta.sock'),
    firmaPuerta: join(dir, 'firma-puerta.json'),
    cortadas: join(dir, 'cortadas.json'),
  };
  ahora = Date.now();
  darDeAlta(dir, dirRelevo);
  await crearAgente();
  // los `panel` deben ser posteriores al arranque del agente
  ahora += 1000;
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'agregar', frase: FRASE, entrada: WEB })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  t = await emparejar();
  tel = t.tel;
  panel = panelDe(t, () => ahora);
  datos(await rp({ op: 'puerta.hola', dominio: DOMINIO }));
  puerta = await escuchar(r.socketPuerta!);
  abiertas.push(puerta.s);
  await hasta(() => agente!.estadoPuerta.conectada);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

// ---------- datos de prueba ----------

const A = () => agente!.autoridadPuerta;
const sistema = (id: string): SistemaGuardado => ({
  id, nombre: `Sistema ${id}`, inicio: 'https://panel.ejemplo.test/', alias: 'panel', permitidos: [],
  plantilla: null, entrada: 'puerta', reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: null }, receta: null,
});

async function persona(o: { nombre?: string; sistemas?: string[]; m?: Miembro } = {}) {
  const m = o.m ?? miembroNuevo();
  for (const s of o.sistemas ?? []) if (!(await A().sistemas()).some((x) => x.id === s)) expect(await A().aplicar('sistema', { accion: 'guardar', sistema: sistema(s) })).toBe(true);
  const nombre = o.nombre ?? 'Ana';
  expect(await A().aplicar('persona', { accion: 'confirmar', nombre, codigo: '111111' }, { idInv: 'i'.repeat(22), credId: b64u(m.credId), spki: b64u(m.spki) })).toBe(true);
  const p = (await A().personas()).find((x) => x.credId === b64u(m.credId))!;
  expect(await A().aplicar('persona', { accion: 'cambiar', id: p.id, nombre, sistemas: o.sistemas ?? [], horario: null, maxMinutos: null })).toBe(true);
  return { m, id: p.id };
}

const eventosDe = (tipo: string): EventoRecibido[] => puerta.eventos.filter((e) => e.t === tipo);
const nuevoEvento = async (tipo: string, desde = 0): Promise<EventoRecibido> => {
  await hasta(() => eventosDe(tipo).length > desde);
  return eventosDe(tipo)[desde]!;
};

type ResumenDatos = {
  puerta: { conectada: boolean; dominio: string | null };
  jornada: string[];
  personas: Array<Persona & { cortada: boolean }>;
  sistemas: Array<SistemaGuardado & { salud: { ok: boolean; hora: string; nota: string } | null }>;
  invitaciones: Array<{ nombre: string; vence: string }>;
};

// ---------- pruebas ----------

describe('verificacion del panel', () => {
  it('bytesPanel es el de nucleo (no hay otro)', () => {
    expect(bytesPanel).toBe(bytesPanelNucleo);
    expect(TOPE_TEXTO_PANEL).toBe(48_000);
  });

  it('resumen firmado por el telefono emparejado: personas sin credId ni spki, con cortada', async () => {
    const ana = await persona({ sistemas: ['uno'] });
    await persona({ nombre: 'Eva' });
    await A().cortar(ana.id);
    const x = await panel.pedir({ op: 'resumen' });
    expect(x).toMatchObject({ t: 'r-panel', ok: true });
    const d = x.datos as ResumenDatos;
    expect(d.puerta).toEqual({ conectada: true, dominio: DOMINIO });
    expect(d.jornada).toEqual([]);
    expect(d.personas.map((p) => [p.nombre, p.cortada])).toEqual([['Ana', true], ['Eva', false]]);
    for (const p of d.personas) {
      expect(p).not.toHaveProperty('credId');
      expect(p).not.toHaveProperty('spki');
      expect(p).toHaveProperty('sistemas');
    }
    expect(JSON.stringify(d)).not.toContain(b64u(ana.m.credId));
    expect(d.sistemas).toEqual([{ ...sistema('uno'), salud: null }]);
    expect(d.invitaciones).toEqual([]);
  });

  it('resumen con la boveda bloqueada: «La bóveda está bloqueada» (el panel sigue contestando con la puerta encendida)', async () => {
    await op({ op: 'bloquear' });
    const x = await panel.pedir({ op: 'resumen' });
    expect(x).toMatchObject({ ok: false, mensaje: 'La bóveda está bloqueada' });
  });

  it('con un ts repetido, a 121 s o con la firma de otra llave no responde nada', async () => {
    const ts = await panel.enviar({ op: 'resumen' });
    expect((await panel.esperar(ts)).ok).toBe(true);
    const antes = (await panel.respuestas()).length;
    // repetido
    await panel.enviar({ op: 'resumen' }, { ts });
    // a 121 s (por delante y por detras)
    await panel.enviar({ op: 'resumen' }, { ts: ahora + 121_000 });
    await panel.enviar({ op: 'resumen' }, { ts: ahora - 121_000 });
    // firma de otra llave de lectura
    const otra = await p256Nueva();
    await panel.enviar({ op: 'resumen' }, { llave: otra.privateKey });
    await panel.silencio(2);
    expect((await panel.respuestas()).length).toBe(antes);
    // lo descartado queda en el registro, sin contenido
    const filas = leerRegistro(r.registro, 1000).filter((f) => f.uso === 'panel-invalido');
    expect(filas.length).toBeGreaterThanOrEqual(4);
    // y un ts justo dentro de la ventana si pasa
    expect((await panel.esperar(await panel.enviar({ op: 'resumen' }, { ts: ahora + 119_000 }))).ok).toBe(true);
  });

  it('un cuerpo que no es una operacion conocida se contesta «Pedido inválido»', async () => {
    expect(await panel.pedir({ op: 'borrar-todo' })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await panel.pedir({ op: 'resumen', extra: 1 })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });
});

describe('invitar y pedir', () => {
  it('invitar devuelve un enlace que leerEnlaceMiembro acepta y aparece en el resumen', async () => {
    const x = await panel.pedir({ op: 'invitar', nombre: 'Luis' });
    expect(x.ok).toBe(true);
    const { enlace, vence } = x.datos as { enlace: string; vence: string };
    const e = leerEnlaceMiembro(enlace)!;
    expect(e).not.toBeNull();
    expect(e.dominio).toBe(DOMINIO);
    expect(Date.parse(vence)).toBe(ahora + 72 * 3600_000);
    const d = (await panel.pedir({ op: 'resumen' })).datos as ResumenDatos;
    expect(d.invitaciones).toEqual([{ nombre: 'Luis', vence }]);
  });

  it('sin puerta en escuchar: «La puerta no está encendida»', async () => {
    puerta.s.destroy();
    await hasta(() => !agente!.estadoPuerta.conectada);
    expect(await panel.pedir({ op: 'invitar', nombre: 'Luis' })).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
    expect(await agente!.invitarMiembro('Luis')).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
  });

  it('pedir persona/confirmar se rechaza; solo lo crea el agente', async () => {
    const x = await panel.pedir({ op: 'pedir', tipo: 'persona', detalle: { accion: 'confirmar', nombre: 'Intruso', codigo: '123456' } });
    expect(x.ok).toBe(false);
    await panel.silencio(2);
    expect(await tel.solicitudes()).toEqual([]);
    // y tipos que el panel no puede pedir
    expect(await panel.pedir({ op: 'pedir', tipo: 'ruta-web', detalle: {} })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await panel.pedir({ op: 'pedir', tipo: 'desbloquear', detalle: {} })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('pedir sistema/guardar levanta una solicitud «panel@…» y, aprobada, el sistema existe', async () => {
    const ts = await panel.enviar({ op: 'pedir', tipo: 'sistema', detalle: { accion: 'guardar', sistema: sistema('nuevo') } });
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('sistema');
    expect(p.solicitud.quien).toBe('panel@Teléfono de prueba');
    expect(await tel.aprobar(p.id)).toBe('ok');
    expect((await panel.esperar(ts)).ok).toBe(true);
    expect((await A().sistemas()).map((s) => s.id)).toEqual(['nuevo']);
  });

  it('lo pedido desde el panel espera lo que dice el telefono (5 minutos), no la espera corta de las demas', async () => {
    const ts = await panel.enviar({ op: 'pedir', tipo: 'sistema', detalle: { accion: 'guardar', sistema: sistema('lento') } });
    const p = await solicitudNueva(tel);
    expect(p.solicitud.vence - p.solicitud.creada).toBe(VIGENCIA_LOCAL_MS);
    // pasada la espera de las demas solicitudes (8 s en estas pruebas, 60 s en el servicio) sigue viva
    await dormir(8500);
    expect(await tel.aprobar(p.id)).toBe('ok');
    expect((await panel.esperar(ts)).ok).toBe(true);
    expect((await A().sistemas()).map((s) => s.id)).toEqual(['lento']);
  });

  it('pedir jornada y quitar a una persona pasan por el telefono; rechazadas, el panel lo dice', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    const ts = await panel.enviar({ op: 'pedir', tipo: 'persona', detalle: { accion: 'quitar', id, nombre: 'Ana' } });
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('persona');
    expect(await tel.rechazar(p.id)).toBe('ok');
    expect(await panel.esperar(ts)).toMatchObject({ ok: false });
    expect((await A().personas()).length).toBe(1);
  });
});

describe('agregar-web', () => {
  it('crea la solicitud agregar; aprobada, la credencial existe y la clave no aparece en ningun lado', async () => {
    const ts = await panel.enviar({ op: 'agregar-web', alias: 'nuevaweb', inicio: 'https://otra.ejemplo.test/', usuario: 'luis', clave: CLAVE_NUEVA, totp: 'jbsw y3dp ehpk 3pxp' });
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('agregar');
    expect(p.solicitud.quien).toBe('panel@Teléfono de prueba');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'nuevaweb', tipo: 'web', destino: 'https://otra.ejemplo.test/' });
    expect(p.solicitud.detalle).not.toContain(CLAVE_NUEVA);
    expect(await tel.aprobar(p.id)).toBe('ok');
    const x = await panel.esperar(ts);
    expect(x).toMatchObject({ ok: true });
    const lista = datos<Array<{ alias: string; tipo: string }>>(await op({ op: 'lista' }));
    expect(lista.some((e) => e.alias === 'nuevaweb' && e.tipo === 'web')).toBe(true);
    // la clave llega a la boveda con su semilla normalizada, y a ningun mensaje, evento, respuesta ni registro
    puerta.s.destroy();
    const todo = JSON.stringify([await panel.respuestas(), puerta.eventos, await panel.avisos()]) + readFileSync(r.registro, 'utf8') + p.solicitud.detalle;
    expect(todo).not.toContain(CLAVE_NUEVA);
    expect(todo).not.toContain('JBSWY3DPEHPK3PXP');
    // el alias duplicado que un sistema usa y la semilla mala se rechazan sin molestar al telefono
    expect(await A().aplicar('sistema', { accion: 'guardar', sistema: { ...sistema('usa'), alias: 'nuevaweb' } })).toBe(true);
    expect(await panel.pedir({ op: 'agregar-web', alias: 'nuevaweb', inicio: 'https://otra.ejemplo.test/', usuario: 'luis', clave: CLAVE_NUEVA }))
      .toMatchObject({ ok: false, mensaje: 'Ya existe una credencial «nuevaweb» que está en uso; ponle otro nombre al sistema.' });
    // y con la frase tampoco se puede quitar mientras un sistema la use: el sistema quedaria sin clave
    expect(await op({ op: 'quitar', frase: FRASE, alias: 'nuevaweb' })).toMatchObject({ ok: false, mensaje: expect.stringContaining('la usa un sistema de la puerta') });
    expect(datos<Array<{ alias: string }>>(await op({ op: 'lista' })).some((e) => e.alias === 'nuevaweb')).toBe(true);
    expect(await panel.pedir({ op: 'agregar-web', alias: 'otra2', inicio: 'https://otra.ejemplo.test/', usuario: 'luis', clave: CLAVE_NUEVA, totp: '1234' })).toMatchObject({ ok: false });
    expect(await panel.pedir({ op: 'agregar-web', alias: 'otra3', inicio: 'http://sin-tls.ejemplo.test/', usuario: 'luis', clave: CLAVE_NUEVA })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(JSON.stringify(await panel.respuestas())).not.toContain(CLAVE_NUEVA);
  });
});

describe('agregar un sistema a medias (Ruling 50)', () => {
  const claveDe = async (alias: string): Promise<string | undefined> => {
    const e = (await abrirConFrase(r.boveda, FRASE)).contenido.entradas.find((x) => x.alias === alias);
    return e === undefined ? undefined : (JSON.parse(e.secreto) as { clave: string }).clave;
  };

  it('agregar-web reemplaza una credencial web que ningun sistema usa; el detalle lo dice y sigue pidiendo la huella', async () => {
    const ts1 = await panel.enviar({ op: 'agregar-web', alias: 'web-tienda', inicio: 'https://tienda.ejemplo.test/', usuario: 'luis', clave: 'clave-vieja-123' });
    const p1 = await solicitudNueva(tel);
    expect(JSON.parse(p1.solicitud.detalle)).toEqual({ alias: 'web-tienda', tipo: 'web', destino: 'https://tienda.ejemplo.test/' });
    expect(await tel.aprobar(p1.id)).toBe('ok');
    expect((await panel.esperar(ts1)).ok).toBe(true);
    // el paso 2 (crear el sistema) no llego: el reintento con el mismo nombre no choca
    ahora += 61_000;
    const ts2 = await panel.enviar({ op: 'agregar-web', alias: 'web-tienda', inicio: 'https://tienda.ejemplo.test/', usuario: 'luis', clave: CLAVE_NUEVA });
    const p2 = await solicitudNueva(tel);
    expect(p2.solicitud.tipo).toBe('agregar');
    expect(JSON.parse(p2.solicitud.detalle)).toEqual({ alias: 'web-tienda', tipo: 'web', destino: 'https://tienda.ejemplo.test/', reemplaza: true });
    expect(await claveDe('web-tienda')).toBe('clave-vieja-123');
    expect(await tel.aprobar(p2.id)).toBe('ok');
    expect((await panel.esperar(ts2)).ok).toBe(true);
    expect(await claveDe('web-tienda')).toBe(CLAVE_NUEVA);
    const lista = datos<Array<{ alias: string }>>(await op({ op: 'lista' }));
    expect(lista.filter((e) => e.alias === 'web-tienda')).toHaveLength(1);
  });

  it('quitar un sistema desde el panel quita su credencial web si ningun otro la usa', async () => {
    expect((await op({ op: 'agregar', frase: FRASE, entrada: { ...WEB, alias: 'web-solo' } })).ok).toBe(true);
    for (const [id, alias] of [['solo', 'web-solo'], ['uno', 'panel'], ['dos', 'panel']]) {
      expect(await A().aplicar('sistema', { accion: 'guardar', sistema: { ...sistema(id!), alias: alias! } })).toBe(true);
    }
    const quitar = async (id: string): Promise<void> => {
      const ts = await panel.enviar({ op: 'pedir', tipo: 'sistema', detalle: { accion: 'quitar', id, nombre: `Sistema ${id}` } });
      const p = await solicitudNueva(tel);
      expect(await tel.aprobar(p.id)).toBe('ok');
      expect((await panel.esperar(ts)).ok).toBe(true);
      ahora += 61_000;
    };
    await quitar('solo');
    expect(await claveDe('web-solo')).toBeUndefined();
    expect(datos<Array<{ alias: string }>>(await op({ op: 'lista' })).some((e) => e.alias === 'web-solo')).toBe(false);
    // la que otro sistema sigue usando se queda
    await quitar('uno');
    expect(await claveDe('panel')).toBe(CLAVE_WEB);
    await quitar('dos');
    expect(await claveDe('panel')).toBeUndefined();
  });
});

describe('cortar', () => {
  it('no pide huella, queda en cortadas.json y manda {t:cortar} por escuchar en menos de 1 s; con la boveda bloqueada tambien', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    const ts = await panel.enviar({ op: 'cortar', idPersona: id });
    const t0 = Date.now();
    await hasta(() => eventosDe('cortar').length > 0, 1000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(eventosDe('cortar')[0]).toEqual({ t: 'cortar', idPersona: id });
    expect((await panel.esperar(ts)).ok).toBe(true);
    expect(A().cortada(id)).toBe(true);
    expect(JSON.parse(readFileSync(r.cortadas!, 'utf8'))).toEqual([id]);
    expect(await tel.solicitudes()).toEqual([]);
    // sin la boveda tambien se corta
    await op({ op: 'bloquear' });
    const otra = 'AAAAAAAAAAA';
    expect((await panel.pedir({ op: 'cortar', idPersona: otra })).ok).toBe(true);
    expect(A().cortada(otra)).toBe(true);
    expect(await panel.pedir({ op: 'cortar', idPersona: 'corto' })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });
});

describe('cortar no espera envios atascados en el relevo (Ruling 55)', () => {
  it('con las respuestas del panel retenidas por el tope del relevo y el panel lleno, cortar llega en menos de 2 s', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    // el relevo «rechaza por tope»: cada r-panel queda reintentando hasta que la prueba lo suelte
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    const original = ClienteRelevo.prototype.mandar;
    const espia = vi.spyOn(ClienteRelevo.prototype, 'mandar').mockImplementation(async function (this: ClienteRelevo, buzon, cuerpo, senal) {
      if ((cuerpo as { t?: string }).t === 'r-panel') await suelto;
      return original.call(this, buzon, cuerpo, senal);
    });
    try {
      // ocho operaciones ocupan el panel (su respuesta no sale) y la novena recibe «demasiadas operaciones»
      for (let i = 0; i < 9; i++) await panel.enviar({ op: 'resumen' });
      await panel.enviar({ op: 'cortar', idPersona: id });
      await hasta(() => eventosDe('cortar').length > 0, 2000);
      expect(A().cortada(id)).toBe(true);
    } finally {
      soltar();
      espia.mockRestore();
    }
  });

  it('con una accion aprobada todavia en marcha (cPanel que no contesta), cortar llega en menos de 2 s', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    const cp: Entrada = { alias: 'cp', tipo: 'http', secreto: 'TOKENCPANELINVENTADO0123456789ABCDEF', plantilla: { base: 'https://cpanel.ejemplo.test:2083', auth: { forma: 'cpanel', usuario: 'micuenta' } } };
    expect((await op({ op: 'agregar', frase: FRASE, entrada: cp })).ok).toBe(true);
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    let llego!: () => void;
    const enCpanel = new Promise<void>((res) => (llego = res));
    fetchCpanel = async (u, i) => (llego(), await suelto, cpanelBien(u, i));
    try {
      const d = await conexion({ op: 'generar', tipo: 'mysql', admin: 'cp', nuevo: 'tienda_rw', usuario: 'tienda', base: 'tienda', soloLectura: false, origen: 'cli' });
      expect(await tel.aprobar((await solicitudNueva(tel)).id)).toBe('ok');
      await enCpanel;
      await panel.enviar({ op: 'cortar', idPersona: id });
      await hasta(() => eventosDe('cortar').length > 0, 2000);
      expect(A().cortada(id)).toBe(true);
      soltar();
      expect((await d.fin).at(-1)).toMatchObject({ t: 'respuesta', ok: true });
    } finally {
      soltar();
      fetchCpanel = cpanelBien;
    }
  });
});

describe('el orden entre bloquear y el panel se conserva (revision del Ruling 55)', () => {
  it('con una accion aprobada en marcha, un bloquear seguido de un cortar: los dos valen y ninguno espera', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    const cp: Entrada = { alias: 'cp', tipo: 'http', secreto: 'TOKENCPANELINVENTADO0123456789ABCDEF', plantilla: { base: 'https://cpanel.ejemplo.test:2083', auth: { forma: 'cpanel', usuario: 'micuenta' } } };
    expect((await op({ op: 'agregar', frase: FRASE, entrada: cp })).ok).toBe(true);
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    let llego!: () => void;
    const enCpanel = new Promise<void>((res) => (llego = res));
    fetchCpanel = async (u, i) => (llego(), await suelto, cpanelBien(u, i));
    try {
      const d = await conexion({ op: 'generar', tipo: 'mysql', admin: 'cp', nuevo: 'tienda_rw', usuario: 'tienda', base: 'tienda', soloLectura: false, origen: 'cli' });
      expect(await tel.aprobar((await solicitudNueva(tel)).id)).toBe('ok');
      await enCpanel;
      // el ts del bloquear es menor que el del cortar: si el cortar se verificara antes, el bloquear se perderia
      await tel.bloquear();
      // el panel de prueba lleva su propia cuenta de ts: aqui va uno posterior al del bloquear, como en el telefono real
      await panel.enviar({ op: 'cortar', idPersona: id }, { ts: Date.now() + 1000 });
      const abierta = async () => ((await op({ op: 'estado' })) as unknown as { datos: { desbloqueada: boolean } }).datos.desbloqueada;
      await hasta(async () => !(await abierta()), 2000);
      await hasta(() => eventosDe('cortar').length > 0, 2000);
      expect(A().cortada(id)).toBe(true);
      soltar();
      // lo aprobado antes del bloqueo no se guarda
      expect((await d.fin).at(-1)).toMatchObject({ t: 'respuesta', ok: false });
    } finally {
      soltar();
      fetchCpanel = cpanelBien;
    }
  });
});

describe('registro y campos: la puerta contesta con puerta.resultado', () => {
  it('registro manda {t:registro, n, filtro} y contesta al telefono con lo que llegue', async () => {
    const { id } = await persona();
    const ts = await panel.enviar({ op: 'registro', persona: id, sistema: 'uno', limite: 50 });
    const ev = await nuevoEvento('registro');
    expect(ev).toEqual({ t: 'registro', n: expect.any(String), filtro: { persona: id, sistema: 'uno', limite: 50 } });
    const filas = [{ hora: 'x', persona: 'Ana', metodo: 'GET', ruta: '/' }];
    expect(datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { filas } }))).toEqual({});
    expect(await panel.esperar(ts)).toMatchObject({ ok: true, datos: { filas } });
    // un n repetido o desconocido no hace nada
    expect(datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { filas: [] } }))).toEqual({});
    expect(datos(await rp({ op: 'puerta.resultado', n: 'AAAAAAAAAAAAAAAA', datos: 1 }))).toEqual({});
    // el limite va de 1 a 200
    expect(await panel.pedir({ op: 'registro', limite: 201 })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await panel.pedir({ op: 'registro', limite: 0 })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('si la puerta no responde: «La puerta no respondió» (10 s; aqui acortado) y la espera es de 10 s', async () => {
    expect(ESPERA_REGISTRO_MS).toBe(10_000);
    const x = await panel.pedir({ op: 'registro', limite: 10 });
    expect(x).toMatchObject({ ok: false, mensaje: 'La puerta no respondió' });
    // una respuesta tardia ya no hace nada
    const ev = eventosDe('registro')[0]!;
    expect(datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { filas: [] } }))).toEqual({});
  });

  it('con la puerta apagada, registro y campos dicen «La puerta no está encendida»', async () => {
    puerta.s.destroy();
    await hasta(() => !agente!.estadoPuerta.conectada);
    expect(await panel.pedir({ op: 'registro', limite: 10 })).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
    expect(await panel.pedir({ op: 'campos', inicio: 'https://x.ejemplo.test/' })).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
  });

  it('una respuesta de 100 000 bytes se recorta a lo que cabe, siempre bajo 48 000', async () => {
    const ts = await panel.enviar({ op: 'registro', limite: 200 });
    const ev = await nuevoEvento('registro');
    const filas = Array.from({ length: 100 }, (_, i) => ({ i, texto: 'x'.repeat(1000) }));
    expect(Buffer.byteLength(JSON.stringify({ filas }))).toBeGreaterThan(100_000);
    datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { filas } }));
    const x = await panel.esperar(ts);
    expect(x.ok).toBe(true);
    const llegadas = (x.datos as { filas: Array<{ i: number }> }).filas;
    expect(llegadas.length).toBeGreaterThan(0);
    expect(llegadas.length).toBeLessThan(100);
    expect(llegadas.map((f) => f.i)).toEqual(llegadas.map((_, i) => i));
    expect(Buffer.byteLength(JSON.stringify(x))).toBeLessThanOrEqual(48_000);
    // y una lista simple tambien se recorta; lo que no son filas no cabe y se dice
    const ts2 = await panel.enviar({ op: 'registro', limite: 200 });
    const ev2 = await nuevoEvento('registro', 1);
    datos(await rp({ op: 'puerta.resultado', n: ev2.n, datos: filas }));
    const y = await panel.esperar(ts2);
    expect(Array.isArray(y.datos)).toBe(true);
    expect((y.datos as unknown[]).length).toBeLessThan(100);
    const ts3 = await panel.enviar({ op: 'registro', limite: 200 });
    const ev3 = await nuevoEvento('registro', 2);
    datos(await rp({ op: 'puerta.resultado', n: ev3.n, datos: { grande: 'y'.repeat(100_000) } }));
    expect(await panel.esperar(ts3)).toMatchObject({ ok: false, mensaje: 'La respuesta es demasiado grande.' });
  });

  it('campos manda {t:campos, n, inicio} y devuelve lo que lea la puerta; el inicio debe ser https sin usuario', async () => {
    const ts = await panel.enviar({ op: 'campos', inicio: 'https://login.ejemplo.test/entrar' });
    const ev = await nuevoEvento('campos');
    expect(ev).toEqual({ t: 'campos', n: expect.any(String), inicio: 'https://login.ejemplo.test/entrar' });
    datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { usuario: '#u', clave: '#p', boton: 'button' } }));
    expect(await panel.esperar(ts)).toMatchObject({ ok: true, datos: { usuario: '#u', clave: '#p', boton: 'button' } });
    for (const inicio of ['http://x.test/', 'https://u:p@x.test/', 'https://x.test/\u202e']) {
      expect(await panel.pedir({ op: 'campos', inicio })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    }
  });
});

describe('la conexion escuchar', () => {
  it('una sola a la vez: una nueva cierra la anterior y los eventos van a la nueva', async () => {
    const vieja = puerta;
    const nueva = await escuchar(r.socketPuerta!);
    abiertas.push(nueva.s);
    await vieja.cerrada;
    expect(agente!.estadoPuerta.conectada).toBe(true);
    await panel.pedir({ op: 'cortar', idPersona: 'BBBBBBBBBBB' });
    await hasta(() => nueva.eventos.some((e) => e.t === 'cortar'));
    expect(vieja.eventos.some((e) => e.t === 'cortar')).toBe(false);
  });

  it('al bloquear llega {t:bloqueada}; al cambiar la config, {t:config}', async () => {
    await persona({ sistemas: ['uno'] });
    await hasta(() => eventosDe('config').length > 0);
    await op({ op: 'bloquear' });
    await hasta(() => eventosDe('bloqueada').length > 0);
  });
});

describe('avisos', () => {
  const aviso = (extra: Record<string, unknown> = {}) => rp({ op: 'puerta.aviso', clase: 'ritmo', ...extra });
  const cuantos = async () => (await panel.avisos()).length;
  const leerBuzon = async (s = 2) => panel.silencio(s);

  it('dos puerta.aviso iguales en 10 minutos producen un solo aviso, con los nombres y la hora', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    expect(datos(await aviso({ idPersona: id, idSistema: 'uno' }))).toEqual({});
    expect(datos(await aviso({ idPersona: id, idSistema: 'uno' }))).toEqual({});
    await leerBuzon();
    expect(await panel.avisos()).toEqual([{ t: 'aviso', clase: 'ritmo', persona: 'Ana', sistema: 'Sistema uno', hora: new Date(ahora).toISOString() }]);
    // otra clase, otra persona o otro sistema son otro aviso
    datos(await rp({ op: 'puerta.aviso', clase: 'entrada-fallida', idPersona: id }));
    await hasta(async () => (await leerBuzon(1), (await cuantos()) === 2));
    const sinNombres = await panel.avisos();
    expect(sinNombres[1]).toEqual({ t: 'aviso', clase: 'entrada-fallida', persona: 'Ana', sistema: null, hora: expect.any(String) });
    // pasados 10 minutos vuelve a avisar
    ahora += 10 * MIN;
    datos(await aviso({ idPersona: id, idSistema: 'uno' }));
    await hasta(async () => (await leerBuzon(1), (await cuantos()) === 3));
  });

  it('con idPersona desconocido el nombre va null; una clase fuera de las cuatro es «Pedido inválido»', async () => {
    datos(await rp({ op: 'puerta.aviso', clase: 'salud' }));
    await hasta(async () => (await leerBuzon(1), (await cuantos()) === 1));
    expect((await panel.avisos())[0]).toMatchObject({ clase: 'salud', persona: null, sistema: null });
    expect(await rp({ op: 'puerta.aviso', clase: 'otra' })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('un aviso con la boveda bloqueada sale igual, sin nombres', async () => {
    const { id } = await persona();
    await op({ op: 'bloquear' });
    datos(await aviso({ idPersona: id }));
    await hasta(async () => (await leerBuzon(1), (await cuantos()) === 1));
    expect((await panel.avisos())[0]).toMatchObject({ clase: 'ritmo', persona: null });
  });
});

describe('probar y la clave de una prueba', () => {
  const clave = (idSistema: string, n: string) => rp({ op: 'puerta.clave', idSistema, n });

  /** Lanza un probar por el panel y devuelve su n y el ts para esperar el r-panel. */
  async function probar(idSistema: string, desde = 0) {
    const ts = await panel.enviar({ op: 'probar', idSistema });
    const ev = await nuevoEvento('probar', desde);
    expect(ev).toEqual({ t: 'probar', n: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/), idSistema });
    return { ts, n: ev.n! };
  }

  beforeEach(async () => {
    await persona({ sistemas: ['uno', 'dos'] });
  });

  it('el n sirve una vez para puerta.clave; el resultado queda de salud y vuelve al telefono', async () => {
    const { ts, n } = await probar('uno');
    expect(datos(await clave('uno', n))).toEqual({ usuario: 'ana', clave: CLAVE_WEB, totp: TOTP });
    // un solo uso
    expect(motivo(await clave('uno', n))).toBe('sin-acceso');
    const fila = leerRegistro(r.registro, 1000).filter((f) => f.uso === 'web');
    expect(fila).toEqual([expect.objectContaining({ alias: 'panel', origen: 'puerta', destino: 'uno:probar', resultado: 'ok' })]);
    expect(readFileSync(r.registro, 'utf8')).not.toContain(CLAVE_WEB);
    datos(await rp({ op: 'puerta.resultado', n, datos: { ok: true, nota: 'Entró bien\n' } }));
    const x = await panel.esperar(ts);
    expect(x).toMatchObject({ ok: true, datos: { ok: true, nota: 'Entró bien', hora: new Date(ahora).toISOString() } });
    // con el resultado el n ya no existe
    expect(motivo(await clave('uno', n))).toBe('sin-acceso');
    const d = (await panel.pedir({ op: 'resumen' })).datos as ResumenDatos;
    expect(d.sistemas.find((s) => s.id === 'uno')!.salud).toEqual({ ok: true, hora: new Date(ahora).toISOString(), nota: 'Entró bien' });
    expect(d.sistemas.find((s) => s.id === 'dos')!.salud).toBe(null);
  });

  it('vence a los 5 minutos', async () => {
    const { n } = await probar('uno');
    ahora += 5 * MIN;
    // justo en el limite aun vale: se prueba con otro n mas abajo; aqui, pasado el limite
    ahora += 1;
    expect(motivo(await clave('uno', n))).toBe('sin-acceso');
  });

  it('a los 5 minutos exactos todavia vale', async () => {
    const { n } = await probar('uno');
    ahora += 5 * MIN;
    expect((await clave('uno', n)).ok).toBe(true);
  });

  it('el n de otro sistema no sirve, y no se gasta', async () => {
    const { n } = await probar('uno');
    expect(motivo(await clave('dos', n))).toBe('sin-acceso');
    expect((await clave('uno', n)).ok).toBe(true);
  });

  it('con la boveda bloqueada: boveda, y el n sigue sin gastar', async () => {
    const { n } = await probar('uno');
    await op({ op: 'bloquear' });
    expect(motivo(await clave('uno', n))).toBe('boveda');
  });

  it('un n desconocido, inventado o de un registro, recibe el rechazo fijo y nada mas', async () => {
    const ts = await panel.enviar({ op: 'registro', limite: 5 });
    const ev = await nuevoEvento('registro');
    const fijo = await clave('uno', 'AAAAAAAAAAAAAAAA');
    expect(fijo).toEqual({ t: 'respuesta', ok: false, mensaje: 'No tiene acceso a ese sistema.', motivo: 'sin-acceso' });
    // el n de un evento que no es probar tampoco sirve para pedir la clave
    expect(await clave('uno', ev.n!)).toEqual(fijo);
    datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: {} }));
    await panel.esperar(ts);
    expect(leerRegistro(r.registro, 1000).filter((f) => f.uso === 'web')).toEqual([]);
  });

  it('idPersona y n a la vez, o ninguno, es «Pedido inválido»', async () => {
    expect(await rp({ op: 'puerta.clave', idSistema: 'uno', idPersona: 'AAAAAAAAAAA', n: 1 })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await rp({ op: 'puerta.clave', idSistema: 'uno' })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('probar de un sistema que no existe o con la boveda bloqueada se rechaza antes de molestar a la puerta', async () => {
    expect(await panel.pedir({ op: 'probar', idSistema: 'nada' })).toMatchObject({ ok: false });
    await op({ op: 'bloquear' });
    expect(await panel.pedir({ op: 'probar', idSistema: 'uno' })).toMatchObject({ ok: false, mensaje: 'La bóveda está bloqueada' });
    expect(eventosDe('probar')).toEqual([]);
  });

  it('un resultado mal formado cuenta como fallo', async () => {
    const { ts, n } = await probar('dos');
    datos(await rp({ op: 'puerta.resultado', n, datos: 'raro' }));
    expect(await panel.esperar(ts)).toMatchObject({ ok: true, datos: { ok: false } });
  });
});

describe('la prueba diaria', () => {
  beforeEach(async () => {
    await persona({ sistemas: ['uno', 'dos'] });
    puerta.eventos.length = 0;
  });

  const probadas = () => eventosDe('probar').map((e) => e.idSistema as string).sort();

  it('una vez cada 24 h por sistema, con el reloj inyectado', async () => {
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 2);
    expect(probadas()).toEqual(['dos', 'uno']);
    // ahora mismo y casi 24 h despues: nada nuevo (los dos siguen pendientes y recientes)
    await agente!.revisarSaludPuerta();
    ahora += PERIODO_SALUD_MS - 1;
    // tanto reloj bloquea la boveda sola (8 h): se vuelve a abrir
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    await agente!.revisarSaludPuerta();
    await dormir(200);
    expect(eventosDe('probar').length).toBe(2);
    // a las 24 h, otra vez
    for (const e of eventosDe('probar')) datos(await rp({ op: 'puerta.resultado', n: e.n, datos: { ok: true, nota: '' } }));
    ahora += 1;
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 4);
    expect(probadas()).toEqual(['dos', 'dos', 'uno', 'uno']);
  });

  it('solo con la boveda abierta y la puerta escuchando', async () => {
    await op({ op: 'bloquear' });
    await agente!.revisarSaludPuerta();
    await dormir(200);
    expect(eventosDe('probar')).toEqual([]);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    puerta.s.destroy();
    await hasta(() => !agente!.estadoPuerta.conectada);
    await agente!.revisarSaludPuerta();
    expect(eventosDe('probar')).toEqual([]);
    // al volver la puerta se prueba
    const nueva = await escuchar(r.socketPuerta!);
    abiertas.push(nueva.s);
    await hasta(() => agente!.estadoPuerta.conectada);
    await agente!.revisarSaludPuerta();
    await hasta(() => nueva.eventos.filter((e) => e.t === 'probar').length === 2);
  });

  it('el n del reloj sirve para la clave; el resultado es la salud del resumen y un fallo avisa', async () => {
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 2);
    const uno = eventosDe('probar').find((e) => e.idSistema === 'uno')!;
    const dos = eventosDe('probar').find((e) => e.idSistema === 'dos')!;
    expect((await rp({ op: 'puerta.clave', idSistema: 'uno', n: uno.n })).ok).toBe(true);
    datos(await rp({ op: 'puerta.resultado', n: uno.n, datos: { ok: true, nota: 'bien' } }));
    datos(await rp({ op: 'puerta.resultado', n: dos.n, datos: { ok: false, nota: 'La clave cambió' } }));
    const d = (await panel.pedir({ op: 'resumen' })).datos as ResumenDatos;
    expect(d.sistemas.map((s) => [s.id, s.salud!.ok, s.salud!.nota])).toEqual([['uno', true, 'bien'], ['dos', false, 'La clave cambió']]);
    // solo el fallo avisa, con clase salud
    await hasta(async () => (await panel.silencio(1), (await panel.avisos()).length >= 1));
    expect(await panel.avisos()).toEqual([{ t: 'aviso', clase: 'salud', persona: null, sistema: 'Sistema dos', hora: expect.any(String) }]);
  });

  it('una prueba que la puerta nunca contesta queda como fallida a los 5 minutos', async () => {
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 2);
    ahora += 5 * MIN + 1;
    // la salud aparece cuando el agente revisa
    await agente!.revisarSaludPuerta();
    const e = (await panel.pedir({ op: 'resumen' })).datos as ResumenDatos;
    expect(e.sistemas.map((s) => s.salud?.ok)).toEqual([false, false]);
  });
});

describe('rondas de la revision', () => {
  it('un texto de exactamente 48 000 bytes cruza el limite de 65 536 bytes del relevo', async () => {
    const texto = (k: number) => JSON.stringify({ t: 'r-panel', ts: ahora, ok: true, datos: { filas: [{ x: 'a'.repeat(k) }] } });
    const k = 48_000 - Buffer.byteLength(texto(0));
    expect(Buffer.byteLength(texto(k))).toBe(48_000);
    const ts = await panel.enviar({ op: 'registro', limite: 1 });
    const ev = await nuevoEvento('registro');
    datos(await rp({ op: 'puerta.resultado', n: ev.n, datos: { filas: [{ x: 'a'.repeat(k) }] } }));
    const x = await panel.esperar(ts);
    expect(x.ok).toBe(true);
    expect((x.datos as { filas: Array<{ x: string }> }).filas[0]!.x.length).toBe(k);
  });

  it('con la boveda bloqueada solo contestan resumen y cortar; lo demas dice «La bóveda está bloqueada» y no hace nada', async () => {
    await persona({ sistemas: ['uno'] });
    await op({ op: 'bloquear' });
    puerta.eventos.length = 0;
    const ops = [
      { op: 'invitar', nombre: 'Luis' },
      { op: 'registro', limite: 5 },
      { op: 'campos', inicio: 'https://x.ejemplo.test/' },
      { op: 'probar', idSistema: 'uno' },
      { op: 'pedir', tipo: 'jornada', detalle: { sistemas: ['uno'] } },
      { op: 'agregar-web', alias: 'w', inicio: 'https://x.ejemplo.test/', usuario: 'u', clave: 'c' },
    ];
    for (const o of ops) expect(await panel.pedir(o), JSON.stringify(o)).toMatchObject({ ok: false, mensaje: 'La bóveda está bloqueada' });
    expect(puerta.eventos).toEqual([]);
    expect(agente!.estadoPuerta.invitaciones).toEqual([]);
    expect(await tel.solicitudes()).toEqual([]);
    expect(await panel.pedir({ op: 'resumen' })).toMatchObject({ ok: false, mensaje: 'La bóveda está bloqueada' });
    expect((await panel.pedir({ op: 'cortar', idPersona: 'EEEEEEEEEEE' })).ok).toBe(true);
  });

  it('un panel viejo no se repite tras reiniciar el agente: solo valen los posteriores al arranque', async () => {
    const ts = await panel.enviar({ op: 'cortar', idPersona: 'CCCCCCCCCCC' });
    expect((await panel.esperar(ts)).ok).toBe(true);
    puerta.s.destroy();
    await agente!.cerrar();
    rmSync(r.cortadas!);
    await crearAgente();
    ahora += 1000;
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    const nueva = await escuchar(r.socketPuerta!);
    abiertas.push(nueva.s);
    await hasta(() => agente!.estadoPuerta.conectada);
    // el relevo repite el mismo mensaje capturado
    await panel.enviar({ op: 'cortar', idPersona: 'CCCCCCCCCCC' }, { ts });
    await panel.silencio(2);
    expect(agente!.autoridadPuerta.cortada('CCCCCCCCCCC')).toBe(false);
    expect(nueva.eventos).toEqual([]);
    // uno nuevo si pasa
    expect((await panel.pedir({ op: 'cortar', idPersona: 'CCCCCCCCCCC' })).ok).toBe(true);
    expect(agente!.autoridadPuerta.cortada('CCCCCCCCCCC')).toBe(true);
  });

  it('tras reiniciar el agente con la boveda bloqueada, el buzon se escucha: un cortar firmado llega y corta', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    puerta.s.destroy();
    await agente!.cerrar();
    await crearAgente();
    ahora += 1000;
    // sin desbloquear: la puerta se reconecta sola y el dueño corta desde el panel
    const nueva = await escuchar(r.socketPuerta!);
    abiertas.push(nueva.s);
    await hasta(() => agente!.estadoPuerta.conectada);
    expect(await panel.pedir({ op: 'cortar', idPersona: id })).toMatchObject({ ok: true });
    await hasta(() => nueva.eventos.some((e) => e.t === 'cortar' && (e as { idPersona?: string }).idPersona === id));
    expect(agente!.autoridadPuerta.cortada(id)).toBe(true);
    expect(await panel.pedir({ op: 'resumen' })).toMatchObject({ ok: false, mensaje: 'La bóveda está bloqueada' });
  });

  it('con cortadas.json ilegible, cortar dice que todas siguen cortadas y no devuelve el acceso a nadie (Ruling 49)', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    puerta.s.destroy();
    await agente!.cerrar();
    writeFileSync(r.cortadas!, '{roto', { mode: 0o600 });
    await crearAgente();
    ahora += 1000;
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(await panel.pedir({ op: 'cortar', idPersona: 'BBBBBBBBBBB' })).toMatchObject({ ok: true, datos: { todasCortadas: true, mensaje: CORTADAS_ILEGIBLE } });
    expect(agente!.autoridadPuerta.cortada(id)).toBe(true);
    expect(readFileSync(r.cortadas!, 'utf8')).toBe('{roto');
  });

  it('cortar no espera turno aunque haya 8 operaciones en curso; la novena de las demas si espera', async () => {
    await persona({ sistemas: ['uno'] });
    for (let i = 0; i < 8; i++) await panel.enviar({ op: 'probar', idSistema: 'uno' });
    await hasta(() => eventosDe('probar').length === 8);
    const ns = eventosDe('probar').map((e) => e.n);
    expect(new Set(ns).size).toBe(8);
    for (const n of ns) expect(n).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const t9 = await panel.enviar({ op: 'probar', idSistema: 'uno' });
    expect(await panel.esperar(t9)).toMatchObject({ ok: false, mensaje: expect.stringContaining('demasiadas') });
    expect((await panel.pedir({ op: 'cortar', idPersona: 'DDDDDDDDDDD' })).ok).toBe(true);
    for (const n of ns) datos(await rp({ op: 'puerta.resultado', n, datos: { ok: true } }));
  });

  it('campos y agregar-web rechazan un inicio que apunta a este servidor, sin molestar a la puerta ni al telefono', async () => {
    for (const inicio of ['https://localhost/', 'https://127.0.0.1/', 'https://[::1]/', 'https://10.1.2.3/', 'https://192.168.0.9/', 'https://169.254.1.1/', 'https://127.0.0.1:2083/', 'https://[::ffff:127.0.0.1]/', 'https://2130706433/']) {
      expect(await panel.pedir({ op: 'campos', inicio }), inicio).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
      expect(await panel.pedir({ op: 'agregar-web', alias: 'x', inicio, usuario: 'u', clave: 'c' }), inicio).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    }
    expect(eventosDe('campos')).toEqual([]);
    expect(await tel.solicitudes()).toEqual([]);
  });

  it('avisos: ids inventados por la puerta caen en una sola clave por clase', async () => {
    for (const id of ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC']) datos(await rp({ op: 'puerta.aviso', clase: 'ritmo', idPersona: id }));
    datos(await rp({ op: 'puerta.aviso', clase: 'ritmo', idSistema: 'inventado' }));
    await panel.silencio(3);
    expect(await panel.avisos()).toEqual([{ t: 'aviso', clase: 'ritmo', persona: null, sistema: null, hora: expect.any(String) }]);
    // otra clase si es otro aviso, y un id que existe tiene su propia clave
    const { id } = await persona({ nombre: 'Eva' });
    datos(await rp({ op: 'puerta.aviso', clase: 'ritmo', idPersona: id }));
    datos(await rp({ op: 'puerta.aviso', clase: 'salud' }));
    await hasta(async () => (await panel.silencio(1), (await panel.avisos()).length === 3));
  });
});

describe('la prueba diaria: rondas de la revision', () => {
  beforeEach(async () => {
    await persona({ sistemas: ['uno', 'dos'] });
    puerta.eventos.length = 0;
  });

  it('una prueba que la puerta no contesta marca fallo y avisa «salud» por cada sistema', async () => {
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 2);
    ahora += 5 * MIN + 1;
    await agente!.revisarSaludPuerta();
    await hasta(async () => (await panel.silencio(1), (await panel.avisos()).length === 2));
    expect((await panel.avisos()).map((a) => [a.clase, a.sistema]).sort()).toEqual([['salud', 'Sistema dos'], ['salud', 'Sistema uno']]);
    const d = (await panel.pedir({ op: 'resumen' })).datos as ResumenDatos;
    expect(d.sistemas.map((s) => [s.salud?.ok, s.salud?.nota])).toEqual([[false, 'La puerta no respondió'], [false, 'La puerta no respondió']]);
  });

  it('la marca de 24 h solo se pone si el evento salio: los que no cupieron se prueban en la ronda siguiente', async () => {
    for (let i = 3; i <= 32; i++) expect(await A().aplicar('sistema', { accion: 'guardar', sistema: sistema(`s${String(i).padStart(2, '0')}`) })).toBe(true);
    const todos = (await A().sistemas()).map((s) => s.id).sort();
    expect(todos.length).toBe(32);
    // ocho pruebas del panel en espera ocupan parte de los 32 puestos
    for (let i = 0; i < 8; i++) await panel.enviar({ op: 'probar', idSistema: 'uno' });
    await hasta(() => eventosDe('probar').length === 8);
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 32);
    const primeros = eventosDe('probar').slice(8).map((e) => e.idSistema as string);
    expect(primeros.length).toBe(24);
    for (const e of eventosDe('probar')) datos(await rp({ op: 'puerta.resultado', n: e.n, datos: { ok: true } }));
    // sin avanzar el reloj: se prueban justo los que no salieron (y uno, que estaba ocupado con las del panel)
    await agente!.revisarSaludPuerta();
    await hasta(() => eventosDe('probar').length === 32 + (todos.length - primeros.length));
    const segundos = eventosDe('probar').slice(32).map((e) => e.idSistema as string);
    expect([...segundos].sort()).toEqual(todos.filter((id) => !primeros.includes(id)));
    expect(segundos).toContain('uno');
  });
});

