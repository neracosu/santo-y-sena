// El socket de la puerta (13.4 a 13.7): alta de miembros, entradas firmadas con su passkey y vales del agente.
// Agente real con sus dos sockets, relevo real en un puerto al azar y el telefono del dueño de la PWA en Node.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { b64u, deB64u, hpkeNuevo, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { abrirVale, codigoAlta, leerEnlaceMiembro, macAlta, retoEntrada, sellarAlta } from '@santo-y-sena/nucleo/puerta';
import { leerEnlace } from '../../pwa/src/logica.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { ENTRE_ALIAS_MS } from '../src/aprobaciones.js';
import { opcionesArgon, type Entrada, type Persona, type SistemaGuardado } from '../src/boveda.js';
import { lineas, enviar, pedir, pedirPuerta, type Pedido, type PedidoPuerta, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';
import { ajustarGrupoSocket } from '../src/cli/agente.js';
import { darDeAlta, relevoDePrueba, telefonoNuevo } from './fijos/telefono.js';
import { asercionTexto, miembroNuevo, type Miembro } from './fijos/miembro.js';
import { escuchar } from './fijos/escucha.js';

vi.setConfig({ testTimeout: 30_000 });

const FRASE = 'frase de prueba larga';
const CLAVE_WEB = 'clave-web-inventada-123';
const TOTP = 'JBSWY3DPEHPK3PXP';
const DOMINIO = 'puerta.ejemplo.test';
const IP_PC = '203.0.113.7';
const IP_TEL = '198.51.100.9';
const HORA = 3600_000;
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

async function crearAgente() {
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores, esperaAprobacionMs: 8000 });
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

beforeEach(async () => {
  opcionesArgon.m = 1024;
  dir = mkdtempSync(join(tmpdir(), 'santo-puerta-'));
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
  expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
  expect((await op({ op: 'agregar', frase: FRASE, entrada: WEB })).ok).toBe(true);
  expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

// ---------- telefono del dueño ----------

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
  return t.tel;
}

let tel: Telefono;
let pkVales: Bytes;

beforeEach(async () => {
  tel = await emparejar();
  pkVales = deB64u(datos<{ pkVales: string; abierta: boolean }>(await rp({ op: 'puerta.hola', dominio: DOMINIO })).pkVales);
  // la puerta encendida: invitar exige una conexion puerta.escuchar viva (13.4)
  abiertas.push((await escuchar(r.socketPuerta!)).s);
  await hasta(() => agente!.estadoPuerta.conectada);
});

// ---------- datos de prueba ----------

const A = () => agente!.autoridadPuerta;
const sistema = (id: string): SistemaGuardado => ({
  id, nombre: `Sistema ${id}`, inicio: 'https://panel.ejemplo.test/', alias: 'panel', permitidos: [],
  plantilla: null, entrada: 'puerta', reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: null }, receta: null,
});

/** Una persona ya dada de alta (sin pasar por la invitacion) con esos sistemas. */
async function persona(o: { nombre?: string; sistemas?: string[]; horario?: Persona['horario']; maxMinutos?: number | null; m?: Miembro } = {}) {
  const m = o.m ?? miembroNuevo();
  for (const s of o.sistemas ?? []) if (!(await A().sistemas()).some((x) => x.id === s)) expect(await A().aplicar('sistema', { accion: 'guardar', sistema: sistema(s) })).toBe(true);
  const nombre = o.nombre ?? 'Ana';
  expect(await A().aplicar('persona', { accion: 'confirmar', nombre, codigo: '111111' }, { idInv: 'i'.repeat(22), credId: b64u(m.credId), spki: b64u(m.spki) })).toBe(true);
  const p = (await A().personas()).find((x) => x.credId === b64u(m.credId))!;
  expect(await A().aplicar('persona', {
    accion: 'cambiar', id: p.id, nombre, sistemas: o.sistemas ?? [], horario: o.horario ?? null, maxMinutos: o.maxMinutos ?? null,
  })).toBe(true);
  return { m, id: p.id };
}

type Creada = { id: string; creada: number; vence: number };
type Abierta = { paraTelefono: { persona: string; sistema: string | null; idSistema: string | null; desde: string; creada: number; vence: number; opciones: number[] | null }; numero: number | null };

const crear = async (modo: 'qr' | 'telefono', idSistema: string | null = null, ip = IP_PC) =>
  datos<Creada>(await rp({ op: 'puerta.entrada.crear', modo, idSistema, ip, navegador: 'Chrome en Windows' }));
const abrir = (id: string, m: Miembro) => rp({ op: 'puerta.entrada.abrir', id, credId: b64u(m.credId) });

/** La asercion del miembro sobre la entrada que le mostro la puerta, con el numero que toca. */
function firmarEntrada(m: Miembro, id: string, pt: Abierta['paraTelefono'], elegido: number | null, cambio: Partial<{ desde: string }> = {}) {
  const reto = retoEntrada({
    id: deB64u(id), credId: m.credId, idSistema: pt.idSistema ?? '', desde: cambio.desde ?? pt.desde, elegido, creada: pt.creada, vence: pt.vence,
  });
  return asercionTexto(m.afirmar(reto));
}

