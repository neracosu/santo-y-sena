// Politica por credencial en el agente (Task 3): cambiarla con la frase o con el telefono y verla en lista y estado.
// Agente real, relevo real en un puerto al azar y el telefono de la PWA en Node.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { leerEnlace, textoSolicitud } from '../../pwa/src/logica.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import { Agente, MENSAJE_BLOQUEADA, type Ejecutores } from '../src/agente.js';
import { ENTRE_ALIAS_MS } from '../src/aprobaciones.js';
import { abrirConFrase, opcionesArgon, type Entrada } from '../src/boveda.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { darDeAlta, relevoDePrueba, telefonoNuevo } from './fijos/telefono.js';

vi.setConfig({ testTimeout: 30_000 });

// La escritura de la copia de los horarios se puede detener en una promesa que controla la prueba (la carrera de un
// bloqueo a mitad del desbloqueo). Sin `pausa`, es la real.
const copia = vi.hoisted(() => ({ pausa: null as Promise<void> | null, llego: null as (() => void) | null }));
vi.mock('../src/politicas.js', async (original) => {
  const real = await original<typeof import('../src/politicas.js')>();
  return {
    ...real,
    guardarHorarios: async (...a: Parameters<typeof real.guardarHorarios>) => {
      const p = copia.pausa;
      if (p) {
        copia.pausa = null;
        copia.llego?.();
        await p;
      }
      return real.guardarHorarios(...a);
    },
  };
});

const FRASE = 'frase de prueba larga';
const HORARIO = { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '18:00' };
const ENT_HTTP: Entrada = {
  alias: 'api',
  tipo: 'http',
  secreto: 'tok-secreto-inventado-98765',
  plantilla: { base: 'https://ejemplo.test/v1', auth: { forma: 'bearer' } },
};
const ENT_SQL: Entrada = {
  alias: 'bd',
  tipo: 'mysql',
  secreto: 'clave-mysql-inventada-4321',
  plantilla: { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda'], permiteDump: true },
};
const ENT_WEB: Entrada = {
  alias: 'panel',
  tipo: 'web',
  secreto: JSON.stringify({ clave: 'clave-web-inventada-123' }),
  plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
};

const dormir = (ms: number) => new Promise((res) => setTimeout(res, ms));
const noUsado = async () => 99;
// el de http se cambia por prueba (vuelve a noUsado en cada una)
let httpEj: Ejecutores['http'] = noUsado;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: (e, a, f) => httpEj(e, a, f) };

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

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
let dir: string;
let r: Rutas;
let ahora: number;
let agente: Agente | undefined;
const abiertas: Socket[] = [];

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-politica-'));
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
  httpEj = noUsado;
  copia.pausa = null;
  copia.llego = null;
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores, esperaAprobacionMs: 8000 });
  await agente.escuchar();
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
  for (const entrada of [ENT_HTTP, ENT_SQL, ENT_WEB]) expect((await op({ op: 'agregar', frase: FRASE, entrada })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);

type Fila = { alias: string; politica: unknown };
const lista = async (): Promise<Fila[]> => ((await op({ op: 'lista' })) as { datos: Fila[] }).datos;
const politicaDe = async (alias: string) => (await lista()).find((x) => x.alias === alias)?.politica;
const enDisco = async (alias: string) =>
  ((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.find((e) => e.alias === alias) as { politica?: unknown } | undefined)?.politica;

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

async function hasta(f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return;
    await dormir(25);
  }
  throw new Error('no se cumplio a tiempo');
}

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
  return t;
}

const final = (m: Msg[]) => m.at(-1) as Msg;

