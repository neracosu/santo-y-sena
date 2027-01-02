// La autoridad de la puerta (13.1, 13.2): el dueño aprueba personas, sistemas, jornada y rutas desde su telefono.
// Agente real, relevo real en un puerto al azar y el telefono de la PWA en Node.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import { ErrorRelevo } from '../src/relevo-cliente.js';
import { abrirConFrase, opcionesArgon, type Entrada, type SistemaGuardado } from '../src/boveda.js';
import type { Evento as EventoPuerta, TipoPuerta } from '../src/puerta/autoridad.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro, type FilaRegistro } from '../src/registro.js';
import { crearServidorMcp } from '../src/mcp.js';
import { principal, type Io } from '../src/cli.js';
import { darDeAlta, relevoDePrueba, telefonoNuevo, type MensajeAlAgente } from './fijos/telefono.js';

vi.setConfig({ testTimeout: 30_000 });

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
const WEB: Entrada = {
  alias: 'panel',
  tipo: 'web',
  secreto: JSON.stringify({ clave: 'clave-web-inventada-123' }),
  plantilla: { inicio: 'https://panel.ejemplo.test/entrar', usuario: 'ana' },
};
const ENTRADAS: Entrada[] = [http('api'), WEB, { ...WEB, alias: 'panel2' }];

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
  expect(await t.tel.fase()).toBe('listo');
  return { ...t, id: (fin as { datos: { id: string } }).datos.id };
}

const final = (m: Msg[]) => m.at(-1) as Msg;


// ---------- pruebas ----------

const sistema = (id = 'cpanel-a', o: Partial<SistemaGuardado> = {}): SistemaGuardado => ({
  id, nombre: `Sistema ${id}`, inicio: 'https://panel.ejemplo.test/', alias: 'panel', permitidos: [],
  plantilla: null, entrada: 'puerta', reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: null }, receta: null, ...o,
});
const guardarSistema = (s: SistemaGuardado) => ({ accion: 'guardar', sistema: s });
const contenido = async () => (await abrirConFrase(r.boveda, FRASE)).contenido;

let tel: Awaited<ReturnType<typeof emparejar>>;
let eventos: EventoPuerta[];

beforeEach(async () => {
  tel = await emparejar();
  eventos = [];
  agente!.alEventoPuerta((e) => eventos.push(e));
});

/** Levanta la solicitud al telefono; `decide` la aprueba o la rechaza; devuelve la respuesta del agente y lo que vio el telefono. */
async function ciclo(tipo: TipoPuerta, detalle: Record<string, unknown>, decide: 'aprobar' | 'rechazar' = 'aprobar', datos?: unknown) {
  const pedida = agente!.solicitarPuerta({ tipo, detalle, quien: 'panel@Prueba', ...(datos !== undefined ? { datos } : {}) });
  const p = await solicitudNueva(tel.tel);
  if (decide === 'aprobar') expect(await tel.tel.aprobar(p.id)).toBe('ok');
  else expect(await tel.tel.rechazar(p.id)).toBe('ok');
  const res = await pedida;
  ahora += ENTRE_ALIAS_MS + 1;
  return { res, p };
}

const A = () => agente!.autoridadPuerta;
const ALTA = (n: number) => ({ idInv: 'i'.repeat(22), credId: `cred-${n}`, spki: 'spki-falso' });