const aprobar = (id: string, asercion: ReturnType<typeof asercionTexto>, elegido: number | null, extra: Record<string, unknown> = { host: DOMINIO }) =>
  rp({ op: 'puerta.entrada.aprobar', id, asercion, elegido, ...extra });

type Resultado = { idPersona: string; nombre: string; tope: number; sistemas: Array<{ id: string; nombre: string }>; vf: string };

/** Entrada qr completa: crea, abre y aprueba con el numero correcto. */
async function entrarQr(m: Miembro, idSistema: string | null = null) {
  const c = await crear('qr', idSistema);
  const a = datos<Abierta>(await abrir(c.id, m));
  const res = datos<Resultado>(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero));
  return { c, a, res };
}

// ---------- pruebas ----------

describe('dos sockets', () => {
  it('una operacion de la 1a no pasa por el socket de la puerta ni una puerta.* por el del agente', async () => {
    for (const p of [{ op: 'usar', alias: 'panel', uso: 'http', args: [], origen: 'cli' }, { op: 'estado' }, { op: 'desbloquear', frase: FRASE }, { op: 'bloquear' }, { op: 'entregar', alias: 'panel' }, { op: 'pausar', alias: 'panel' }]) {
      expect(await rp(p)).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    }
    for (const p of [{ op: 'puerta.clave', idSistema: 'uno', idPersona: 'AAAAAAAAAAA' }, { op: 'puerta.hola', dominio: DOMINIO }, { op: 'puerta.sistemas' }]) {
      expect(await op(p)).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    }
    // la boveda no se bloqueo por el bloquear mandado a la puerta
    expect((await op({ op: 'estado' }) as Ok<{ desbloqueada: boolean }>).datos.desbloqueada).toBe(true);
  });

  it('el socket de la puerta nace con modo 600 y un campo de mas es «Pedido inválido»', async () => {
    expect(statSync(r.socketPuerta!).mode & 0o777).toBe(0o600);
    expect(motivo(await rp({ op: 'puerta.sistemas', extra: 1 }))).toBe(undefined);
    expect(await rp({ op: 'puerta.hola', dominio: 'Mayusculas.test' })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
  });

  it('puerta.hola da la publica de los vales, distinta de la del relevo, y firma-puerta.json queda en 600', async () => {
    const disp = JSON.parse(readFileSync(r.dispositivo, 'utf8')) as { ed25519Publica: string };
    expect(pkVales.length).toBe(32);
    expect(b64u(pkVales)).not.toBe(disp.ed25519Publica);
    expect(statSync(r.firmaPuerta!).mode & 0o777).toBe(0o600);
    // tras un reinicio es la misma
    await agente!.cerrar();
    await crearAgente();
    const h = datos<{ pkVales: string; abierta: boolean }>(await rp({ op: 'puerta.hola', dominio: DOMINIO }));
    expect(h).toEqual({ pkVales: b64u(pkVales), abierta: false });
  });

  it('puerta.sistemas: los de la boveda, o motivo boveda si esta bloqueada', async () => {
    await persona({ sistemas: ['uno'] });
    expect(datos<{ sistemas: SistemaGuardado[] }>(await rp({ op: 'puerta.sistemas' })).sistemas).toEqual([sistema('uno')]);
    await op({ op: 'bloquear' });
    expect(motivo(await rp({ op: 'puerta.sistemas' }))).toBe('boveda');
  });

  it('ajustarGrupoSocket con santo-puerta: 660 si existe el grupo, 600 si no', () => {
    const sock = r.socketPuerta!;
    const gid = process.getgroups!().find((g) => g !== process.getegid!()) ?? process.getegid!();
    const sin = join(dir, 'group-sin');
    writeFileSync(sin, `root:x:0:\nsanto-uso:x:${gid}:\n`);
    ajustarGrupoSocket(sock, sin, 'santo-puerta');
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    const con = join(dir, 'group-con');
    writeFileSync(con, `root:x:0:\nsanto-puerta:x:${gid}:\n`);
    ajustarGrupoSocket(sock, con, 'santo-puerta');
    expect(statSync(sock).gid).toBe(gid);
    expect(statSync(sock).mode & 0o777).toBe(0o660);
    chmodSync(sock, 0o600);
  });
});

describe('alta de un miembro', () => {
  async function invitar(nombre = 'Ana') {
    const x = await agente!.invitarMiembro(nombre);
    const { enlace } = datos<{ enlace: string; vence: string }>(x);
    return leerEnlaceMiembro(enlace)!;
  }

  type Inv = Awaited<ReturnType<typeof invitar>>;

  /** El alta sellada como la arma el telefono del miembro; `mal` estropea una parte. */
  async function alta(inv: Inv, m: Miembro, mal: { mac?: boolean; pk?: Bytes; dominio?: string; spki?: Bytes } = {}) {
    const spki = mal.spki ?? m.spki;
    const mac = macAlta(mal.mac ? new Uint8Array(32).fill(7) : inv.secreto, inv.idInv, spki, m.credId);
    const s = await sellarAlta(mal.pk ?? inv.pkAgente, { idInv: inv.idInv, spki, credId: m.credId, mac, dominio: mal.dominio ?? inv.dominio });
    return rp({ op: 'puerta.alta', inv: b64u(inv.idInv), enc: b64u(s.enc), ct: b64u(s.ct) });
  }
  const estado = async (inv: Inv) => datos<{ estado: string }>(await rp({ op: 'puerta.alta-estado', inv: b64u(inv.idInv) })).estado;

  it('invitacion → alta sellada → el dueño ve el codigo del miembro → aprobada, lista y la persona existe', async () => {
    const inv = await invitar();
    expect(inv.dominio).toBe(DOMINIO);
    const m = miembroNuevo();
    expect(await estado(inv)).toBe('esperando');
    expect(datos(await alta(inv, m))).toEqual({});
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('persona');
    expect(p.solicitud.quien).toMatch(/^puerta@/);
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ accion: 'confirmar', nombre: 'Ana', codigo: codigoAlta(inv.secreto, inv.idInv, m.spki, m.credId) });
    expect(p.solicitud.detalle).not.toContain(b64u(m.credId));
    expect(await estado(inv)).toBe('esperando');
    expect(await tel.aprobar(p.id)).toBe('ok');
    await hasta(async () => (await estado(inv)) === 'lista');
    const [ana] = await A().personas();
    expect(ana).toMatchObject({ nombre: 'Ana', credId: b64u(m.credId), spki: b64u(m.spki), sistemas: [] });
    // consumida: otra alta igual ya no sirve
    expect(motivo(await alta(inv, m))).toBe('resuelta');
  });

  it('con mac malo, con un sello que no abre, con otro dominio o un spki que no es P-256 no crea nada', async () => {
    const inv = await invitar();
    const m = miembroNuevo();
    const otro = await hpkeNuevo();
    const spkiMalo = m.spki.slice();
    spkiMalo[3] = spkiMalo[3]! ^ 1;
    for (const mal of [{ mac: true }, { pk: otro.publica }, { dominio: 'otra.ejemplo.test' }, { spki: spkiMalo }]) {
      expect(motivo(await alta(inv, m, mal))).toBe('firma');
    }
    // nada quedo fijado: la buena pasa y la primera solicitud que llega es la suya
    expect((await alta(inv, m)).ok).toBe(true);
    const p = await solicitudNueva(tel);
    expect(JSON.parse(p.solicitud.detalle).codigo).toBe(codigoAlta(inv.secreto, inv.idInv, m.spki, m.credId));
  });

  it('una segunda transcripcion distinta se descarta y la primera sigue', async () => {
    const inv = await invitar();
    const m1 = miembroNuevo();
    const m2 = miembroNuevo();
    expect((await alta(inv, m1)).ok).toBe(true);
    const p = await solicitudNueva(tel);
    expect(motivo(await alta(inv, m2))).toBe('firma');
    // la misma transcripcion otra vez no crea otra solicitud
    expect((await alta(inv, m1)).ok).toBe(true);
    expect(await tel.aprobar(p.id)).toBe('ok');
    await hasta(async () => (await estado(inv)) === 'lista');
    expect((await A().personas()).map((x) => x.credId)).toEqual([b64u(m1.credId)]);
  });

  it('un credId que ya es de una persona no crea nada', async () => {
    const { m } = await persona();
    const inv = await invitar('Otra');
    expect(motivo(await alta(inv, m))).toBe('firma');
  });

  it('el dueño rechaza el codigo: la invitacion queda vencida', async () => {
    const inv = await invitar();
    expect((await alta(inv, miembroNuevo())).ok).toBe(true);
    const p = await solicitudNueva(tel);
    expect(await tel.rechazar(p.id)).toBe('ok');
    await hasta(async () => (await estado(inv)) === 'vencida');
    expect(await A().personas()).toEqual([]);
  });

  it('con la boveda bloqueada responde boveda', async () => {
    const inv = await invitar();
    await op({ op: 'bloquear' });
    expect(motivo(await alta(inv, miembroNuevo()))).toBe('boveda');
  });

  it('hasta 8 invitaciones a la vez; a las 72 h + 1 ms la invitacion da vencida', async () => {
    const invs: Inv[] = [];
    for (let i = 0; i < 8; i++) invs.push(await invitar(`P${i}`));
    const novena = await agente!.invitarMiembro('Sobra');
    expect(novena).toMatchObject({ ok: false, mensaje: 'Ya hay 8 invitaciones abiertas; espera a que se usen o venzan.' });
    expect(agente!.estadoPuerta.invitaciones.map((x) => x.nombre)).toEqual(['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']);
    ahora += 72 * HORA;
    expect(await estado(invs[0]!)).toBe('esperando');
    ahora += 1;
    expect(await estado(invs[0]!)).toBe('vencida');
    expect(motivo(await alta(invs[0]!, miembroNuevo()))).toBe('desconocida');
    // vencidas ya no cuentan
    expect((await agente!.invitarMiembro('Nueva')).ok).toBe(true);
  });

  it('sin puerta.escuchar viva: «La puerta no está encendida», aunque haya dicho puerta.hola', async () => {
    await agente!.cerrar();
    await crearAgente();
    expect(await agente!.invitarMiembro('Ana')).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
    datos(await rp({ op: 'puerta.hola', dominio: DOMINIO }));
    expect(await agente!.invitarMiembro('Ana')).toMatchObject({ ok: false, mensaje: 'La puerta no está encendida' });
  });
});

