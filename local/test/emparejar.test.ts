// Emparejar, dispositivos y olvidar: agente real, relevo real de la Task 5 en un puerto al azar y el
// telefono de la PWA (pwa/src/telefono.ts) en Node con el autenticador de software de nucleo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import {
  azar, b64u, concatenar, deB64u, hmacSha256, hpkeAbrir, hpkeNuevo, hpkeNuevoDesde, hpkeSellar, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { codificarSolicitud, macEmparejar, transcripcionEmparejar, type Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { autenticadorNuevo } from '../../nucleo/test/fijos/autenticador.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { CABECERA_DE } from '../../relevo/src/autorizar.js';
import { duenoP256, horaQueCrece, pedirFirmado } from '../../relevo/test/ayuda.js';
import { darDeAlta, TOPES_PRUEBA } from './fijos/telefono.js';
import { AlmacenMemoria } from '../../pwa/src/almacen.js';
import { buzonDelAgente, infoRelevo, leerEnlace, type Enlace } from '../../pwa/src/logica.js';
import type { Credenciales } from '../../pwa/src/passkey.js';
import { Telefono } from '../../pwa/src/telefono.js';
import { Agente, VIDA_EMPAREJAR_MS, type Ejecutores } from '../src/agente.js';
import { abrirConTelefono, opcionesArgon, ranuras } from '../src/boveda.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerMensajeEmparejar } from '../src/emparejamiento.js';
import { leerRegistro } from '../src/registro.js';
import { cargarDispositivo, ClienteRelevo } from '../src/relevo-cliente.js';
import { principal, type Io } from '../src/cli.js';

// cada emparejamiento son varias escrituras con fsync: con el servidor cargado, dos pasan de los 5 s de siempre
vi.setConfig({ testTimeout: 15_000 });

const FRASE = 'frase de prueba larga';
const vacio = new Uint8Array(0);
const utf8 = (s: string) => new TextEncoder().encode(s);
const ab = (b: Bytes) => b.slice().buffer as ArrayBuffer;
const bytes = (x: BufferSource): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice();

// ---------- passkey de software con PRF (como en pwa/test/telefono.test.ts) ----------

function credencialesFalsas() {
  const aut = autenticadorNuevo();
  const secretoPrf = azar(32);
  const prf = (e: BufferSource | undefined) => (e ? hmacSha256(secretoPrf, bytes(e)) : null);
  const c: Credenciales = {
    async create(op) {
      const ext = (op.publicKey!.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      return {
        rawId: ab(aut.credId),
        response: { getPublicKey: () => ab(aut.spki), getPublicKeyAlgorithm: () => -7 },
        getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: ab(prf(ext?.eval?.first)!) } } }),
      } as unknown as Credential;
    },
    async get(op) {
      const pk = op.publicKey!;
      const a = aut.firmar({ reto: bytes(pk.challenge) });
      const ext = (pk.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      const first = prf(ext?.eval?.first);
      return {
        rawId: ab(a.credId),
        response: { authenticatorData: ab(a.authenticatorData), clientDataJSON: ab(a.clientDataJSON), signature: ab(a.firma) },
        getClientExtensionResults: () => (first ? { prf: { results: { first: ab(first) } } } : {}),
      } as unknown as Credential;
    },
  };
  return { c, aut };
}

// ---------- relevo real ----------

let base = '';
let puertoRelevo = 0;
let cerrarRelevo: () => Promise<void>;
let dirRelevo = '';

const relevoEn = (puerto: number) => crearRelevo({ datos: join(dirRelevo, 'buzones.json'), puerto, dirPwa: dirRelevo, topes: TOPES_PRUEBA });

/** Lo apaga y levanta otro en el mismo puerto, con los mismos archivos. */
async function reiniciarRelevo(): Promise<void> {
  await cerrarRelevo();
  const r = relevoEn(puertoRelevo);
  await r.escuchar();
  cerrarRelevo = r.cerrar;
}

beforeAll(async () => {
  dirRelevo = mkdtempSync(join(tmpdir(), 'santo-relevo-'));
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = relevoEn(puerto);
    try {
      await r.escuchar();
      base = `http://127.0.0.1:${puerto}`;
      puertoRelevo = puerto;
      cerrarRelevo = r.cerrar;
      break;
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
});

afterAll(async () => {
  await cerrarRelevo();
  rmSync(dirRelevo, { recursive: true, force: true });
});

// ---------- agente ----------

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
let dir: string;
let r: Rutas;
let ahora: number;
let agente: Agente | undefined;
const abiertas: Socket[] = [];

// Lo que el agente y los telefonos le piden al relevo, en orden; `desvio` puede retenerlo o contestar en su lugar
type Pedida = { metodo: string; ruta: string; cuerpo: string; estado: number };
let pedidas: Pedida[] = [];
let desvio: ((p: Pedida) => Response | undefined | Promise<Response | undefined>) | undefined;
/** corre con la respuesta ya dada por el relevo: si lanza, se perdio por el camino */
let alVolver: ((p: Pedida) => void) | undefined;

const error = (estado: number, codigo?: string) => new Response(JSON.stringify({ error: 'x', ...(codigo ? { codigo } : {}) }), { status: estado });
const esLista = (p: Pedida) => p.metodo === 'PUT' && p.ruta.endsWith('/telefonos');
const listas = () => pedidas.filter(esLista);
const leerLista = (p: Pedida) => JSON.parse(p.cuerpo) as { telefonos: string[]; sesiones: Array<{ id: string; dura: number }> };

async function hasta(f: () => boolean, ms = 4000): Promise<void> {
  for (const fin = Date.now() + ms; !f(); ) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await new Promise((res) => setTimeout(res, 20));
  }
}

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