describe('sistemas', () => {
  it('guardar: llega al telefono tal cual, queda en la boveda y emite config', async () => {
    const s = sistema();
    const { res, p } = await ciclo('sistema', guardarSistema(s));
    expect(res.ok).toBe(true);
    expect(p.solicitud.tipo).toBe('sistema');
    expect(p.solicitud.quien).toBe('panel@Prueba');
    expect(JSON.parse(p.solicitud.detalle)).toEqual(guardarSistema(s));
    expect((await contenido()).sistemas).toEqual([s]);
    expect(eventos).toEqual([{ t: 'config' }]);
    // volver a guardar el mismo id lo reemplaza
    expect((await ciclo('sistema', guardarSistema(sistema('cpanel-a', { nombre: 'Otro' })))).res.ok).toBe(true);
    expect((await contenido()).sistemas).toMatchObject([{ id: 'cpanel-a', nombre: 'Otro' }]);
  });

  it.each([['inexistente', 'nada'], ['que no es web', 'api']])('guardar con un alias %s responde «No existe la credencial web» y no guarda', async (_n, alias) => {
    const { res } = await ciclo('sistema', guardarSistema(sistema('x', { alias })));
    expect(res).toMatchObject({ ok: false, mensaje: `No existe la credencial web «${alias}»` });
    expect((await contenido()).sistemas ?? []).toEqual([]);
    expect(eventos).toEqual([]);
  });

  it('quitar lo saca de toda persona y emite cortar por cada una', async () => {
    await ciclo('sistema', guardarSistema(sistema('uno')));
    await ciclo('sistema', guardarSistema(sistema('dos')));
    for (const n of [1, 2, 3]) expect(await A().aplicar('persona', { accion: 'confirmar', nombre: `P${n}`, codigo: '123456' }, ALTA(n))).toBe(true);
    const ps = await A().personas();
    for (const [i, sis] of [[0, ['uno', 'dos']], [1, ['uno']], [2, ['dos']]] as const) {
      expect((await ciclo('persona', { accion: 'cambiar', id: ps[i]!.id, nombre: ps[i]!.nombre, sistemas: [...sis], horario: null, maxMinutos: null })).res.ok).toBe(true);
    }
    eventos.length = 0;
    const { res } = await ciclo('sistema', { accion: 'quitar', id: 'uno', nombre: 'Sistema uno' });
    expect(res.ok).toBe(true);
    const c = await contenido();
    expect(c.sistemas!.map((s) => s.id)).toEqual(['dos']);
    expect(c.personas!.map((p) => p.sistemas)).toEqual([['dos'], [], ['dos']]);
    expect(eventos).toEqual([
      { t: 'config' },
      { t: 'cortar', idPersona: ps[0]!.id, idSistema: 'uno' },
      { t: 'cortar', idPersona: ps[1]!.id, idSistema: 'uno' },
    ]);
  });

  it('quitar uno que no existe falla sin tocar nada', async () => {
    expect((await ciclo('sistema', { accion: 'quitar', id: 'no-esta', nombre: 'No esta' })).res).toMatchObject({ ok: false, mensaje: 'No existe el sistema «No esta»' });
    expect(eventos).toEqual([]);
  });

  it('el tope es de 32 sistemas', async () => {
    for (let i = 0; i < 32; i++) expect(await A().aplicar('sistema', guardarSistema(sistema(`s${i}`)))).toBe(true);
    expect(await A().aplicar('sistema', guardarSistema(sistema('s32')))).toMatch(/32 sistemas/);
    expect(await A().aplicar('sistema', guardarSistema(sistema('s0', { nombre: 'Reemplazo' })))).toBe(true);
    expect((await A().sistemas()).length).toBe(32);
  });
});