describe('politica con la frase', () => {
  it('pone el tope, lista la muestra y sigue ahi tras bloquear y desbloquear', async () => {
    const res = await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: FRASE });
    expect(res).toEqual({ t: 'respuesta', ok: true, datos: { alias: 'api', politica: { tope: 30 } } });
    expect(await lista()).toEqual([
      { alias: 'api', tipo: 'http', destino: 'https://ejemplo.test/v1', vence: null, politica: { tope: 30 } },
      { alias: 'bd', tipo: 'mysql', destino: 'localhost:3306/tienda', vence: null, politica: null },
      { alias: 'panel', tipo: 'web', destino: 'https://panel.ejemplo.test/entrar', vence: null, politica: null },
    ]);
    expect(await enDisco('api')).toEqual({ tope: 30 });
    // estado: la politica va en cada permiso
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 30 })).ok).toBe(true);
    const e = (await op({ op: 'estado' })) as { datos: { permisos: Array<{ alias: string; politica: unknown }> } };
    expect(e.datos.permisos.map((x) => [x.alias, x.politica])).toEqual([['api', { tope: 30 }], ['bd', null]]);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(await politicaDe('api')).toEqual({ tope: 30 });
  });

  it('frase mala falla y no cambia; con la boveda bloqueada falla con el mensaje de bloqueada', async () => {
    const mala = await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: 'otra frase que no es' });
    expect(mala.ok).toBe(false);
    expect(await politicaDe('api')).toBeNull();
    expect(await enDisco('api')).toBeUndefined();
    ahora += 10 * 60_000; // pasa la demora tras la frase mala
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect(await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: FRASE })).toMatchObject({ ok: false, mensaje: MENSAJE_BLOQUEADA });
    expect(await op({ op: 'politica', alias: 'api', cambio: { tope: 30 } })).toMatchObject({ ok: false, mensaje: MENSAJE_BLOQUEADA });
    expect(await enDisco('api')).toBeUndefined();
  });

  it('null quita esa regla y deja las demas; quitar las quita todas y lista da null', async () => {
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: HORARIO, tope: 30 }, frase: FRASE })).ok).toBe(true);
    expect(await politicaDe('api')).toEqual({ horario: HORARIO, tope: 30 });
    expect(await op({ op: 'politica', alias: 'api', cambio: { horario: null }, frase: FRASE })).toMatchObject({ ok: true, datos: { politica: { tope: 30 } } });
    expect(await politicaDe('api')).toEqual({ tope: 30 });
    expect(await op({ op: 'politica', alias: 'api', cambio: { quitar: true }, frase: FRASE })).toMatchObject({ ok: true, datos: { politica: {} } });
    expect(await politicaDe('api')).toBeNull();
    expect(await enDisco('api')).toBeUndefined();
  });

  it('rechaza: siempre sin telefono, credencial web, alias que no existe, cambio sin efecto y una politica invalida', async () => {
    expect((await op({ op: 'politica', alias: 'api', cambio: { siempre: true }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'panel', cambio: { tope: 5 }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'nada', cambio: { tope: 5 }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'api', cambio: { tope: 5000 }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'api', cambio: { tope: null }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'api', cambio: { quitar: true, tope: 5 }, frase: FRASE })).ok).toBe(false);
    expect((await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: FRASE })).ok).toBe(true);
    const igual = await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: FRASE });
    expect(igual).toMatchObject({ ok: false });
    expect((igual as { mensaje: string }).mensaje).toContain('ya está así');
    expect(await politicaDe('api')).toEqual({ tope: 30 });
    expect(await politicaDe('panel')).toBeNull();
  });

  it('sin frase y sin telefono falla pidiendo la frase', async () => {
    const res = await op({ op: 'politica', alias: 'api', cambio: { tope: 30 } });
    expect(res).toMatchObject({ ok: false, motivo: 'sin-telefono' });
    expect((res as { mensaje: string }).mensaje).toContain('frase');
    expect(await politicaDe('api')).toBeNull();
  });

  it('quitar la credencial se lleva su politica: otra con el mismo alias nace sin politica', async () => {
    expect((await op({ op: 'politica', alias: 'api', cambio: { tope: 30 }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'api' })).ok).toBe(true);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_HTTP })).ok).toBe(true);
    expect(await politicaDe('api')).toBeNull();
    expect(await enDisco('api')).toBeUndefined();
  });
});

describe('politica con el telefono', () => {
  it('sin frase pide al telefono con el antes y el despues; aprobada se guarda, rechazada no cambia y falla', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'politica', alias: 'api', cambio: { tope: 30 } });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('politica');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api', antes: {}, despues: { tope: 30 } });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toMatchObject({ ok: true, datos: { alias: 'api', politica: { tope: 30 } } });
    expect(await politicaDe('api')).toEqual({ tope: 30 });
    expect(await enDisco('api')).toEqual({ tope: 30 });

    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion({ op: 'politica', alias: 'api', cambio: { quitar: true } });
    const p2 = await solicitudNueva(t.tel);
    expect(JSON.parse(p2.solicitud.detalle)).toEqual({ alias: 'api', antes: { tope: 30 }, despues: {} });
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    expect(final(await d2.fin)).toMatchObject({ ok: false });
    expect(await politicaDe('api')).toEqual({ tope: 30 });
    expect(await enDisco('api')).toEqual({ tope: 30 });
  });

  it('si la politica cambia por otro lado mientras el telefono decide, lo aprobado no se aplica y queda lo otro (I5)', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'politica', alias: 'api', cambio: { tope: 30 } });
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api', antes: {}, despues: { tope: 30 } });
    // mientras tanto, la frase pone otra
    expect((await op({ op: 'politica', alias: 'api', cambio: { tope: 10 }, frase: FRASE })).ok).toBe(true);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = final(await d.fin);
    expect(m).toMatchObject({ t: 'respuesta', ok: false, motivo: 'fallo' });
    expect(m.mensaje).toContain('cambió mientras tanto');
    expect(await politicaDe('api')).toEqual({ tope: 10 });
    expect(await enDisco('api')).toEqual({ tope: 10 });
  });

  it('con telefono emparejado, siempre se puede poner con la frase', async () => {
    await emparejar();
    expect(await op({ op: 'politica', alias: 'bd', cambio: { siempre: true }, frase: FRASE })).toMatchObject({ ok: true, datos: { politica: { siempre: true } } });
    expect(await op({ op: 'politica', alias: 'bd', cambio: { siempre: false }, frase: FRASE })).toMatchObject({ ok: true, datos: { politica: {} } });
    expect(await politicaDe('bd')).toBeNull();
  });
});