beforeEach(async () => {
  opcionesArgon.m = 1024;
  pedidas = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) => {
    const cuerpo = init?.body;
    const p: Pedida = {
      metodo: init?.method ?? 'GET',
      ruta: new URL(String(u)).pathname,
      cuerpo: typeof cuerpo === 'string' ? cuerpo : cuerpo ? Buffer.from(cuerpo as Uint8Array).toString('utf8') : '',
      estado: 0,
    };
    pedidas.push(p);
    const res = (await desvio?.(p)) ?? (await real(u, init));
    p.estado = res.status;
    alVolver?.(p);
    return res;
  });
  dir = mkdtempSync(join(tmpdir(), 'santo-emparejar-'));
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
  agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores });
  await agente.escuchar();
  // despues de arrancar: con el codigo ya puesto se registraria solo, y aqui se mira que pide cada emparejamiento
  darDeAlta(dir, dirRelevo);
  expect((await pedir(r.socket, { op: 'iniciar', frase: FRASE })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  desvio = undefined;
  alVolver = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);

/** Lo que el relevo tiene anotado de este agente: las llaves de sus telefonos y sus sesiones de emparejar. */
const anotado = (): { telefonos: string[]; sesiones: Array<{ id: string }> } => {
  const j = leerJson(join(dirRelevo, 'agentes.json')) as { agentes: Record<string, ReturnType<typeof anotado>> };
  return j.agentes[(leerJson(r.dispositivo) as { buzon: string }).buzon]!;
};
const respaldados = (): string[] => anotado().telefonos;
const sinSesiones = () => hasta(() => anotado().sesiones.length === 0);

// Dialogo de emparejar por una conexion al socket.
type MsgAgente = { t: string; [k: string]: unknown };

async function dialogo(p: Record<string, unknown>) {
  const s = await new Promise<Socket>((res, rej) => {
    const c = connect(r.socket);
    c.once('connect', () => res(c));
    c.once('error', rej);
  });
  abiertas.push(s);
  enviar(s, p);
  const it = lineas(s)[Symbol.asyncIterator]();
  const cerrado = new Promise<void>((res) => s.once('close', () => res()));
  return {
    s,
    cerrado,
    async siguiente(): Promise<MsgAgente> {
      const n = await it.next();
      if (n.done) throw new Error('el agente cerro la conexion');
      return n.value as MsgAgente;
    },
    codigo(c: string) {
      enviar(s, { t: 'codigo', codigo: c });
    },
  };
}

function telefonoNuevo() {
  const cred = credencialesFalsas();
  // se anota lo que el telefono deja en el buzon del agente (el agente de la Task 7 no lo consume)
  const alAgente: Array<{ ruta: string; cuerpo: { t: string; enc: string; ct: string } }> = [];
  const f: typeof fetch = async (u, init) => {
    if (init?.method === 'POST' && typeof init.body === 'string' && /\/mensajes$/.test(String(u))) {
      alAgente.push({ ruta: new URL(String(u)).pathname, cuerpo: JSON.parse(init.body).cuerpo });
    }
    return fetch(u, init);
  };
  const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: cred.c, base, fetch: f });
  return { tel, cred, alAgente };
}

const leerJson = (ruta: string) => JSON.parse(readFileSync(ruta, 'utf8')) as unknown;
const modo = (ruta: string) => statSync(ruta).mode & 0o777;

/** Empareja un telefono de punta a punta y devuelve el id. */
async function emparejarUno(nombre = 'Teléfono de prueba') {
  const t = telefonoNuevo();
  const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre });
  const m1 = await d.siguiente();
  expect(m1.t).toBe('enlace');
  const { codigo } = await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
  expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
  d.codigo(codigo);
  const fin = (await d.siguiente()) as unknown as Respuesta;
  expect(fin.ok).toBe(true);
  const id = (fin as { datos: { id: string } }).datos.id;
  return { ...t, id, enlace: m1.enlace as string, codigo };
}

/** Otro telefono que vio el enlace: entra como provisional de esa sesion y le deja al agente un `emparejar` armado a mano. */
async function dejarEmparejar(e: Enlace, json: string): Promise<void> {
  const c = await hpkeSellar(e.pkAgente, infoRelevo('emparejar'), vacio, utf8(json));
  const s = { base, ts: horaQueCrece() };
  const d = await duenoP256();
  const id = idBuzonTelefono(deB64u(d.publica));
  const agente = buzonDelAgente(e.pkAgente);
  expect((await pedirFirmado(s, d, 'POST', '/api/buzon', { id, tipo: 'p256', publica: d.publica, agente, sesion: b64u(e.idSesion) })).status).toBe(201);
  const cuerpo = { t: 'emparejar', enc: b64u(c.enc), ct: b64u(c.ct) };
  expect((await pedirFirmado(s, d, 'POST', `/api/buzon/${agente}/mensajes`, { cuerpo }, { cabeceras: { [CABECERA_DE]: id } })).status).toBe(202);
}