describe('personas', () => {
  it('confirmar guarda la persona con los datos internos y sin pasarlos al telefono', async () => {
    const { res, p } = await ciclo('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '042917' }, 'aprobar', ALTA(1));
    expect(res.ok).toBe(true);
    expect(p.solicitud.detalle).not.toContain('cred-1');
    expect(p.solicitud.detalle).not.toContain('spki-falso');
    const [persona] = (await contenido()).personas!;
    expect(persona).toMatchObject({ nombre: 'Ana', credId: 'cred-1', spki: 'spki-falso', contador: 0, sistemas: [], horario: null, maxMinutos: null });
    expect(persona!.id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(Number.isNaN(Date.parse(persona!.creada))).toBe(false);
    expect(eventos).toEqual([{ t: 'config' }]);
  });

  it('un credId repetido o el tope de 64 personas se rechazan', async () => {
    expect(await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1))).toBe(true);
    expect(await A().aplicar('persona', { accion: 'confirmar', nombre: 'Otra', codigo: '111111' }, ALTA(1))).toBe('Esa passkey ya está dada de alta.');
    for (let i = 2; i <= 64; i++) expect(await A().aplicar('persona', { accion: 'confirmar', nombre: `P${i}`, codigo: '111111' }, ALTA(i))).toBe(true);
    expect(await A().aplicar('persona', { accion: 'confirmar', nombre: 'Sobra', codigo: '111111' }, ALTA(65))).toMatch(/64 personas/);
    expect((await A().personas()).length).toBe(64);
  });

  it('cambiar con un sistema inexistente falla sin guardar', async () => {
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    eventos.length = 0;
    const antes = await contenido();
    const { res } = await ciclo('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana', sistemas: ['fantasma'], horario: null, maxMinutos: 60 });
    expect(res).toMatchObject({ ok: false, mensaje: 'No existe el sistema «fantasma»' });
    expect(await contenido()).toEqual(antes);
    expect(eventos).toEqual([]);
  });

  it('cambiar reemplaza los campos, quita de cortadas y emite cortar por cada sistema quitado', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await A().aplicar('sistema', guardarSistema(sistema('dos')));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    const horario = { dias: [1, 2], desde: '08:00', hasta: '17:00' };
    expect((await ciclo('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana', sistemas: ['uno', 'dos'], horario: null, maxMinutos: null })).res.ok).toBe(true);
    await A().cortar(ana!.id);
    eventos.length = 0;
    const { res } = await ciclo('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana M.', sistemas: ['dos'], horario, maxMinutos: 30 });
    expect(res.ok).toBe(true);
    expect((await A().personas())[0]).toMatchObject({ nombre: 'Ana M.', sistemas: ['dos'], horario, maxMinutos: 30, credId: 'cred-1' });
    expect(A().cortada(ana!.id)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'cortadas.json'), 'utf8'))).toEqual([]);
    expect(eventos).toEqual([{ t: 'config' }, { t: 'cortar', idPersona: ana!.id, idSistema: 'uno' }]);
  });

  it('quitar borra la persona y corta sus entradas', async () => {
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    eventos.length = 0;
    expect((await ciclo('persona', { accion: 'quitar', id: ana!.id, nombre: 'Ana' })).res.ok).toBe(true);
    expect(await A().personas()).toEqual([]);
    expect(eventos).toEqual([{ t: 'config' }, { t: 'cortar', idPersona: ana!.id }]);
    expect((await ciclo('persona', { accion: 'quitar', id: ana!.id, nombre: 'Ana' })).res).toMatchObject({ ok: false, mensaje: 'No existe la persona «Ana»' });
  });
});

describe('jornada y rutas', () => {
  it('la jornada vale hasta bloquear y estado la muestra', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    expect((await ciclo('jornada', { sistemas: ['uno'] })).res.ok).toBe(true);
    expect(A().jornada()).toEqual(['uno']);
    expect(((await estado()) as unknown as { jornada: string[] }).jornada).toEqual(['uno']);
    eventos.length = 0;
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    expect(A().jornada()).toEqual([]);
    expect(eventos).toEqual([{ t: 'bloqueada' }]);
    expect(((await estado()) as unknown as { jornada: string[] }).jornada).toEqual([]);
  });

  it('una jornada de un sistema inexistente falla', async () => {
    expect((await ciclo('jornada', { sistemas: ['fantasma'] })).res).toMatchObject({ ok: false, mensaje: 'No existe el sistema «fantasma»' });
    expect(A().jornada()).toEqual([]);
  });

  it('desbloquear con jornada abre la boveda y da la jornada', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await op({ op: 'bloquear' });
    const pedida = agente!.solicitarPuerta({ tipo: 'desbloquear', detalle: { jornada: ['uno', 'ya-no-existe'] }, quien: 'puerta@prueba' });
    const p = await solicitudNueva(tel.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(await tel.tel.aprobar(p.id)).toBe('ok');
    expect((await pedida).ok).toBe(true);
    expect((await estado()).desbloqueada).toBe(true);
    expect(A().jornada()).toEqual(['uno']);
  });

  it('un bloqueo mientras se aplica la jornada del desbloqueo no la deja dada, tampoco tras abrir de nuevo', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await op({ op: 'bloquear' });
    // la lectura de la boveda dentro de aplicar('jornada') espera a que la prueba la suelte
    const o = (A() as unknown as { o: { leer: () => Promise<unknown> } }).o;
    const leerReal = o.leer;
    let soltar!: () => void;
    let llego!: () => void;
    const enLectura = new Promise<void>((res) => (llego = res));
    let detener = false;
    o.leer = async () => {
      const c = await leerReal();
      if (detener) {
        detener = false;
        llego();
        await new Promise<void>((res) => (soltar = res));
      }
      return c;
    };
    const pedida = agente!.solicitarPuerta({ tipo: 'desbloquear', detalle: { jornada: ['uno'] }, quien: 'puerta@prueba' });
    const p = await solicitudNueva(tel.tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    detener = true;
    const aprobado = tel.tel.aprobar(p.id);
    await enLectura;
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    soltar();
    await aprobado;
    expect((await pedida).ok).toBe(false);
    expect(A().jornada()).toEqual([]);
    expect((await estado()).desbloqueada).toBe(false);
    // abrir de nuevo (con la frase) no trae la jornada de vuelta
    o.leer = leerReal;
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(A().jornada()).toEqual([]);
    expect(((await estado()) as unknown as { jornada: string[] }).jornada).toEqual([]);
  });

  it('una ruta vale 10 minutos exactos con el reloj inyectado y se pierde al bloquear', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    const d = { persona: 'Ana', idPersona: ana!.id, sistema: 'Sistema uno', idSistema: 'uno', metodo: 'POST', ruta: '/cpsess1/borrar', clase: 'sensible' };
    expect(A().rutaPermitida(ana!.id, 'uno', 'POST', '/cpsess1/borrar', 'sensible')).toBe(false);
    expect((await ciclo('ruta-web', d)).res.ok).toBe(true);
    const t0 = ahora - (ENTRE_ALIAS_MS + 1); // el ciclo avanzo el reloj despues de aprobar
    const val = () => A().rutaPermitida(ana!.id, 'uno', 'POST', '/cpsess1/borrar', 'sensible');
    expect(val()).toBe(true);
    ahora = t0 + 600_000 - 1;
    expect(val()).toBe(true);
    // otra combinacion no pasa
    expect(A().rutaPermitida(ana!.id, 'uno', 'GET', '/cpsess1/borrar', 'sensible')).toBe(false);
    expect(A().rutaPermitida(ana!.id, 'uno', 'POST', '/otra', 'sensible')).toBe(false);
    // aprobar abrir no sirve para descargar (la clase va en la llave)
    expect(A().rutaPermitida(ana!.id, 'uno', 'POST', '/cpsess1/borrar', 'descarga')).toBe(false);
    ahora = t0 + 600_000;
    expect(val()).toBe(false);
    // y bloquear la borra aunque no haya vencido
    expect((await ciclo('ruta-web', d)).res.ok).toBe(true);
    expect(val()).toBe(true);
    await op({ op: 'bloquear' });
    expect(val()).toBe(false);
  });
});

