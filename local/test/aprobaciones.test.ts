// Desbloquear, permisos y guardar con el telefono (Task 8): agente real, relevo real de la Task 5 en un
// puerto al azar y el telefono de la PWA en Node con el autenticador de software de nucleo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import { generateKeyPairSync, sign } from 'node:crypto';
import { b64u, deB64u, hpkeAbrir, hpkeNuevoDesde, hpkeSellar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { leerEnlace } from '../../pwa/src/logica.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import {
  Agente, ESPERA_APROBACION_MS, ESPERANDO_TELEFONO, PEDI_APROBACION, mensajeRechazada, type Ejecutores,
} from '../src/agente.js';
import { Aprobaciones, ENTRE_ALIAS_MS, MAX_PENDIENTES, PAUSA_MS, RECHAZOS_PARA_PAUSA, bytesControl } from '../src/aprobaciones.js';
import { hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import type { TelefonoGuardado } from '../src/telefonos.js';
import { infoRelevo } from '../src/emparejamiento.js';
import { ClienteRelevo, ErrorRelevo } from '../src/relevo-cliente.js';
import { abrirConFrase, opcionesArgon, type Entrada } from '../src/boveda.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro, type FilaRegistro } from '../src/registro.js';
import { crearServidorMcp } from '../src/mcp.js';
import { principal, type Io } from '../src/cli.js';
import { comoDeAntes, darDeAlta, relevoDePrueba, telefonoNuevo, type MensajeAlAgente } from './fijos/telefono.js';

vi.setConfig({ testTimeout: 30_000 });

// de 65 bytes y con su primer byte: basta para calcular el buzon
const P256_FALSA = b64u(new Uint8Array(65).fill(4));
const FRASE = 'frase de prueba larga';
const SECRETO_API = 'tok-secreto-api-inventado-111';
const vacio = new Uint8Array(0);
const utf8 = (s: string) => new TextEncoder().encode(s);
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const http = (alias: string, secreto = `secreto-${alias}-inventado-999`): Entrada => ({
  alias,
  tipo: 'http',
  secreto,
  plantilla: { base: `https://${alias}.ejemplo.test/v1`, auth: { forma: 'bearer' } },
});
const ENTRADAS: Entrada[] = [
  http('api', SECRETO_API),
  { alias: 'bd', tipo: 'mysql', secreto: 'clave-bd-inventada-222', plantilla: { host: 'localhost', puerto: 3306, usuario: 'lector', bases: ['tienda'], permiteDump: false } },
  http('web'),
  http('web2'),
];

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

// ---------- pruebas ----------

describe('desbloquear y permisos con el telefono', () => {
  it('la espera de un uso es de 60 s', () => {
    expect(ESPERA_APROBACION_MS).toBe(60_000);
    expect([MAX_PENDIENTES, ENTRE_ALIAS_MS, RECHAZOS_PARA_PAUSA, PAUSA_MS]).toEqual([3, 20_000, 3, 600_000]);
  });

  it('desbloquear sin frase: el telefono aprueba y la boveda se abre', async () => {
    const t = await emparejar();
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    const d = await conexion({ op: 'desbloquear' });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(p.solicitud.detalle).toBe('{}');
    expect(p.solicitud.quien).toMatch(/^cli@/);
    expect(p.solicitud.pkEfimera).toHaveLength(32);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toMatchObject({ t: 'respuesta', ok: true });
    expect((await estado()).desbloqueada).toBe(true);
    expect(registro().filter((f) => f.resultado === 'aprobada')).toMatchObject([{ uso: 'desbloquear', destino: `tel:${t.id}`, origen: 'cli' }]);
    // el telefono recibe el estado nuevo
    await hasta(async () => {
      await t.tel.recibir(0);
      return (await t.tel.estado())?.desbloqueada === true;
    });
  });

  it('un uso con la boveda bloqueada: un solo aviso abre la boveda y da el permiso de ese alias', async () => {
    const t = await emparejar();
    await op({ op: 'bloquear' });
    const u = await usar('api', 'mcp');
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api' });
    expect(p.solicitud.quien).toMatch(/^mcp@/);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await u.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toEqual({ t: 'codigo', n: 0 });
    expect(usos).toEqual([{ alias: 'api', args: ['GET', '/x'] }]);
    const e = await estado();
    expect(e.desbloqueada).toBe(true);
    expect(e.permisos.map((x) => x.alias)).toEqual(['api']);
    // el permiso vale hasta el bloqueo: se informa esa hora
    expect(e.permisos[0]!.vence).not.toBeNull();
    // el segundo uso no pide nada
    const m2 = await (await usar('api')).fin;
    expect(m2.map((x) => x.t)).not.toContain('esperando');
    expect(final(m2)).toEqual({ t: 'codigo', n: 0 });
    expect(await t.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
  });

  it('permiso aprobado: vale hasta bloquear; despues vuelve a pedir', async () => {
    const t = await emparejar();
    const u = await usar('api');
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('permiso');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'api', tipo: 'http', destino: 'https://api.ejemplo.test/v1' });
    expect(p.solicitud.pkEfimera).toHaveLength(0);
    // nunca el valor de la credencial
    expect(Buffer.from(p.canonica).includes(Buffer.from(SECRETO_API))).toBe(false);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await u.fin)).toEqual({ t: 'codigo', n: 0 });
    // la lista lo muestra con permiso (hasta el bloqueo)
    const lista = (await op({ op: 'lista' })) as { datos: Array<{ alias: string; vence: string | null }> };
    expect(lista.datos.find((x) => x.alias === 'api')!.vence).not.toBeNull();
    // un rato despues sigue valiendo (no tiene vencimiento propio)
    ahora += 60 * 60_000;
    expect(final(await (await usar('api')).fin)).toEqual({ t: 'codigo', n: 0 });
    await op({ op: 'bloquear' });
    const u3 = await usar('api');
    const p3 = await solicitudNueva(t.tel);
    expect(p3.solicitud.tipo).toBe('desbloquear');
    expect(await t.tel.rechazar(p3.id)).toBe('ok');
    expect(final(await u3.fin)).toMatchObject({ ok: false, mensaje: mensajeRechazada('api') });
  });

  it('rechazar: el uso falla con el mensaje y queda en el registro', async () => {
    const t = await emparejar();
    const u = await usar('api');
    const p = await solicitudNueva(t.tel);
    expect(await t.tel.rechazar(p.id)).toBe('ok');
    const f = final(await u.fin);
    expect(f).toEqual({ t: 'respuesta', ok: false, mensaje: 'Rechazaste el uso de «api» en el teléfono.', motivo: 'rechazada' });
    expect(usos).toEqual([]);
    expect(registro().filter((x) => x.resultado === 'rechazada')).toMatchObject([{ alias: 'api', uso: 'permiso', origen: 'cli' }]);
  });

  it('sin respuesta a tiempo: «Pedí aprobación...»; si se aprueba despues, el permiso igual vale', async () => {
    await reiniciar({ espera: 300 });
    const t = await emparejar();
    const u = await usar('api');
    const f = final(await u.fin);
    expect(f).toMatchObject({ ok: false, mensaje: PEDI_APROBACION });
    expect(PEDI_APROBACION).toContain('Pedí aprobación en tu teléfono; vuelve a intentar');
    const p = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await hasta(async () => (await estado()).permisos.some((x) => x.alias === 'api'));
    expect(final(await (await usar('api')).fin)).toEqual({ t: 'codigo', n: 0 });
  });

  it('dos telefonos aprueban la misma solicitud: cuenta la primera, la segunda recibe resuelta', async () => {
    const a = await emparejar();
    const b = await emparejar();
    const u = await usar('api');
    const pa = await solicitudNueva(a.tel);
    const pb = await solicitudNueva(b.tel);
    expect(pa.id).toBe(pb.id);
    expect(await Promise.all([a.tel.aprobar(pa.id), b.tel.aprobar(pb.id)])).toEqual(['ok', 'ok']);
    expect(final(await u.fin)).toEqual({ t: 'codigo', n: 0 });
    // el que llego segundo recibe resuelta (se le avisa al resolver y se le contesta su respuesta tardia)
    let resuelta = false;
    for (let i = 0; i < 20 && !resuelta; i++) {
      const ev = [...(await a.tel.recibir(0)), ...(await b.tel.recibir(0))];
      resuelta = ev.some((e) => e.t === 'resuelta' && e.id === pa.id);
      if (!resuelta) await dormir(100);
    }
    expect(resuelta).toBe(true);
    await hasta(() => registro().some((x) => x.uso === 'respuesta-tardia'));
    expect(registro().filter((x) => x.resultado === 'aprobada')).toHaveLength(1);
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
    expect(usos).toHaveLength(1);
  });

  it('una asercion reutilizada se rechaza: repetida o para otra solicitud', async () => {
    const t = await emparejar();
    const u = await usar('api');
    const pa = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(pa.id)).toBe('ok');
    expect(final(await u.fin)).toEqual({ t: 'codigo', n: 0 });
    const respuestaA = t.alAgente.filter((m) => m.cuerpo.t === 'respuesta').at(-1)!;

    // el relevo repite el mismo mensaje: se descarta y el telefono recibe resuelta
    await dejar(t, respuestaA);
    await esperarEvento(t.tel, (e) => e.t === 'resuelta' && e.id === pa.id);
    expect(registro().filter((x) => x.resultado === 'aprobada')).toHaveLength(1);

    // la asercion de A metida en una respuesta para B: invalida, y B sigue pendiente
    const u2 = await usar('bd');
    const pb = await solicitudNueva(t.tel);
    const a = await abrirRespuesta(respuestaA);
    await sellarParaAgente(t, 'respuesta', { t: 'respuesta', id: pb.id, decision: 'aprobar', asercion: a.asercion });
    await hasta(() => registro().some((x) => x.uso === 'respuesta-invalida:reto'));
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
    expect(await t.tel.aprobar(pb.id)).toBe('ok');
    expect(final(await u2.fin)).toEqual({ t: 'codigo', n: 0 });
  });

  it('el contador de firmas se guarda y uno que no avanza se rechaza', async () => {
    const t = await emparejar({ contador: () => 5 });
    const u = await usar('api');
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    expect(final(await u.fin)).toEqual({ t: 'codigo', n: 0 });
    const tels = JSON.parse(readFileSync(r.telefonos, 'utf8')) as Array<{ contador: number }>;
    expect(tels[0]!.contador).toBe(5);
    expect(statSync(r.telefonos).mode & 0o777).toBe(0o600);
    // el mismo contador otra vez: invalida, no resuelve
    const u2 = await usar('bd');
    const p2 = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(p2.id)).toBe('ok');
    await hasta(() => registro().some((x) => x.uso === 'respuesta-invalida:contador'));
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
    u2.s.destroy();
  });

  it('antifatiga: una vencida no cuenta; tres rechazos seguidos pausan 10 minutos', async () => {
    await reiniciar({ espera: 2000 });
    const t = await emparejar();
    for (let i = 0; i < 2; i++) {
      const u = await usar('api');
      expect(await t.tel.rechazar((await solicitudNueva(t.tel)).id)).toBe('ok');
      expect(final(await u.fin)).toMatchObject({ mensaje: mensajeRechazada('api') });
      ahora += ENTRE_ALIAS_MS;
    }
    // la tercera vence en el agente antes de que el telefono apruebe: se rechaza sin contar
    const u3 = await usar('api');
    const p3 = await solicitudNueva(t.tel);
    expect(final(await u3.fin)).toMatchObject({ mensaje: PEDI_APROBACION });
    ahora += 300_001;
    expect(await t.tel.aprobar(p3.id)).toBe('ok');
    await hasta(() => registro().some((x) => x.resultado === 'vencida'));
    await hasta(() => registro().some((x) => x.uso === 'respuesta-tardia'));
    expect((await estado()).permisos).toEqual([]);
    expect((await estado()).pausaHasta).toBeNull();

    // la siguiente si se pide (la cuenta va en 2) y su rechazo es el tercero
    const u4 = await usar('api');
    expect(await t.tel.rechazar((await solicitudNueva(t.tel)).id)).toBe('ok');
    // el rechazo que dispara la pausa lo avisa a quien pidio
    const f4 = final(await u4.fin);
    expect(f4.mensaje).toContain(mensajeRechazada('api'));
    expect(f4.mensaje).toContain('no se piden más por 10 minutos');
    await hasta(() => registro().some((x) => x.resultado === 'pausa'));
    expect(registro().filter((x) => x.resultado === 'pausa')).toHaveLength(1);
    ahora += ENTRE_ALIAS_MS;
    const f5 = final(await (await usar('bd')).fin);
    expect(f5).toMatchObject({ ok: false, motivo: 'pausa' });
    expect(f5.mensaje).toContain('10 minutos');
    expect(f5.mensaje).toContain('santo permitir bd');
    expect((await estado()).pausaHasta).not.toBeNull();
    // pasada la pausa se vuelve a pedir
    ahora += PAUSA_MS;
    const u6 = await usar('bd');
    expect((await solicitudNueva(t.tel)).solicitud.tipo).toBe('permiso');
    u6.s.destroy();
  });

  it('antifatiga: la cuarta pendiente y el mismo alias antes de 20 s se frenan; un pedido igual espera la pendiente', async () => {
    await reiniciar({ espera: 1000 });
    const t = await emparejar();
    for (const alias of ['api', 'bd', 'web']) {
      expect(final(await (await usar(alias)).fin)).toMatchObject({ mensaje: PEDI_APROBACION });
    }
    // un uso igual a uno pendiente no crea otra solicitud
    expect(final(await (await usar('api')).fin)).toMatchObject({ mensaje: PEDI_APROBACION });
    const f4 = final(await (await usar('web2')).fin);
    expect(f4).toMatchObject({ ok: false, motivo: 'freno' });
    expect(f4.mensaje).toContain('Ya hay 3 solicitudes');
    expect(f4.mensaje).toContain('santo permitir web2');
    const ev = await t.tel.recibir(1);
    expect(ev.filter((e) => e.t === 'solicitud')).toHaveLength(3);

    // se rechaza la de api: otra de api antes de 20 s se frena
    const lista = await t.tel.solicitudes();
    const deApi = lista.find((p) => JSON.parse(p.solicitud.detalle).alias === 'api')!;
    expect(await t.tel.rechazar(deApi.id)).toBe('ok');
    await hasta(() => registro().some((x) => x.resultado === 'rechazada'));
    const f5 = final(await (await usar('api')).fin);
    expect(f5).toMatchObject({ ok: false, motivo: 'freno' });
    expect(f5.mensaje).toContain('espera 20 s');
    ahora += ENTRE_ALIAS_MS;
    const u6 = await usar('api');
    expect(JSON.parse((await solicitudNueva(t.tel)).solicitud.detalle).alias).toBe('api');
    u6.s.destroy();
  });
});