describe('horario con el telefono', () => {
  // El reloj del agente queda quieto en `ahora`. Una franja no puede incluir el minuto 23:59 (hasta es exclusivo):
  // si la prueba arranca entre 23:50 y 23:59, el reloj se adelanta 20 minutos (al dia siguiente). Adelantarlo nunca
  // atrasarlo: el telefono mira con su propio reloj que la solicitud no este vencida.
  beforeEach(() => {
    const d = new Date(ahora);
    if (d.getHours() * 60 + d.getMinutes() >= 23 * 60 + 50) ahora += 20 * 60_000;
  });
  // fuera: solo el dia de manana; dentro: todos los dias, todo el dia
  const fuera = () => ({ dias: [(new Date(ahora).getDay() + 1) % 7], desde: '00:00', hasta: '23:59' });
  const DENTRO = { dias: [0, 1, 2, 3, 4, 5, 6], desde: '00:00', hasta: '23:59' };
  const pendientes = () => (agente as unknown as { aprob: { pendientes(): number } }).aprob.pendientes();
  const sinSolicitud = async (tel: Telefono) => expect(await tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
  const usarPedido = (alias: string, uso = 'http') => ({ op: 'usar', alias, uso, args: uso === 'http' ? ['GET', '/x'] : [], origen: 'cli' });
  const filas = () => readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; resultado: string });
  const reiniciar = async () => {
    await agente!.cerrar();
    agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores, esperaAprobacionMs: 8000 });
    await agente.escuchar();
  };

  it('horario: fuera de la franja, con o sin permiso, no se pide nada al telefono emparejado', async () => {
    const t = await emparejar();
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: fuera() }, frase: FRASE })).ok).toBe(true);
    for (const conPermiso of [false, true]) {
      if (conPermiso) expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
      const m = await (await conexion(usarPedido('api'))).fin;
      expect(m).toHaveLength(1);
      expect(final(m)).toMatchObject({ t: 'respuesta', ok: false });
      expect(final(m).mensaje).toContain('hora del servidor');
      expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'horario' });
      expect(pendientes()).toBe(0);
      await sinSolicitud(t.tel);
    }
  });

  it('horario: bloqueada con la copia, fuera rechaza sin pedir desbloquear; dentro pide desbloquear como hoy', async () => {
    const t = await emparejar();
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: fuera() }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'politica', alias: 'bd', cambio: { horario: DENTRO }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const m = await (await conexion(usarPedido('api'))).fin;
    expect(m).toHaveLength(1);
    expect(final(m).mensaje).toContain('no se pidió aprobación');
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'horario' });
    expect(pendientes()).toBe(0);
    await sinSolicitud(t.tel);
    const d = await conexion(usarPedido('bd', 'mysql'));
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    const m2 = await d.fin;
    expect(m2[0]).toEqual({ t: 'esperando' });
    expect(final(m2)).toMatchObject({ ok: false });
  });

  it('horario: sin copia, el desbloqueo aprobado aplica el horario de la boveda antes de correr nada', async () => {
    const t = await emparejar();
    let corrio = false;
    httpEj = async () => {
      corrio = true;
      return 0;
    };
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: fuera() }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    rmSync(join(dir, 'horarios.json'), { force: true });
    await reiniciar();
    const d = await conexion(usarPedido('api'));
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(final(m)).toMatchObject({ ok: false });
    expect(final(m).mensaje).toContain('hora del servidor');
    // al telefono si se le pregunto (el desbloqueo): el mensaje no dice lo contrario
    expect(final(m).mensaje).not.toContain('no se pidió aprobación');
    expect(corrio).toBe(false);
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'horario' });
    // y la copia quedo reescrita al abrir
    expect(JSON.parse(readFileSync(join(dir, 'horarios.json'), 'utf8'))).toEqual({ api: fuera() });
  });

  it('horario: fuera de la franja, cambiar la politica sin frase no suena el telefono y pide la frase; con la frase si (I2)', async () => {
    const t = await emparejar();
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: fuera() }, frase: FRASE })).ok).toBe(true);
    for (const cambio of [{ quitar: true }, { horario: null }, { tope: 5 }]) {
      const res = await op({ op: 'politica', alias: 'api', cambio });
      expect(res).toMatchObject({ ok: false, motivo: 'horario' });
      expect((res as { mensaje: string }).mensaje).toContain('fuera de su horario');
      expect((res as { mensaje: string }).mensaje).toContain('frase');
      expect(pendientes()).toBe(0);
      await sinSolicitud(t.tel);
      expect(await politicaDe('api')).toEqual({ horario: fuera() });
    }
    // otra credencial sin horario sigue pidiendo al telefono
    const d = await conexion({ op: 'politica', alias: 'bd', cambio: { tope: 5 } });
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'bd', antes: {}, despues: { tope: 5 } });
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
    // con la frase el cambio se hace
    expect(await op({ op: 'politica', alias: 'api', cambio: { quitar: true }, frase: FRASE })).toMatchObject({ ok: true, datos: { politica: {} } });
    expect(await politicaDe('api')).toBeNull();
  });

  it('horario: dentro de la franja, cambiar la politica sin frase se pide al telefono como siempre (I2)', async () => {
    const t = await emparejar();
    expect((await op({ op: 'politica', alias: 'api', cambio: { horario: DENTRO }, frase: FRASE })).ok).toBe(true);
    const d = await conexion({ op: 'politica', alias: 'api', cambio: { quitar: true } });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('politica');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api', antes: { horario: DENTRO }, despues: {} });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: true, datos: { politica: {} } });
    expect(await politicaDe('api')).toBeNull();
  });

  it('horario: aprobar en el telefono una politica que excluye la hora actual corta el uso en curso (Review Focus 4)', async () => {
    const t = await emparejar();
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    httpEj = (_e, _a, f) =>
      new Promise<number>((res) => {
        empezo();
        f.senal.addEventListener('abort', () => res(143), { once: true });
      });
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 })).ok).toBe(true);
    const u = await conexion(usarPedido('api'));
    await empezado;
    const d = await conexion({ op: 'politica', alias: 'api', cambio: { horario: fuera() } });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('politica');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: true });
    expect((await u.fin).find((x) => x.t === 'codigo')).toEqual({ t: 'codigo', n: 143 });
  });
});