describe('cortar', () => {
  it('persiste en cortadas.json con modo 600, avisa y sobrevive a un reinicio con la boveda bloqueada', async () => {
    await A().cortar('AAAAAAAAAAA');
    expect(A().cortada('AAAAAAAAAAA')).toBe(true);
    expect(eventos).toEqual([{ t: 'cortar', idPersona: 'AAAAAAAAAAA' }]);
    expect((statSync(join(dir, 'cortadas.json')).mode & 0o777).toString(8)).toBe('600');
    await reiniciar({ abrir: false });
    expect((await estado()).desbloqueada).toBe(false);
    expect(A().cortada('AAAAAAAAAAA')).toBe(true);
    expect(A().cortada('BBBBBBBBBBB')).toBe(false);
  });
});

describe('rechazos y detalle invalido', () => {
  it.each(['persona', 'sistema', 'jornada', 'ruta-web'] as const)('rechazar una solicitud de %s no cambia nada', async (tipo) => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    const antes = await contenido();
    eventos.length = 0;
    const detalles = {
      persona: { accion: 'confirmar', nombre: 'Beto', codigo: '222222' },
      sistema: guardarSistema(sistema('dos')),
      jornada: { sistemas: ['uno'] },
      'ruta-web': { persona: 'Ana', idPersona: ana!.id, sistema: 'Sistema uno', idSistema: 'uno', metodo: 'GET', ruta: '/x', clase: 'descarga' },
    };
    const { res } = await ciclo(tipo, detalles[tipo], 'rechazar', ALTA(2));
    expect(res.ok).toBe(false);
    expect(await contenido()).toEqual(antes);
    expect(A().jornada()).toEqual([]);
    expect(A().rutaPermitida(ana!.id, 'uno', 'GET', '/x', 'descarga')).toBe(false);
    expect(eventos).toEqual([]);
  });

  it.each<[TipoPuerta, Record<string, unknown>]>([
    ['persona', { accion: 'confirmar', nombre: 'Ana', codigo: '12345' }],
    ['persona', { accion: 'confirmar', nombre: '', codigo: '123456' }],
    ['persona', { accion: 'confirmar', nombre: 'Ana', codigo: '123456', credId: 'x' }],
    ['persona', { accion: 'cambiar', id: 'corto', nombre: 'Ana', sistemas: [], horario: null, maxMinutos: null }],
    ['persona', { accion: 'cambiar', id: 'AAAAAAAAAAA', nombre: 'Ana', sistemas: [], horario: null, maxMinutos: 5 }],
    ['persona', { accion: 'borrar', id: 'AAAAAAAAAAA', nombre: 'Ana' }],
    ['sistema', { accion: 'guardar', sistema: { ...sistema(), inicio: 'http://sin-tls.test/' } }],
    ['sistema', { accion: 'guardar', sistema: sistema('portal') }],
    ['sistema', { accion: 'quitar', id: 'Mayus', nombre: 'X' }],
    ['jornada', { sistemas: [] }],
    ['jornada', { sistemas: ['portal'] }],
    ['ruta-web', { persona: 'Ana', idPersona: 'AAAAAAAAAAA', sistema: 'S', idSistema: 'uno', metodo: 'post', ruta: '/x', clase: 'sensible' }],
    ['ruta-web', { persona: 'Ana', idPersona: 'AAAAAAAAAAA', sistema: 'S', idSistema: 'uno', metodo: 'POST', ruta: 'sin-barra', clase: 'sensible' }],
    ['ruta-web', { persona: 'Ana', idPersona: 'AAAAAAAAAAA', sistema: 'S', idSistema: 'uno', metodo: 'POST', ruta: '/x', clase: 'otra' }],
  ])('un detalle que no cumple 13.2 (%s %j) se rechaza antes de mandarlo al telefono', async (tipo, detalle) => {
    const res = await agente!.solicitarPuerta({ tipo, detalle, quien: 'panel@Prueba' });
    expect(res).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    expect(await tel.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
    expect(await A().aplicar(tipo, detalle, ALTA(9))).toBe('La solicitud no es válida.');
  });

  it('con la boveda bloqueada no se levanta nada al telefono', async () => {
    await op({ op: 'bloquear' });
    expect(await agente!.solicitarPuerta({ tipo: 'jornada', detalle: { sistemas: ['uno'] }, quien: 'panel@Prueba' })).toMatchObject({ ok: false, motivo: 'bloqueada' });
    expect(await tel.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
  });

  it('aprobar tras un bloqueo no cambia nada', async () => {
    const pedida = agente!.solicitarPuerta({ tipo: 'sistema', detalle: guardarSistema(sistema()), quien: 'panel@Prueba' });
    const p = await solicitudNueva(tel.tel);
    await op({ op: 'bloquear' });
    await tel.tel.aprobar(p.id).catch(() => undefined);
    expect((await pedida).ok).toBe(false);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect((await contenido()).sistemas ?? []).toEqual([]);
  });
});

// ---------- ronda de correcciones ----------

describe('lo mostrado es lo aplicado', () => {
  async function conAna() {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Beto', codigo: '111111' }, ALTA(2));
    const [ana, beto] = await A().personas();
    eventos.length = 0;
    return { ana: ana!, beto: beto! };
  }

  it('quitar persona con otro nombre: no se pide ni se aplica nada', async () => {
    const { ana, beto } = await conAna();
    const d = { accion: 'quitar', id: beto.id, nombre: ana.nombre };
    const antes = await contenido();
    expect(await agente!.solicitarPuerta({ tipo: 'persona', detalle: d, quien: 'panel@Prueba' })).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    expect(await tel.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
    expect(await A().aplicar('persona', d)).toBe('La solicitud no es válida.');
    expect(await contenido()).toEqual(antes);
    expect(eventos).toEqual([]);
  });

  it('quitar sistema con otro nombre', async () => {
    await conAna();
    const d = { accion: 'quitar', id: 'uno', nombre: 'Otro nombre' };
    const antes = await contenido();
    expect(await agente!.solicitarPuerta({ tipo: 'sistema', detalle: d, quien: 'panel@Prueba' })).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    expect(await A().aplicar('sistema', d)).toBe('La solicitud no es válida.');
    expect(await contenido()).toEqual(antes);
    expect(eventos).toEqual([]);
  });

  it.each([['persona', 'Beto'], ['sistema', 'Otro']])('ruta-web con %s de otro nombre', async (campo, nombre) => {
    const { ana } = await conAna();
    const d = { persona: 'Ana', idPersona: ana.id, sistema: 'Sistema uno', idSistema: 'uno', metodo: 'GET', ruta: '/x', clase: 'descarga', [campo]: nombre };
    expect(await agente!.solicitarPuerta({ tipo: 'ruta-web', detalle: d, quien: 'panel@Prueba' })).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    expect(await A().aplicar('ruta-web', d)).toBe('La solicitud no es válida.');
    expect(A().rutaPermitida(ana.id, 'uno', 'GET', '/x', 'descarga')).toBe(false);
  });

  it('confirmar sin datos se rechaza antes del telefono y no cambia nada', async () => {
    const d = { accion: 'confirmar', nombre: 'Ana', codigo: '123456' };
    expect(await agente!.solicitarPuerta({ tipo: 'persona', detalle: d, quien: 'panel@Prueba' })).toMatchObject({ ok: false, mensaje: 'La solicitud no es válida.' });
    expect(await tel.tel.recibir(0)).not.toContainEqual(expect.objectContaining({ t: 'solicitud' }));
    expect(await A().aplicar('persona', d)).toBe('La solicitud no es válida.');
    expect(await A().personas()).toEqual([]);
    expect(eventos).toEqual([]);
  });

  it('dos altas distintas seguidas no chocan por la regla de 20 s por alias', async () => {
    for (const n of [1, 2]) {
      const pedida = agente!.solicitarPuerta({ tipo: 'persona', detalle: { accion: 'confirmar', nombre: `P${n}`, codigo: '123456' }, quien: 'puerta@x', datos: { ...ALTA(n), idInv: `inv-${n}` } });
      const p = await solicitudNueva(tel.tel);
      expect(await tel.tel.aprobar(p.id)).toBe('ok');
      expect((await pedida).ok).toBe(true);
    }
    expect((await A().personas()).length).toBe(2);
  });
});

describe('reemplazo de sistema, rutas y cortes', () => {
  it('reemplazar un sistema con otro alias o inicio corta a quienes lo tienen; otros cambios no', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    await A().aplicar('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana', sistemas: ['uno'], horario: null, maxMinutos: null });
    eventos.length = 0;
    expect(await A().aplicar('sistema', guardarSistema(sistema('uno', { nombre: 'Solo nombre' })))).toBe(true);
    expect(eventos).toEqual([{ t: 'config' }]);
    eventos.length = 0;
    expect(await A().aplicar('sistema', guardarSistema(sistema('uno', { alias: 'panel2' })))).toBe(true);
    expect(eventos).toEqual([{ t: 'config' }, { t: 'cortar', idPersona: ana!.id, idSistema: 'uno' }]);
    eventos.length = 0;
    expect(await A().aplicar('sistema', guardarSistema(sistema('uno', { alias: 'panel2', inicio: 'https://otro.ejemplo.test/' })))).toBe(true);
    expect(eventos).toEqual([{ t: 'config' }, { t: 'cortar', idPersona: ana!.id, idSistema: 'uno' }]);
  });

  it('quitar persona o sistema suelta sus rutas aprobadas', async () => {
    await A().aplicar('sistema', guardarSistema(sistema('uno')));
    for (const n of [1, 2]) await A().aplicar('persona', { accion: 'confirmar', nombre: `P${n}`, codigo: '111111' }, ALTA(n));
    const [p1, p2] = await A().personas();
    const ruta = (p: typeof p1) => ({ persona: p!.nombre, idPersona: p!.id, sistema: 'Sistema uno', idSistema: 'uno', metodo: 'GET', ruta: '/x', clase: 'descarga' });
    await A().aplicar('ruta-web', ruta(p1));
    await A().aplicar('ruta-web', ruta(p2));
    expect(await A().aplicar('persona', { accion: 'quitar', id: p1!.id, nombre: 'P1' })).toBe(true);
    expect(A().rutaPermitida(p1!.id, 'uno', 'GET', '/x', 'descarga')).toBe(false);
    expect(A().rutaPermitida(p2!.id, 'uno', 'GET', '/x', 'descarga')).toBe(true);
    expect(await A().aplicar('sistema', { accion: 'quitar', id: 'uno', nombre: 'Sistema uno' })).toBe(true);
    expect(A().rutaPermitida(p2!.id, 'uno', 'GET', '/x', 'descarga')).toBe(false);
  });

  it('cortadas.json corrupto o ilegible: todos cortados hasta reescribirlo; sin archivo: nadie', async () => {
    expect(A().cortada('AAAAAAAAAAA')).toBe(false);
    writeFileSync(join(dir, 'cortadas.json'), '{no es json', { mode: 0o600 });
    await reiniciar({ abrir: false });
    expect(A().cortada('AAAAAAAAAAA')).toBe(true);
    expect(A().cortada('ZZZZZZZZZZZ')).toBe(true);
    // cortar a alguien no devuelve el acceso a los demas (Ruling 49): la bandera sigue, el archivo no se toca y lo dice
    eventos.length = 0;
    agente!.alEventoPuerta((e) => eventos.push(e));
    expect(await A().cortar('BBBBBBBBBBB')).toEqual({ todas: true });
    expect(eventos).toEqual([{ t: 'cortar', idPersona: 'BBBBBBBBBBB' }]);
    expect(A().cortada('AAAAAAAAAAA')).toBe(true);
    expect(A().cortada('BBBBBBBBBBB')).toBe(true);
    expect(A().listaCortadas().todas).toBe(true);
    expect(readFileSync(join(dir, 'cortadas.json'), 'utf8')).toBe('{no es json');
  });

  it('cambiar levanta el corte aun con el archivo ilegible, solo a esa persona: las demas conocidas quedan cortadas', async () => {
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Beto', codigo: '111111' }, ALTA(2));
    const [ana, beto] = await A().personas();
    await agente!.cerrar();
    writeFileSync(join(dir, 'cortadas.json'), '[1,2', { mode: 0o600 });
    await crearAgente();
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(A().cortada(ana!.id)).toBe(true);
    expect(await A().aplicar('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana', sistemas: [], horario: null, maxMinutos: null })).toBe(true);
    expect(A().cortada(ana!.id)).toBe(false);
    expect(A().cortada(beto!.id)).toBe(true);
    expect(A().listaCortadas()).toEqual({ ids: [beto!.id], todas: false });
    expect(JSON.parse(readFileSync(join(dir, 'cortadas.json'), 'utf8'))).toEqual([beto!.id]);
    // y sigue asi tras reiniciar
    await reiniciar({ abrir: false });
    expect(A().cortada(beto!.id)).toBe(true);
    expect(A().cortada(ana!.id)).toBe(false);
  });

  it('si no se puede reescribir cortadas.json el cambio se guarda y la persona sigue cortada, con mensaje fijo', async () => {
    await A().aplicar('persona', { accion: 'confirmar', nombre: 'Ana', codigo: '111111' }, ALTA(1));
    const [ana] = await A().personas();
    await agente!.cerrar();
    mkdirSync(join(dir, 'cortadas.json')); // ilegible y imposible de reemplazar
    await crearAgente();
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    const r = await A().aplicar('persona', { accion: 'cambiar', id: ana!.id, nombre: 'Ana M.', sistemas: [], horario: null, maxMinutos: 60 });
    expect(r).toBe('Se guardó el cambio, pero Ana M. sigue cortada. Vuelve a intentarlo.');
    expect((await A().personas())[0]).toMatchObject({ nombre: 'Ana M.', maxMinutos: 60 });
    expect(A().cortada(ana!.id)).toBe(true);
  });

  it('un oyente que lanza no vuelve el cambio guardado un «No se pudo guardar»', async () => {
    agente!.alEventoPuerta(() => {
      throw new Error('oyente roto');
    });
    expect(await A().aplicar('sistema', guardarSistema(sistema('uno')))).toBe(true);
    expect((await contenido()).sistemas).toHaveLength(1);
  });

  it('un bloqueo y desbloqueo entre leer y guardar hace fallar el guardado sin escribir', async () => {
    const interno = agente as unknown as {
      leerParaPuerta(): Promise<{ entradas: unknown[] }>;
      guardarParaPuerta(c: unknown, leido: unknown): Promise<void>;
    };
    const leido = await interno.leerParaPuerta();
    await op({ op: 'bloquear' });
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    // una lectura ajena posterior no debe rehabilitar el guardado viejo
    await A().personas();
    await expect(interno.guardarParaPuerta({ ...leido, sistemas: [sistema()] }, leido)).rejects.toThrow();
    expect((await contenido()).sistemas ?? []).toEqual([]);
  });
});