describe('bloquear cancela las pendientes', () => {
  it('un desbloquear pendiente aprobado despues de bloquear no deshace el bloqueo', async () => {
    const t = await emparejar();
    await op({ op: 'bloquear' });
    const u = await usar('api');
    const p = await solicitudNueva(t.tel);
    expect(await op({ op: 'bloquear' })).toMatchObject({ ok: true });
    const f = final(await u.fin);
    expect(f).toMatchObject({ ok: false, motivo: 'cancelada' });
    expect(f.mensaje).toContain('se bloqueó');
    await esperarEvento(t.tel, (e) => e.t === 'resuelta' && e.id === p.id);
    // si el telefono la aprobo antes de enterarse, el agente la descarta
    const lista = await t.tel.solicitudes();
    expect(lista).toEqual([]);
    await hasta(() => registro().some((x) => x.uso === 'desbloquear-cancelada'));
    expect((await estado()).desbloqueada).toBe(false);
  });
});

describe('bloqueo a mitad de una apertura', () => {
  it('un bloquear que llega mientras se abre la ranura del telefono no se deshace', async () => {
    let llego!: () => void;
    const enApertura = new Promise<void>((res) => (llego = res));
    let soltar!: () => void;
    const suelta = new Promise<void>((res) => (soltar = res));
    await reiniciar({
      abrir: false,
      antesDeAbrir: async () => {
        llego();
        await suelta;
      },
    });
    const t = await emparejar();
    const d = await conexion({ op: 'desbloquear' });
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    await enApertura;
    expect(await op({ op: 'bloquear' })).toMatchObject({ ok: true });
    soltar();
    const f = final(await d.fin);
    expect(f).toMatchObject({ ok: false, mensaje: 'La bóveda se bloqueó mientras se abría; vuelve a intentar.' });
    expect((await estado()).desbloqueada).toBe(false);
    expect((agente as unknown as { dk: Uint8Array | null }).dk).toBeNull();
  });
});