describe('un bloqueo en medio del desbloqueo', () => {
  const usarPedido = (alias: string) => ({ op: 'usar', alias, uso: 'http', args: ['GET', '/x'], origen: 'cli' });
  const permisos = async () => ((await op({ op: 'estado' })) as { datos: { permisos: Array<{ alias: string }>; desbloqueada: boolean } }).datos;
  const detener = () => {
    let soltar!: () => void;
    copia.pausa = new Promise<void>((res) => (soltar = res));
    const llego = new Promise<void>((res) => (copia.llego = res));
    return { soltar, llego };
  };

  it('aprobado en el telefono no deja permiso si la boveda se bloquea mientras se escribe la copia', async () => {
    const t = await emparejar();
    let corrio = false;
    httpEj = async () => {
      corrio = true;
      return 0;
    };
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const d = await conexion(usarPedido('api'));
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    const pausa = detener();
    const aprobado = t.tel.aprobar(p.id);
    await pausa.llego;
    // la boveda ya esta abierta en memoria y la copia se esta escribiendo: se bloquea en ese momento
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    pausa.soltar();
    await aprobado;
    expect(final(await d.fin)).toMatchObject({ ok: false });
    expect(corrio).toBe(false);
    expect(await permisos()).toMatchObject({ desbloqueada: false, permisos: [] });
    // al abrirla otra vez, el alias vuelve a pedir permiso al telefono en vez de correr
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect((await permisos()).permisos).toEqual([]);
    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion(usarPedido('api'));
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('permiso');
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    const m2 = await d2.fin;
    expect(m2[0]).toEqual({ t: 'esperando' });
    expect(final(m2)).toMatchObject({ ok: false });
    expect(corrio).toBe(false);
  });

  it('con la frase, un bloqueo mientras se escribe la copia no responde ok', async () => {
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const pausa = detener();
    const res = op({ op: 'desbloquear', frase: FRASE });
    await pausa.llego;
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    pausa.soltar();
    expect(await res).toMatchObject({ ok: false });
    expect((await permisos()).desbloqueada).toBe(false);
  });
});