describe('emparejar', () => {
  it('con la frase y el codigo correctos: ranura tel:<id>, telefonos.json y K_tel entregada', async () => {
    const t = telefonoNuevo();
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de Neri' });
    const m1 = await d.siguiente();
    expect(m1.t).toBe('enlace');
    const enlace = m1.enlace as string;
    expect(enlace).toMatch(/^https:\/\/app\.santoysena\.app\/app\/#p=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(m1.vence as string) - ahora).toBe(VIDA_EMPAREJAR_MS);
    expect(VIDA_EMPAREJAR_MS).toBe(600_000);

    // el agente creo su identidad (600) y su buzon con id = b64u(pkAgente)
    const e = leerEnlace(enlace);
    expect(modo(r.dispositivo)).toBe(0o600);
    const disp = leerJson(r.dispositivo) as Record<string, string>;
    expect(disp.buzon).toBe(buzonDelAgente(e.pkAgente));
    expect((await hpkeNuevoDesde(deB64u(disp.x25519!))).publica).toEqual(e.pkAgente);

    const { codigo } = await t.tel.emparejar(e, 'Santo y Seña');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    // espacios y guiones se quitan
    d.codigo(`${codigo.slice(0, 3)} -${codigo.slice(3)}`);
    const fin = (await d.siguiente()) as unknown as Respuesta;
    expect(fin).toMatchObject({ t: 'respuesta', ok: true });
    const id = (fin as { datos: { id: string; nombre: string } }).datos.id;
    expect(id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    await d.cerrado;

    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id }]);
    expect(modo(r.telefonos)).toBe(0o600);
    const tels = leerJson(r.telefonos) as Array<Record<string, unknown>>;
    expect(tels).toHaveLength(1);
    expect(Object.keys(tels[0]!).sort()).toEqual(
      ['id', 'nombre', 'credId', 'spki', 'contador', 'pkLecturaX25519', 'pkLecturaP256', 'pkEntregaX25519', 'buzonTel', 'creado'].sort(),
    );
    expect(tels[0]).toMatchObject({ id, nombre: 'Teléfono de Neri', credId: b64u(t.cred.aut.credId), spki: b64u(t.cred.aut.spki), contador: 0 });
    expect((await t.tel.datosPublicos())?.buzonTel).toBe(tels[0]!.buzonTel);
    expect(respaldados()).toEqual([tels[0]!.pkLecturaP256]);

    // el telefono recibe K_tel y queda listo con ese idTel
    // (tras emparejar, el agente tambien le manda su estado: Task 8)
    expect((await t.tel.recibir(0)).filter((e) => e.t !== 'estado')).toEqual([{ t: 'emparejado' }]);
    expect(await t.tel.fase()).toBe('listo');
    expect((await t.tel.datosPublicos())?.idTel).toBe(id);

    // la K_tel del telefono abre la ranura: un desbloquear aprobado la devuelve sellada para pk_efimera
    const parAgente = (await hpkeNuevoDesde(deB64u(disp.x25519!))).par;
    const efimera = await hpkeNuevo();
    const creada = Date.now();
    const s: Solicitud = {
      id: azar(16), tipo: 'desbloquear', detalle: '{}', quien: 'cli@prueba', pkEfimera: efimera.publica, creada, vence: creada + 300_000,
    };
    const c = await hpkeSellarAuth(deB64u(tels[0]!.pkLecturaX25519 as string), parAgente, infoRelevo('solicitud'), vacio, codificarSolicitud(s));
    await new ClienteRelevo(base, await cargarDispositivo(r.dispositivo)).mandar(tels[0]!.buzonTel as string, { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) });
    await t.tel.recibir(0);
    expect(await t.tel.aprobar(b64u(s.id))).toBe('ok');
    const resp = t.alAgente.find((m) => m.cuerpo.t === 'respuesta')!;
    expect(resp.ruta).toBe(`/api/buzon/${disp.buzon}/mensajes`);
    const j = JSON.parse(
      new TextDecoder().decode(await hpkeAbrir(parAgente, deB64u(resp.cuerpo.enc), infoRelevo('respuesta'), vacio, deB64u(resp.cuerpo.ct))),
    ) as { ktel: { enc: string; ct: string } };
    const ktel = await hpkeAbrir(efimera.par, deB64u(j.ktel.enc), concatenar(utf8('SyS v1 desbloqueo'), s.id), vacio, deB64u(j.ktel.ct));
    const abierta = await abrirConTelefono(r.boveda, id, ktel);
    expect(abierta.contenido.entradas).toEqual([]);

    // ni la K_tel ni la frase quedan en el registro ni en telefonos.json
    const textos = readFileSync(r.telefonos, 'utf8') + (existsSync(r.registro) ? readFileSync(r.registro, 'utf8') : '');
    expect(textos).not.toContain(b64u(ktel));
    expect(textos).not.toContain(FRASE);
    expect(leerRegistro(r.registro, 10).some((f) => f.uso === 'emparejar' && f.resultado === 'ok')).toBe(true);
  });

  it('codigo equivocado: no se crea nada y la sesion se cierra', async () => {
    const t = telefonoNuevo();
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    const { codigo } = await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    // algo que no son 6 digitos se vuelve a pedir sin gastar el intento
    d.codigo('12345');
    expect((await d.siguiente()).t).toBe('codigo-pedido');
    d.codigo(codigo === '000000' ? '000001' : '000000');
    expect(await d.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje: 'El código no coincide; no se emparejó nada.' });
    await d.cerrado;
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
    expect(existsSync(r.telefonos) ? leerJson(r.telefonos) : []).toEqual([]);
    expect(await t.tel.recibir(0)).toEqual([]);
    expect(await t.tel.fase()).toBe('esperando-ktel');
  });

  it('sin frase o con frase mala: rechazo, sin enlace', async () => {
    expect(await op({ op: 'emparejar', nombre: 'x' })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    // nombres con caracteres enganosos (los mismos que neutraliza la PWA)
    for (const c of ['\u061C', '\u200B', '\u200C', '\u200D', '\uFEFF', '\u202E', '\u2066', '\u0007']) {
      expect(await op({ op: 'emparejar', frase: FRASE, nombre: `Tel${c}efono` })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    }
    const d = await dialogo({ op: 'emparejar', frase: 'otra frase cualquiera', nombre: 'x' });
    expect(await d.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje: 'La frase no abre la bóveda.' });
    expect(existsSync(r.dispositivo)).toBe(false);
  });

  it('mac mala (un relevo en el medio cambia spki): aviso sin codigo; la sesion sigue y el telefono bueno empareja', async () => {
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    const e = leerEnlace(m1.enlace as string);
    // un telefono arma su mensaje con el secreto del enlace, y el relevo le cambia spki por otra passkey
    const bueno = autenticadorNuevo();
    const otro = autenticadorNuevo();
    const partes = {
      idSesion: e.idSesion, pkAgente: e.pkAgente, spki: bueno.spki, credId: bueno.credId,
      pkLecturaX25519: (await hpkeNuevo()).publica, pkLecturaP256: otro.spki.slice(26), pkEntregaX25519: (await hpkeNuevo()).publica,
    };
    const mac = macEmparejar(e.secreto, transcripcionEmparejar(partes));
    const json = JSON.stringify({
      t: 'emparejar', sesion: b64u(e.idSesion), spki: b64u(otro.spki), credId: b64u(partes.credId),
      pkLecturaX25519: b64u(partes.pkLecturaX25519), pkLecturaP256: b64u(partes.pkLecturaP256),
      pkEntregaX25519: b64u(partes.pkEntregaX25519), buzonTel: idBuzonTelefono(partes.pkLecturaP256), mac: b64u(mac),
    });
    await dejarEmparejar(e, json);
    const aviso = await d.siguiente();
    expect(aviso.t).toBe('aviso');
    expect(aviso.d).toMatch(/descart/);

    // el mismo enlace con el telefono de verdad sigue sirviendo
    const t = telefonoNuevo();
    const { codigo } = await t.tel.emparejar(e, 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    d.codigo(codigo);
    expect(((await d.siguiente()) as unknown as Respuesta).ok).toBe(true);
    const tels = leerJson(r.telefonos) as Array<{ spki: string }>;
    expect(tels.map((x) => x.spki)).toEqual([b64u(t.cred.aut.spki)]);
  });

  it('un codigo por otra conexion se ignora y se registra; el de la conexion de la frase vale', async () => {
    const t = telefonoNuevo();
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    const { codigo } = await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    // la IA abre su propia conexion y manda el codigo
    const ia = await dialogo({ t: 'codigo', codigo });
    expect(await ia.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    expect(leerRegistro(r.registro, 10).some((f) => f.uso === 'codigo-ajeno' && f.resultado === 'rechazado')).toBe(true);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
    d.codigo(codigo);
    expect(((await d.siguiente()) as unknown as Respuesta).ok).toBe(true);
  });

  /** Retirada la sesion, un telefono con ese enlace recibe 403: ni buzon, ni codigo para mostrar, ni nada que le llegue al agente. */
  async function llegaTarde(enlace: string): Promise<void> {
    await sinSesiones();
    const t = telefonoNuevo();
    await expect(t.tel.emparejar(leerEnlace(enlace), 'x')).rejects.toMatchObject({ estado: 403, codigo: 'sin-respaldo' });
    expect(t.alAgente).toEqual([]);
  }

  it('la sesion vence a los 10 minutos', async () => {
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    ahora += VIDA_EMPAREJAR_MS + 1;
    // cualquier pedido revisa los vencimientos
    await op({ op: 'estado' });
    expect(await d.siguiente()).toEqual({
      t: 'respuesta', ok: false, mensaje: 'La sesión de emparejar venció; no se emparejó nada. Vuelve a correr: santo emparejar',
    });
    await d.cerrado;
    // un telefono que llega tarde no empareja nada: la sesion ya se retiro del relevo, que no le da buzon
    await llegaTarde(m1.enlace as string);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
  });

  it('vencida justo antes del codigo: no se acepta', async () => {
    const t = telefonoNuevo();
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    const { codigo } = await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    ahora += VIDA_EMPAREJAR_MS + 1;
    d.codigo(codigo);
    expect(((await d.siguiente()) as unknown as { mensaje: string }).mensaje).toMatch(/venció/);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
  });

  it('si la persona cierra la conexion, la sesion se cancela', async () => {
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    d.s.destroy();
    await llegaTarde(m1.enlace as string);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
  });
});

describe('la sesion de emparejar ante el relevo', () => {
  const ERROR_DEL_RELEVO =
    'El relevo tuvo un error; no se emparejó nada. Espera unos minutos y vuelve a intentar. Si sigue igual, avísale a quien administra el relevo.';
  const abrir = () => dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
  const nadaEmparejado = async () => {
    expect(existsSync(r.telefonos) ? leerJson(r.telefonos) : []).toEqual([]);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
  };

  /** Abre una sesion y deja al telefono esperando: falta escribir el codigo. */
  async function conCodigoPedido() {
    const t = telefonoNuevo();
    const d = await abrir();
    const { codigo } = await t.tel.emparejar(leerEnlace((await d.siguiente()).enlace as string), 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    const buzon = (await t.tel.datosPublicos())!.buzonTel;
    return { ...t, d, codigo, buzon };
  }

  it('el QR sale solo despues de respaldar la sesion', async () => {
    let soltar!: () => void;
    const retenida = new Promise<void>((res) => (soltar = res));
    desvio = async (p) => (esLista(p) ? (await retenida, undefined) : undefined);
    const d = await abrir();
    const primero = d.siguiente();
    await hasta(() => listas().length === 1);
    const [sesion] = leerLista(listas()[0]!).sesiones;
    expect(sesion!.dura).toBe(600);
    expect(await Promise.race([primero, new Promise((res) => setTimeout(() => res('nada'), 300))])).toBe('nada');
    soltar();
    const m = await primero;
    expect(m.t).toBe('enlace');
    expect(b64u(leerEnlace(m.enlace as string).idSesion)).toBe(sesion!.id);
    expect(anotado().sesiones.map((s) => s.id)).toEqual([sesion!.id]);
  });

  it('si el respaldo falla: un mensaje, sin enlace y sin sesion abierta', async () => {
    desvio = (p) => (esLista(p) ? error(503) : undefined);
    for (let i = 0; i < 4; i++) {
      const d = await abrir();
      expect(await d.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje: ERROR_DEL_RELEVO });
      await d.cerrado;
    }
    desvio = undefined;
    // caben las tres de siempre: ninguna de las fallidas quedo abierta, y el relevo solo conoce estas
    for (let i = 0; i < 3; i++) expect((await (await abrir()).siguiente()).t).toBe('enlace');
    expect(anotado().sesiones).toHaveLength(3);
  });

  it('cuatro a la vez: el relevo nunca recibe mas de tres sesiones, y la cuarta se rechaza', async () => {
    const primeros = await Promise.all([1, 2, 3, 4].map(async () => (await abrir()).siguiente()));
    expect(primeros.map((m) => m.t).sort()).toEqual(['enlace', 'enlace', 'enlace', 'respuesta']);
    expect(primeros.find((m) => m.t === 'respuesta')!.mensaje).toMatch(/demasiadas sesiones/);
    expect(Math.max(...listas().map((p) => leerLista(p).sesiones.length))).toBe(3);
  });

  it('con telefonos.json ilegible no hay enlace: la sesion no se pudo anunciar', async () => {
    writeFileSync(r.telefonos, '[{', { mode: 0o600 });
    const d = await abrir();
    expect(await d.siguiente()).toEqual({
      t: 'respuesta', ok: false,
      mensaje: 'No se pudo leer la lista de teléfonos conectados; no se emparejó nada. Quien administra este servidor tiene que revisar el archivo telefonos.json.',
    });
    expect(listas()).toEqual([]);
  });

  it('reiniciar el relevo entre el QR y el codigo no rompe el emparejamiento', async () => {
    const t = telefonoNuevo();
    const d = await abrir();
    const m1 = await d.siguiente();
    await reiniciarRelevo();
    const { codigo } = await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
    await reiniciarRelevo();
    d.codigo(codigo);
    expect(((await d.siguiente()) as unknown as Respuesta).ok).toBe(true);
    expect((await t.tel.recibir(0)).filter((e) => e.t !== 'estado')).toEqual([{ t: 'emparejado' }]);
    await sinSesiones();
    expect(respaldados()).toHaveLength(1);
  });

  it('un buzonTel que no sale de la llave se descarta como mensaje invalido', async () => {
    const d = await abrir();
    const e = leerEnlace((await d.siguiente()).enlace as string);
    const aut = autenticadorNuevo();
    const partes = {
      idSesion: e.idSesion, pkAgente: e.pkAgente, spki: aut.spki, credId: aut.credId,
      pkLecturaX25519: (await hpkeNuevo()).publica, pkLecturaP256: aut.spki.slice(26), pkEntregaX25519: (await hpkeNuevo()).publica,
    };
    // todo lo demas es bueno, tambien la mac
    const mensaje = (buzonTel: string) => ({
      t: 'emparejar', sesion: b64u(e.idSesion), spki: b64u(aut.spki), credId: b64u(aut.credId),
      pkLecturaX25519: b64u(partes.pkLecturaX25519), pkLecturaP256: b64u(partes.pkLecturaP256), pkEntregaX25519: b64u(partes.pkEntregaX25519),
      buzonTel, mac: b64u(macEmparejar(e.secreto, transcripcionEmparejar(partes))),
    });
    const bueno = idBuzonTelefono(partes.pkLecturaP256);
    expect(leerMensajeEmparejar(mensaje(bueno))?.buzonTel).toBe(bueno);
    expect(leerMensajeEmparejar(mensaje(b64u(azar(32))))).toBeNull();

    await dejarEmparejar(e, JSON.stringify(mensaje(b64u(azar(32)))));
    await hasta(() => leerRegistro(r.registro, 10).some((f) => f.uso === 'emparejar-descartado'));
    // la sesion sigue: el telefono bueno es lo primero que se anuncia
    await telefonoNuevo().tel.emparejar(e, 'x');
    expect(await d.siguiente()).toEqual({ t: 'codigo-pedido' });
  });

  it('si el telefono cancela antes del codigo, no queda telefono fantasma', async () => {
    const t = await conCodigoPedido();
    await t.tel.cancelarConexion();
    await hasta(() => pedidas.some((p) => p.metodo === 'DELETE' && p.estado === 204));
    t.d.codigo(t.codigo);
    expect(await t.d.siguiente()).toEqual({
      t: 'respuesta', ok: false,
      mensaje: 'El teléfono ya no estaba esperando; no se emparejó nada. Vuelve a correr: santo emparejar',
    });
    await nadaEmparejado();
    await sinSesiones();
    expect(respaldados()).toEqual([]);
    // llego a estar en la lista del relevo: lo que se comprueba es que salio
    expect(listas().some((p) => p.estado === 204 && leerLista(p).telefonos.length === 1)).toBe(true);
  });

  it('si se pierde la respuesta a la entrega de la llave, se repite y los dos lados quedan conectados', async () => {
    const t = await conCodigoPedido();
    const esEntrega = (p: Pedida) => p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes`;
    const sinRed = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
    const entregas = () => pedidas.filter(esEntrega);
    // el relevo acepta la primera, pero el agente no se entera; la segunda ni siquiera conecta
    alVolver = (p) => {
      if (esEntrega(p) && entregas().length === 1) throw sinRed('ECONNRESET');
    };
    desvio = (p) => {
      if (esEntrega(p) && entregas().length === 2) throw sinRed('ECONNREFUSED');
      return undefined;
    };
    t.d.codigo(t.codigo);
    const fin = (await t.d.siguiente()) as unknown as Respuesta;
    expect(fin.ok).toBe(true);
    expect(entregas().slice(0, 3).map((p) => p.estado)).toEqual([202, 0, 202]);
    const { id } = (fin as { datos: { id: string } }).datos;
    expect((leerJson(r.telefonos) as Array<{ id: string }>).map((x) => x.id)).toEqual([id]);
    // le llego dos veces: la segunda no cambia nada
    expect((await t.tel.recibir(0)).filter((e) => e.t !== 'estado')).toEqual([{ t: 'emparejado' }]);
    expect([await t.tel.fase(), (await t.tel.datosPublicos())?.idTel]).toEqual(['listo', id]);
  });

  it('sin relevo, el mensaje nombra la dirección configurada', async () => {
    await cerrarRelevo();
    try {
      expect(await (await abrir()).siguiente()).toEqual({
        t: 'respuesta', ok: false,
        mensaje: `No se pudo hablar con el relevo (${base}); no se emparejó nada. Revisa que el servicio del relevo esté corriendo y vuelve a intentar.`,
      });
    } finally {
      const nuevo = relevoEn(puertoRelevo);
      await nuevo.escuchar();
      cerrarRelevo = nuevo.cerrar;
    }
  });

  it('si falla la entrega de ktel se respalda la lista anterior', async () => {
    const a = await emparejarUno('Teléfono A');
    const antes = leerJson(r.telefonos) as Array<{ pkLecturaP256: string }>;
    const t = await conCodigoPedido();
    desvio = (p) => (p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes` ? error(500) : undefined);
    t.d.codigo(t.codigo);
    expect(await t.d.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje: ERROR_DEL_RELEVO });
    // se insistio antes de deshacer
    expect(pedidas.filter((p) => p.ruta === `/api/buzon/${t.buzon}/mensajes`)).toHaveLength(3);
    await sinSesiones();
    expect(leerJson(r.telefonos)).toEqual(antes);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: a.id }]);
    expect(respaldados()).toEqual(antes.map((x) => x.pkLecturaP256));
    expect(listas().some((p) => p.estado === 204 && leerLista(p).telefonos.length === 2)).toBe(true);
  });

  it('si la persona cierra mientras se entrega y la entrega falla, el telefono tambien sale de la lista', async () => {
    const t = await conCodigoPedido();
    let soltar!: () => void;
    const retenida = new Promise<void>((res) => (soltar = res));
    const entregas = () => pedidas.filter((p) => p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes`);
    desvio = async (p) => (p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes` ? (await retenida, error(500)) : undefined);
    t.d.codigo(t.codigo);
    await hasta(() => entregas().length === 1);
    t.d.s.destroy();
    // al cerrarse, la lista sale sin la sesion y todavia con el telefono
    await sinSesiones();
    expect(respaldados()).toHaveLength(1);
    soltar();
    await hasta(() => respaldados().length === 0);
    // la ranura se quita despues; la fila del registro es lo ultimo
    await hasta(() => leerRegistro(r.registro, 10).some((f) => f.uso === 'emparejar' && f.resultado === 'rechazado'));
    await nadaEmparejado();
  });

  it('si el relevo no toma la lista con el telefono nuevo, no se le manda su llave y se deshace todo', async () => {
    const t = await conCodigoPedido();
    desvio = (p) => (esLista(p) && leerLista(p).telefonos.length === 1 ? error(409, 'viejo') : undefined);
    t.d.codigo(t.codigo);
    expect(await t.d.siguiente()).toEqual({
      t: 'respuesta', ok: false,
      mensaje: 'El relevo ya tiene una lista de teléfonos más nueva; no se emparejó nada. Revisa que la hora de este servidor esté bien y vuelve a intentar.',
    });
    await sinSesiones();
    await nadaEmparejado();
    expect(respaldados()).toEqual([]);
    expect(pedidas.filter((p) => p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes`)).toEqual([]);
  });

  it('cerrar la sesion la quita del relevo', async () => {
    // la persona cierra la terminal
    const a = await abrir();
    await a.siguiente();
    expect(anotado().sesiones).toHaveLength(1);
    a.s.destroy();
    await sinSesiones();
    // el codigo no coincide
    const b = await conCodigoPedido();
    expect(anotado().sesiones).toHaveLength(1);
    b.d.codigo(b.codigo === '000000' ? '000001' : '000000');
    await sinSesiones();
    // vence
    await (await abrir()).siguiente();
    expect(anotado().sesiones).toHaveLength(1);
    ahora += VIDA_EMPAREJAR_MS + 1;
    await op({ op: 'estado' });
    await sinSesiones();
    // y al terminar bien
    await emparejarUno();
    await sinSesiones();
    expect(respaldados()).toHaveLength(1);
  });

  it('si la persona cierra mientras se anuncia, la sesion no queda en el relevo', async () => {
    let soltar!: () => void;
    const retenida = new Promise<void>((res) => (soltar = res));
    desvio = async (p) => (esLista(p) ? (await retenida, undefined) : undefined);
    const d = await abrir();
    await hasta(() => listas().length === 1);
    d.s.destroy();
    await d.cerrado;
    soltar();
    await hasta(() => listas().filter((p) => p.estado === 204).length === 2);
    expect(listas().map((p) => leerLista(p).sesiones.length)).toEqual([1, 0]);
    expect(anotado().sesiones).toEqual([]);
  });

  describe('con un relevo que no lo admite', () => {
    const casos: Array<[string, number, string]> = [
      ['alta-cerrada', 403, 'Falta dar de alta este servidor; no se emparejó nada. Para arreglarlo, vuelve a correr instalar.sh como administrador de este servidor.'],
      ['cupo', 429, 'El relevo no tiene lugar para otra conexión en este momento; no se emparejó nada. Espera unos minutos y vuelve a intentar. Si sigue igual, avísale a quien administra el relevo.'],
      // un codigo que el agente no conoce, aunque sea el nombre de algo que todo objeto tiene
      ['constructor', 403, 'El relevo no aceptó el pedido (respondió 403); no se emparejó nada. Vuelve a intentar. Si sigue igual, avísale a quien administra el relevo.'],
      ['ritmo', 429, 'El relevo recibió demasiados pedidos seguidos; no se emparejó nada. Espera un rato, que puede ser de hasta una hora, y vuelve a intentar.'],
      ['lleno-total', 503, 'El relevo está lleno; no se emparejó nada. Vuelve a intentar más tarde. Si sigue igual, avísale a quien administra el relevo.'],
      ['firma', 401, 'El relevo no aceptó la firma de este servidor; no se emparejó nada. Revisa que la hora de este servidor esté bien y vuelve a intentar.'],
      ['otra-llave', 409, 'El relevo tiene anotado a este servidor con otra llave; no se emparejó nada. Avísale a quien administra el relevo.'],
    ];
    it.each(casos)('%s: el mensaje dice que hacer, y no se queda insistiendo', async (codigo, estado, mensaje) => {
      const pk = b64u((await hpkeNuevo()).publica);
      let altas = 0;
      const falso = createServer((req, res) => {
        req.resume();
        const alta = req.method === 'POST' && req.url === '/api/buzon';
        if (alta) altas++;
        res.writeHead(alta ? estado : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(alta ? { error: 'x', codigo } : { v: 2, pk }));
      });
      await new Promise<void>((res) => falso.listen(0, '127.0.0.1', res));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        r.relevo = `http://127.0.0.1:${(falso.address() as AddressInfo).port}`;
        const d = await abrir();
        expect(await d.siguiente()).toEqual({ t: 'respuesta', ok: false, mensaje });
        await d.cerrado;
        await new Promise((res) => setTimeout(res, 300));
        // la del anuncio y, como mucho, la de retirarlo
        expect(altas).toBeLessThanOrEqual(2);
      } finally {
        falso.closeAllConnections();
        await new Promise((res) => falso.close(res));
      }
    });

    it('sin-respaldo al entregar la llave: mensaje llano, y nada queda a medias', async () => {
      const t = await conCodigoPedido();
      desvio = (p) => (p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes` ? error(403, 'sin-respaldo') : undefined);
      t.d.codigo(t.codigo);
      expect(await t.d.siguiente()).toEqual({
        t: 'respuesta', ok: false, mensaje: 'El relevo no reconoció a este teléfono; no se emparejó nada. Vuelve a correr: santo emparejar',
      });
      expect(pedidas.filter((p) => p.metodo === 'POST' && p.ruta === `/api/buzon/${t.buzon}/mensajes`)).toHaveLength(2);
      await nadaEmparejado();
      await sinSesiones();
      expect(respaldados()).toEqual([]);
    });
  });
});

describe('dispositivos y olvidar', () => {
  it('dos telefonos, dos ranuras; olvidar uno deja el otro intacto', async () => {
    const a = await emparejarUno('Teléfono A');
    const b = await emparejarUno('Teléfono B');
    expect(a.id).not.toBe(b.id);
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: a.id }, { tipo: 'tel', id: b.id }]);

    const lista = await op({ op: 'dispositivos', frase: FRASE });
    expect(lista.ok).toBe(true);
    const filas = (lista as { datos: Array<{ id: string; nombre: string; creado: string }> }).datos;
    expect(filas.map((f) => [f.id, f.nombre])).toEqual([[a.id, 'Teléfono A'], [b.id, 'Teléfono B']]);

    expect(await op({ op: 'olvidar', frase: FRASE, id: a.id })).toEqual({ t: 'respuesta', ok: true, datos: { id: a.id, nombre: 'Teléfono A' } });
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: b.id }]);
    // el .bak tampoco conserva la ranura del olvidado
    expect(await ranuras(r.boveda + '.bak')).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: b.id }]);
    expect(statSync(r.boveda + '.bak').mode & 0o777).toBe(0o600);
    expect((leerJson(r.telefonos) as Array<{ id: string }>).map((x) => x.id)).toEqual([b.id]);
    expect(await op({ op: 'olvidar', frase: FRASE, id: a.id })).toMatchObject({ ok: false });
  });

  it('dispositivos y olvidar exigen la frase', async () => {
    const a = await emparejarUno();
    expect(await op({ op: 'dispositivos' })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    expect(await op({ op: 'dispositivos', frase: 'frase equivocada!!' })).toEqual({ t: 'respuesta', ok: false, mensaje: 'La frase no abre la bóveda.' });
    expect(await op({ op: 'olvidar', id: a.id })).toEqual({ t: 'respuesta', ok: false, mensaje: 'Pedido inválido' });
    ahora += 600_000; // pasa la demora por la frase mala
    expect(await op({ op: 'olvidar', frase: 'frase equivocada!!', id: a.id })).toMatchObject({ ok: false });
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }, { tipo: 'tel', id: a.id }]);
  });
});

// ---------- CLI ----------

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

describe('santo emparejar (CLI)', () => {
  it('sin terminal se niega', async () => {
    const io: Io = {
      entrada: process.stdin,
      salida: new Recolector(),
      error: new Recolector(),
      leerOculto: async () => {
        const { ErrorSinTerminal } = await import('../src/cli.js');
        throw new ErrorSinTerminal();
      },
      preguntar: async () => {
        const { ErrorSinTerminal } = await import('../src/cli.js');
        throw new ErrorSinTerminal();
      },
    };
    const codigo = await principal(['emparejar', 'x'], io);
    expect(codigo).toBe(2);
    expect((io.error as Recolector).texto()).toContain('Este comando necesita tu terminal');
    expect(existsSync(r.dispositivo)).toBe(false);
  });

  it('muestra el QR y el enlace, pide el codigo y empareja; dispositivos y olvidar', async () => {
    const previo = process.env.SANTO_SOCKET;
    process.env.SANTO_SOCKET = r.socket;
    try {
      const t = telefonoNuevo();
      // el telefono lee el enlace de la pantalla en cuanto aparece; la persona escribe el codigo que muestra
      let codigoTel: Promise<string> | undefined;
      const salida = new (class extends Recolector {
        override _write(c: Buffer | string, e: BufferEncoding, cb: () => void) {
          super._write(c, e, cb);
          const m = /https:\/\/app\.santoysena\.app\/app\/#p=\S+/.exec(this.texto());
          if (m && !codigoTel) codigoTel = t.tel.emparejar(leerEnlace(m[0]), 'x').then((x) => x.codigo);
        }
      })();
      const error = new Recolector();
      const preguntas: string[] = [];
      const io: Io = {
        entrada: process.stdin,
        salida,
        error,
        leerOculto: async () => FRASE,
        preguntar: async (p) => {
          preguntas.push(p);
          return codigoTel!;
        },
      };
      expect(await principal(['emparejar', 'Teléfono de Neri'], io)).toBe(0);
      expect(error.texto()).toBe('');
      expect(preguntas).toEqual(['Escribe el código de 6 dígitos que ves en el teléfono: ']);
      expect(salida.texto()).toMatch(/[▀▄█]/);
      expect(salida.texto()).toContain('Teléfono emparejado: «Teléfono de Neri»');
      const id = (leerJson(r.telefonos) as Array<{ id: string }>)[0]!.id;

      const s2 = new Recolector();
      expect(await principal(['dispositivos'], { ...io, salida: s2 })).toBe(0);
      expect(s2.texto()).toContain(id);
      expect(s2.texto()).toContain('Teléfono de Neri');

      const s3 = new Recolector();
      expect(await principal(['olvidar', id], { ...io, salida: s3, preguntar: async () => 's' })).toBe(0);
      expect(s3.texto()).toContain('olvidado');
      expect(s3.texto()).not.toContain('boveda.syb.bak');
      expect(s3.texto()).toContain('respaldos');
      expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
    } finally {
      if (previo === undefined) delete process.env.SANTO_SOCKET;
      else process.env.SANTO_SOCKET = previo;
    }
  });
});