describe('pedidos simultaneos (reserva atomica)', () => {
  async function aprobacionesFalsas() {
    const lect = await hpkeNuevo();
    const ag = await hpkeNuevo();
    const enviados: string[] = [];
    const tel = { id: 't1', pkLecturaX25519: b64u(lect.publica), pkLecturaP256: P256_FALSA, buzonTel: 'buzon1' } as TelefonoGuardado;
    const a = new Aprobaciones({
      reloj: () => Date.now(),
      relevo: async () => ({
        disp: { parAgente: ag.par } as never,
        cliente: { mandar: async (_b: string, c: { t: string }) => void enviados.push(c.t) } as never,
      }),
      telefonos: () => [tel],
      guardarContador: async () => {},
      actuar: async () => true,
      anotar: () => {},
      alCambiar: () => {},
    });
    return { a, enviados };
  }

  it('N desbloquear iguales a la vez: una sola solicitud, los demas la esperan', async () => {
    const { a, enviados } = await aprobacionesFalsas();
    const ac = new AbortController();
    const ps = Array.from({ length: 6 }, () => a.pedir('desbloquear', { alias: 'x' }, 'mcp@h', 200, ac.signal, { alias: 'x', unir: true }));
    expect(a.pendientes()).toBe(1);
    const rs = await Promise.all(ps);
    expect(rs.map((x) => (x as { motivo: string }).motivo)).toEqual(Array(6).fill('sin-respuesta'));
    expect(enviados).toEqual(['solicitud']);
    a.cerrar();
  });

  it('N alias distintos a la vez: como mucho 3 pendientes, el resto frena', async () => {
    const { a, enviados } = await aprobacionesFalsas();
    const ac = new AbortController();
    const ps = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => a.pedir('permiso', { alias: x }, 'mcp@h', 200, ac.signal, { alias: x, unir: true }));
    expect(a.pendientes()).toBe(3);
    const rs = await Promise.all(ps);
    expect(rs.map((x) => (x as { motivo: string }).motivo)).toEqual([
      'sin-respuesta', 'sin-respuesta', 'sin-respuesta', 'freno', 'freno', 'freno',
    ]);
    expect(enviados).toHaveLength(3);
    // el mismo alias a la vez: la regla de 20 s tambien se reserva al instante
    const otra = await aprobacionesFalsas();
    const qs = [otra.a.pedir('permiso', { alias: 'z', n: 1 }, 'mcp@h', 100, ac.signal, { alias: 'z' }), otra.a.pedir('permiso', { alias: 'z', n: 2 }, 'mcp@h', 100, ac.signal, { alias: 'z' })];
    expect((await Promise.all(qs)).map((x) => (x as { motivo: string }).motivo)).toEqual(['sin-respuesta', 'freno']);
    a.cerrar();
    otra.a.cerrar();
  });

  const cortado = (s?: AbortSignal) =>
    new Promise<never>((_res, rej) => {
      if (s?.aborted) rej(new Error('cortado'));
      s?.addEventListener('abort', () => rej(new Error('cortado')));
    });

  /** Aprobaciones con un relevo cuyo `mandar` decide la prueba. */
  async function conMandar(mandar: (b: string, c: { t: string }, s?: AbortSignal) => Promise<void>, relevoFalla = false) {
    const lect = await hpkeNuevo();
    const ag = await hpkeNuevo();
    const a = new Aprobaciones({
      reloj: () => Date.now(),
      relevo: async () => {
        if (relevoFalla) throw new Error('sin identidad');
        return { disp: { parAgente: ag.par } as never, cliente: { mandar } as never };
      },
      telefonos: () => [{ id: 't1', pkLecturaX25519: b64u(lect.publica), pkLecturaP256: P256_FALSA, buzonTel: 'b' } as TelefonoGuardado],
      guardarContador: async () => {},
      actuar: async () => true,
      anotar: () => {},
      alCambiar: () => {},
    });
    return a;
  }

  it('irse mientras se manda no corta el envio ni deshace la antifatiga (permiso)', async () => {
    const enviados: string[] = [];
    let senalVista: AbortSignal | undefined;
    let soltar!: () => void;
    const suelto = new Promise<void>((r) => (soltar = r));
    const a = await conMandar(async (_b, c, s) => {
      senalVista = s;
      await suelto;
      enviados.push(c.t);
    });
    const ac = new AbortController();
    const p = a.pedir('permiso', { alias: 'x' }, 'mcp@h', 60_000, ac.signal, { alias: 'x', unir: true });
    await hasta(() => a.pendientes() === 1);
    await dormir(30);
    ac.abort();
    // quien se fue recibe la respuesta enseguida
    expect(await p).toMatchObject({ ok: false, motivo: 'cancelada' });
    soltar();
    await hasta(() => enviados.includes('solicitud'));
    expect(senalVista?.aborted ?? false).toBe(false);
    // la solicitud sigue pendiente y cuenta: el mismo alias antes de 20 s se frena
    expect(a.pendientes()).toBe(1);
    const r2 = await a.pedir('permiso', { alias: 'x', otra: 1 }, 'mcp@h', 100, new AbortController().signal, { alias: 'x' });
    expect(r2).toMatchObject({ ok: false, motivo: 'freno', detalle: 'alias' });
    a.cerrar();
  });

  it('un agregar cancelado mientras se manda: la solicitud sale, se resuelve y el reintento del alias se frena', async () => {
    const enviados: string[] = [];
    let soltar!: () => void;
    const suelto = new Promise<void>((r) => (soltar = r));
    // como fetch: si le pasan una senal y se aborta, falla
    const a = await conMandar(async (_b, c, s) => {
      if (c.t === 'solicitud') await Promise.race([suelto, cortado(s)]);
      enviados.push(c.t);
    });
    const ac = new AbortController();
    const p = a.pedir('agregar', { alias: 'n' }, 'cli@h', 60_000, ac.signal, { alias: 'n', cancelarAlIrse: true });
    await dormir(30);
    ac.abort();
    expect(await p).toMatchObject({ ok: false, motivo: 'cancelada' });
    expect(a.pendientes()).toBe(0);
    soltar();
    await hasta(() => enviados.includes('solicitud') && enviados.includes('resuelta'));
    const r2 = await a.pedir('agregar', { alias: 'n' }, 'cli@h', 100, new AbortController().signal, { alias: 'n', cancelarAlIrse: true });
    expect(r2).toMatchObject({ ok: false, motivo: 'freno', detalle: 'alias' });
    a.cerrar();
  });

  it('el primero que se va no cancela a los unidos a la misma solicitud', async () => {
    let soltar!: () => void;
    const suelto = new Promise<void>((r) => (soltar = r));
    const a = await conMandar(async (_b, _c, s) => {
      await Promise.race([suelto, cortado(s)]);
    });
    const ac1 = new AbortController();
    const p1 = a.pedir('desbloquear', { alias: 'x' }, 'mcp@h', 400, ac1.signal, { alias: 'x', unir: true });
    const p2 = a.pedir('desbloquear', { alias: 'x' }, 'mcp@h', 400, new AbortController().signal, { alias: 'x', unir: true });
    await dormir(30);
    ac1.abort();
    soltar();
    expect(await p1).toMatchObject({ motivo: 'cancelada' });
    expect(await p2).toMatchObject({ ok: false, motivo: 'sin-respuesta' });
    a.cerrar();
  });

  it('la antifatiga se deshace solo si no se despacho nada o el relevo respondio con error', async () => {
    const intentar = async (a: Aprobaciones) => {
      const r1 = await a.pedir('permiso', { alias: 'x' }, 'mcp@h', 2000, new AbortController().signal, { alias: 'x' });
      const r2 = await a.pedir('permiso', { alias: 'x' }, 'mcp@h', 2000, new AbortController().signal, { alias: 'x' });
      a.cerrar();
      return [r1, r2].map((r) => (r as { motivo: string }).motivo);
    };
    // el relevo respondio 503: no llego; el reintento se pide de nuevo
    expect(await intentar(await conMandar(async () => { throw new ErrorRelevo(503); }))).toEqual(['relevo', 'relevo']);
    // no se pudo ni armar el envio: igual
    expect(await intentar(await conMandar(async () => {}, true))).toEqual(['relevo', 'relevo']);
    // conexion rechazada: no salio nada
    expect(await intentar(await conMandar(async () => { throw new ErrorRelevo(0, false); }))).toEqual(['relevo', 'relevo']);
    // se despacho y no hubo respuesta (limite o corte): pudo haber llegado y cuenta
    expect(await intentar(await conMandar(async () => { throw new ErrorRelevo(0, true); }))).toEqual(['relevo', 'freno']);
  });
});