describe('tope de usos por hora', () => {
  const usarPedido = { op: 'usar', alias: 'api', uso: 'http', args: ['GET', '/x'], origen: 'cli' };
  const pendientes = () => (agente as unknown as { aprob: { pendientes(): number } }).aprob.pendientes();
  const cuenta = (alias = 'api') => (agente as unknown as { usos: { usos(a: string): number } }).usos.usos(alias);
  const sinSolicitud = async (tel: Telefono) => expect(await tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
  const filas = () => readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; uso: string; resultado: string });
  const permisos = async () => ((await op({ op: 'estado' })) as { datos: { permisos: Array<{ alias: string }> } }).datos.permisos.map((x) => x.alias);
  let corridos = 0;
  beforeEach(() => {
    corridos = 0;
    httpEj = async () => {
      corridos++;
      return 0;
    };
  });
  const tope = async (n: number | null) => expect((await op({ op: 'politica', alias: 'api', cambio: { tope: n }, frase: FRASE })).ok).toBe(true);
  const permitir = async (minutos = 120) => expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos })).ok).toBe(true);
  // un uso que corre sin preguntar: un solo mensaje, el codigo
  const corre = async () => {
    const antes = corridos;
    expect(await (await conexion(usarPedido)).fin).toEqual([{ t: 'codigo', n: 0 }]);
    expect(corridos).toBe(antes + 1);
  };
  const DETALLE = { alias: 'api', tipo: 'http', destino: 'https://ejemplo.test/v1', tope: 3, usos: 3 };

  it('tope: tres usos corren; el cuarto pide tope al telefono; rechazado no corre, registra tope y el permiso sigue', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect(JSON.parse(p.solicitud.detalle)).toEqual(DETALLE);
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toMatchObject({ t: 'respuesta', ok: false, motivo: 'rechazada' });
    expect(final(m).mensaje).toContain('«api»');
    expect(corridos).toBe(3);
    expect(filas().filter((f) => f.uso === 'http').map((f) => f.resultado)).toEqual(['ok', 'ok', 'ok', 'tope']);
    expect(await permisos()).toEqual(['api']);
  });

  it('tope: aprobada la solicitud corre el cuarto y empieza una tanda nueva; al llenarla vuelve a preguntar', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toEqual({ t: 'codigo', n: 0 });
    expect(corridos).toBe(4);
    expect(cuenta()).toBe(1);
    await corre();
    await corre();
    await sinSolicitud(t.tel);
    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion(usarPedido);
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('tope');
    expect(JSON.parse(p2.solicitud.detalle)).toEqual(DETALLE);
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    expect(final(await d2.fin)).toMatchObject({ ok: false });
    expect(corridos).toBe(6);
  });

  it('tope: sin telefono emparejado el cuarto falla diciendo como subirlo', async () => {
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const m = await (await conexion(usarPedido)).fin;
    expect(m).toHaveLength(1);
    expect(final(m)).toMatchObject({ t: 'respuesta', ok: false });
    expect(final(m).mensaje).toContain('santo politica api --tope');
    expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'tope' });
    expect(corridos).toBe(3);
  });

  it('tope: pasada la ventana de 60 minutos el siguiente corre sin preguntar', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    ahora += 61 * 60_000;
    await corre();
    await sinSolicitud(t.tel);
    expect(pendientes()).toBe(0);
  });

  it('tope: bloquear y desbloquear no reinicia la cuenta', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    await permitir();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false });
    expect(corridos).toBe(3);
  });

  // dos usos a la vez con el tope alcanzado: el segundo se une a la solicitud del primero. Si no se uniera, el freno
  // de 20 s por alias le responderia al instante con motivo 'freno' (y no 'rechazada' ni una corrida)
  const dosALaVez = async () => {
    const a = await conexion(usarPedido);
    const b = await conexion(usarPedido);
    await hasta(() => a.mensajes.length > 0 && b.mensajes.length > 0);
    expect(pendientes()).toBe(1);
    return { a, b };
  };

  it('tope: dos usos a la vez con el tope alcanzado se unen en una solicitud; rechazada, los dos lo saben', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const { a, b } = await dosALaVez();
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await a.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
    expect(final(await b.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
    await sinSolicitud(t.tel);
    expect(corridos).toBe(3);
  });

  it('tope: dos usos a la vez con el tope alcanzado se unen en una solicitud; aprobada, corren los dos', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const { a, b } = await dosALaVez();
    const p = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await a.fin)).toEqual({ t: 'codigo', n: 0 });
    expect(final(await b.fin)).toEqual({ t: 'codigo', n: 0 });
    expect(corridos).toBe(5);
    expect(cuenta()).toBe(2);
    await sinSolicitud(t.tel);
  });

  it('tope: si esperaban mas usos que la tanda nueva, los que sobran fallan diciendo que se volvio a llegar', async () => {
    const t = await emparejar();
    await tope(1);
    await permitir();
    await corre();
    const { a, b } = await dosALaVez();
    const p = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const fins = [final(await a.fin), final(await b.fin)];
    expect(fins).toContainEqual({ t: 'codigo', n: 0 });
    const fallo = fins.find((x) => x.t === 'respuesta')!;
    expect(fallo).toMatchObject({ ok: false });
    expect(fallo.mensaje).toContain('volvió a llegar a su tope de 1 uso por hora');
    expect(corridos).toBe(2);
    expect(filas().filter((f) => f.uso === 'http').map((f) => f.resultado).sort()).toEqual(['ok', 'ok', 'tope']);
  });

  it('tope: un bloqueo con la solicitud pendiente no deja nada: aprobarla despues no reinicia ni corre, tampoco al abrir', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect(final(await d.fin)).toMatchObject({ ok: false, motivo: 'cancelada' });
    await t.tel.aprobar(p.id).catch(() => undefined);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    await permitir();
    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion(usarPedido);
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('tope');
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    // las respuestas del telefono se ejecutan en orden: procesado este rechazo, la aprobacion tardia ya se proceso
    expect(final(await d2.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
    expect(cuenta()).toBe(3);
    expect(corridos).toBe(3);
  });

  it('tope: si el permiso vence mientras se espera, aprobar no da otra tanda', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir(1);
    for (let i = 0; i < 3; i++) await corre();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    ahora += 61_000; // vence el permiso de 1 minuto; la solicitud (5 min) sigue viva
    await t.tel.aprobar(p.id);
    const m = final(await d.fin);
    expect(m).toMatchObject({ ok: false, motivo: 'fallo' });
    expect(m.mensaje).toContain('venció antes de la aprobación');
    expect(cuenta()).toBe(3);
    expect(corridos).toBe(3);
    expect(await permisos()).toEqual([]);
  });

  // Solo el aviso de tope (que nombra el tope y la cuenta) da otra tanda: ni el permiso ni el desbloqueo con alias
  // reinician la cuenta. El uso que esperaba termina sin correr (el freno de 20 s no deja pedir el tope enseguida) y el
  // siguiente, pasados los 20 s, pide el tope.
  const terminaPorTope = async (d: Awaited<ReturnType<typeof conexion>>) => {
    const m = final(await d.fin);
    expect(m).toMatchObject({ t: 'respuesta', ok: false });
    expect(m.mensaje).toContain('llegó a su tope de 3 usos por hora');
    expect(m.mensaje).toContain('intentar en unos segundos');
    expect(filas().at(-1)).toMatchObject({ alias: 'api', uso: 'http', resultado: 'tope' });
  };
  const luegoPideTope = async (tel: Telefono) => {
    ahora += ENTRE_ALIAS_MS;
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect((JSON.parse(p.solicitud.detalle) as { usos: number }).usos).toBeGreaterThanOrEqual(3);
    expect(await tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
  };

  it('tope: abrir la boveda en el telefono para un uso con el tope alcanzado da el permiso pero no otra tanda', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await terminaPorTope(d);
    expect(corridos).toBe(3);
    expect(cuenta()).toBe(3);
    // el permiso que dio el desbloqueo queda
    expect(await permisos()).toEqual(['api']);
    await luegoPideTope(t.tel);
    expect(corridos).toBe(3);
  });

  it('tope: con el tope alcanzado, revocar y usar pide permiso; aprobarlo no corre ni reinicia la cuenta (I1)', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    expect((await op({ op: 'revocar', alias: 'api' })).ok).toBe(true);
    expect(await permisos()).toEqual([]);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('permiso');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await terminaPorTope(d);
    expect(corridos).toBe(3);
    expect(cuenta()).toBe(3);
    expect(await permisos()).toEqual(['api']);
    await luegoPideTope(t.tel);
    expect(corridos).toBe(3);
    expect(cuenta()).toBe(3);
  });

  it('tope: si el telefono desaparece entre el chequeo y el pedido, el texto es el de sin telefono', () => {
    const m = (agente as unknown as { mensajeTopeNoDado(r: { ok: false; motivo: string }, a: string, t: number): string }).mensajeTopeNoDado(
      { ok: false, motivo: 'sin-telefono' },
      'api',
      3,
    );
    expect(m).toContain('3 usos por hora');
    expect(m).toContain('santo politica api --tope N');
  });

  it('tope: sin permiso y con el tope alcanzado se pide solo el permiso; aprobado no corre y la cuenta sigue', async () => {
    const t = await emparejar();
    await tope(3);
    await permitir(1);
    for (let i = 0; i < 3; i++) await corre();
    ahora += 61_000; // vence el permiso
    expect(await permisos()).toEqual([]);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('permiso');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await terminaPorTope(d);
    expect(corridos).toBe(3);
    expect(cuenta()).toBe(3);
    expect(await permisos()).toEqual(['api']);
    expect(pendientes()).toBe(0);
    await luegoPideTope(t.tel);
  });

  it('tope: con 5 usos contados, poner tope 3 hace preguntar al siguiente; quitarlo lo deja correr (Review Focus 4)', async () => {
    const t = await emparejar();
    await permitir();
    for (let i = 0; i < 5; i++) await corre();
    await tope(3);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('tope');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ ...DETALLE, usos: 5 });
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false });
    await tope(null);
    await corre();
    await sinSolicitud(t.tel);
    expect(corridos).toBe(6);
  });

  it('tope: quitar la credencial reinicia su cuenta; otra con el mismo alias no hereda los usos (Review Focus 2)', async () => {
    await tope(3);
    await permitir();
    for (let i = 0; i < 3; i++) await corre();
    expect((await op({ op: 'quitar', frase: FRASE, alias: 'api' })).ok).toBe(true);
    expect((await op({ op: 'agregar', frase: FRASE, entrada: ENT_HTTP })).ok).toBe(true);
    await tope(3);
    await permitir();
    // sin telefono: si preguntara, fallaria con el mensaje del tope
    await corre();
    expect(cuenta()).toBe(1);
  });
});