describe('entrada qr', () => {
  it('crear → abrir → aprobar con el numero correcto devuelve sistemas, tope y el vale de la computadora', async () => {
    const { m, id } = await persona({ sistemas: ['uno', 'dos'] });
    const c = await crear('qr', 'uno');
    expect(c.vence).toBe(c.creada + 120_000);
    const a = datos<Abierta>(await abrir(c.id, m));
    expect(a.paraTelefono).toMatchObject({ persona: 'Ana', sistema: 'Sistema uno', idSistema: 'uno', desde: `Chrome en Windows · ${IP_PC}`, creada: c.creada, vence: c.vence });
    const ops = a.paraTelefono.opciones!;
    expect(new Set(ops).size).toBe(3);
    expect(ops.every((n) => Number.isInteger(n) && n >= 10 && n <= 99)).toBe(true);
    expect(ops).toContain(a.numero);
    const res = datos<Resultado>(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero, { host: `p-0123456789.${DOMINIO}` }));
    expect(res).toMatchObject({ idPersona: id, nombre: 'Ana', tope: c.creada + 8 * HORA, sistemas: [{ id: 'uno', nombre: 'Sistema uno' }, { id: 'dos', nombre: 'Sistema dos' }] });
    const v = abrirVale(pkVales, res.vf)!;
    expect(v).toMatchObject({ host: `p-0123456789.${DOMINIO}`, ip: IP_PC, idPersona: id, idSistema: 'uno', tope: res.tope, vence: ahora + 60_000 });
  });

  it('el tope respeta maxMinutos', async () => {
    const { m } = await persona({ maxMinutos: 30 });
    const { c, res } = await entrarQr(m);
    expect(res.tope).toBe(c.creada + 30 * 60_000);
  });

  it('con otro numero responde numero, y un segundo aprobar correcto responde resuelta', async () => {
    const { m } = await persona();
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    const otro = a.paraTelefono.opciones!.find((n) => n !== a.numero)!;
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, otro), otro))).toBe('numero');
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('resuelta');
  });

  it('un segundo abrir, con otro credId o con el mismo, se rechaza', async () => {
    const ana = await persona();
    const eva = await persona({ nombre: 'Eva' });
    const c = await crear('qr');
    expect((await abrir(c.id, ana.m)).ok).toBe(true);
    expect(motivo(await abrir(c.id, eva.m))).toBe('resuelta');
    expect(motivo(await abrir(c.id, ana.m))).toBe('resuelta');
  });

  it('una asercion sobre otro desde, de otro miembro o sin numero responde firma y la entrada sigue abierta', async () => {
    const { m } = await persona();
    const eva = await persona({ nombre: 'Eva' });
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero, { desde: `Chrome en Windows · ${IP_TEL}` }), a.numero))).toBe('firma');
    expect(motivo(await aprobar(c.id, firmarEntrada(eva.m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('firma');
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, null), null))).toBe('firma');
    expect((await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero)).ok).toBe(true);
  });

  it('a los 120 001 ms responde vencida', async () => {
    const { m } = await persona();
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    ahora += 120_001;
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('vencida');
  });

  it('en qr el vale va a la ip de la computadora: otra ip en aprobar es «Pedido inválido» y no gasta el intento', async () => {
    const { m } = await persona();
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    const as = firmarEntrada(m, c.id, a.paraTelefono, a.numero);
    expect(await aprobar(c.id, as, a.numero, { host: DOMINIO, ip: IP_TEL })).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect(await aprobar(c.id, as, a.numero, {})).toMatchObject({ ok: false, mensaje: 'Pedido inválido' });
    expect((await aprobar(c.id, as, a.numero, { host: DOMINIO, ip: IP_PC })).ok).toBe(true);
  });

  it('un contador de firmas que retrocede se rechaza y el que sube se guarda en la persona', async () => {
    const { m, id } = await persona();
    const firmarCon = (cid: string, pt: Abierta['paraTelefono'], n: number | null, contador: number) =>
      asercionTexto(m.afirmar(retoEntrada({ id: deB64u(cid), credId: m.credId, idSistema: '', desde: pt.desde, elegido: n, creada: pt.creada, vence: pt.vence }), { contador }));
    const c1 = await crear('qr');
    const a1 = datos<Abierta>(await abrir(c1.id, m));
    expect((await aprobar(c1.id, firmarCon(c1.id, a1.paraTelefono, a1.numero, 5), a1.numero)).ok).toBe(true);
    expect((await A().personas()).find((p) => p.id === id)!.contador).toBe(5);
    const c2 = await crear('qr');
    const a2 = datos<Abierta>(await abrir(c2.id, m));
    expect(motivo(await aprobar(c2.id, firmarCon(c2.id, a2.paraTelefono, a2.numero, 5), a2.numero))).toBe('firma');
  });

  it('hasta 64 entradas abiertas; mas → «Demasiadas entradas a la vez»', async () => {
    for (let i = 0; i < 64; i++) await crear('qr');
    expect(await rp({ op: 'puerta.entrada.crear', modo: 'qr', idSistema: null, ip: IP_PC, navegador: 'Otro navegador' })).toMatchObject({
      ok: false, mensaje: 'Demasiadas entradas a la vez',
    });
    ahora += 120_001;
    expect((await rp({ op: 'puerta.entrada.crear', modo: 'qr', idSistema: null, ip: IP_PC, navegador: 'Otro navegador' })).ok).toBe(true);
  });
});