describe('bloqueo a mitad de una aprobacion ya resuelta', () => {
  // el bloqueo llega entre resolver la solicitud y actuar (mientras se guarda el contador)
  async function conBloqueoEnMedio(tipo: 'desbloquear' | 'permiso' | 'agregar') {
    let llego!: () => void;
    const enGuardar = new Promise<void>((res) => (llego = res));
    let soltar!: () => void;
    const suelta = new Promise<void>((res) => (soltar = res));
    const t = await emparejar({ contador: () => 7 });
    (agente as unknown as { aprob: { o: { guardarContador: (id: string, n: number) => Promise<void> } } }).aprob.o.guardarContador = async () => {
      llego();
      await suelta;
    };
    if (tipo === 'desbloquear') await op({ op: 'bloquear' });
    const c =
      tipo === 'agregar'
        ? await conexion({ op: 'agregar', entrada: http('nueva') })
        : tipo === 'desbloquear'
          ? await conexion({ op: 'desbloquear' })
          : await usar('api');
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe(tipo);
    const aprobando = t.tel.aprobar(p.id);
    await enGuardar;
    expect(await op({ op: 'bloquear' })).toMatchObject({ ok: true });
    // tras el bloqueo, la boveda se vuelve a abrir con la frase (otra generacion)
    if (tipo !== 'desbloquear') expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    soltar();
    expect(await aprobando).toBe('ok');
    return { f: final(await c.fin), t };
  }

  it('desbloquear: no abre la boveda', async () => {
    const { f } = await conBloqueoEnMedio('desbloquear');
    expect(f).toMatchObject({ ok: false });
    expect((await estado()).desbloqueada).toBe(false);
  });

  it('permiso: no da el permiso en la boveda abierta despues', async () => {
    const { f } = await conBloqueoEnMedio('permiso');
    expect(f).toMatchObject({ ok: false });
    expect((await estado()).permisos).toEqual([]);
    expect(usos).toEqual([]);
  });

  it('agregar: no guarda la entrada', async () => {
    const { f } = await conBloqueoEnMedio('agregar');
    expect(f).toMatchObject({ ok: false });
    const lista = (await op({ op: 'lista' })) as { datos: Array<{ alias: string }> };
    expect(lista.datos.map((x) => x.alias)).not.toContain('nueva');
  });
});

