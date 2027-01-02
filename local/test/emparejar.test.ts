// Emparejar, dispositivos y olvidar: agente real, relevo real de la Task 5 en un puerto al azar y el
// telefono de la PWA (pwa/src/telefono.ts) en Node con el autenticador de software de nucleo.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type Socket } from 'node:net';
import { Writable } from 'node:stream';
import {
  azar, b64u, concatenar, deB64u, hmacSha256, hpkeAbrir, hpkeNuevo, hpkeNuevoDesde, hpkeSellar, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { codificarSolicitud, macEmparejar, transcripcionEmparejar, type Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { autenticadorNuevo } from '../../nucleo/test/fijos/autenticador.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { TOPES_PRUEBA } from './fijos/telefono.js';
import { AlmacenMemoria } from '../../pwa/src/almacen.js';
import { buzonDelAgente, infoRelevo, leerEnlace } from '../../pwa/src/logica.js';
import type { Credenciales } from '../../pwa/src/passkey.js';
import { Telefono } from '../../pwa/src/telefono.js';
import { Agente, VIDA_EMPAREJAR_MS, type Ejecutores } from '../src/agente.js';
import { abrirConTelefono, opcionesArgon, ranuras } from '../src/boveda.js';
import { lineas, enviar, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';
import { principal, type Io } from '../src/cli.js';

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
let cerrarRelevo: () => Promise<void>;
let dirRelevo = '';

beforeAll(async () => {
  dirRelevo = mkdtempSync(join(tmpdir(), 'santo-relevo-'));
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dirRelevo, 'buzones.json'), puerto, dirPwa: dirRelevo, topes: TOPES_PRUEBA });
    try {
      await r.escuchar();
      base = `http://127.0.0.1:${puerto}`;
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

const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

beforeEach(async () => {
  opcionesArgon.m = 1024;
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
  expect((await pedir(r.socket, { op: 'iniciar', frase: FRASE })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const op = (p: Pedido | Record<string, unknown>): Promise<Respuesta> => pedir(r.socket, p as Pedido);

/** Las llaves de los telefonos que el relevo tiene anotadas para este agente. */
const respaldados = (): string[] => {
  const j = leerJson(join(dirRelevo, 'agentes.json')) as { agentes: Record<string, { telefonos: string[] }> };
  return j.agentes[(leerJson(r.dispositivo) as { buzon: string }).buzon]!.telefonos;
};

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
    const rr = await fetch(`${base}/api/buzon/${tels[0]!.buzonTel}/mensajes`, {
      method: 'POST',
      body: JSON.stringify({ cuerpo: { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) } }),
    });
    expect(rr.status).toBe(202);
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
      pkEntregaX25519: b64u(partes.pkEntregaX25519), buzonTel: 'buzonFalso', mac: b64u(mac),
    });
    const c = await hpkeSellar(e.pkAgente, infoRelevo('emparejar'), vacio, utf8(json));
    const rr = await fetch(`${base}/api/buzon/${buzonDelAgente(e.pkAgente)}/mensajes`, {
      method: 'POST', body: JSON.stringify({ cuerpo: { t: 'emparejar', enc: b64u(c.enc), ct: b64u(c.ct) } }),
    });
    expect(rr.status).toBe(202);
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
    // un telefono que llega tarde no empareja nada
    const t = telefonoNuevo();
    await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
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
    const t = telefonoNuevo();
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'x' });
    const m1 = await d.siguiente();
    d.s.destroy();
    await t.tel.emparejar(leerEnlace(m1.enlace as string), 'x');
    await new Promise((res) => setTimeout(res, 300));
    expect(await ranuras(r.boveda)).toEqual([{ tipo: 'frase' }]);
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