describe('entrada telefono', () => {
  it('sin numero: con elegido se rechaza con firma; sin elegido entra con el vale de la ip de aprobar', async () => {
    const { m, id } = await persona({ sistemas: ['uno'] });
    const c = await crear('telefono', null, IP_TEL);
    const a = datos<Abierta>(await abrir(c.id, m));
    expect(a.numero).toBe(null);
    expect(a.paraTelefono.opciones).toBe(null);
    expect(a.paraTelefono.sistema).toBe(null);
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, 42), 42, { host: DOMINIO, ip: IP_TEL }))).toBe('firma');
    // sin ip, en modo telefono, no hay a quien darle el vale
    expect(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, null), null, { host: DOMINIO })).toMatchObject({ mensaje: 'Pedido inválido' });
    const res = datos<Resultado>(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, null), null, { host: DOMINIO, ip: IP_TEL }));
    expect(abrirVale(pkVales, res.vf)).toMatchObject({ host: DOMINIO, ip: IP_TEL, idPersona: id, idSistema: '' });
  });
});

describe('rechazos de la entrada', () => {
  it('persona cortada → cortada (al abrir y al aprobar)', async () => {
    const { m, id } = await persona();
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    await A().cortar(id);
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('cortada');
    expect(motivo(await abrir((await crear('qr')).id, m))).toBe('cortada');
  });

  it('fuera de horario → fuera-de-horario', async () => {
    const otroDia = (new Date(ahora).getDay() + 1) % 7;
    const { m } = await persona({ horario: { dias: [otroDia], desde: '00:00', hasta: '23:59' } });
    expect(motivo(await abrir((await crear('qr')).id, m))).toBe('fuera-de-horario');
  });

  it('un sistema que la persona no tiene → sin-acceso; un credId de nadie → desconocida', async () => {
    const { m } = await persona({ sistemas: ['uno'] });
    await A().aplicar('sistema', { accion: 'guardar', sistema: sistema('dos') });
    expect(motivo(await abrir((await crear('qr', 'dos')).id, m))).toBe('sin-acceso');
    expect(motivo(await abrir((await crear('qr', 'tres')).id, m))).toBe('sin-acceso');
    expect(motivo(await abrir((await crear('qr')).id, miembroNuevo()))).toBe('desconocida');
    expect(motivo(await abrir('A'.repeat(22), m))).toBe('desconocida');
  });

  it('boveda bloqueada → boveda y queda una solicitud desbloquear pendiente', async () => {
    const { m } = await persona();
    const c = await crear('qr');
    const a = datos<Abierta>(await abrir(c.id, m));
    await op({ op: 'bloquear' });
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('boveda');
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(p.solicitud.quien).toMatch(/^puerta@/);
    // la entrada sigue abierta: aprobado el desbloqueo, la misma aprobacion pasa
    expect(await tel.aprobar(p.id)).toBe('ok');
    await hasta(async () => (await op({ op: 'estado' }) as Ok<{ desbloqueada: boolean }>).datos.desbloqueada);
    expect((await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero)).ok).toBe(true);
  });
});