// ---------- control desde el telefono ----------

/** Como si lo mandara la app de ese telefono: firmado ante el relevo con su llave. */
async function dejar(t: Pick<ReturnType<typeof telefonoNuevo>, 'dejar'>, m: MensajeAlAgente): Promise<void> {
  expect(await t.dejar(m)).toBe(202);
}

async function parAgente(): Promise<{ par: CryptoKeyPair; pk: Bytes; buzon: string }> {
  const d = JSON.parse(readFileSync(r.dispositivo, 'utf8')) as { x25519: string; buzon: string };
  const x = await hpkeNuevoDesde(deB64u(d.x25519));
  return { par: x.par, pk: x.publica, buzon: d.buzon };
}

async function abrirRespuesta(m: MensajeAlAgente): Promise<Record<string, unknown>> {
  const { par } = await parAgente();
  const pt = await hpkeAbrir(par, deB64u(m.cuerpo.enc), infoRelevo(m.cuerpo.t), vacio, deB64u(m.cuerpo.ct));
  return JSON.parse(new TextDecoder().decode(pt)) as Record<string, unknown>;
}

async function sellarParaAgente(tel: Parameters<typeof dejar>[0], t: string, j: object): Promise<void> {
  const { pk, buzon } = await parAgente();
  const s = await hpkeSellar(pk, infoRelevo(t), vacio, utf8(JSON.stringify(j)));
  await dejar(tel, { ruta: `/api/buzon/${buzon}/mensajes`, cuerpo: { t, enc: b64u(s.enc), ct: b64u(s.ct) } });
}

describe('el buzon no espera envios atascados en el relevo (Ruling 55)', () => {
  it('con el aviso «resuelta» de una respuesta tardia retenido por el tope, un bloquear del telefono llega en menos de 2 s', async () => {
    const a = await emparejar();
    const b = await emparejar();
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    const original = ClienteRelevo.prototype.mandar;
    const espia = vi.spyOn(ClienteRelevo.prototype, 'mandar').mockImplementation(async function (this: ClienteRelevo, buzon, cuerpo, senal) {
      if ((cuerpo as { t?: string }).t === 'resuelta') await suelto;
      return original.call(this, buzon, cuerpo, senal);
    });
    try {
      const u = await usar('api');
      const pa = await solicitudNueva(a.tel);
      const pb = await solicitudNueva(b.tel);
      expect(await Promise.all([a.tel.aprobar(pa.id), b.tel.aprobar(pb.id)])).toEqual(['ok', 'ok']);
      expect(final(await u.fin)).toEqual({ t: 'codigo', n: 0 });
      await hasta(() => registro().some((x) => x.uso === 'respuesta-tardia'));
      await a.tel.bloquear();
      await hasta(async () => !(await estado()).desbloqueada, 2000);
    } finally {
      soltar();
      espia.mockRestore();
    }
  });
});

describe('bloquear y revocar desde el telefono, y el estado', () => {
  it('firmados por un telefono emparejado bloquean o revocan; con otra llave o viejos se ignoran', async () => {
    const t = await emparejar();
    const u = await usar('api');
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    await u.fin;
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);

    // otra llave P-256: se ignora
    const otra = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ts = Date.now();
    const firma = sign('sha256', bytesControl('revocar', 'api', ts), { key: otra.privateKey, dsaEncoding: 'ieee-p1363' });
    await sellarParaAgente(t, 'revocar', { t: 'revocar', alias: 'api', ts, firmaLectura: b64u(firma) });
    const firmaB = sign('sha256', bytesControl('bloquear', '', ts), { key: otra.privateKey, dsaEncoding: 'ieee-p1363' });
    await sellarParaAgente(t, 'bloquear', { t: 'bloquear', ts, firmaLectura: b64u(firmaB) });
    await hasta(() => registro().filter((x) => /^(revocar|bloquear)-invalido$/.test(x.uso)).length === 2);
    expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
    expect((await estado()).desbloqueada).toBe(true);

    // el telefono revoca
    await t.tel.revocar('api');
    await hasta(async () => (await estado()).permisos.length === 0);
    expect(registro().filter((x) => x.uso === 'revocar' && x.resultado === 'ok')).toMatchObject([{ alias: 'api', origen: 'tel' }]);
    // repetir el mismo mensaje (mismo ts) no vale
    const revocarMsg = t.alAgente.filter((m) => m.cuerpo.t === 'revocar').at(-1)!;
    await dejar(t, revocarMsg);
    await hasta(() => registro().filter((x) => x.uso === 'revocar-invalido').length === 2);

    // el telefono bloquea
    await t.tel.bloquear();
    await hasta(async () => (await estado()).desbloqueada === false);
    expect(registro().some((x) => x.uso === 'bloquear' && x.resultado === 'ok')).toBe(true);
  });

  it('a un telefono quitado no le hace caso, aunque el relevo todavia acepte lo que deja', async () => {
    const t = await emparejar();
    // otro que sigue: sin ninguno, el agente ni siquiera lee su buzon
    await emparejar();
    const u = await usar('api');
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    await u.fin;
    // el relevo no se entera de que lo quitaron: sigue con la lista de antes
    const real = globalThis.fetch;
    const espia = vi.spyOn(globalThis, 'fetch').mockImplementation(async (x, init) =>
      init?.method === 'PUT' && String(x).endsWith('/telefonos') ? new Response('{"codigo":"viejo"}', { status: 409 }) : real(x, init));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await op({ op: 'olvidar', frase: FRASE, id: t.id })).ok).toBe(true);
      // las dos entran: la app lanza si el relevo no contesta 202
      await t.tel.revocar('api');
      await t.tel.bloquear();
      await hasta(() => registro().filter((x) => /^(revocar|bloquear)-invalido$/.test(x.uso)).length === 2);
      expect((await estado()).permisos.map((x) => x.alias)).toEqual(['api']);
      expect((await estado()).desbloqueada).toBe(true);
    } finally {
      espia.mockRestore();
    }
  });

  it('tras cada cambio el agente manda el estado a los telefonos', async () => {
    const t = await emparejar();
    const estadoTel = async () => {
      await t.tel.recibir(0);
      return t.tel.estado();
    };
    await op({ op: 'permitir', frase: FRASE, alias: 'bd', minutos: 30 });
    await hasta(async () => (await estadoTel())?.permisos.some((p) => p.alias === 'bd') === true);
    await op({ op: 'revocar', alias: 'bd' });
    await hasta(async () => (await estadoTel())?.permisos.length === 0);
    await op({ op: 'bloquear' });
    await hasta(async () => (await estadoTel())?.desbloqueada === false);
    await op({ op: 'desbloquear', frase: FRASE });
    await hasta(async () => (await estadoTel())?.desbloqueada === true);
    const u = await usar('api');
    const p = await solicitudNueva(t.tel);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await u.fin;
    await hasta(async () => {
      const e = await estadoTel();
      return e?.permisos.length === 1 && e.permisos[0]!.alias === 'api' && e.permisos[0]!.vence !== null;
    });
  });
});