describe('pedir siempre al telefono', () => {
  const usarPedido = { op: 'usar', alias: 'api', uso: 'http', args: ['GET', '/x'], origen: 'cli' };
  const DETALLE = { alias: 'api', tipo: 'http', destino: 'https://ejemplo.test/v1' };
  const pendientes = () => (agente as unknown as { aprob: { pendientes(): number } }).aprob.pendientes();
  const cuenta = (alias = 'api') => (agente as unknown as { usos: { usos(a: string): number } }).usos.usos(alias);
  const sinSolicitud = async (tel: Telefono) => expect(await tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
  const filas = () => readFileSync(r.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { alias: string; uso: string; resultado: string });
  const estado = async () =>
    ((await op({ op: 'estado' })) as { datos: { permisos: Array<{ alias: string; vence: string | null }>; desbloqueada: boolean } }).datos;
  // fuera: solo el dia de manana (no depende de la hora del dia)
  const fuera = () => ({ dias: [(new Date(ahora).getDay() + 1) % 7], desde: '00:00', hasta: '23:59' });
  let corridos = 0;
  beforeEach(() => {
    corridos = 0;
    httpEj = async () => {
      corridos++;
      return 0;
    };
  });
  const politica = async (cambio: Record<string, unknown>) => expect((await op({ op: 'politica', alias: 'api', cambio, frase: FRASE })).ok).toBe(true);
  // un uso que pide `uso` al telefono con el detalle exacto
  const pideUso = async (tel: Telefono) => {
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('uso');
    expect(JSON.parse(p.solicitud.detalle)).toEqual(DETALLE);
    return { d, p };
  };
  const aprobadoCorre = async (tel: Telefono) => {
    const antes = corridos;
    const { d, p } = await pideUso(tel);
    expect(await tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toEqual({ t: 'codigo', n: 0 });
    expect(corridos).toBe(antes + 1);
  };
  const rechazadoNoCorre = async (tel: Telefono) => {
    const antes = corridos;
    const { d, p } = await pideUso(tel);
    expect(await tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ t: 'respuesta', ok: false, motivo: 'rechazada' });
    expect(corridos).toBe(antes);
  };

  it('siempre: poner la regla borra el permiso vigente; cada uso pide uso y el siguiente vuelve a pedir (I3)', async () => {
    const t = await emparejar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 120 })).ok).toBe(true);
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
    await politica({ siempre: true });
    expect((await estado()).permisos).toEqual([]);
    await aprobadoCorre(t.tel);
    expect((await estado()).permisos).toEqual([]);
    expect(pendientes()).toBe(0);
    ahora += ENTRE_ALIAS_MS;
    await aprobadoCorre(t.tel);
    expect(corridos).toBe(2);
  });

  it('siempre: quitar la regla no revive el permiso de antes; el uso vuelve a pedir permiso (I3)', async () => {
    const t = await emparejar();
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 120 })).ok).toBe(true);
    await politica({ siempre: true });
    await politica({ siempre: false });
    expect((await estado()).permisos).toEqual([]);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('permiso');
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, motivo: 'rechazada' });
    expect(corridos).toBe(0);
  });

  it('siempre: una solicitud de permiso vieja aprobada despues de poner la regla no guarda permiso (I3)', async () => {
    const t = await emparejar();
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('permiso');
    await politica({ siempre: true });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = final(await d.fin);
    expect(m).toMatchObject({ t: 'respuesta', ok: false, motivo: 'fallo' });
    expect(m.mensaje).toContain('pide siempre al teléfono');
    expect(corridos).toBe(0);
    expect((await estado()).permisos).toEqual([]);
    // y al quitar la regla no aparece ningun permiso guardado: el uso vuelve a pedirlo
    await politica({ siempre: false });
    expect((await estado()).permisos).toEqual([]);
    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion(usarPedido);
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('permiso');
    expect(await t.tel.rechazar(p2.id)).toBe('ok');
    expect(final(await d2.fin)).toMatchObject({ ok: false });
    expect(corridos).toBe(0);
  });

  it('siempre: un permiso con plazo de antes de la regla no corta, al vencer, un uso aprobado en curso (I3)', async () => {
    const t = await emparejar();
    let empezo!: () => void;
    const empezado = new Promise<void>((res) => (empezo = res));
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    let abortado = false;
    httpEj = (_e, _a, f) =>
      new Promise<number>((res) => {
        corridos++;
        empezo();
        f.senal.addEventListener('abort', () => ((abortado = true), res(143)), { once: true });
        void suelto.then(() => res(0));
      });
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 1 })).ok).toBe(true);
    await politica({ siempre: true });
    const { d, p } = await pideUso(t.tel);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await empezado;
    ahora += 61_000; // pasa el plazo del permiso de 1 minuto
    // estado llama a revisar antes de responder: si el permiso viejo siguiera, aqui se abortaria el uso
    await estado();
    expect(abortado).toBe(false);
    soltar();
    expect(final(await d.fin)).toEqual({ t: 'codigo', n: 0 });
    expect(abortado).toBe(false);
    expect(corridos).toBe(1);
  });

  it('siempre: sin permiso, aprobado corre una vez sin dejar permiso; el siguiente vuelve a preguntar', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    await aprobadoCorre(t.tel);
    expect((await estado()).permisos).toEqual([]);
    ahora += ENTRE_ALIAS_MS;
    await rechazadoNoCorre(t.tel);
    expect(corridos).toBe(1);
    expect(filas().filter((f) => f.uso === 'http').map((f) => f.resultado)).toEqual(['ok', 'rechazado']);
  });

  it('siempre: rechazado no corre y no deja nada', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    await rechazadoNoCorre(t.tel);
    expect(corridos).toBe(0);
    expect((await estado()).permisos).toEqual([]);
    expect(filas().at(-1)).toMatchObject({ alias: 'api', uso: 'http', resultado: 'rechazado' });
  });

  it('siempre: dos usos en menos de 20 s, el segundo falla con el freno de hoy', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    const { d, p } = await pideUso(t.tel);
    const m2 = await (await conexion(usarPedido)).fin;
    expect(final(m2)).toMatchObject({ t: 'respuesta', ok: false, motivo: 'freno' });
    expect(final(m2).mensaje).toContain('espera 20 s');
    expect(pendientes()).toBe(1);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toEqual({ t: 'codigo', n: 0 });
    // una aprobacion, un uso: el frenado no corrio con ella
    expect(corridos).toBe(1);
  });

  it('siempre: la solicitud vence a los 60 s; quien pidio recibe la falla y el telefono la ve resuelta', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    const { d, p } = await pideUso(t.tel);
    ahora += 59_000;
    await estado();
    expect(pendientes()).toBe(1);
    ahora += 2_000;
    await estado();
    expect(pendientes()).toBe(0);
    expect(final(await d.fin)).toMatchObject({ t: 'respuesta', ok: false, motivo: 'vencida' });
    await esperarEvento(t.tel, (e) => e.t === 'resuelta' && e.id === p.id);
    expect(await t.tel.aprobar(p.id)).toBe('no-esta');
    expect(corridos).toBe(0);
    expect((await estado()).permisos).toEqual([]);
  });

  it('siempre: quien pidio cierra el socket antes de aprobar; aprobarla despues no corre ni deja permiso (Review Focus 5)', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    const { d, p } = await pideUso(t.tel);
    d.s.destroy();
    // la solicitud se cancela al irse quien la pidio
    await hasta(() => pendientes() === 0);
    // el telefono todavia la tiene (no leyo el aviso de resuelta): su aprobacion llega al agente y no hace nada
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    // el siguiente uso vuelve a preguntar: la aprobacion tardia no dejo credito. Las respuestas del telefono se
    // ejecutan en orden: procesado el rechazo de este, la aprobacion tardia ya se proceso
    ahora += ENTRE_ALIAS_MS;
    await rechazadoNoCorre(t.tel);
    expect(corridos).toBe(0);
    expect((await estado()).permisos).toEqual([]);
    expect(cuenta()).toBe(0);
  });

  it('un destino de 300 caracteres va recortado a 256 en las solicitudes uso y tope, y el telefono las entiende (I4)', async () => {
    const t = await emparejar();
    const base = 'https://ejemplo.test/' + 'a'.repeat(279);
    expect(base).toHaveLength(300);
    const larga: Entrada = { ...ENT_HTTP, alias: 'larga', plantilla: { base, auth: { forma: 'bearer' } } };
    expect((await op({ op: 'agregar', frase: FRASE, entrada: larga })).ok).toBe(true);
    const pedido = { ...usarPedido, alias: 'larga' };
    const revisarDetalle = (p: Awaited<ReturnType<typeof solicitudNueva>>) => {
      const det = JSON.parse(p.solicitud.detalle) as { destino: string };
      expect(det.destino.length).toBeLessThanOrEqual(256);
      expect(base.startsWith(det.destino.slice(0, -1))).toBe(true);
      expect(textoSolicitud(p.solicitud).entendida).toBe(true);
    };
    // siempre: la solicitud `uso`
    expect((await op({ op: 'politica', alias: 'larga', cambio: { siempre: true }, frase: FRASE })).ok).toBe(true);
    const d = await conexion(pedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('uso');
    revisarDetalle(p);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toEqual({ t: 'codigo', n: 0 });
    // tope: la solicitud `tope`
    expect((await op({ op: 'politica', alias: 'larga', cambio: { siempre: false, tope: 1 }, frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'permitir', frase: FRASE, alias: 'larga', minutos: 30 })).ok).toBe(true);
    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion(pedido);
    const p2 = await solicitudNueva(t.tel);
    expect(p2.solicitud.tipo).toBe('tope');
    revisarDetalle(p2);
    expect(await t.tel.aprobar(p2.id)).toBe('ok');
    expect(final(await d2.fin)).toEqual({ t: 'codigo', n: 0 });
    expect(corridos).toBe(2);
  });

  it('siempre: permitir falla nombrando la regla', async () => {
    await emparejar();
    await politica({ siempre: true });
    const res = await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 });
    expect(res).toMatchObject({ ok: false });
    expect((res as { mensaje: string }).mensaje).toContain('pide siempre al teléfono');
    expect((await estado()).permisos).toEqual([]);
  });

  it('siempre: con la boveda bloqueada pide desbloquear; aprobado corre una vez sin permiso y el siguiente pide uso', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const d = await conexion(usarPedido);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api' });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toEqual({ t: 'codigo', n: 0 });
    expect(corridos).toBe(1);
    expect(await estado()).toMatchObject({ desbloqueada: true, permisos: [] });
    ahora += ENTRE_ALIAS_MS;
    await rechazadoNoCorre(t.tel);
    expect(corridos).toBe(1);
  });

  it('siempre: con la boveda bloqueada, dos usos unidos al mismo desbloqueo corren uno solo', async () => {
    const t = await emparejar();
    await politica({ siempre: true });
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const a = await conexion(usarPedido);
    const b = await conexion(usarPedido);
    await hasta(() => a.mensajes.length > 0 && b.mensajes.length > 0);
    expect(pendientes()).toBe(1);
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const fins = [final(await a.fin), final(await b.fin)];
    expect(fins).toContainEqual({ t: 'codigo', n: 0 });
    const fallo = fins.find((x) => x.t === 'respuesta')!;
    expect(fallo).toMatchObject({ ok: false });
    expect(fallo.mensaje).toContain('pide siempre al teléfono');
    expect(corridos).toBe(1);
    expect((await estado()).permisos).toEqual([]);
  });

  it('siempre: con horario y fuera de la franja rechaza por horario sin pedir nada, abierta o bloqueada', async () => {
    const t = await emparejar();
    await politica({ siempre: true, horario: fuera() });
    for (const bloqueada of [false, true]) {
      if (bloqueada) expect((await op({ op: 'bloquear' })).ok).toBe(true);
      const m = await (await conexion(usarPedido)).fin;
      expect(m).toHaveLength(1);
      expect(final(m)).toMatchObject({ t: 'respuesta', ok: false });
      expect(final(m).mensaje).toContain('hora del servidor');
      expect(filas().at(-1)).toMatchObject({ alias: 'api', resultado: 'horario' });
      expect(pendientes()).toBe(0);
      await sinSolicitud(t.tel);
    }
    expect(corridos).toBe(0);
  });

  it('siempre: con tope 1 ademas, el segundo uso pide uso y no tope; los usos se siguen contando', async () => {
    const t = await emparejar();
    await politica({ siempre: true, tope: 1 });
    await aprobadoCorre(t.tel);
    expect(cuenta()).toBe(1);
    ahora += ENTRE_ALIAS_MS;
    await aprobadoCorre(t.tel);
    expect(cuenta()).toBe(2);
  });

  it('siempre: olvidar el ultimo telefono avisa en sinUso las credenciales que quedan sin uso', async () => {
    await emparejar();
    await politica({ siempre: true });
    const tels = (await op({ op: 'dispositivos', frase: FRASE })) as { datos: Array<{ id: string; nombre: string }> };
    expect(tels.datos).toHaveLength(1);
    const res = await op({ op: 'olvidar', frase: FRASE, id: tels.datos[0]!.id });
    expect(res).toEqual({ t: 'respuesta', ok: true, datos: { id: tels.datos[0]!.id, nombre: 'Teléfono de prueba', sinUso: ['api'] } });
  });
});