describe('vale', () => {
  it('solo de un sistema de la persona, hasta que la corten, con el host pedido y la ip de la entrada', async () => {
    const { m, id } = await persona({ sistemas: ['uno'] });
    await A().aplicar('sistema', { accion: 'guardar', sistema: sistema('dos') });
    const { c, res } = await entrarQr(m);
    const vale = (idSistema: string | null, ip = IP_PC) => rp({ op: 'puerta.vale', idEntrada: c.id, idSistema, host: `p-aaaaaaaaaa.${DOMINIO}`, ip });
    expect(motivo(await vale('dos'))).toBe('sin-acceso');
    expect(motivo(await vale('uno', IP_TEL))).toBe('sin-acceso');
    const v = abrirVale(pkVales, datos<{ vf: string }>(await vale('uno')).vf)!;
    expect(v).toMatchObject({ host: `p-aaaaaaaaaa.${DOMINIO}`, ip: IP_PC, idPersona: id, idSistema: 'uno', tope: res.tope });
    expect(abrirVale(pkVales, datos<{ vf: string }>(await vale(null)).vf)).toMatchObject({ idSistema: '' });
    await A().cortar(id);
    expect(motivo(await vale('uno'))).toBe('cortada');
    expect(motivo(await rp({ op: 'puerta.vale', idEntrada: 'A'.repeat(22), idSistema: 'uno', host: DOMINIO, ip: IP_PC }))).toBe('desconocida');
  });

  it('pasado el tope → vencida', async () => {
    const { m } = await persona({ sistemas: ['uno'], maxMinutos: 15 });
    const { c } = await entrarQr(m);
    ahora += 15 * 60_000 + 1;
    expect(motivo(await rp({ op: 'puerta.vale', idEntrada: c.id, idSistema: 'uno', host: DOMINIO, ip: IP_PC }))).toBe('vencida');
  });
});