// ---------- fallas, reinicio y respaldo con frase ----------

describe('relevo caido, reinicio y respaldo', () => {
  it('relevo apagado: el uso falla rapido nombrando santo permitir', async () => {
    await emparejar();
    await reiniciar({ relevo: 'http://127.0.0.1:9' });
    const t0 = Date.now();
    const f = final(await (await usar('api')).fin);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(f).toMatchObject({ ok: false, motivo: 'relevo' });
    expect(f.mensaje).toContain('santo permitir api');
    await op({ op: 'bloquear' });
    const g = final(await (await usar('api')).fin);
    expect(g.mensaje).toContain('santo desbloquear --frase');
    expect(g.mensaje).toContain('santo permitir api');
  });

  it('agente reiniciado: bloqueado, sin DK en disco y la aprobacion de antes se rechaza', async () => {
    await reiniciar({ espera: 300 });
    const t = await emparejar();
    expect(final(await (await usar('api')).fin)).toMatchObject({ mensaje: PEDI_APROBACION });
    const p = await solicitudNueva(t.tel);
    await reiniciar({ espera: 300, abrir: false });
    expect((await estado()).desbloqueada).toBe(false);

    // ningun archivo del estado contiene DK (en bytes, base64, base64url ni hex)
    const { dk } = await abrirConFrase(r.boveda, FRASE);
    const formas = [Buffer.from(dk), Buffer.from(b64u(dk)), Buffer.from(Buffer.from(dk).toString('base64')), Buffer.from(Buffer.from(dk).toString('hex'))];
    const archivos = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? archivos(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []));
    for (const a of archivos(dir)) {
      const c = readFileSync(a);
      for (const f of formas) expect(c.includes(f), a).toBe(false);
    }

    // el telefono aprueba la solicitud de antes del reinicio: el agente nuevo no la conoce
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    await op({ op: 'desbloquear', frase: FRASE });
    await hasta(() => registro().some((x) => x.uso === 'respuesta-desconocida'));
    expect((await estado()).permisos).toEqual([]);
    const u = await usar('api');
    expect((await solicitudNueva(t.tel)).solicitud.tipo).toBe('permiso');
    u.s.destroy();
  });

  it('santo permitir con frase sigue funcionando con un telefono emparejado', async () => {
    await emparejar();
    const r1 = await op({ op: 'permitir', frase: FRASE, alias: 'api', minutos: 30 });
    expect(r1.ok).toBe(true);
    const m = await (await usar('api')).fin;
    expect(m.map((x) => x.t)).toEqual(['salida', 'codigo']);
  });

  it('sin telefono emparejado todo es como en la 1a', async () => {
    const f = final(await (await usar('api')).fin);
    expect(f).toEqual({ t: 'respuesta', ok: false, mensaje: 'Falta permiso para «api». Pídele a la persona que corra en su terminal: santo permitir api 2h' });
    await op({ op: 'bloquear' });
    const g = final(await (await usar('api')).fin);
    expect(g.mensaje).toBe('La bóveda está bloqueada. Pídele a la persona que corra en su terminal: santo desbloquear');
    expect(await op({ op: 'desbloquear' })).toMatchObject({ ok: false, motivo: 'sin-telefono' });
  });
});

// ---------- agregar sin frase ----------

describe('agregar aprobado por el telefono', () => {
  const nueva = http('nueva', 'secreto-nuevo-inventado-777');

  it('con la boveda abierta: solicitud agregar con alias, tipo y destino; aprobada, queda guardada', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'agregar', entrada: nueva });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('agregar');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'nueva', tipo: 'http', destino: 'https://nueva.ejemplo.test/v1' });
    expect(Buffer.from(p.canonica).includes(Buffer.from('secreto-nuevo'))).toBe(false);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toMatchObject({ ok: true });
    const { contenido } = await abrirConFrase(r.boveda, FRASE);
    expect(contenido.entradas.find((e) => e.alias === 'nueva')).toEqual(nueva);
    expect(registro().filter((x) => x.resultado === 'aprobada')).toMatchObject([{ uso: 'agregar', alias: 'nueva' }]);
  });

  it('rechazada no guarda; bloqueada pide la frase; si la persona se va, se cancela', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'agregar', entrada: nueva });
    expect(await t.tel.rechazar((await solicitudNueva(t.tel)).id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, mensaje: 'Rechazaste guardar «nueva» en el teléfono.' });
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'nueva')).toBe(false);

    ahora += ENTRE_ALIAS_MS;
    const d2 = await conexion({ op: 'agregar', entrada: nueva });
    const p2 = await solicitudNueva(t.tel);
    d2.s.destroy();
    await esperarEvento(t.tel, (e) => e.t === 'resuelta' && e.id === p2.id);
    expect(await t.tel.aprobar(p2.id)).toBe('no-esta');

    await op({ op: 'bloquear' });
    expect(await op({ op: 'agregar', entrada: nueva })).toMatchObject({ ok: false, motivo: 'bloqueada' });
  });
});

describe('credencial web por el teléfono', () => {
  it('una credencial web se agrega por el teléfono con tipo web en el detalle, sin secreto', async () => {
    const t = await emparejar();
    const web: Entrada = {
      alias: 'panel',
      tipo: 'web',
      secreto: JSON.stringify({ clave: 'clave-web-inventada-123', totp: 'JBSWY3DPEHPK3PXP' }),
      plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
    };
    const d = await conexion({ op: 'agregar', entrada: web });
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'panel', tipo: 'web', destino: 'https://panel.ejemplo.test/entrar' });
    expect(Buffer.from(p.canonica).includes(Buffer.from('clave-web-inventada'))).toBe(false);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: true });
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.find((e) => e.alias === 'panel')).toEqual(web);
  });
});

// ---------- CLI y MCP ----------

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

// ---------- credenciales de programa (fase 4) ----------

describe('credencial de programa por el teléfono', () => {
  const VALOR = 'clave-de-programa-inventada-123';
  const VALOR_2 = 'clave-rotada-inventada-456';
  const programa = { alias: 'tienda-db', tipo: 'programa', secreto: VALOR };
  const entregar = async (alias: string): Promise<{ ok: boolean; valor?: string; error?: string }> => {
    const d = await conexion({ op: 'entregar', alias });
    return new Promise((res) => {
      let t = '';
      d.s.on('data', (b: Buffer) => (t += b.toString('utf8')));
      d.s.once('close', () => res(JSON.parse(t)));
    });
  };
  const valor = async (alias: string) => {
    const e = await entregar(alias);
    return e.valor === undefined ? e.error : Buffer.from(e.valor, 'base64').toString('utf8');
  };

  it('agregar sin frase: solicitud agregar con tipo programa y sin el valor; aprobada, se entrega', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'agregar', entrada: programa });
    const p = await solicitudNueva(t.tel);
    expect(p.solicitud.tipo).toBe('agregar');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'tienda-db', tipo: 'programa', destino: 'programas de este usuario' });
    expect(Buffer.from(p.canonica).includes(Buffer.from('clave-de-programa'))).toBe(false);
    expect(await valor('tienda-db')).toBe('no-existe');
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    const m = await d.fin;
    expect(m[0]).toEqual({ t: 'esperando' });
    expect(final(m)).toMatchObject({ ok: true });
    expect(await valor('tienda-db')).toBe(VALOR);
    // no fue a la boveda
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'tienda-db')).toBe(false);
  });

  it('rechazada no guarda; con la boveda bloqueada pide la frase; un alias de la boveda no se pisa', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'agregar', entrada: programa });
    expect(await t.tel.rechazar((await solicitudNueva(t.tel)).id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: false, mensaje: 'Rechazaste guardar «tienda-db» en el teléfono.' });
    expect(await valor('tienda-db')).toBe('no-existe');
    expect(await op({ op: 'agregar', entrada: { ...programa, alias: 'api' } })).toMatchObject({ ok: false, mensaje: 'Ya existe una credencial con el alias «api». Quítala primero con: santo quitar api' });
    await op({ op: 'bloquear' });
    expect(await op({ op: 'agregar', entrada: programa })).toMatchObject({ ok: false, motivo: 'bloqueada' });
    expect(await op({ op: 'rotar', alias: 'tienda-db', secreto: VALOR_2 })).toMatchObject({ ok: false, motivo: 'bloqueada' });
  });

  it('rotar sin frase: el telefono ve que es un valor nuevo; aprobado, se entrega el nuevo', async () => {
    const t = await emparejar();
    expect((await op({ op: 'agregar', frase: FRASE, entrada: programa })).ok).toBe(true);
    expect(await op({ op: 'rotar', alias: 'no-esta', secreto: VALOR_2 })).toMatchObject({ ok: false, mensaje: 'No hay ninguna credencial de programa con el alias «no-esta».' });
    const d = await conexion({ op: 'rotar', alias: 'tienda-db', secreto: VALOR_2 });
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'tienda-db', tipo: 'programa', destino: 'valor nuevo: reemplaza al anterior' });
    expect(Buffer.from(p.canonica).includes(Buffer.from('clave-rotada'))).toBe(false);
    expect(await valor('tienda-db')).toBe(VALOR);
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(final(await d.fin)).toMatchObject({ ok: true });
    expect(await valor('tienda-db')).toBe(VALOR_2);
  });

  it('un bloqueo entre pedir y aprobar: la solicitud se cancela y no se guarda', async () => {
    const t = await emparejar();
    const d = await conexion({ op: 'agregar', entrada: programa });
    const p = await solicitudNueva(t.tel);
    await op({ op: 'bloquear' });
    expect(final(await d.fin)).toMatchObject({ ok: false });
    // el telefono puede no haberse enterado y aprobar igual: el agente ya no la tiene
    await t.tel.aprobar(p.id);
    await dormir(500);
    expect(await valor('tienda-db')).toBe('no-existe');
  });
});