describe('clave', () => {
  async function solicitudesDe(tipo: string): Promise<Array<{ id: string; detalle: string }>> {
    const vistas: Array<{ id: string; detalle: string }> = [];
    for (let vacias = 0; vacias < 2; ) {
      const ev = (await tel.recibir(1)).filter((e) => e.t === 'solicitud');
      if (ev.length === 0) vacias++;
      for (const e of ev) {
        const p = await tel.solicitud((e as { id: string }).id);
        if (p && p.solicitud.tipo === tipo) vistas.push({ id: p.id, detalle: p.solicitud.detalle });
      }
    }
    return vistas;
  }

  it('sin entrada aprobada → sin-acceso; sin jornada → jornada con una sola solicitud; con jornada da usuario, clave y totp', async () => {
    const { m, id } = await persona({ sistemas: ['uno'] });
    await A().aplicar('sistema', { accion: 'guardar', sistema: sistema('dos') });
    const clave = (idSistema = 'uno', idPersona = id) => rp({ op: 'puerta.clave', idSistema, idPersona });
    expect(motivo(await clave())).toBe('sin-acceso');
    await entrarQr(m);
    expect(motivo(await clave('dos'))).toBe('sin-acceso');
    for (let i = 0; i < 3; i++) expect(motivo(await clave())).toBe('jornada');
    const js = await solicitudesDe('jornada');
    expect(js.length).toBe(1);
    // todos los sistemas que tienen alguna persona
    expect(JSON.parse(js[0]!.detalle)).toEqual({ sistemas: ['uno'] });
    expect(await tel.aprobar(js[0]!.id)).toBe('ok');
    await hasta(() => A().jornada().includes('uno'));
    expect(datos(await clave())).toEqual({ usuario: 'ana', clave: CLAVE_WEB, totp: TOTP });
    const filas = leerRegistro(r.registro, 1000);
    expect(filas.filter((f) => f.uso === 'web')).toEqual([expect.objectContaining({ alias: 'panel', uso: 'web', origen: 'puerta', resultado: 'ok' })]);
    expect(readFileSync(r.registro, 'utf8')).not.toContain(CLAVE_WEB);
    expect(readFileSync(r.registro, 'utf8')).not.toContain(TOTP);
    await op({ op: 'bloquear' });
    expect(motivo(await clave())).toBe('boveda');
  });

  it('una persona cortada no recibe la clave aunque haya jornada', async () => {
    const { m, id } = await persona({ sistemas: ['uno'] });
    await entrarQr(m);
    expect(await A().aplicar('jornada', { sistemas: ['uno'] })).toBe(true);
    expect((await rp({ op: 'puerta.clave', idSistema: 'uno', idPersona: id })).ok).toBe(true);
    await A().cortar(id);
    expect(motivo(await rp({ op: 'puerta.clave', idSistema: 'uno', idPersona: id }))).toBe('sin-acceso');
  });
});

describe('vigentes', () => {
  type Vigentes = { personas: Array<{ id: string; sistemas: string[]; cortada: boolean }> | null; cortadas: string[]; todas: boolean };
  it('solo ids: personas con sus sistemas y si estan cortadas; con la boveda bloqueada, solo las cortadas', async () => {
    const ana = await persona({ sistemas: ['uno'] });
    const beto = await persona({ nombre: 'Beto', sistemas: [] });
    await A().cortar(beto.id);
    const v = datos<Vigentes>(await rp({ op: 'puerta.vigentes' }));
    expect(v.todas).toBe(false);
    expect(v.cortadas).toEqual([beto.id]);
    expect(v.personas).toEqual(expect.arrayContaining([
      { id: ana.id, sistemas: ['uno'], cortada: false },
      { id: beto.id, sistemas: [], cortada: true },
    ]));
    expect(v.personas!.length).toBe(2);
    // ni nombres, ni credId, ni spki
    const texto = JSON.stringify(v);
    expect(texto).not.toContain('Ana');
    expect(texto).not.toContain(b64u(ana.m.credId));
    await op({ op: 'bloquear' });
    // cortar no necesita la boveda (13.3) y la puerta tiene que poder enterarse aun bloqueada
    const ana2 = ana.id;
    await A().cortar(ana2);
    const b = datos<Vigentes>(await rp({ op: 'puerta.vigentes' }));
    expect(b.personas).toBeNull();
    expect(new Set(b.cortadas)).toEqual(new Set([beto.id, ana2]));
    // un campo de mas es «Pedido inválido»
    expect(motivo(await rp({ op: 'puerta.vigentes', x: 1 }))).toBe(undefined);
  });

  it('con la boveda abierta y las personas ilegibles: rechazo boveda (no personas: null)', async () => {
    await persona({ sistemas: ['uno'] });
    const espia = vi.spyOn(A(), 'registros').mockRejectedValueOnce(new Error('ilegible'));
    try {
      expect(motivo(await rp({ op: 'puerta.vigentes' }))).toBe('boveda');
    } finally {
      espia.mockRestore();
    }
    expect(datos<Vigentes>(await rp({ op: 'puerta.vigentes' })).personas).not.toBeNull();
  });

  it('con cortadas.json ilegible: todas cortadas', async () => {
    writeFileSync(r.cortadas!, '{roto', { mode: 0o600 });
    await agente!.cerrar();
    await crearAgente();
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect(datos<Vigentes>(await rp({ op: 'puerta.vigentes' })).todas).toBe(true);
  });
});

describe('ruta', () => {
  it('una ruta sensible la aprueba el dueño y despues pasa sin preguntar', async () => {
    const { id } = await persona({ sistemas: ['uno'] });
    const q = { op: 'puerta.ruta', idPersona: id, idSistema: 'uno', metodo: 'POST', ruta: '/borrar', clase: 'sensible' };
    const pedida = rp(q);
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('ruta-web');
    expect(JSON.parse(p.solicitud.detalle)).toEqual({ persona: 'Ana', idPersona: id, sistema: 'Sistema uno', idSistema: 'uno', metodo: 'POST', ruta: '/borrar', clase: 'sensible' });
    expect(await tel.aprobar(p.id)).toBe('ok');
    expect(datos(await pedida)).toEqual({});
    expect(datos(await rp(q))).toEqual({});
    expect(motivo(await rp({ ...q, idSistema: 'dos' }))).toBe('rechazada');
    ahora += ENTRE_ALIAS_MS + 1;
  });
});

describe('deudas de la revision de la Task 5', () => {
  it('un vale no se firma si la boveda se bloqueo mientras se leia: boveda', async () => {
    const { m } = await persona({ sistemas: ['uno'] });
    const { c } = await entrarQr(m);
    const leer = A().registros.bind(A());
    vi.spyOn(A(), 'registros').mockImplementationOnce(async () => {
      const x = await leer();
      await op({ op: 'bloquear' });
      return x;
    });
    expect(motivo(await rp({ op: 'puerta.vale', idEntrada: c.id, idSistema: 'uno', host: DOMINIO, ip: IP_PC }))).toBe('boveda');
  });

  it('una aprobacion no firma el vale si la boveda se bloqueo mientras se leia: boveda', async () => {
    const { m } = await persona({ sistemas: ['uno'] });
    const c = await crear('qr', 'uno');
    const a = datos<Abierta>(await abrir(c.id, m));
    const leer = A().registros.bind(A());
    vi.spyOn(A(), 'registros').mockImplementationOnce(async () => {
      const x = await leer();
      await op({ op: 'bloquear' });
      return x;
    });
    const res = await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero);
    expect(motivo(res)).toBe('boveda');
    expect(JSON.stringify(res)).not.toContain('vf');
    // un solo intento (13.5): la asercion era valida, asi que la entrada quedo resuelta aunque el vale no salio
    expect(motivo(await aprobar(c.id, firmarEntrada(m, c.id, a.paraTelefono, a.numero), a.numero))).toBe('resuelta');
  });

  it('si no se puede levantar la solicitud al dueño (sin telefono) la invitacion dice vencida, y sigue sirviendo si vuelve a mandarse', async () => {
    const inv = (await agente!.invitarMiembro('Ana')) as Ok<{ enlace: string }>;
    const e = leerEnlaceMiembro(inv.datos.enlace)!;
    const m = miembroNuevo();
    const mandar = async () => {
      const mac = macAlta(e.secreto, e.idInv, m.spki, m.credId);
      const s = await sellarAlta(e.pkAgente, { idInv: e.idInv, spki: m.spki, credId: m.credId, mac, dominio: e.dominio });
      return rp({ op: 'puerta.alta', inv: b64u(e.idInv), enc: b64u(s.enc), ct: b64u(s.ct) });
    };
    const estado = async () => datos<{ estado: string }>(await rp({ op: 'puerta.alta-estado', inv: b64u(e.idInv) })).estado;
    const guardado = readFileSync(r.telefonos);
    rmSync(r.telefonos);
    expect((await mandar()).ok).toBe(true);
    await hasta(async () => (await estado()) === 'vencida');
    // el telefono vuelve: la misma alta se acepta otra vez y el dueño ve su codigo
    writeFileSync(r.telefonos, guardado, { mode: 0o600 });
    expect((await mandar()).ok).toBe(true);
    expect(await estado()).toBe('esperando');
    const p = await solicitudNueva(tel);
    expect(JSON.parse(p.solicitud.detalle).codigo).toBe(codigoAlta(e.secreto, e.idInv, m.spki, m.credId));
    expect(await tel.aprobar(p.id)).toBe('ok');
    await hasta(async () => (await estado()) === 'lista');
  });

  it('puerta.vale con la boveda bloqueada: boveda y un desbloquear de la puerta; el segundo cae en la antifatiga de 20 s', async () => {
    const { m } = await persona({ sistemas: ['uno'] });
    const { c } = await entrarQr(m);
    await op({ op: 'bloquear' });
    const vale = () => rp({ op: 'puerta.vale', idEntrada: c.id, idSistema: 'uno', host: DOMINIO, ip: IP_PC });
    expect(motivo(await vale())).toBe('boveda');
    const p = await solicitudNueva(tel);
    expect(p.solicitud.tipo).toBe('desbloquear');
    expect(p.solicitud.quien).toMatch(/^puerta@/);
    expect(await tel.rechazar(p.id)).toBe('ok');
    await hasta(async () => (await tel.solicitudes()).length === 0);
    // dentro de los 20 s no nace otra
    expect(motivo(await vale())).toBe('boveda');
    for (let i = 0; i < 2; i++) expect((await tel.recibir(1)).filter((x) => x.t === 'solicitud')).toEqual([]);
    ahora += ENTRE_ALIAS_MS + 1;
    expect(motivo(await vale())).toBe('boveda');
    expect((await solicitudNueva(tel)).solicitud.tipo).toBe('desbloquear');
  });

  it('puerta.vale de una persona que ya se quito: desconocida', async () => {
    const { m, id } = await persona({ sistemas: ['uno'] });
    const { c } = await entrarQr(m);
    expect(await A().aplicar('persona', { accion: 'quitar', id, nombre: 'Ana' })).toBe(true);
    expect(motivo(await rp({ op: 'puerta.vale', idEntrada: c.id, idSistema: 'uno', host: DOMINIO, ip: IP_PC }))).toBe('desconocida');
  });

  it('NDJSON malformado o una linea demasiado larga cierran la conexion sin tumbar al agente', async () => {
    const conectar = async () => {
      const s = await new Promise<Socket>((res, rej) => {
        const c = connect(r.socketPuerta!);
        c.once('connect', () => res(c));
        c.once('error', rej);
      });
      abiertas.push(s);
      s.on('error', () => {});
      return s;
    };
    const cierre = (s: Socket) => new Promise<void>((res) => s.once('close', () => res()));
    const mala = await conectar();
    const cerrada1 = cierre(mala);
    const recibido: string[] = [];
    mala.on('data', (d) => recibido.push(d.toString()));
    mala.write('esto no es json\n');
    await cerrada1;
    expect(recibido.join('')).toContain('Pedido inválido');
    const larga = await conectar();
    const cerrada2 = cierre(larga);
    larga.write(Buffer.alloc(1_200_000, 0x61));
    await cerrada2;
    // el agente sigue en pie
    expect(datos(await rp({ op: 'puerta.hola', dominio: DOMINIO }))).toMatchObject({ abierta: true });
    expect((await op({ op: 'estado' })).ok).toBe(true);
  });

  it('una solicitud al dueño que vence sin respuesta, o que se cancela, deja el alta en vencida y reenviable (la invitacion sigue viva)', async () => {
    await persona({ sistemas: ['uno'] });
    const e = leerEnlaceMiembro(((await agente!.invitarMiembro('Ana')) as Ok<{ enlace: string }>).datos.enlace)!;
    const m = miembroNuevo();
    const mandar = async () => {
      const mac = macAlta(e.secreto, e.idInv, m.spki, m.credId);
      const s = await sellarAlta(e.pkAgente, { idInv: e.idInv, spki: m.spki, credId: m.credId, mac, dominio: e.dominio });
      return rp({ op: 'puerta.alta', inv: b64u(e.idInv), enc: b64u(s.enc), ct: b64u(s.ct) });
    };
    const estado = async () => datos<{ estado: string }>(await rp({ op: 'puerta.alta-estado', inv: b64u(e.idInv) })).estado;
    // 1. se cancela: la boveda se bloquea con la solicitud viva
    expect((await mandar()).ok).toBe(true);
    await solicitudNueva(tel);
    expect(await estado()).toBe('esperando');
    await op({ op: 'bloquear' });
    await hasta(async () => (await estado()) === 'vencida');
    // 2. la misma alta vuelve a pasar con la boveda abierta; esta vez el dueño no responde y la solicitud vence
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    ahora += 21_000;
    expect((await mandar()).ok).toBe(true);
    expect(await estado()).toBe('esperando');
    await solicitudNueva(tel);
    ahora += 5 * 60_000 + 1;
    // otra solicitud cualquiera hace que el agente repase las vencidas
    await agente!.solicitarPuerta({ tipo: 'jornada', detalle: { sistemas: ['uno'] }, quien: 'puerta@prueba' });
    await hasta(async () => (await estado()) === 'vencida');
    // 3. y la invitacion sigue viva: la misma alta se acepta otra vez
    expect((await mandar()).ok).toBe(true);
    expect(await estado()).toBe('esperando');
  });
});