describe('CLI y MCP mientras se espera al telefono', () => {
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
  const io = (o: Partial<Io> = {}): Io & { salida: Recolector; error: Recolector } => ({
    entrada: process.stdin,
    salida: new Recolector(),
    error: new Recolector(),
    leerOculto: async () => FRASE,
    preguntar: async () => '',
    ...o,
  }) as Io & { salida: Recolector; error: Recolector };

  it('santo desbloquear usa el telefono y avisa que espera; --frase usa la frase', async () => {
    const t = await emparejar();
    await op({ op: 'bloquear' });
    const preguntas: string[] = [];
    const x = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    const corre = conSocket(() => principal(['desbloquear'], x));
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    expect(await corre).toBe(0);
    expect(x.error.texto()).toContain(ESPERANDO_TELEFONO);
    expect(x.salida.texto()).toContain('Bóveda desbloqueada.');
    expect(preguntas).toEqual([]);

    await op({ op: 'bloquear' });
    const y = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    expect(await conSocket(() => principal(['desbloquear', '--frase'], y))).toBe(0);
    expect(preguntas).toEqual(['Frase de la bóveda: ']);
    expect((await estado()).desbloqueada).toBe(true);
  });

  it('santo desbloquear: si el relevo no responde, pide la frase', async () => {
    await emparejar();
    await reiniciar({ relevo: 'http://127.0.0.1:9', abrir: false });
    const preguntas: string[] = [];
    const x = io({ leerOculto: async (p) => (preguntas.push(p), FRASE) });
    expect(await conSocket(() => principal(['desbloquear'], x))).toBe(0);
    expect(x.error.texto()).toContain('el relevo no responde');
    expect(preguntas).toEqual(['Frase de la bóveda: ']);
    expect((await estado()).desbloqueada).toBe(true);
  });

  it('santo desbloquear: si el relevo no admite a este servidor, dice eso y no que no responde', async () => {
    await emparejar();
    const { createServer } = await import('node:http');
    const pk = b64u((await hpkeNuevo()).publica);
    const falso = createServer((req, res) => {
      req.resume();
      const alta = req.method === 'POST';
      res.writeHead(alta ? 403 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(alta ? { error: 'x', codigo: 'alta-cerrada' } : { v: 2, pk }));
    });
    await new Promise<void>((res) => falso.listen(0, '127.0.0.1', () => res()));
    try {
      await reiniciar({ relevo: `http://127.0.0.1:${(falso.address() as { port: number }).port}`, abrir: false });
      const x = io({ leerOculto: async () => FRASE });
      expect(await conSocket(() => principal(['desbloquear'], x))).toBe(0);
      expect(x.error.texto()).toContain('falta dar de alta este servidor. Para arreglarlo, vuelve a correr instalar.sh como administrador de este servidor.');
      expect(x.error.texto()).not.toContain('no responde');
    } finally {
      falso.closeAllConnections();
      await new Promise<void>((res) => falso.close(() => res()));
    }
  });

  it('santo desbloquear: si el relevo contesta que no, dice que paso y no que no responde', async () => {
    await emparejar();
    await op({ op: 'bloquear' });
    const real = globalThis.fetch;
    const espia = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) =>
      init?.method === 'POST' && String(u).endsWith('/mensajes') ? new Response(JSON.stringify({ codigo: 'lleno' }), { status: 429 }) : real(u, init));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const x = io({ leerOculto: async () => FRASE });
      expect(await conSocket(() => principal(['desbloquear'], x))).toBe(0);
      expect(x.error.texto()).toContain('No se pudo avisar a tu teléfono: tu teléfono tiene demasiados mensajes sin leer. Abre la app en tu teléfono y vuelve a intentar.');
      expect(x.error.texto()).not.toContain('no responde');
    } finally {
      espia.mockRestore();
    }
  });

  it('un uso por la CLI muestra «Esperando tu aprobación en el teléfono…» en stderr', async () => {
    const t = await emparejar();
    const x = io();
    const corre = conSocket(() => principal(['http', 'api', 'GET', '/x'], x));
    expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
    expect(await corre).toBe(0);
    expect(x.error.texto()).toBe(`${ESPERANDO_TELEFONO}\n`);
    expect(x.salida.texto()).toBe('hecho-api');
  });

  it('santo agregar con la boveda abierta y un telefono no pide la frase', async () => {
    const t = await emparejar();
    const archivo = join(dir, 'token.txt');
    writeFileSync(archivo, 'secreto-cli-inventado-555\n', { mode: 0o600 });
    const respuestas = ['https://cli.ejemplo.test/v1', 'bearer', 'n'];
    const preguntas: string[] = [];
    const x = io({
      leerOculto: async (p) => (preguntas.push(p), FRASE),
      preguntar: async (p) => (preguntas.push(p), respuestas.shift() ?? ''),
    });
    const corre = conSocket(() => principal(['agregar', 'http', 'cli', '--archivo', archivo], x));
    const p = await solicitudNueva(t.tel);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ alias: 'cli', tipo: 'http', destino: 'https://cli.ejemplo.test/v1' });
    expect(await t.tel.aprobar(p.id)).toBe('ok');
    expect(await corre).toBe(0);
    expect(preguntas.some((q) => q.startsWith('Frase'))).toBe(false);
    expect(x.error.texto()).toContain(ESPERANDO_TELEFONO);
    expect(x.salida.texto()).toContain('Credencial «cli» agregada.');
    // con telefono, usarla pide la aprobacion; santo permitir queda de respaldo
    expect(x.salida.texto()).toContain('Al usarla, el teléfono te pedirá aprobarla (o, sin teléfono: santo permitir cli 2h).');
    expect((await abrirConFrase(r.boveda, FRASE)).contenido.entradas.some((e) => e.alias === 'cli')).toBe(true);
  });

  it('MCP: si se agota su tiempo mientras espera, el texto lo dice; si se aprueba, corre', async () => {
    const t = await emparejar();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await crearServidorMcp(r.socket).connect(a);
    const c = new Client({ name: 'prueba', version: '1.0.0' });
    await c.connect(b);
    try {
      const res = (await c.callTool({ name: 'http', arguments: { alias: 'api', metodo: 'GET', ruta: '/x', tiempo_s: 1 } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toContain(ESPERANDO_TELEFONO);
      // la solicitud quedo pendiente: aprobarla da el permiso y el siguiente uso corre
      expect(await t.tel.aprobar((await solicitudNueva(t.tel)).id)).toBe('ok');
      await hasta(async () => (await estado()).permisos.some((x) => x.alias === 'api'));
      const ok = (await c.callTool({ name: 'http', arguments: { alias: 'api', metodo: 'GET', ruta: '/x' } })) as { content: { text: string }[]; isError?: boolean };
      expect(ok.isError).toBeFalsy();
      expect(ok.content[0]!.text).toContain('hecho-api');
    } finally {
      await c.close();
    }
  });
});

describe('cliente del relevo: tope de depositos (429)', () => {
  const servidorCon = async (estados: number[]) => {
    const { createServer } = await import('node:http');
    const vistos: string[] = [];
    const srv = createServer((req, res) => {
      let b = '';
      req.on('data', (t) => (b += t));
      req.on('end', () => {
        vistos.push(b);
        res.writeHead(estados.shift() ?? 202);
        res.end();
      });
    });
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
    return { url: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, vistos, cerrar: () => new Promise<void>((res) => srv.close(() => res())) };
  };
  const disp = { buzon: 'x', firma: { publica: new Uint8Array(32), privada: new Uint8Array(32) } } as never;

  it('reintenta con espera creciente y entrega el mismo mensaje; los reintentos de produccion estan acotados', async () => {
    const { ClienteRelevo, REINTENTOS_TOPE_MS } = await import('../src/relevo-cliente.js');
    expect(REINTENTOS_TOPE_MS).toEqual([5_000, 10_000, 20_000, 30_000]);
    const s = await servidorCon([429, 429]);
    const t0 = Date.now();
    await new ClienteRelevo(s.url, disp, Date.now, [30, 60, 90]).mandar('b', { t: 'r-panel', ct: 'x' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(85);
    expect(s.vistos).toHaveLength(3);
    expect(new Set(s.vistos).size).toBe(1);
    await s.cerrar();
  });

  it('agotados los reintentos lanza el 429 y deja una linea fija en el registro; otro error no se reintenta', async () => {
    const { ClienteRelevo } = await import('../src/relevo-cliente.js');
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const s = await servidorCon([429, 429, 429]);
      const e = await new ClienteRelevo(s.url, disp, Date.now, [10, 10]).mandar('b', { t: 'aviso' }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ErrorRelevo);
      expect((e as ErrorRelevo).estado).toBe(429);
      expect(s.vistos).toHaveLength(3);
      expect(errores).toHaveBeenCalledWith('agente: el relevo rechazó un mensaje por tope y no se pudo entregar tras reintentar');
      await s.cerrar();
      const s2 = await servidorCon([404]);
      const e2 = await new ClienteRelevo(s2.url, disp, Date.now, [10, 10]).mandar('b', { t: 'aviso' }).catch((x: unknown) => x);
      expect((e2 as ErrorRelevo).estado).toBe(404);
      expect(s2.vistos).toHaveLength(1);
      await s2.cerrar();
    } finally {
      errores.mockRestore();
    }
  });
});

describe('cliente del relevo: si un envio sin respuesta pudo haber llegado', () => {
  it('conexion rechazada: no; cortada tras mandar el pedido: si', async () => {
    const { createServer } = await import('node:http');
    const { ClienteRelevo } = await import('../src/relevo-cliente.js');
    const disp = { buzon: 'x', firma: { publica: new Uint8Array(32), privada: new Uint8Array(32) } } as never;
    // un servidor que lee el pedido y corta sin responder
    const srv = createServer((req) => req.on('end', () => req.socket.destroy()).resume());
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', () => res()));
    const puerto = (srv.address() as { port: number }).port;
    const cortado = await new ClienteRelevo(`http://127.0.0.1:${puerto}`, disp).mandar('b', { t: 'solicitud' }).catch((e: unknown) => e);
    expect(cortado).toBeInstanceOf(ErrorRelevo);
    expect((cortado as ErrorRelevo).quizaLlego).toBe(true);
    await new Promise<void>((res) => srv.close(() => res()));
    const rechazado = await new ClienteRelevo(`http://127.0.0.1:${puerto}`, disp).mandar('b', { t: 'solicitud' }).catch((e: unknown) => e);
    expect(rechazado).toBeInstanceOf(ErrorRelevo);
    expect((rechazado as ErrorRelevo).quizaLlego).toBe(false);
  });
});
