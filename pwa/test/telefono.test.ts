// El telefono contra el relevo real de la Task 5 y un agente simulado con nucleo.
// La passkey es el autenticador de software de nucleo envuelto como navigator.credentials (con PRF).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { p256 } from '@noble/curves/nist.js';
import {
  azar, b64u, concatenar, deB64u, hmacSha256, hpkeAbrir, hpkeNuevo, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import {
  codificarSolicitud, codigoEmparejar, macEmparejar, ORIGEN, retoDe, RP_ID, transcripcionEmparejar, verificarAsercion,
  type Solicitud, type TipoSolicitud,
} from '@santo-y-sena/nucleo/aprobacion-local';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { autenticadorNuevo } from '../../nucleo/test/fijos/autenticador.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { bytesFirmados } from '../../relevo/src/auth.js';
import { AlmacenMemoria, ErrorAlmacen } from '../src/almacen.js';
import { firmarP256 } from '../src/cripto.js';
import type { Candado } from '../src/enlaces.js';
import { buzonDelAgente, bytesControl, infoRelevo, leerEnlace, AVISO_SIN_PRF } from '../src/logica.js';
import { crearSondeo, Lecturas } from '../src/lecturas.js';
import { ENTRADA_PRF, type Credenciales } from '../src/passkey.js';
import { ClienteRelevo, ErrorRelevo } from '../src/relevo.js';
import { CLAVES_TELEFONO, Telefono, type DatosTel } from '../src/telefono.js';
import { agenteNuevo as agenteEn, TOPES_PRUEBA, type Agente } from './ayuda-tel.js';

const utf8 = (s: string) => new TextEncoder().encode(s);
const vacio = new Uint8Array(0);
const ab = (b: Bytes) => b.slice().buffer as ArrayBuffer;
const bytes = (x: BufferSource): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice();

// ---------- passkey de software ----------

type OpcionesFalsas = {
  prfAlCrear?: 'resultados' | 'solo-enabled' | 'nada';
  prfAlAfirmar?: boolean;
  /** un relevo que cambia el idTel del mensaje ktel */
  idTelEnMensaje?: string;
};

function credencialesFalsas(o: OpcionesFalsas = {}) {
  const aut = autenticadorNuevo();
  const secretoPrf = azar(32);
  const registro = { creates: [] as CredentialCreationOptions[], gets: [] as CredentialRequestOptions[] };
  const prf = (entrada: BufferSource | undefined) => (entrada ? hmacSha256(secretoPrf, bytes(entrada)) : null);
  const c: Credenciales = {
    async create(op) {
      registro.creates.push(op);
      const pk = op.publicKey!;
      const ext = (pk.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      const modo = o.prfAlCrear ?? 'resultados';
      const resultados =
        modo === 'nada' ? {} : modo === 'solo-enabled' ? { prf: { enabled: true } } : { prf: { enabled: true, results: { first: ab(prf(ext?.eval?.first)!) } } };
      return {
        rawId: ab(aut.credId),
        response: { getPublicKey: () => ab(aut.spki), getPublicKeyAlgorithm: () => -7 },
        getClientExtensionResults: () => resultados,
      } as unknown as Credential;
    },
    async get(op) {
      registro.gets.push(op);
      const pk = op.publicKey!;
      expect(pk.rpId).toBe(RP_ID);
      expect(pk.userVerification).toBe('required');
      expect(bytes(pk.allowCredentials![0]!.id)).toEqual(aut.credId);
      const a = aut.firmar({ reto: bytes(pk.challenge) });
      const ext = (pk.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      const first = o.prfAlAfirmar === false ? null : prf(ext?.eval?.first);
      return {
        rawId: ab(a.credId),
        response: { authenticatorData: ab(a.authenticatorData), clientDataJSON: ab(a.clientDataJSON), signature: ab(a.firma) },
        getClientExtensionResults: () => (first ? { prf: { results: { first: ab(first) } } } : {}),
      } as unknown as Credential;
    },
  };
  return { c, aut, registro };
}

// ---------- relevo real ----------

let base = '';
let cerrar: () => Promise<void>;
let dir = '';

/** El relevo real en un puerto al azar, con sus archivos en `carpeta`. */
async function levantar(carpeta: string): Promise<{ base: string; cerrar: () => Promise<void> }> {
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(carpeta, 'buzones.json'), puerto, dirPwa: carpeta, vapidPublica: 'VAPIDPUB', topes: TOPES_PRUEBA });
    try {
      await r.escuchar();
      return { base: `http://127.0.0.1:${puerto}`, cerrar: r.cerrar };
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pwa-prueba-'));
  ({ base, cerrar } = await levantar(dir));
});

afterAll(async () => {
  await cerrar();
  rmSync(dir, { recursive: true, force: true });
});

// ---------- agente simulado ----------

/** Habla siempre con el relevo de `base`, aunque una prueba lo cambie. */
const agenteNuevo = () => agenteEn({ get base() { return base; }, get dir() { return dir; } });

/** Empareja de punta a punta y devuelve lo que el agente guardaria. */
async function emparejados(o: OpcionesFalsas = {}) {
  const agente = await agenteNuevo();
  const idSesion = azar(16);
  const secreto = azar(32);
  const enlace = `https://app.santoysena.app/app/${await agente.enlace(idSesion, secreto)}`;
  const cred = credencialesFalsas(o);
  const almacen = new AlmacenMemoria();
  const tel = new Telefono({ almacen, credenciales: cred.c, base });
  expect(await tel.fase()).toBe('nuevo');
  const { codigo } = await tel.emparejar(leerEnlace(enlace), 'Santo y Seña de prueba');
  expect(await tel.fase()).toBe('esperando-ktel');

  const [m] = await agente.leer();
  expect(m!.t).toBe('emparejar');
  expect(Object.keys(m!)).toEqual(['t', 'enc', 'ct']);
  const j = await agente.abrir(m!);
  expect(Object.keys(j)).toEqual(['t', 'sesion', 'spki', 'credId', 'pkLecturaX25519', 'pkLecturaP256', 'pkEntregaX25519', 'buzonTel', 'mac']);
  const transcripcion = transcripcionEmparejar({
    idSesion: deB64u(j.sesion as string),
    pkAgente: agente.pk,
    spki: deB64u(j.spki as string),
    credId: deB64u(j.credId as string),
    pkLecturaX25519: deB64u(j.pkLecturaX25519 as string),
    pkLecturaP256: deB64u(j.pkLecturaP256 as string),
    pkEntregaX25519: deB64u(j.pkEntregaX25519 as string),
  });
  expect(deB64u(j.mac as string)).toEqual(macEmparejar(secreto, transcripcion));
  expect(codigoEmparejar(secreto, transcripcion)).toBe(codigo);
  expect(deB64u(j.spki as string)).toEqual(cred.aut.spki);

  const ktel = azar(32);
  const idTel = 'abcdefghijk';
  const s = await hpkeSellarAuth(
    deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('ktel', concatenar(idSesion, utf8(idTel))), vacio, ktel,
  );
  await agente.aceptar(j);
  await agente.dejar(j.buzonTel as string, { t: 'ktel', sesion: b64u(idSesion), idTel: o.idTelEnMensaje ?? idTel, enc: b64u(s.enc), ct: b64u(s.ct) });
  return { agente, tel, cred, almacen, j, ktel, idTel, idSesion, codigo };
}

async function mandarSolicitud(agente: Agente, j: Record<string, unknown>, tipo: TipoSolicitud, detalle: object, creada = Date.now()) {
  const efimera = await hpkeNuevo();
  const s: Solicitud = {
    id: azar(16),
    tipo,
    detalle: JSON.stringify(detalle),
    quien: 'mcp@vps1',
    pkEfimera: tipo === 'desbloquear' ? efimera.publica : new Uint8Array(0),
    creada,
    vence: creada + 300_000,
  };
  const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('solicitud'), vacio, codificarSolicitud(s));
  const cuerpo = { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) };
  await agente.dejar(j.buzonTel as string, cuerpo);
  return { s, efimera, cuerpo };
}

describe('telefono de punta a punta (relevo real, agente simulado)', () => {
  it('empareja: la pieza llega cifrada, el codigo coincide y la passkey pide PRF', async () => {
    const { tel, cred, almacen, ktel } = await emparejados();
    const ev = await tel.recibir(0);
    expect(ev).toEqual([{ t: 'emparejado' }]);
    expect(await tel.fase()).toBe('listo');
    // ninguna pieza en claro en el almacen
    const t = (await almacen.leer<Record<string, unknown>>('tel'))!;
    expect(JSON.stringify(t, (_k, v) => (v instanceof Uint8Array ? b64u(v) : v))).not.toContain(b64u(ktel));
    const op = cred.registro.creates[0]!.publicKey!;
    expect(op.rp.id).toBe('app.santoysena.app');
    expect(op.pubKeyCredParams).toEqual([{ type: 'public-key', alg: -7 }]);
    expect(op.authenticatorSelection).toEqual({ residentKey: 'required', userVerification: 'required' });
    expect((op as unknown as { hints: string[] }).hints).toEqual(['client-device']);
    const first = (op.extensions as { prf: { eval: { first: ArrayBuffer } } }).prf.eval.first;
    expect(new Uint8Array(first)).toEqual(ENTRADA_PRF);
    expect(cred.registro.gets).toHaveLength(0);
  });

  it('sin PRF se detiene con el mensaje claro', async () => {
    const agente = await agenteNuevo();
    const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas({ prfAlCrear: 'nada' }).c, base });
    const e = leerEnlace(await agente.enlace());
    await expect(tel.emparejar(e, 'x')).rejects.toThrow(AVISO_SIN_PRF);
    expect(await agente.leer()).toEqual([]);
  });

  it('si create no trae el resultado de la PRF, hace un get inmediato', async () => {
    const { tel, cred } = await emparejados({ prfAlCrear: 'solo-enabled' });
    expect(cred.registro.gets).toHaveLength(1);
    await tel.recibir(0);
    expect(await tel.fase()).toBe('listo');
  });

  it('un ktel con el idTel cambiado por el relevo no abre: el telefono no queda emparejado con ese id', async () => {
    const { tel } = await emparejados({ idTelEnMensaje: 'otroIdTel00' });
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.fase()).toBe('esperando-ktel');
    expect((await tel.datosPublicos())?.idTel).toBeNull();
  });

  it('si K_tel llega sin la llave PRF en memoria, pide una huella para terminar', async () => {
    const { almacen, cred } = await emparejados();
    // otro Telefono sobre el mismo almacen: como si la app se hubiera cerrado antes de que llegara K_tel
    const otro = new Telefono({ almacen, credenciales: cred.c, base });
    expect(await otro.recibir(0)).toEqual([{ t: 'falta-huella' }]);
    expect(await otro.fase()).toBe('falta-huella');
    await otro.terminarEmparejo();
    expect(await otro.fase()).toBe('listo');
    expect((await otro.datosPublicos())?.idTel).toBe('abcdefghijk');
  });

  it('desbloquear: una huella, K_tel sellada para pk_efimera y una asercion que el agente acepta', async () => {
    const { agente, tel, j, ktel, cred } = await emparejados();
    await tel.recibir(0);
    const { s, efimera } = await mandarSolicitud(agente, j, 'desbloquear', {});
    const ev = await tel.recibir(0);
    expect(ev).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    const lista = await tel.solicitudes();
    expect(lista.map((p) => p.solicitud.tipo)).toEqual(['desbloquear']);

    expect(await tel.aprobar(b64u(s.id))).toBe('ok');
    expect(cred.registro.gets).toHaveLength(1);
    const [m] = await agente.leer();
    const r = await agente.abrir(m!);
    expect(Object.keys(r)).toEqual(['t', 'id', 'decision', 'asercion', 'ktel']);
    expect(r.decision).toBe('aprobar');
    const a = r.asercion as Record<string, string>;
    const v = verificarAsercion(
      { credId: deB64u(a.credId!), authenticatorData: deB64u(a.authenticatorData!), clientDataJSON: deB64u(a.clientDataJSON!), firma: deB64u(a.firma!) },
      { spki: deB64u(j.spki as string), reto: retoDe(s), rpId: RP_ID, origen: ORIGEN, contadorPrevio: 0 },
    );
    expect(v.ok).toBe(true);
    const k = r.ktel as { enc: string; ct: string };
    expect(deB64u(k.enc)).toHaveLength(32);
    expect(deB64u(k.ct)).toHaveLength(48);
    const abierta = await hpkeAbrir(efimera.par, deB64u(k.enc), concatenar(utf8('SyS v1 desbloqueo'), s.id), vacio, deB64u(k.ct));
    expect(abierta).toEqual(ktel);
    expect(await tel.solicitudes()).toEqual([]);
  });

  it('permiso aprobado no lleva ktel; rechazar firma el challenge con la llave de lectura', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const a = await mandarSolicitud(agente, j, 'permiso', { alias: 'prod-db', tipo: 'mysql', destino: 'micuenta_x@localhost' });
    const b = await mandarSolicitud(agente, j, 'agregar', { alias: 'x', tipo: 'mysql', destino: 'micuenta_x@localhost' });
    await tel.recibir(0);
    expect((await tel.solicitudes()).map((p) => p.solicitud.tipo)).toEqual(['agregar', 'permiso']);

    expect(await tel.aprobar(b64u(a.s.id))).toBe('ok');
    const r1 = await agente.abrir((await agente.leer())[0]!);
    expect(Object.keys(r1)).toEqual(['t', 'id', 'decision', 'asercion']);

    expect(await tel.rechazar(b64u(b.s.id))).toBe('ok');
    const r2 = await agente.abrir((await agente.leer())[0]!);
    expect(Object.keys(r2)).toEqual(['t', 'id', 'decision', 'firmaLectura']);
    expect(r2.decision).toBe('rechazar');
    const firma = deB64u(r2.firmaLectura as string);
    expect(firma).toHaveLength(64);
    expect(p256.verify(firma, retoDe(b.s), deB64u(j.pkLecturaP256 as string), { prehash: true, format: 'compact', lowS: false })).toBe(true);
  });

  it('vencida: no deja aprobar ni pide huella', async () => {
    const { agente, tel, j, cred } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' }, Date.now() - 300_001);
    await tel.recibir(0);
    expect(await tel.aprobar(b64u(s.id))).toBe('vencida');
    expect(cred.registro.gets).toHaveLength(0);
    expect(await agente.leer()).toEqual([]);
  });

  it('vencida: «No fui yo» no manda nada y la solicitud sigue para quitarla', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' }, Date.now() - 300_001);
    await tel.recibir(0);
    expect(await tel.rechazar(b64u(s.id))).toBe('vencida');
    expect(await agente.leer()).toEqual([]);
    expect(await tel.solicitudes()).toHaveLength(1);
  });

  it('rechazar en el limite: viva en `vence`, vencida un milisegundo despues', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    await tel.recibir(0);
    const reloj = vi.spyOn(Date, 'now').mockReturnValue(s.vence + 1);
    try {
      expect(await tel.rechazar(b64u(s.id))).toBe('vencida');
      reloj.mockReturnValue(s.vence);
      expect(await tel.rechazar(b64u(s.id))).toBe('ok');
    } finally {
      reloj.mockRestore();
    }
  });

  it('un uso de hace mas de un minuto ya no se contesta, aunque su mensaje diga 5', async () => {
    const { agente, tel, j, cred } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'uso', { alias: 'a', tipo: 'mysql', destino: 'd' }, Date.now() - 60_001);
    await tel.recibir(0);
    expect(await tel.aprobar(b64u(s.id))).toBe('vencida');
    expect(await tel.rechazar(b64u(s.id))).toBe('vencida');
    expect(cred.registro.gets).toHaveLength(0);
    expect(await agente.leer()).toEqual([]);
    expect(await tel.quitarVencida(b64u(s.id))).toBe(true);
  });

  it('una que no se entiende no se aprueba y dice que tocar', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'tope', { mal: 1 });
    await tel.recibir(0);
    await expect(tel.aprobar(b64u(s.id))).rejects.toThrow('Este teléfono no entiende esta solicitud, así que no la puede aprobar. Toca «No fui yo».');
  });

  it('quitarVencida: saca de la lista solo la vencida, y no vuelve aunque el relevo la repita', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const detalle = { alias: 'a', tipo: 'mysql', destino: 'd' };
    const vieja = await mandarSolicitud(agente, j, 'permiso', detalle, Date.now() - 300_001);
    const viva = await mandarSolicitud(agente, j, 'permiso', detalle);
    await tel.recibir(0);
    const pendientes = async () => (await tel.solicitudes()).map((p) => p.id);

    expect(await tel.quitarVencida(b64u(viva.s.id))).toBe(false);
    expect(await tel.quitarVencida('no-existe')).toBe(false);
    expect(await pendientes()).toEqual([b64u(viva.s.id), b64u(vieja.s.id)]);

    expect(await tel.quitarVencida(b64u(vieja.s.id))).toBe(true);
    expect(await pendientes()).toEqual([b64u(viva.s.id)]);

    await agente.dejar(j.buzonTel as string, vieja.cuerpo);
    expect(await tel.recibir(0)).toEqual([]);
    expect(await pendientes()).toEqual([b64u(viva.s.id)]);
  });

  it('quitarVencida en el instante en que vence: sigue viva, igual que para aprobar', async () => {
    const { agente, tel, j, almacen, cred } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    await tel.recibir(0);
    const reloj = { t: s.vence };
    const otro = new Telefono({ almacen, credenciales: cred.c, base, reloj: () => reloj.t });

    expect(await otro.quitarVencida(b64u(s.id))).toBe(false);
    // el relevo, a la misma hora: lo que se deja va firmado con ella
    const delRelevo = vi.spyOn(Date, 'now').mockReturnValue(reloj.t);
    try {
      expect(await otro.aprobar(b64u(s.id))).toBe('ok');
    } finally {
      delRelevo.mockRestore();
    }

    const b = await mandarSolicitud(agente, j, 'permiso', { alias: 'b', tipo: 'mysql', destino: 'd' });
    await tel.recibir(0);
    reloj.t = b.s.vence + 1;
    expect(await otro.quitarVencida(b64u(b.s.id))).toBe(true);
  });

  it('descarta una solicitud que no viene del agente del enlace (modo auth)', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const otro = await hpkeNuevo();
    const s: Solicitud = {
      id: azar(16), tipo: 'desbloquear', detalle: '{}', quien: 'cli@x', pkEfimera: otro.publica, creada: Date.now(), vence: Date.now() + 300_000,
    };
    const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), otro.par, infoRelevo('solicitud'), vacio, codificarSolicitud(s));
    await agente.dejar(j.buzonTel as string, { t: 'solicitud', enc: b64u(c.enc), ct: b64u(c.ct) });
    // y una sellada como "estado" no abre como solicitud
    const d = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('estado'), vacio, codificarSolicitud(s));
    await agente.dejar(j.buzonTel as string, { t: 'solicitud', enc: b64u(d.enc), ct: b64u(d.ct) });
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.solicitudes()).toEqual([]);
  });

  it('resuelta quita la solicitud de la lista', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const { s } = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    await tel.recibir(0);
    await agente.dejar(j.buzonTel as string, { t: 'resuelta', id: b64u(s.id) });
    expect(await tel.recibir(0)).toEqual([{ t: 'resuelta', id: b64u(s.id) }]);
    expect(await tel.solicitudes()).toEqual([]);
    expect(await tel.aprobar(b64u(s.id))).toBe('no-esta');
  });

  it('no vuelve a mostrar una solicitud que ya aprobo, rechazo o se resolvio (el relevo la repite)', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const a = await mandarSolicitud(agente, j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    const b = await mandarSolicitud(agente, j, 'permiso', { alias: 'b', tipo: 'mysql', destino: 'd' });
    const c = await mandarSolicitud(agente, j, 'permiso', { alias: 'c', tipo: 'mysql', destino: 'd' });
    expect(await tel.recibir(0)).toHaveLength(3);
    expect(await tel.aprobar(b64u(a.s.id))).toBe('ok');
    expect(await tel.rechazar(b64u(b.s.id))).toBe('ok');
    await agente.dejar(j.buzonTel as string, { t: 'resuelta', id: b64u(c.s.id) });
    expect(await tel.recibir(0)).toEqual([{ t: 'resuelta', id: b64u(c.s.id) }]);
    // el relevo vuelve a entregar las tres
    for (const x of [a, b, c]) await agente.dejar(j.buzonTel as string, x.cuerpo);
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.solicitudes()).toEqual([]);
    // una nueva si se muestra
    const d = await mandarSolicitud(agente, j, 'permiso', { alias: 'd', tipo: 'mysql', destino: 'd' });
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(d.s.id) }]);
  });

  it('bloquear y revocar van firmados por la llave de lectura, con ts creciente', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    await tel.bloquear();
    await tel.revocar('prod-db');
    const ms = await agente.leer();
    expect(ms.map((m) => m.t)).toEqual(['bloquear', 'revocar']);
    const b = await agente.abrir(ms[0]!);
    const r = await agente.abrir(ms[1]!);
    expect(Object.keys(b)).toEqual(['t', 'ts', 'firmaLectura']);
    expect(Object.keys(r)).toEqual(['t', 'alias', 'ts', 'firmaLectura']);
    expect(r.ts as number).toBeGreaterThan(b.ts as number);
    const pk = deB64u(j.pkLecturaP256 as string);
    const ok = (m: Record<string, unknown>, t: 'bloquear' | 'revocar', alias: string) =>
      p256.verify(deB64u(m.firmaLectura as string), bytesControl(t, alias, m.ts as number), pk, { prehash: true, format: 'compact', lowS: false });
    expect(ok(b, 'bloquear', '')).toBe(true);
    expect(ok(r, 'revocar', 'prod-db')).toBe(true);
    expect(ok(r, 'revocar', 'otro')).toBe(false);
  });

  it('estado: lo guarda tal cual lo manda el agente', async () => {
    const { agente, tel, j } = await emparejados();
    await tel.recibir(0);
    const texto = '{"t":"estado","desbloqueada":true,"permisos":[{"alias":"prod-db","vence":"2026-12-17T08:00:00.000Z"}]}';
    const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('estado'), vacio, utf8(texto));
    await agente.dejar(j.buzonTel as string, { t: 'estado', enc: b64u(c.enc), ct: b64u(c.ct) });
    expect(await tel.recibir(0)).toEqual([{ t: 'estado' }]);
    const e = await tel.estado();
    expect(e?.desbloqueada).toBe(true);
    expect(e?.permisos).toEqual([{ alias: 'prod-db', vence: '2026-12-17T08:00:00.000Z' }]);
  });

  it('generada: se guarda cifrada y se lee solo tras una huella', async () => {
    const { agente, tel, j, cred } = await emparejados();
    await tel.recibir(0);
    const id = azar(16);
    const c = await hpkeSellarAuth(deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('generada', id), vacio, utf8('Clave-De-24-Caracteres!!'));
    await agente.dejar(j.buzonTel as string, { t: 'generada', id: b64u(id), enc: b64u(c.enc), ct: b64u(c.ct) });
    expect(await tel.recibir(0)).toEqual([{ t: 'generada', id: b64u(id) }]);
    expect((await tel.generadas()).map((g) => g.id)).toEqual([b64u(id)]);
    const antes = cred.registro.gets.length;
    expect(await tel.verGenerada(b64u(id))).toBe('Clave-De-24-Caracteres!!');
    expect(cred.registro.gets.length).toBe(antes + 1);
  });

  it('registra su buzon (firmado) la primera vez que lee: el relevo borra los que no se leen en 30 dias', async () => {
    const { almacen, cred, j } = await emparejados();
    const altas: Array<{ firma: string | null }> = [];
    const espia: typeof fetch = (url, init) => {
      if (String(url).endsWith('/api/buzon') && init?.method === 'POST') altas.push({ firma: new Headers(init.headers).get('x-santo-firma') });
      return fetch(url, init);
    };
    // otro Telefono sobre el mismo almacen: como la app al abrirse
    const otro = new Telefono({ almacen, credenciales: cred.c, base, fetch: espia });
    await otro.recibir(0);
    await otro.recibir(0);
    expect(altas).toHaveLength(1);
    expect(altas[0]!.firma).toMatch(/^[0-9]+\.[A-Za-z0-9_-]{86}$/);
    // el buzon sigue siendo el mismo
    expect((await otro.datosPublicos())?.buzonTel).toBe(j.buzonTel);
  });

  it('volver a emparejar no borra el emparejamiento anterior hasta que llega la K_tel nueva', async () => {
    const { tel, almacen, j, agente } = await emparejados();
    await tel.recibir(0);
    expect(await tel.fase()).toBe('listo');
    const viejo = j.buzonTel as string;
    // un segundo emparejamiento con otro agente
    const otroAgente = await agenteNuevo();
    const idSesion = azar(16);
    const enlace = await otroAgente.enlace(idSesion);
    await tel.emparejar(leerEnlace(enlace), 'x');
    expect(await tel.fase()).toBe('esperando-ktel');
    // el anterior sigue: su buzon existe y sus datos estan apartados
    expect(await agente.probar(viejo)).toBe(202);
    expect(await almacen.leer('telAnterior')).toBeDefined();
    // llega la K_tel nueva: ahora si se borra el anterior (y su buzon)
    const [m] = await otroAgente.leer();
    const jn = await otroAgente.abrir(m!);
    const ktel = azar(32);
    const sobre = await hpkeSellarAuth(deB64u(jn.pkEntregaX25519 as string), otroAgente.par, infoRelevo('ktel', concatenar(idSesion, utf8('nuevoIdTel1'))), vacio, ktel);
    await otroAgente.aceptar(jn);
    await otroAgente.dejar(jn.buzonTel as string, { t: 'ktel', sesion: b64u(idSesion), idTel: 'nuevoIdTel1', enc: b64u(sobre.enc), ct: b64u(sobre.ct) });
    expect(await tel.recibir(0)).toEqual([{ t: 'emparejado' }]);
    expect(await tel.fase()).toBe('listo');
    expect((await tel.datosPublicos())?.idTel).toBe('nuevoIdTel1');
    expect(await almacen.leer('telAnterior')).toBeUndefined();
    await vi.waitFor(async () => expect(await agente.probar(viejo)).toBe(404));
  });

  it('al emparejar de nuevo sin desconectar se olvida la puerta del emparejamiento anterior', async () => {
    const { tel, almacen } = await emparejados();
    await tel.recibir(0);
    await almacen.guardar('avisosPuerta', [{ clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora: new Date().toISOString(), recibido: 1 }]);
    await tel.guardarEquipoCache({ hora: 1, personas: [{ id: 'p1', nombre: 'Ana' }] });
    expect(await tel.puertaVista()).toBe(true);
    const otroAgente = await agenteNuevo();
    const idSesion = azar(16);
    await tel.emparejar(leerEnlace(await otroAgente.enlace(idSesion)), 'x');
    // todavia no se confirmo: si falla, vuelve el anterior con su puerta
    expect(await tel.puertaVista()).toBe(true);
    const [m] = await otroAgente.leer();
    const jn = await otroAgente.abrir(m!);
    const sobre = await hpkeSellarAuth(deB64u(jn.pkEntregaX25519 as string), otroAgente.par, infoRelevo('ktel', concatenar(idSesion, utf8('nuevoIdTel1'))), vacio, azar(32));
    await otroAgente.aceptar(jn);
    await otroAgente.dejar(jn.buzonTel as string, { t: 'ktel', sesion: b64u(idSesion), idTel: 'nuevoIdTel1', enc: b64u(sobre.enc), ct: b64u(sobre.ct) });
    expect(await tel.recibir(0)).toEqual([{ t: 'emparejado' }]);
    expect(await tel.puertaVista()).toBe(false);
  });

  it('si al volver a emparejar falla la creacion del buzon nuevo, el emparejamiento anterior sigue intacto', async () => {
    const { tel } = await emparejados();
    await tel.recibir(0);
    expect(await tel.fase()).toBe('listo');
    const otroAgente = await agenteNuevo();
    const enlace = await otroAgente.enlace();
    const real = globalThis.fetch;
    const espia = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) => {
      if (init?.method === 'POST' && String(u).endsWith('/api/buzon')) return new Response('{"error":"x"}', { status: 429 });
      return real(u as RequestInfo, init);
    });
    try {
      await expect(tel.emparejar(leerEnlace(enlace), 'x')).rejects.toThrow();
    } finally {
      espia.mockRestore();
    }
    // sigue emparejado con el de antes y puede leer su buzon
    expect(await tel.fase()).toBe('listo');
    await tel.recibir(0);
  });

  it('si el emparejamiento nuevo no se confirma en 10 minutos, vuelve el anterior', async () => {
    const { tel: primero, almacen, cred, j, idTel } = await emparejados();
    await primero.recibir(0);
    const reloj = { t: Date.now() };
    const tel = new Telefono({ almacen, credenciales: cred.c, base, reloj: () => reloj.t });
    const otroAgente = await agenteNuevo();
    await tel.emparejar(leerEnlace(await otroAgente.enlace()), 'x');
    expect(await tel.fase()).toBe('esperando-ktel');
    // el codigo no coincidio: el agente nunca manda K_tel
    reloj.t += 10 * 60_000 + 1;
    expect(await tel.fase()).toBe('listo');
    expect(await tel.datosPublicos()).toEqual({ idTel, buzonTel: j.buzonTel });
    expect(await almacen.leer('telAnterior')).toBeUndefined();
  });

  it('activa los avisos con la suscripcion firmada', async () => {
    const { tel } = await emparejados();
    expect(await tel.vapid()).toBe('VAPIDPUB');
    await tel.activarAvisos({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: 'y' } });
  });
});

describe('la puerta vista', () => {
  it('puertaVista es false hasta anotarla, y olvidar el telefono la borra', async () => {
    const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c });
    expect(await tel.puertaVista()).toBe(false);
    await tel.anotarPuerta();
    expect(await tel.puertaVista()).toBe(true);
    await tel.olvidar();
    expect(await tel.puertaVista()).toBe(false);
  });

  it('un aviso de la puerta ya guardado prueba que hay puerta, aunque luego se descarte', async () => {
    const almacen = new AlmacenMemoria();
    const tel = new Telefono({ almacen, credenciales: credencialesFalsas().c });
    await almacen.guardar('avisosPuerta', [{ clase: 'ritmo', persona: 'Ana', sistema: 'Panel', hora: new Date().toISOString(), recibido: 1 }]);
    expect(await tel.puertaVista()).toBe(true);
    await tel.descartarAvisosPuerta();
    expect(await tel.puertaVista()).toBe(true);
  });

  it('un equipo leido antes con alguien dentro prueba que hay puerta', async () => {
    const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c });
    await tel.guardarEquipoCache({ hora: 1, personas: [] });
    expect(await tel.puertaVista()).toBe(false);
    await tel.guardarEquipoCache({ hora: 2, personas: [{ id: 'p1', nombre: 'Ana' }] });
    expect(await tel.puertaVista()).toBe(true);
    // queda anotada: no depende de que el equipo guardado siga ahi
    await tel.guardarEquipoCache({ hora: 3, personas: [] });
    expect(await tel.puertaVista()).toBe(true);
  });
});

// ---------- cancelar una conexion a medias ----------

describe('cancelar una conexion a medias', () => {
  /** El servidor acepta el codigo del intento: deja la K_tel en su buzon. */
  async function contestar(agente: Agente, idSesion: Bytes, idTel: string): Promise<void> {
    const [m] = await agente.leer();
    const j = await agente.abrir(m!);
    const s = await hpkeSellarAuth(
      deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('ktel', concatenar(idSesion, utf8(idTel))), vacio, azar(32),
    );
    await agente.aceptar(j);
    await agente.dejar(j.buzonTel as string, { t: 'ktel', sesion: b64u(idSesion), idTel, enc: b64u(s.enc), ct: b64u(s.ct) });
  }

  async function intentar(tel: Telefono) {
    const agente = await agenteNuevo();
    const idSesion = azar(16);
    await tel.emparejar(leerEnlace(await agente.enlace(idSesion)), 'x');
    return { agente, idSesion, buzon: (await tel.datosPublicos())!.buzonTel };
  }

  async function nuevoAMedias(fetchPropio?: typeof fetch) {
    const almacen = new AlmacenMemoria();
    const cred = credencialesFalsas();
    const tel = new Telefono({ almacen, credenciales: cred.c, base, ...(fetchPropio ? { fetch: fetchPropio } : {}) });
    return { almacen, cred, tel, ...(await intentar(tel)) };
  }

  /** Conectado y, encima, otro intento sin contestar. */
  async function conectadoAMedias() {
    const e = await emparejados();
    await e.tel.recibir(0);
    expect(await e.tel.fase()).toBe('listo');
    return { ...e, intento: await intentar(e.tel) };
  }

  const nadaDelIntento = async (almacen: AlmacenMemoria) => {
    expect(await almacen.leer('telAnterior')).toBeUndefined();
    expect(await almacen.leer('ktelPendiente')).toBeUndefined();
  };

  it('en un telefono nuevo queda sin conectar y el buzon del intento se borra', async () => {
    const { tel, almacen, agente, buzon } = await nuevoAMedias();
    await tel.cancelarConexion();
    expect(await tel.fase()).toBe('nuevo');
    expect(await tel.hayConexion()).toBe(false);
    expect(await almacen.leer('tel')).toBeUndefined();
    await nadaDelIntento(almacen);
    await vi.waitFor(async () => expect(await agente.probar(buzon)).toBe(404));
  });

  it('en un telefono que ya estaba conectado, la conexion anterior vuelve a servir enseguida', async () => {
    const { tel, almacen, agente, j, idTel, intento } = await conectadoAMedias();
    expect(await tel.fase()).toBe('esperando-ktel');
    expect(await tel.hayConexion()).toBe(true);
    await tel.cancelarConexion();
    expect(await tel.fase()).toBe('listo');
    expect((await tel.datosPublicos())?.idTel).toBe(idTel);
    await nadaDelIntento(almacen);
    await vi.waitFor(async () => expect(await intento.agente.probar(intento.buzon)).toBe(404));
    const { s } = await mandarSolicitud(agente, j, 'uso', { alias: 'x', tipo: 'mysql', destino: 'd' });
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
  });

  it('sin nada a medias no cambia nada', async () => {
    const vacio_ = new AlmacenMemoria();
    const nuevo = new Telefono({ almacen: vacio_, credenciales: credencialesFalsas().c, base });
    await nuevo.cancelarConexion();
    expect(await nuevo.fase()).toBe('nuevo');

    const { tel, almacen, j, agente } = await emparejados();
    await tel.recibir(0);
    const antes = await almacen.leer('tel');
    await tel.cancelarConexion();
    expect(await almacen.leer('tel')).toEqual(antes);
    expect(await tel.fase()).toBe('listo');
    expect(await agente.probar(j.buzonTel as string)).toBe(202);
  });

  it('con la respuesta ya recibida y sin guardar la llave, tambien se deshace', async () => {
    const { almacen, cred, agente, idSesion, tel } = await nuevoAMedias();
    await contestar(agente, idSesion, 'idTel000001');
    // la app se volvio a abrir: sin la llave de la huella en memoria
    const otro = new Telefono({ almacen, credenciales: cred.c, base });
    expect(await otro.recibir(0)).toEqual([{ t: 'falta-huella' }]);
    expect(await otro.hayConexion()).toBe(false);
    await otro.cancelarConexion();
    expect(await otro.fase()).toBe('nuevo');
    await nadaDelIntento(almacen);
    expect(await tel.fase()).toBe('nuevo');
  });

  it('cancelar mientras se pone la huella del paso 3: la huella no revive el intento', async () => {
    const { almacen, cred, agente, idSesion } = await nuevoAMedias();
    await contestar(agente, idSesion, 'idTel000002');
    let durante: () => Promise<void> = async () => undefined;
    const credenciales: Credenciales = { create: (o) => cred.c.create(o), get: async (o) => (await durante(), cred.c.get(o)) };
    const otro = new Telefono({ almacen, credenciales, base });
    expect(await otro.recibir(0)).toEqual([{ t: 'falta-huella' }]);
    durante = () => otro.cancelarConexion();
    await expect(otro.terminarEmparejo()).rejects.toThrow('Este intento de conexión ya se canceló.');
    expect(await otro.fase()).toBe('nuevo');
    await nadaDelIntento(almacen);
  });

  it('se cancela con la respuesta en camino: sigue cancelada', async () => {
    let antesDeEntregar: (() => Promise<void>) | null = null;
    const espia: typeof fetch = async (u, init) => {
      const r = await fetch(u, init);
      if (String(u).includes('/mensajes?') && antesDeEntregar) await antesDeEntregar();
      return r;
    };
    const { tel, almacen, agente, idSesion } = await nuevoAMedias(espia);
    await contestar(agente, idSesion, 'idTel000003');
    antesDeEntregar = () => tel.cancelarConexion();
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.fase()).toBe('nuevo');
    await nadaDelIntento(almacen);
  });

  it('la respuesta y cancelar a la vez: queda la nueva o la anterior, nunca a medias ni ninguna', async () => {
    for (const ms of [0, 0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 8, 10, 15, 25]) {
      const { tel, almacen, idTel, intento } = await conectadoAMedias();
      await contestar(intento.agente, intento.idSesion, 'idTel000004');
      // si cancelar gano antes de que la lectura llegara al relevo, ese buzon ya no existe y la rechaza
      const leer = tel.recibir(0).catch((e) => expect(e).toMatchObject({ name: 'ErrorRelevo', estado: 401 }));
      await new Promise((ok) => setTimeout(ok, ms));
      await tel.cancelarConexion();
      await leer;
      expect(await tel.fase()).toBe('listo');
      expect([idTel, 'idTel000004']).toContain((await tel.datosPublicos())?.idTel);
      await nadaDelIntento(almacen);
    }
  });

  it('si la respuesta llego primero, cancelar ya no toca la conexion nueva', async () => {
    const { tel, intento } = await conectadoAMedias();
    await contestar(intento.agente, intento.idSesion, 'idTel000005');
    expect(await tel.recibir(0)).toEqual([{ t: 'emparejado' }]);
    await tel.cancelarConexion();
    expect(await tel.fase()).toBe('listo');
    expect((await tel.datosPublicos())?.idTel).toBe('idTel000005');
  });

  it('con la red colgada, cancelar termina igual y repone la conexion anterior', async () => {
    const { tel: primero, almacen, cred, idTel } = await emparejados();
    await primero.recibir(0);
    let borrados = 0;
    const colgada: typeof fetch = (u, init) => {
      if (init?.method !== 'DELETE') return fetch(u, init);
      borrados++;
      return new Promise(() => undefined);
    };
    const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: colgada });
    await intentar(tel);
    await tel.cancelarConexion();
    expect(await tel.fase()).toBe('listo');
    expect((await tel.datosPublicos())?.idTel).toBe(idTel);
    await nadaDelIntento(almacen);
    await vi.waitFor(() => expect(borrados).toBe(1));
    // tampoco frena a quien empieza otro encima de uno a medias
    await intentar(tel);
    await intentar(tel);
    expect(await tel.fase()).toBe('esperando-ktel');
  });

  /** Un almacen que deja de escribir (la app se cerro) despues de `quedan` escrituras. */
  class AlmacenQueMuere extends AlmacenMemoria {
    quedan = Infinity;
    private gastar(): void {
      if (this.quedan-- <= 0) throw new Error('se cerro la app');
    }
    override async guardar(clave: string, valor: unknown): Promise<void> {
      this.gastar();
      await super.guardar(clave, valor);
    }
    override async borrar(clave: string): Promise<void> {
      this.gastar();
      await super.borrar(clave);
    }
  }

  it.each([false, true])('si la app muere en cualquier escritura al empezar, la conexion anterior vuelve (con otro a medias: %s)', async (otroAntes) => {
    let completo = false;
    for (let n = 0; !completo; n++) {
      expect(n).toBeLessThan(10);
      const { tel: primero, almacen, cred, idTel } = await emparejados();
      await primero.recibir(0);
      const muere = new AlmacenQueMuere();
      for (const k of ['tel', 'aparato']) await muere.guardar(k, await almacen.leer(k));
      const tel = new Telefono({ almacen: muere, credenciales: cred.c, base });
      if (otroAntes) await intentar(tel);
      const agente = await agenteNuevo();
      muere.quedan = n;
      completo = await tel.emparejar(leerEnlace(await agente.enlace()), 'x').then(() => true, () => false);
      muere.quedan = Infinity;
      // la app se vuelve a abrir
      const otra = new Telefono({ almacen: muere, credenciales: cred.c, base });
      expect(await otra.fase(), `escritura ${n}`).not.toBe('nuevo');
      await otra.cancelarConexion();
      expect(await otra.fase(), `escritura ${n}`).toBe('listo');
      expect((await otra.datosPublicos())?.idTel).toBe(idTel);
    }
  });
});

// ---------- una sola respuesta por solicitud ----------

describe('desconectar y reponer', () => {
  it('con la red colgada, desconectar termina igual, borra lo local y pide borrar los dos buzones', async () => {
    const { tel: primero, almacen, cred } = await emparejados();
    await primero.recibir(0);
    await almacen.guardar('telAnterior', await almacen.leer('tel'));
    let borrados = 0;
    const colgada: typeof fetch = (u, init) => {
      if (init?.method !== 'DELETE') return fetch(u, init);
      borrados++;
      return new Promise(() => undefined);
    };
    const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: colgada });
    await tel.olvidar();
    expect(await tel.fase()).toBe('nuevo');
    for (const k of CLAVES_TELEFONO) expect(await almacen.leer(k), k).toBeUndefined();
    await vi.waitFor(() => expect(borrados).toBe(2));
  });

  it('al arrancar, una conexion que quedo apartada y sin nada en su sitio vuelve', async () => {
    const { tel: primero, almacen, cred, idTel } = await emparejados();
    await primero.recibir(0);
    await almacen.guardar('telAnterior', await almacen.leer('tel'));
    await almacen.borrar('tel');
    const tel = new Telefono({ almacen, credenciales: cred.c, base });
    expect(await tel.fase()).toBe('listo');
    expect((await tel.datosPublicos())?.idTel).toBe(idTel);
    expect(await almacen.leer('telAnterior')).toBeUndefined();
  });
});

/** Candado compartido, como Web Locks entre dos ventanas. */
function candadoCompartido(): Candado {
  let cola: Promise<unknown> = Promise.resolve();
  return (_n, f) => {
    const p = cola.then(f, f);
    cola = p.catch(() => undefined);
    return p;
  };
}

describe('acusar despues de guardar', () => {
  const DETALLE = { alias: 'a', tipo: 'mysql', destino: 'd' };
  type Marcas = Record<string, { epoca: string; hasta: number }>;

  /** Una red que anota lecturas, acuses y altas, y a la que se le puede cambiar la respuesta. */
  function redAnotada() {
    const red: {
      lecturas: number;
      altas: number;
      acuses: Array<{ epoca: string; hasta: number }>;
      /** lo que contesta al acuse en vez del relevo */
      alAcusar: (() => Promise<Response>) | null;
      /** lo que entrega en vez del relevo */
      entrega: object | null;
      antesDeEntregar: (() => Promise<void>) | null;
      f: typeof fetch;
    } = {
      lecturas: 0,
      altas: 0,
      acuses: [],
      alAcusar: null,
      entrega: null,
      antesDeEntregar: null,
      f: async (u, init) => {
        const url = String(u);
        if (url.endsWith('/acuse')) {
          red.acuses.push(JSON.parse(new TextDecoder().decode(init!.body as ArrayBuffer)));
          return red.alAcusar ? red.alAcusar() : fetch(u, init);
        }
        if (url.endsWith('/api/buzon')) red.altas++;
        if (!url.includes('/mensajes?')) return fetch(u, init);
        red.lecturas++;
        if (red.entrega) return new Response(JSON.stringify(red.entrega), { status: 200 });
        const r = await fetch(u, init);
        await red.antesDeEntregar?.();
        return r;
      },
    };
    return red;
  }
  const sinRed = () => Promise.reject(new TypeError('sin red'));
  const contesta = (n: number) => async () => new Response(n === 204 ? null : '{}', { status: n });

  const clienteDe = (t: DatosTel) => new ClienteRelevo({ base, buzon: t.buzonTel, firmar: (m) => firmarP256(t.lecturaP256.privateKey, m) });
  /** Lo que el relevo tiene guardado para ese telefono, sin borrarlo. */
  const enElRelevo = (t: DatosTel) => clienteDe(t).recibir(0);

  /** Como IndexedDB: cada lectura da una copia y tarda un poco. `falla` decide que escritura no se puede hacer. */
  class AlmacenDeVentanas extends AlmacenMemoria {
    falla: ((clave: string, valor: unknown) => boolean) | null = null;
    private copia<T>(v: T): T {
      return Array.isArray(v) ? (v.map((x) => this.copia(x)) as T) : v && Object.getPrototypeOf(v) === Object.prototype ? ({ ...v }) : v;
    }
    override async leer<T>(clave: string): Promise<T | undefined> {
      await new Promise((ok) => setTimeout(ok, 1));
      return this.copia(await super.leer<T>(clave));
    }
    override async guardar(clave: string, valor: unknown): Promise<void> {
      await new Promise((ok) => setTimeout(ok, 1));
      if (this.falla?.(clave, valor)) throw new DOMException('sin espacio', 'QuotaExceededError');
      await super.guardar(clave, this.copia(valor));
    }
  }

  /** Un telefono conectado, con su buzon vacio y la red anotada. `abrir` es otra ventana de la misma app. */
  async function conectado() {
    const { almacen: original, ...e } = { ...(await emparejados()) };
    await e.tel.recibir(0);
    const almacen = new AlmacenDeVentanas();
    for (const k of CLAVES_TELEFONO) {
      const v = await original.leer(k);
      if (v !== undefined) await almacen.guardar(k, v);
    }
    const datos = (await almacen.leer<DatosTel>('tel'))!;
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
    const red = redAnotada();
    const candado = candadoCompartido();
    const abrir = (f = red.f) => new Telefono({ almacen, credenciales: e.cred.c, base, fetch: f, candado });
    const marcas = async () => (await almacen.leer<Marcas>('leidoBuzon')) ?? {};
    return { ...e, almacen, red, abrir, datos, tel: abrir(), buzon: datos.buzonTel, marcas };
  }

  it('un acuse cortado no esconde la solicitud', async () => {
    const { agente, j, tel, red, datos } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = sinRed;
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    expect(red.lecturas).toBe(1);
    // se repite antes de leer; si vuelve a fallar no se lee
    await expect(tel.recibir(0)).rejects.toMatchObject({ name: 'ErrorRelevo', estado: 0 });
    expect(red.acuses).toHaveLength(2);
    for (const n of [429, 503]) {
      red.alAcusar = contesta(n);
      await expect(tel.recibir(0)).rejects.toMatchObject({ estado: n });
    }
    expect(red.lecturas).toBe(1);
    expect((await enElRelevo(datos)).mensajes).toHaveLength(1);
    red.alAcusar = null;
    expect(await tel.recibir(0)).toEqual([]);
    expect(red.lecturas).toBe(2);
    expect((await enElRelevo(datos)).mensajes).toEqual([]);
    expect(await tel.solicitudes()).toHaveLength(1);
    // cerrado: no se acusa otra vez
    const n = red.acuses.length;
    await tel.recibir(0);
    expect(red.acuses).toHaveLength(n);
  });

  it('la lectura no espera su acuse, y la siguiente si', async () => {
    const { agente, j, tel, red } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    let soltar: (r: Response) => void = () => undefined;
    red.alAcusar = () => new Promise((ok) => (soltar = ok));
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    const otra = tel.recibir(0);
    await new Promise((ok) => setTimeout(ok, 50));
    expect(red.lecturas).toBe(1);
    soltar(new Response(null, { status: 204 }));
    await otra;
    expect(red.lecturas).toBe(2);
  });

  it('un acuse colgado se da por fallido a los 15 segundos', async () => {
    const colgada: typeof fetch = (_u, init) =>
      new Promise((_ok, mal) => init!.signal!.addEventListener('abort', () => mal(new Error('cortado'))));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const c = new ClienteRelevo({ base, buzon: 'x', firmar: async () => new Uint8Array(64), fetch: colgada });
      const p = c.acusar('AAAAAAAAAAA', 1).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await p).toMatchObject({ name: 'ErrorRelevo', estado: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([400, 409])('un acuse que fallo y al repetirlo recibe %i se da por cerrado', async (n) => {
    const { agente, j, tel, red } = await conectado();
    await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = sinRed;
    await tel.recibir(0);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    red.alAcusar = contesta(n);
    red.entrega = { epoca: '', mensajes: [] };
    expect(await tel.recibir(0)).toEqual([]);
    expect(red.acuses).toHaveLength(2);
    await tel.recibir(0);
    expect(red.acuses).toHaveLength(2);
    expect(red.altas).toBe(1);
  });

  it('el relevo pierde el buzon con un acuse pendiente: la lectura siguiente se registra y sigue', async () => {
    const { agente, j, tel, red, datos, buzon, marcas } = await conectado();
    await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = sinRed;
    expect(await tel.recibir(0)).toHaveLength(1);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    const antes = (await marcas())[buzon]!;
    await clienteDe(datos).borrar();
    red.alAcusar = null;
    expect(red.altas).toBe(1);
    expect(await tel.recibir(0)).toEqual([]);
    expect(red.altas).toBe(2);
    // buzon nuevo: otra epoca, y n = 1 vuelve a valer
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    const marca = (await marcas())[buzon]!;
    expect(marca.epoca).not.toBe(antes.epoca);
    expect(marca.hasta).toBe(1);
  });

  it('lo ya visto se acusa igual', async () => {
    const { agente, j, tel, abrir, red, datos } = await conectado();
    await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = sinRed;
    await tel.recibir(0);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    red.alAcusar = null;
    // la app se volvio a abrir: no recuerda el acuse, pero si la marca
    expect(await abrir().recibir(0)).toEqual([]);
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
    expect(red.acuses).toHaveLength(2);
    expect(red.acuses[1]).toEqual(red.acuses[0]);
  });

  it('la marca se guarda por buzon y solo sube', async () => {
    const { tel, red, buzon, marcas } = await conectado();
    const basura = (...ns: number[]) => ns.map((n) => ({ n, cuerpo: { t: 'x' } }));
    red.alAcusar = contesta(204);
    red.entrega = { epoca: 'AAAAAAAAAAA', mensajes: basura(7) };
    await tel.recibir(0);
    expect((await marcas())[buzon]).toEqual({ epoca: 'AAAAAAAAAAA', hasta: 7 });
    red.entrega = { epoca: 'AAAAAAAAAAA', mensajes: basura(6, 7) };
    await tel.recibir(0);
    expect((await marcas())[buzon]).toEqual({ epoca: 'AAAAAAAAAAA', hasta: 7 });

    // un intento nuevo lleva la suya sin tocar la de la conexion apartada
    const otro = await agenteNuevo();
    await tel.emparejar(leerEnlace(await otro.enlace()), 'x');
    const intento = (await tel.datosPublicos())!.buzonTel;
    red.entrega = { epoca: 'BBBBBBBBBBB', mensajes: basura(1) };
    await tel.recibir(0);
    expect(await marcas()).toEqual({ [buzon]: { epoca: 'AAAAAAAAAAA', hasta: 7 }, [intento]: { epoca: 'BBBBBBBBBBB', hasta: 1 } });

    // al cancelarlo, la suya se quita con la escritura siguiente
    await tel.cancelarConexion();
    red.entrega = { epoca: 'AAAAAAAAAAA', mensajes: basura(8) };
    await tel.recibir(0);
    expect(await marcas()).toEqual({ [buzon]: { epoca: 'AAAAAAAAAAA', hasta: 8 } });
  });

  it('una lectura vieja que llega tarde no baja la marca ni repite lo ya mostrado', async () => {
    const { agente, j, tel, red, buzon, marcas } = await conectado();
    const generada = async () => {
      const id = azar(16);
      const c = await hpkeSellarAuth(deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('generada', id), vacio, utf8('x'));
      await agente.dejar(buzon, { t: 'generada', id: b64u(id), enc: b64u(c.enc), ct: b64u(c.ct) });
      return b64u(id);
    };
    const una = await generada();
    let soltar: () => void = () => undefined;
    red.antesDeEntregar = () => {
      red.antesDeEntregar = null;
      return new Promise<void>((ok) => (soltar = ok));
    };
    const tarde = tel.recibir(0);
    await vi.waitFor(() => expect(red.antesDeEntregar).toBeNull());
    const dos = await generada();
    expect(await tel.recibir(0)).toEqual([{ t: 'generada', id: una }, { t: 'generada', id: dos }]);
    const marca = (await marcas())[buzon];
    await tel.olvidarGenerada(una);
    soltar();
    expect(await tarde).toEqual([]);
    expect(await tel.generadas()).toMatchObject([{ id: dos }]);
    expect((await marcas())[buzon]).toEqual(marca);
  });

  it('si la numeracion retrocede en la misma epoca, se muestra lo nuevo y se acusa lo recibido, no la marca', async () => {
    const { agente, j, tel, red, almacen, datos, buzon, marcas } = await conectado();
    await agente.dejar(buzon, { t: 'x' });
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    const { epoca, mensajes } = await enElRelevo(datos);
    red.alAcusar = contesta(204);
    red.entrega = { epoca, mensajes: mensajes.map((m, i) => ({ n: i + 1, cuerpo: m.cuerpo })) };
    await almacen.guardar('leidoBuzon', { [buzon]: { epoca, hasta: 40 } });
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    await vi.waitFor(() => expect(red.acuses).toEqual([{ epoca, hasta: 2 }]));
    expect((await marcas())[buzon]).toEqual({ epoca, hasta: 2 });
  });

  it('si cambia la conexion a mitad de lectura, no se marca ni se acusa', async () => {
    const { agente, j, tel, red, datos, buzon, marcas } = await conectado();
    const marca = (await marcas())[buzon];
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    const otro = await agenteNuevo();
    red.antesDeEntregar = async () => {
      red.antesDeEntregar = null;
      await tel.emparejar(leerEnlace(await otro.enlace()), 'x');
    };
    expect(await tel.recibir(0)).toEqual([]);
    expect((await marcas())[buzon]).toEqual(marca);
    expect((await enElRelevo(datos)).mensajes).toHaveLength(1);
    expect(red.acuses).toEqual([]);
    await tel.cancelarConexion();
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
  });

  it('una generada que ya se olvido no reaparece', async () => {
    const { agente, j, tel, abrir, red } = await conectado();
    const id = azar(16);
    const c = await hpkeSellarAuth(deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('generada', id), vacio, utf8('x'));
    await agente.dejar(j.buzonTel as string, { t: 'generada', id: b64u(id), enc: b64u(c.enc), ct: b64u(c.ct) });
    red.alAcusar = sinRed;
    expect(await tel.recibir(0)).toEqual([{ t: 'generada', id: b64u(id) }]);
    await tel.olvidarGenerada(b64u(id));
    const otra = abrir();
    expect(await otra.recibir(0)).toEqual([]);
    expect(await otra.generadas()).toEqual([]);
  });

  it('un mensaje que no abre se descarta y se acusa', async () => {
    const { agente, j, tel, datos, buzon } = await conectado();
    await agente.dejar(buzon, { t: 'algo-que-no-existe' });
    await agente.dejar(buzon, { t: 'solicitud', enc: b64u(azar(32)), ct: b64u(azar(64)) });
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    await agente.dejar(buzon, { t: 'estado', enc: b64u(azar(32)), ct: b64u(azar(64)) });
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
  });

  it.each([undefined, '', 'corta', 'AAAAAAAAAA=', 'A'.repeat(12), 5])('con mensajes y una epoca mala (%s) la lectura falla: nada se procesa ni se acusa', async (epoca) => {
    const { agente, j, tel, red, datos, marcas } = await conectado();
    const antes = await marcas();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.entrega = { epoca, mensajes: (await enElRelevo(datos)).mensajes };
    await expect(tel.recibir(0)).rejects.toMatchObject({ name: 'ErrorRelevo' });
    expect(await tel.solicitudes()).toEqual([]);
    expect(await marcas()).toEqual(antes);
    expect(red.acuses).toEqual([]);
    red.entrega = null;
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
  });

  it.each([400, 403, 406])('con el acuse siempre en %i, lo ya visto hace pausa y lo nuevo se muestra en la primera lectura', async (n) => {
    const { agente, j, tel, red, datos } = await conectado();
    const una = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = contesta(n);
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(una.s.id) }]);
    for (let i = 0; i < 2; i++) await expect(tel.recibir(0)).rejects.toMatchObject({ name: 'ErrorRelevo', estado: n });
    const otra = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(otra.s.id) }]);
    await expect(tel.recibir(0)).rejects.toMatchObject({ estado: n });
    // vuelve a funcionar: el acuse que sale con esta lectura vacia el buzon, y un 204 olvida el fallo
    await vi.waitFor(() => expect(red.acuses).toHaveLength(5));
    const lote = await enElRelevo(datos);
    red.alAcusar = null;
    await expect(tel.recibir(0)).rejects.toMatchObject({ estado: n });
    // aunque vuelva a llegar lo mismo, ya no hace pausa
    red.entrega = lote;
    expect(await tel.recibir(0)).toEqual([]);
  });

  it('un r-panel ya visto que no se puede acusar tambien hace pausa', async () => {
    const { agente, j, tel, red, buzon } = await conectado();
    const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo('r-panel'), vacio, utf8('{"t":"r-panel","ts":1,"ok":true,"datos":1}'));
    await agente.dejar(buzon, { t: 'r-panel', enc: b64u(c.enc), ct: b64u(c.ct) });
    red.alAcusar = contesta(403);
    expect(await tel.recibir(0)).toEqual([]);
    await expect(tel.recibir(0)).rejects.toMatchObject({ estado: 403 });
  });

  it('con el acuse siempre en 403, el sondeo no gira: hace su pausa y muestra lo nuevo', async () => {
    const { agente, j, tel, red } = await conectado();
    const una = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    red.alAcusar = contesta(403);
    const lecturas = new Lecturas();
    const vistos: string[] = [];
    let vista = true;
    const sondeo = crearSondeo({
      lecturas,
      aLaVista: () => vista,
      hayBuzon: async () => true,
      leer: (espera) => lecturas.anotar(tel.recibir(espera).then((ev) => void vistos.push(...ev.map((e) => ('id' in e ? e.id : e.t))))),
    })();
    await vi.waitFor(() => expect(red.lecturas).toBe(2));
    // pausa de 2 s: nada mas se lee antes, y la primera lectura despues trae lo nuevo
    await new Promise((ok) => setTimeout(ok, 1000));
    expect(red.lecturas).toBe(2);
    expect(vistos).toEqual([b64u(una.s.id)]);
    const otra = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    await vi.waitFor(() => expect(vistos).toEqual([b64u(una.s.id), b64u(otra.s.id)]), { timeout: 3000 });
    await new Promise((ok) => setTimeout(ok, 1000));
    expect(red.lecturas).toBe(4);
    vista = false;
    await sondeo;
  }, 15_000);

  it('si falla guardar la marca, lo guardado se muestra igual y nada se acusa; la lectura siguiente a la pausa lo acusa', async () => {
    const { agente, j, tel, red, almacen, datos, marcas } = await conectado();
    const antes = await marcas();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    almacen.falla = (clave) => clave === 'leidoBuzon';
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    almacen.falla = null;
    expect((await tel.solicitudes()).map((p) => p.id)).toEqual([b64u(s.id)]);
    expect(await marcas()).toEqual(antes);
    expect((await enElRelevo(datos)).mensajes).toHaveLength(1);
    expect(red.acuses).toEqual([]);
    await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    // ya se mostro en esta ventana: se marca y se acusa, sin avisar otra vez
    expect(await tel.recibir(0)).toEqual([]);
    expect(await tel.solicitudes()).toHaveLength(1);
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
  });

  // ---------- dos ventanas, avisos sin repetir y el almacen que falla ----------

  /** Lo que el agente manda sellado para la llave de lectura. */
  async function sellado(agente: Agente, j: Record<string, unknown>, t: 'aviso' | 'estado' | 'r-panel', texto: object) {
    const c = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), agente.par, infoRelevo(t), vacio, utf8(JSON.stringify(texto)));
    await agente.dejar(j.buzonTel as string, { t, enc: b64u(c.enc), ct: b64u(c.ct) });
  }
  async function mandarGenerada(agente: Agente, j: Record<string, unknown>) {
    const id = azar(16);
    const c = await hpkeSellarAuth(deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('generada', id), vacio, utf8('x'));
    await agente.dejar(j.buzonTel as string, { t: 'generada', id: b64u(id), enc: b64u(c.enc), ct: b64u(c.ct) });
    return b64u(id);
  }
  const mandarAviso = (agente: Agente, j: Record<string, unknown>, persona = 'Ana') =>
    sellado(agente, j, 'aviso', { t: 'aviso', clase: 'ritmo', persona, sistema: 'Panel', hora: '2027-01-01T10:00:00.000Z' });
  const mandarEstado = (agente: Agente, j: Record<string, unknown>, desbloqueada: boolean) =>
    sellado(agente, j, 'estado', { t: 'estado', desbloqueada, permisos: [] });
  const tiene = (valor: unknown, id: string) => (valor as Array<{ id: string }>).some((x) => x.id === id);

  /** Dos ventanas ya registradas (una por vez: el relevo no acepta dos altas firmadas en el mismo milisegundo). */
  async function dosVentanas() {
    const e = await conectado();
    const otra = e.abrir();
    await e.tel.recibir(0);
    await otra.recibir(0);
    return { ...e, otra };
  }

  it('dos ventanas y dos generadas seguidas: quedan las dos', async () => {
    const { agente, j, tel, otra, red, datos, almacen } = await dosVentanas();
    const ids = [await mandarGenerada(agente, j), await mandarGenerada(agente, j)];
    red.entrega = await enElRelevo(datos);
    // la primera que escribe tarda: la otra tendria tiempo de guardar las dos, y esa escritura vieja taparia la segunda
    const guardar = almacen.guardar.bind(almacen);
    let primera = true;
    vi.spyOn(almacen, 'guardar').mockImplementation(async (clave, valor) => {
      if (clave === 'generadas' && primera) {
        primera = false;
        await new Promise((ok) => setTimeout(ok, 300));
      }
      await guardar(clave, valor);
    });
    await Promise.all([tel.recibir(0), otra.recibir(0)]);
    expect((await tel.generadas()).map((g) => g.id).sort()).toEqual([...ids].sort());
  });

  it('olvidar una generada en una ventana no borra la que llega por la otra', async () => {
    const { agente, j, tel, abrir, almacen } = await conectado();
    const una = await mandarGenerada(agente, j);
    await tel.recibir(0);
    const dos = await mandarGenerada(agente, j);
    // quien olvida ya tiene la lista en la mano y tarda en escribirla
    const leer = almacen.leer.bind(almacen);
    let primera = true;
    vi.spyOn(almacen, 'leer').mockImplementation(async (clave) => {
      const v = await leer(clave);
      if (clave === 'generadas' && primera) {
        primera = false;
        await new Promise((ok) => setTimeout(ok, 300));
      }
      return v as never;
    });
    const olvidar = tel.olvidarGenerada(una);
    await vi.waitFor(() => expect(primera).toBe(false));
    expect(await abrir().recibir(0)).toEqual([{ t: 'generada', id: dos }]);
    await olvidar;
    expect((await tel.generadas()).map((g) => g.id)).toEqual([dos]);
  });

  it('r-panel leido antes por la otra ventana llega a quien lo espera', async () => {
    const { agente, j, tel, abrir, red, buzon, datos, marcas } = await conectado();
    let soltar: () => void = () => undefined;
    const retenida = new Promise<void>((ok) => (soltar = ok));
    red.antesDeEntregar = () => retenida;
    const pedido = tel.pedirPanel('equipo', {}, { esperaMs: 5000 });
    let m: { t: string; enc: string; ct: string } | undefined;
    await vi.waitFor(async () => expect((m ??= (await agente.leer()).find((x) => x.t === 'panel'))).toBeDefined());
    const { ts } = await agente.abrir(m!);
    await sellado(agente, j, 'r-panel', { t: 'r-panel', ts, ok: true, datos: { bien: 1 } });
    // la otra lo lee entero y sube la marca, pero su acuse todavia no llego al relevo
    const suya = redAnotada();
    suya.alAcusar = contesta(204);
    expect(await abrir(suya.f).recibir(0)).toEqual([]);
    const { epoca, mensajes } = await enElRelevo(datos);
    expect((await marcas())[buzon]).toEqual({ epoca, hasta: mensajes.at(-1)!.n });
    soltar();
    expect(await pedido).toEqual({ bien: 1 });
  });

  it('un estado viejo no pisa al nuevo entre ventanas', async () => {
    const { agente, j, tel, abrir, almacen } = await conectado();
    await mandarEstado(agente, j, true);
    // la primera ventana ya miro la marca y esta abriendo el estado viejo cuando la otra guarda los dos
    let soltar: (() => void) | undefined;
    const leer = almacen.leer.bind(almacen);
    vi.spyOn(almacen, 'leer').mockImplementation(async (clave) => {
      if (clave === 'aparato' && !soltar) await new Promise<void>((ok) => (soltar = ok));
      return leer(clave) as never;
    });
    const vieja = tel.recibir(0);
    await vi.waitFor(() => expect(soltar).toBeDefined());
    await mandarEstado(agente, j, false);
    expect(await abrir().recibir(0)).toEqual([{ t: 'estado' }, { t: 'estado' }]);
    soltar!();
    expect(await vieja).toEqual([]);
    expect(await tel.estado()).toMatchObject({ desbloqueada: false });
  });

  it('un aviso se guarda una vez aunque la app se cierre entre guardarlo y marcarlo', async () => {
    const { agente, j, tel, abrir, almacen } = await conectado();
    await mandarAviso(agente, j);
    almacen.falla = (clave) => clave === 'leidoBuzon';
    expect(await tel.recibir(0)).toEqual([{ t: 'aviso' }]);
    almacen.falla = null;
    const otra = abrir();
    await otra.recibir(0);
    expect(await otra.avisosPuerta()).toHaveLength(1);
    // dos avisos iguales pero distintos mensajes siguen siendo dos
    await mandarAviso(agente, j);
    await otra.recibir(0);
    expect(await otra.avisosPuerta()).toHaveLength(2);
  });

  it('dos ventanas leen el mismo aviso: se guarda y se dice una vez', async () => {
    const { agente, j, tel, otra, red, datos } = await dosVentanas();
    await mandarAviso(agente, j);
    red.entrega = await enElRelevo(datos);
    const eventos = (await Promise.all([tel.recibir(0), otra.recibir(0)])).flat();
    expect(eventos).toEqual([{ t: 'aviso' }]);
    expect(await tel.avisosPuerta()).toHaveLength(1);
  });

  /** Tres solicitudes en el buzon; guardar la segunda falla siempre. */
  async function segundaQueNoCabe() {
    const e = await conectado();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(b64u((await mandarSolicitud(e.agente, e.j, 'permiso', DETALLE)).s.id));
    const { epoca, mensajes } = await enElRelevo(e.datos);
    e.almacen.falla = (clave, valor) => clave === 'solicitudes' && tiene(valor, ids[1]!);
    return { ...e, ids, epoca, ns: mensajes.map((m) => m.n) };
  }

  it('si el almacen falla con un mensaje, los demas se muestran y solo se acusa lo anterior', async () => {
    const { tel, red, ids, epoca, ns, marcas, buzon, datos } = await segundaQueNoCabe();
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: ids[0] }, { t: 'solicitud', id: ids[2] }]);
    expect((await marcas())[buzon]).toEqual({ epoca, hasta: ns[0] });
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes.map((m) => m.n)).toEqual(ns.slice(1)));
    expect(red.acuses).toEqual([{ epoca, hasta: ns[0] }]);
    expect((await tel.solicitudes()).map((p) => p.id)).toEqual([ids[2], ids[0]]);
  });

  it('despues de un fallo del almacen la lectura siguiente hace pausa', async () => {
    const { tel, red, almacen, ids } = await segundaQueNoCabe();
    await tel.recibir(0);
    await vi.waitFor(() => expect(red.acuses).toHaveLength(1));
    const antes = { lecturas: red.lecturas, altas: red.altas };
    await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    expect({ lecturas: red.lecturas, altas: red.altas }).toEqual(antes);
    expect(red.acuses).toHaveLength(1);
    // hay lugar otra vez: entra la que faltaba, y la que ya se mostro no se repite
    almacen.falla = null;
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: ids[1] }]);
    expect(red.lecturas).toBe(antes.lecturas + 1);
  });

  /** Lee hasta que haya otro intento de guardar: la lectura que solo hace la pausa no cuenta. */
  const reintentar = async (tel: Telefono) => {
    await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    return tel.recibir(0);
  };
  /** Un reloj que anda y se puede adelantar, para todos a la vez: el relevo de prueba compara la hora de las firmas. */
  function relojAdelantable() {
    const real = Date.now.bind(Date);
    let salto = 0;
    const espia = vi.spyOn(Date, 'now').mockImplementation(() => real() + salto);
    return { adelantar: (ms: number) => void (salto += ms), soltar: () => espia.mockRestore() };
  }

  it('tras tres intentos y un minuto se salta, se acusa y se avisa; antes no, y lo demas se sigue mostrando', async () => {
    const { adelantar, soltar } = relojAdelantable();
    try {
      const { tel, red, ids, ns, epoca, agente, j, marcas, buzon, datos } = await segundaQueNoCabe();
      await tel.recibir(0);
      for (let i = 0; i < 2; i++) expect(await reintentar(tel)).toEqual([]);
      const una = await mandarSolicitud(agente, j, 'permiso', DETALLE);
      adelantar(50_000);
      expect(await reintentar(tel)).toEqual([{ t: 'solicitud', id: b64u(una.s.id) }]);
      expect((await marcas())[buzon]).toEqual({ epoca, hasta: ns[0] });
      await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes.map((m) => m.n)).toEqual([...ns.slice(1), ns[2]! + 1]));
      expect(red.acuses.every((a) => a.hasta === ns[0])).toBe(true);

      adelantar(10_000);
      const otra = await mandarSolicitud(agente, j, 'permiso', DETALLE);
      expect(await reintentar(tel)).toEqual([{ t: 'no-guardado' }, { t: 'solicitud', id: b64u(otra.s.id) }]);
      expect((await marcas())[buzon]).toEqual({ epoca, hasta: ns[2]! + 2 });
      await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
      // sin pausa ni avisos de mas
      expect(await tel.recibir(0)).toEqual([]);
      expect((await tel.solicitudes()).map((p) => p.id)).not.toContain(ids[1]);
    } finally {
      soltar();
    }
  });

  it('un minuto sin tres intentos tampoco alcanza para saltarlo', async () => {
    const { adelantar, soltar } = relojAdelantable();
    try {
      const { tel } = await segundaQueNoCabe();
      await tel.recibir(0);
      adelantar(61_000);
      expect(await reintentar(tel)).toEqual([]);
      expect(await reintentar(tel)).toEqual([{ t: 'no-guardado' }]);
    } finally {
      soltar();
    }
  });

  it('una generada que se logra guardar al cuarto intento se muestra y no se pierde', async () => {
    const { agente, j, tel, red, almacen, datos } = await conectado();
    const id = await mandarGenerada(agente, j);
    almacen.falla = (clave) => clave === 'generadas';
    expect(await tel.recibir(0)).toEqual([]);
    for (let i = 0; i < 2; i++) expect(await reintentar(tel)).toEqual([]);
    expect(red.acuses).toEqual([]);
    expect((await enElRelevo(datos)).mensajes).toHaveLength(1);
    almacen.falla = null;
    expect(await reintentar(tel)).toEqual([{ t: 'generada', id }]);
    expect((await tel.generadas()).map((g) => g.id)).toEqual([id]);
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
  });

  it('un estado viejo que se guarda al reintentarlo no queda encima del nuevo', async () => {
    const { agente, j, tel, almacen, datos } = await conectado();
    await mandarEstado(agente, j, false);
    await mandarEstado(agente, j, true);
    let fallos = 1;
    almacen.falla = (clave) => clave === 'estado' && fallos-- > 0;
    expect(await tel.recibir(0)).toEqual([{ t: 'estado' }]);
    expect(await tel.estado()).toMatchObject({ desbloqueada: true });
    await reintentar(tel);
    expect(await tel.estado()).toMatchObject({ desbloqueada: true });
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
  });

  it('un estado ya guardado que se vuelve a tratar y no cabe no se da por perdido', async () => {
    const { adelantar, soltar } = relojAdelantable();
    try {
      const { agente, j, tel, almacen } = await conectado();
      await mandarEstado(agente, j, true);
      almacen.falla = (clave) => clave === 'leidoBuzon';
      expect(await tel.recibir(0)).toEqual([{ t: 'estado' }]);
      almacen.falla = (clave) => clave === 'estado';
      expect(await reintentar(tel)).toEqual([]);
      adelantar(61_000);
      expect(await reintentar(tel)).toEqual([]);
      expect(await tel.estado()).toMatchObject({ desbloqueada: true });
      // se paso de largo: ya no hace pausa
      expect(await tel.recibir(0)).toEqual([]);
    } finally {
      soltar();
    }
  });

  it('si la marca no se puede guardar nunca, al tercer intento se acusa: nada se pierde ni se repite', async () => {
    const { agente, j, tel, red, almacen, datos } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    almacen.falla = (clave) => clave === 'leidoBuzon';
    const vistos = [];
    for (let i = 0; i < 3; i++) {
      vistos.push(...(await tel.recibir(0)));
      if (i < 2) await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    }
    expect(vistos).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
    await vi.waitFor(async () => expect((await enElRelevo(datos)).mensajes).toEqual([]));
    expect(red.acuses).toHaveLength(1);
  });

  it('sin poder guardar la marca y con el acuse siempre en 403, tambien hace pausa', async () => {
    const { agente, j, tel, red, almacen } = await conectado();
    await mandarSolicitud(agente, j, 'permiso', DETALLE);
    almacen.falla = (clave) => clave === 'leidoBuzon';
    red.alAcusar = contesta(403);
    for (let i = 0; i < 3; i++) {
      await tel.recibir(0);
      if (i < 2) await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    }
    for (let i = 0; i < 2; i++) await expect(tel.recibir(0)).rejects.toMatchObject({ name: 'ErrorRelevo', estado: 403 });
  });

  it('un fallo al leer el almacen no se confunde con un mensaje que no abre', async () => {
    const { agente, j, tel, red, almacen, datos } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    const leer = almacen.leer.bind(almacen);
    const espia = vi.spyOn(almacen, 'leer').mockImplementation(async (clave) => {
      if (clave === 'aparato') throw new Error('roto');
      return leer(clave) as never;
    });
    expect(await tel.recibir(0)).toEqual([]);
    expect(red.acuses).toEqual([]);
    expect((await enElRelevo(datos)).mensajes).toHaveLength(1);
    espia.mockRestore();
    await expect(tel.recibir(0)).rejects.toBeInstanceOf(ErrorAlmacen);
    expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
  });

  it('olvidar borra leidoBuzon', async () => {
    const { tel, almacen } = await conectado();
    expect(await almacen.leer('leidoBuzon')).toBeDefined();
    await tel.olvidar();
    expect(await almacen.leer('leidoBuzon')).toBeUndefined();
  });
});

describe('la lista de solicitudes', () => {
  /** La proxima escritura de la lista se demora: lo que llegue mientras tanto no debe perderse. */
  class AlmacenLento extends AlmacenMemoria {
    demorar = false;
    override async guardar(clave: string, valor: unknown): Promise<void> {
      if (this.demorar && clave === 'solicitudes') {
        this.demorar = false;
        await new Promise((ok) => setTimeout(ok, 300));
      }
      await super.guardar(clave, valor);
    }
  }

  it.each([
    ['otra se quita', 300_001, (tel: Telefono, id: string) => tel.quitarVencida(id)],
    ['una muy vieja se olvida sola', 3_600_000, (tel: Telefono) => tel.solicitudes()],
  ])('una que llega mientras %s no se pierde', async (_n, edad, cambiar) => {
    const { tel: primero, almacen, cred, agente, j } = await emparejados();
    await primero.recibir(0);
    const lento = new AlmacenLento();
    for (const k of ['tel', 'aparato']) await lento.guardar(k, await almacen.leer(k));
    const tel = new Telefono({ almacen: lento, credenciales: cred.c, base });
    const detalle = { alias: 'a', tipo: 'mysql', destino: 'd' };
    const vieja = await mandarSolicitud(agente, j, 'permiso', detalle, Date.now() - edad);
    await tel.recibir(0);
    const nueva = await mandarSolicitud(agente, j, 'permiso', detalle);
    lento.demorar = true;
    const cambio = cambiar(tel, b64u(vieja.s.id));
    await vi.waitFor(() => expect(lento.demorar).toBe(false));
    await Promise.all([cambio, tel.recibir(0)]);
    expect((await tel.solicitudes()).map((p) => p.id)).toEqual([b64u(nueva.s.id)]);
  });
});

describe('una sola respuesta por solicitud', () => {
  /** Retiene los envios al buzon del agente hasta que se decida que pasa con cada uno. */
  function redRetenida() {
    const envios: Array<{ seguir: () => void; caer: () => void; contestar: (estado: number) => void }> = [];
    const f: typeof fetch = async (u, init) => {
      if (init?.method === 'POST' && String(u).endsWith('/mensajes')) {
        const estado = await new Promise<number | null>((ok, mal) =>
          envios.push({ seguir: () => ok(null), caer: () => mal(new TypeError('sin red')), contestar: ok }),
        );
        if (estado !== null) return new Response('{}', { status: estado });
      }
      return fetch(u, init);
    };
    return { f, envios };
  }

  async function conSolicitud(reloj?: () => number) {
    const e = await emparejados();
    await e.tel.recibir(0);
    const { s } = await mandarSolicitud(e.agente, e.j, 'permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    await e.tel.recibir(0);
    const red = redRetenida();
    const candado = candadoCompartido();
    const ventana = (o: { credenciales?: Credenciales; fetch?: typeof fetch } = {}) =>
      new Telefono({ almacen: e.almacen, credenciales: e.cred.c, base, fetch: red.f, candado, ...(reloj ? { reloj } : {}), ...o });
    const decisiones = async () => Promise.all((await e.agente.leer()).map(async (m) => (await e.agente.abrir(m)).decision));
    return { ...e, s, id: b64u(s.id), red, ventana, decisiones };
  }

  it.each([
    ['aprobar', 'rechazar'],
    ['rechazar', 'aprobar'],
    ['aprobar', 'aprobar'],
  ] as const)('%s en camino y despues %s: la segunda no se envia', async (primera, segunda) => {
    const { id, red, ventana, decisiones, cred } = await conSolicitud();
    const tel = ventana();
    expect(await tel.respuestaDe(id)).toBe('ninguna');
    const a = tel[primera](id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    const huellas = cred.registro.gets.length;
    expect(await tel.respuestaDe(id)).toBe('enviando');
    expect(await tel[segunda](id)).toBe('contestada');
    expect(cred.registro.gets).toHaveLength(huellas);
    red.envios[0]!.seguir();
    expect(await a).toBe('ok');
    expect(await tel[segunda](id)).toBe('no-esta');
    expect(red.envios).toHaveLength(1);
    expect(await decisiones()).toEqual([primera]);
  });

  it('otra ventana de la app tampoco manda otra, ni al terminar la primera', async () => {
    const { id, red, ventana, decisiones } = await conSolicitud();
    const [una, otra] = [ventana(), ventana()];
    const a = una.aprobar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    expect(await otra.respuestaDe(id)).toBe('sin-saber');
    expect(await otra.rechazar(id)).toBe('contestada');
    red.envios[0]!.seguir();
    expect(await a).toBe('ok');
    expect(await otra.rechazar(id)).toBe('no-esta');
    expect(await decisiones()).toEqual(['aprobar']);
  });

  it('dos ventanas contestan a la vez: sale una', async () => {
    const { id, red, ventana, decisiones } = await conSolicitud();
    const juntas = Promise.all([ventana().rechazar(id), ventana().rechazar(id)]);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    red.envios[0]!.seguir();
    expect((await juntas).filter((r) => r === 'ok')).toHaveLength(1);
    expect(await decisiones()).toEqual(['rechazar']);
  });

  it('se rechaza en otra ventana mientras se pone la huella: la aprobacion no sale', async () => {
    const { id, red, ventana, decisiones, cred } = await conSolicitud();
    let poner: () => void = () => undefined;
    const puesta = new Promise<void>((ok) => (poner = ok));
    const a = ventana({ credenciales: { create: (o) => cred.c.create(o), get: async (o) => (await puesta, cred.c.get(o)) } }).aprobar(id);
    const b = ventana().rechazar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    red.envios[0]!.seguir();
    expect(await b).toBe('ok');
    poner();
    expect(await a).toBe('no-esta');
    expect(await decisiones()).toEqual(['rechazar']);
  });

  /** Manda `decision` y hace fallar ese envio, el ultimo: sin respuesta del relevo (0) o con ese estado HTTP. */
  async function fallar(tel: Telefono, red: ReturnType<typeof redRetenida>, id: string, decision: 'aprobar' | 'rechazar', estado: number) {
    const n = red.envios.length;
    const a = tel[decision](id).catch((e: unknown) => e);
    await vi.waitFor(() => expect(red.envios).toHaveLength(n + 1));
    if (estado === 0) red.envios[n]!.caer();
    else red.envios[n]!.contestar(estado);
    expect(await a).toMatchObject({ name: 'ErrorRelevo', estado });
  }

  it.each([
    ['aprobar', 'rechazar', 0],
    ['rechazar', 'aprobar', 0],
    ['aprobar', 'rechazar', 502],
    ['rechazar', 'aprobar', 500],
    // un 200 que no es del relevo (el portal de un wifi) tampoco prueba nada
    ['aprobar', 'rechazar', 200],
  ] as const)('%s falla sin saberse si llego: %s no se envia y la misma si (%i)', async (una, contraria, estado) => {
    const { id, red, ventana, decisiones, cred } = await conSolicitud();
    const tel = ventana();
    await fallar(tel, red, id, una, estado);
    expect(await tel.respuestaDe(id)).toBe(`repetir-${una}`);
    const huellas = cred.registro.gets.length;
    expect(await tel[contraria](id)).toBe('contestada');
    expect(cred.registro.gets).toHaveLength(huellas);
    expect(red.envios).toHaveLength(1);
    const otra = tel[una](id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(2));
    expect(await ventana()[una](id)).toBe('contestada');
    red.envios[1]!.seguir();
    expect(await otra).toBe('ok');
    expect(await tel.solicitudes()).toEqual([]);
    expect(await decisiones()).toEqual([una]);
  });

  it('la decision se recuerda al recargar la app', async () => {
    const { id, red, ventana, decisiones } = await conSolicitud();
    await fallar(ventana(), red, id, 'aprobar', 0);
    const nueva = ventana();
    expect(await nueva.respuestaDe(id)).toBe('repetir-aprobar');
    expect(await nueva.rechazar(id)).toBe('contestada');
    const a = nueva.aprobar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(2));
    red.envios[1]!.seguir();
    expect(await a).toBe('ok');
    expect(await decisiones()).toEqual(['aprobar']);
  });

  it.each([404, 429])('un %i del relevo prueba que no llego: se puede contestar lo contrario', async (estado) => {
    const { id, red, ventana, decisiones } = await conSolicitud();
    const tel = ventana();
    await fallar(tel, red, id, 'aprobar', estado);
    expect(await tel.respuestaDe(id)).toBe('ninguna');
    const b = tel.rechazar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(2));
    red.envios[1]!.seguir();
    expect(await b).toBe('ok');
    expect(await decisiones()).toEqual(['rechazar']);
  });

  it('repetirla y que esa vez seguro no llegue, o cancelar la huella, no borra la duda de la primera', async () => {
    const { id, red, ventana, cred } = await conSolicitud();
    const tel = ventana();
    await fallar(tel, red, id, 'aprobar', 0);
    await fallar(tel, red, id, 'aprobar', 429);
    expect(await tel.respuestaDe(id)).toBe('repetir-aprobar');
    const sinHuella = ventana({ credenciales: { create: (o) => cred.c.create(o), get: async () => Promise.reject(new Error('cancelada')) } });
    await expect(sinHuella.aprobar(id)).rejects.toThrow();
    expect(await sinHuella.respuestaDe(id)).toBe('repetir-aprobar');
    expect(await tel.rechazar(id)).toBe('contestada');
    expect(red.envios).toHaveLength(2);
  });

  it('con la duda, al vencer ya no se repite y se puede quitar', async () => {
    const reloj = { t: Date.now() };
    const { id, s, red, ventana } = await conSolicitud(() => reloj.t);
    const tel = ventana();
    await fallar(tel, red, id, 'aprobar', 0);
    reloj.t = s.vence + 1;
    expect(await tel.aprobar(id)).toBe('vencida');
    expect(await tel.quitarVencida(id)).toBe(true);
    expect(await tel.respuestaDe(id)).toBe('ninguna');
  });

  it('si la huella se cancela, no queda marcada', async () => {
    const { id, red, ventana, cred } = await conSolicitud();
    const tel = ventana({ credenciales: { create: (o) => cred.c.create(o), get: async () => Promise.reject(new Error('cancelada')) } });
    await expect(tel.aprobar(id)).rejects.toThrow();
    expect(await tel.respuestaDe(id)).toBe('ninguna');
    expect(red.envios).toHaveLength(0);
    const b = tel.rechazar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    red.envios[0]!.seguir();
    expect(await b).toBe('ok');
  });

  it('la app se recarga con el envio en camino: no se contesta otra vez', async () => {
    const { id, red, ventana, tel: otraVez } = await conSolicitud();
    void ventana().aprobar(id).catch(() => undefined);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    const nueva = ventana();
    expect(await nueva.respuestaDe(id)).toBe('sin-saber');
    expect(await nueva.aprobar(id)).toBe('contestada');
    expect(await nueva.rechazar(id)).toBe('contestada');
    expect(red.envios).toHaveLength(1);
    expect(await otraVez.solicitudes()).toHaveLength(1);
  });

  it('vence con el envio en camino: la respuesta cuenta y no se puede quitar mientras tanto', async () => {
    const reloj = { t: Date.now() };
    const { id, s, red, ventana, decisiones } = await conSolicitud(() => reloj.t);
    const tel = ventana();
    const a = tel.aprobar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    reloj.t = s.vence + 1;
    expect(await tel.rechazar(id)).toBe('contestada');
    expect(await tel.quitarVencida(id)).toBe(false);
    expect(await tel.respuestaDe(id)).toBe('enviando');
    red.envios[0]!.seguir();
    expect(await a).toBe('ok');
    expect(await tel.solicitudes()).toEqual([]);
    expect(await decisiones()).toEqual(['aprobar']);
  });

  it('si salio pero no se pudo anotar, no se contesta otra vez', async () => {
    const { id, red, ventana, almacen } = await conSolicitud();
    const tel = ventana();
    const a = tel.aprobar(id);
    await vi.waitFor(() => expect(red.envios).toHaveLength(1));
    const guardar = vi.spyOn(almacen, 'guardar').mockRejectedValue(new Error('sin espacio'));
    red.envios[0]!.seguir();
    expect(await a).toBe('ok');
    guardar.mockRestore();
    expect(await tel.rechazar(id)).toBe('contestada');
    expect(red.envios).toHaveLength(1);
  });
});

// ---------- el buzon sale de la llave, y lo que se deja va firmado ----------

describe('el buzon del telefono y el relevo', () => {
  const DETALLE = { alias: 'a', tipo: 'mysql', destino: 'd' };
  type Pedido = { metodo: string; ruta: string; cab: Headers; cuerpo: Record<string, unknown> | null };
  const json = (estado: number, cuerpo: object) => new Response(JSON.stringify(cuerpo), { status: estado });

  /** Una red que anota los pedidos; `alta` y `deposito` contestan en vez del relevo (null: pasa al de verdad). */
  function redEspia() {
    const red = {
      pedidos: [] as Pedido[],
      alta: (): Response | null => null,
      deposito: (): Response | null => null,
      altas: () => red.pedidos.filter((p) => p.ruta === '/api/buzon'),
      depositos: () => red.pedidos.filter((p) => p.metodo === 'POST' && p.ruta.endsWith('/mensajes')),
      f: (async (u, init) => {
        const ruta = new URL(String(u)).pathname;
        const b = init?.body;
        const texto = b == null ? null : typeof b === 'string' ? b : new TextDecoder().decode(b as ArrayBuffer);
        const p = { metodo: init?.method ?? 'GET', ruta, cab: new Headers(init?.headers), cuerpo: texto === null ? null : JSON.parse(texto) };
        red.pedidos.push(p);
        const r = ruta === '/api/buzon' ? red.alta() : p.metodo === 'POST' && ruta.endsWith('/mensajes') ? red.deposito() : null;
        return r ?? fetch(u, init);
      }) as typeof fetch,
    };
    return red;
  }
  const sinRed = (): never => {
    throw new TypeError('sin red');
  };
  /** Contesta cada vez con lo siguiente de la lista; al acabarse, el relevo de verdad. */
  const porTurno = (...rs: Array<() => Response>) => () => rs.shift()?.() ?? null;

  /** Un telefono conectado, con su alta ya hecha y la red espiada desde ahi. */
  async function conectado(reloj?: () => number) {
    const e = await emparejados();
    await e.tel.recibir(0);
    const red = redEspia();
    const tel = new Telefono({ almacen: e.almacen, credenciales: e.cred.c, base, fetch: red.f, ...(reloj ? { reloj } : {}) });
    await tel.recibir(0);
    red.pedidos.length = 0;
    return { ...e, tel, red };
  }

  it('un emparejamiento nuevo usa el id derivado de su llave', async () => {
    const red = redEspia();
    const agente = await agenteNuevo();
    const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c, base, fetch: red.f });
    await tel.emparejar(leerEnlace(await agente.enlace()), 'x');
    const j = await agente.abrir((await agente.leer())[0]!);
    const id = idBuzonTelefono(deB64u(j.pkLecturaP256 as string));
    expect(id).toHaveLength(43);
    expect(j.buzonTel).toBe(id);
    expect((await tel.datosPublicos())?.buzonTel).toBe(id);
    expect(red.altas()[0]!.cuerpo).toMatchObject({ id, tipo: 'p256', publica: j.pkLecturaP256 });
    await tel.recibir(0);
    expect(red.pedidos.at(-1)!.ruta).toBe(`/api/buzon/${id}/mensajes`);
  });

  it('una conexion vieja usa el derivado y conserva su buzonTel guardado: lee, acusa y responde sin emparejar otra vez', async () => {
    const e = await emparejados();
    await e.tel.recibir(0);
    const derivado = e.j.buzonTel as string;
    const delAgente = buzonDelAgente(e.agente.pk);
    const una = await mandarSolicitud(e.agente, e.j, 'permiso', DETALLE);

    // como quedo antes de este cambio: un id al azar en el telefono, y en el archivo v1 del relevo
    const viejo = b64u(azar(16));
    await e.almacen.guardar('tel', { ...(await e.almacen.leer<DatosTel>('tel'))!, buzonTel: viejo });
    await e.almacen.borrar('leidoBuzon');
    const guardado = await e.almacen.leer<DatosTel>('tel');
    const { buzones } = JSON.parse(readFileSync(join(dir, 'buzones.json'), 'utf8')) as { buzones: Record<string, Record<string, unknown>> };
    const v1 = ({ tipo, publica, push, siguiente, mensajes }: Record<string, unknown>) => ({ tipo, publica, push, siguiente, mensajes });
    const otraCarpeta = mkdtempSync(join(tmpdir(), 'pwa-prueba-'));
    writeFileSync(
      join(otraCarpeta, 'buzones.json'),
      JSON.stringify({ version: 1, buzones: { [delAgente]: v1(buzones[delAgente]!), [viejo]: v1(buzones[derivado]!) } }),
    );
    const silencio = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const migrado = await levantar(otraCarpeta);
    const baseDeTodos = base;
    base = migrado.base;
    try {
      const red = redEspia();
      const tel = new Telefono({ almacen: e.almacen, credenciales: e.cred.c, base, fetch: red.f });
      await e.agente.respaldar();
      // la que esperaba en el buzon viejo, y otra que el agente deja en el id que conoce
      const dos = await mandarSolicitud(e.agente, { ...e.j, buzonTel: viejo }, 'permiso', DETALLE);
      expect(await tel.recibir(0)).toEqual([una, dos].map(({ s }) => ({ t: 'solicitud', id: b64u(s.id) })));
      const cliente = new ClienteRelevo({ base, buzon: derivado, firmar: (m) => firmarP256(guardado!.lecturaP256.privateKey, m) });
      await vi.waitFor(async () => expect((await cliente.recibir(0)).mensajes).toEqual([]));
      expect(Object.keys((await e.almacen.leer<object>('leidoBuzon'))!)).toEqual([derivado]);
      expect(await tel.aprobar(b64u(una.s.id))).toBe('ok');
      expect(await tel.rechazar(b64u(dos.s.id))).toBe('ok');
      const respuestas = await Promise.all((await e.agente.leer()).map((m) => e.agente.abrir(m)));
      expect(respuestas.map((r) => r.decision)).toEqual(['aprobar', 'rechazar']);
      await tel.activarAvisos({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'x', auth: 'y' } });

      expect(await tel.fase()).toBe('listo');
      expect(e.cred.registro.creates).toHaveLength(1);
      expect(await e.almacen.leer('tel')).toEqual(guardado);
      expect((await tel.datosPublicos())?.buzonTel).toBe(viejo);

      await tel.olvidar();
      await vi.waitFor(() => expect(red.pedidos.at(-1)!.metodo).toBe('DELETE'));
      const propia = `/api/buzon/${derivado}`;
      expect(red.pedidos.map((p) => `${p.metodo} ${p.ruta}`)).toEqual([
        'POST /api/buzon',
        `GET ${propia}/mensajes`,
        `POST ${propia}/acuse`,
        `POST /api/buzon/${delAgente}/mensajes`,
        `POST /api/buzon/${delAgente}/mensajes`,
        `PUT ${propia}/push`,
        `DELETE ${propia}`,
      ]);
      expect(red.altas()[0]!.cuerpo).toMatchObject({ id: derivado, agente: delAgente });
      for (const p of red.depositos()) expect(p.cab.get('x-santo-de')).toBe(derivado);
    } finally {
      base = baseDeTodos;
      await migrado.cerrar();
      silencio.mockRestore();
      rmSync(otraCarpeta, { recursive: true, force: true });
    }
  });

  it('el alta nombra al agente, y a la sesion solo mientras empareja', async () => {
    const { almacen, cred, agente, idSesion } = await emparejados();
    const altaAlAbrir = async () => {
      const red = redEspia();
      const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: red.f });
      await tel.recibir(0);
      expect(red.altas()).toHaveLength(1);
      return { tel, cuerpo: red.altas()[0]!.cuerpo! };
    };
    // la app se reabre a mitad de conectar
    const antes = await altaAlAbrir();
    expect(antes.cuerpo).toMatchObject({ agente: buzonDelAgente(agente.pk), sesion: b64u(idSesion) });
    await antes.tel.terminarEmparejo();
    expect(await antes.tel.fase()).toBe('listo');
    const { cuerpo } = await altaAlAbrir();
    expect(cuerpo.agente).toBe(buzonDelAgente(agente.pk));
    expect(cuerpo).not.toHaveProperty('sesion');

    const red = redEspia();
    const otro = await agenteNuevo();
    const sesion = azar(16);
    const nuevo = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c, base, fetch: red.f });
    await nuevo.emparejar(leerEnlace(await otro.enlace(sesion)), 'x');
    expect(red.altas()[0]!.cuerpo).toMatchObject({ agente: buzonDelAgente(otro.pk), sesion: b64u(sesion) });
  });

  it('un 201 sin v, o con v 1, es relevo no disponible; con v 3 vale', async () => {
    const red = redEspia();
    const agente = await agenteNuevo();
    const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c, base, fetch: red.f });
    const emparejar = async () => tel.emparejar(leerEnlace(await agente.enlace()), 'x');
    for (const r of [() => json(201, { ok: true }), () => json(201, { ok: true, v: 1 }), () => json(201, { v: '2' }), () => new Response('hola', { status: 201 })]) {
      red.alta = r;
      await expect(emparejar()).rejects.toMatchObject({ name: 'ErrorRelevo', estado: 0, message: 'No se pudo conectar. Revisa tu internet y vuelve a intentar.' });
      expect(await tel.fase()).toBe('nuevo');
    }
    const c = new ClienteRelevo({ base, buzon: 'x', firmar: async () => new Uint8Array(64), fetch: async () => json(201, { ok: true, v: 3 }) });
    await c.crear(azar(65), { agente: 'a' });
  });

  it('con un relevo de antes no se lee, y se reintenta en la lectura siguiente', async () => {
    const { almacen, cred } = await emparejados();
    const red = redEspia();
    red.alta = porTurno(() => json(201, { ok: true }));
    const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: red.f });
    await expect(tel.recibir(0)).rejects.toMatchObject({ name: 'ErrorRelevo', estado: 0 });
    expect(red.pedidos).toHaveLength(1);
    expect(await tel.recibir(0)).toEqual([{ t: 'falta-huella' }]);
  });

  it('dejar va firmado y con x-santo-de', async () => {
    const { tel, red, agente, j } = await conectado();
    await tel.bloquear();
    const [p] = red.depositos();
    expect(p!.ruta).toBe(`/api/buzon/${buzonDelAgente(agente.pk)}/mensajes`);
    expect(p!.cab.get('x-santo-de')).toBe(j.buzonTel);
    const [ts, firma] = p!.cab.get('x-santo-firma')!.split('.');
    const firmados = bytesFirmados('POST', p!.ruta, Number(ts), utf8(JSON.stringify(p!.cuerpo)));
    expect(p256.verify(deB64u(firma!), firmados, deB64u(j.pkLecturaP256 as string), { prehash: true, format: 'compact', lowS: false })).toBe(true);
    expect((await agente.leer()).map((m) => m.t)).toEqual(['bloquear']);
  });

  it('dos depositos iguales en el mismo milisegundo llegan los dos', async () => {
    const { agente, almacen, j } = await conectado();
    const t = (await almacen.leer<DatosTel>('tel'))!;
    const ahora = Date.now();
    const c = new ClienteRelevo({ base, buzon: j.buzonTel as string, firmar: (m) => firmarP256(t.lecturaP256.privateKey, m), reloj: () => ahora });
    const cuerpo = { t: 'x', enc: 'e', ct: 'c' };
    await Promise.all([c.dejar(buzonDelAgente(agente.pk), cuerpo), c.dejar(buzonDelAgente(agente.pk), cuerpo)]);
    expect(await agente.leer()).toEqual([cuerpo, cuerpo]);
  });

  it.each([[401, 'firma'], [403, 'sin-respaldo']])('con %i al dejar, se registra y reintenta una vez', async (estado, codigo) => {
    const { tel, red, agente, j } = await conectado();
    red.deposito = porTurno(() => json(estado, { codigo }));
    await tel.bloquear();
    expect(red.pedidos.map((p) => p.ruta)).toEqual([`/api/buzon/${buzonDelAgente(agente.pk)}/mensajes`, '/api/buzon', `/api/buzon/${buzonDelAgente(agente.pk)}/mensajes`]);
    const firmas = red.depositos().map((p) => p.cab.get('x-santo-firma'));
    expect(firmas[0]).not.toBe(firmas[1]);
    expect((await agente.leer()).map((m) => m.t)).toEqual(['bloquear']);

    // el segundo rechazo sale: seguro que no llego, y se puede contestar otra cosa
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    await tel.recibir(0);
    red.pedidos.length = 0;
    red.deposito = () => json(estado, { codigo });
    await expect(tel.rechazar(b64u(s.id))).rejects.toMatchObject({ name: 'ErrorRelevo', estado, codigo, quizaLlego: false });
    expect(red.depositos()).toHaveLength(2);
    expect(red.altas()).toHaveLength(1);
    expect(await tel.respuestaDe(b64u(s.id))).toBe('ninguna');
  });

  it('el relevo perdio el buzon: la respuesta se registra sola y llega', async () => {
    const { tel, red, agente, j, almacen } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    await tel.recibir(0);
    const t = (await almacen.leer<DatosTel>('tel'))!;
    await new ClienteRelevo({ base, buzon: j.buzonTel as string, firmar: (m) => firmarP256(t.lecturaP256.privateKey, m) }).borrar();
    expect(await tel.rechazar(b64u(s.id))).toBe('ok');
    expect(red.depositos()).toHaveLength(2);
    expect((await agente.leer()).map((m) => m.t)).toEqual(['respuesta']);
  });

  it('rechazada y con el alta cortada, es seguro que no llego; cortada al repetirla, no se sabe', async () => {
    const { tel, red, agente, j } = await conectado();
    const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
    await tel.recibir(0);
    const id = b64u(s.id);
    red.deposito = () => json(401, { codigo: 'firma' });
    red.alta = sinRed;
    await expect(tel.rechazar(id)).rejects.toMatchObject({ estado: 401, quizaLlego: false });
    expect(await tel.respuestaDe(id)).toBe('ninguna');
    // lo que dice que hacer, si: la app es vieja, o su servidor lo quito
    for (const [estado, codigo, texto] of [
      [426, 'actualizar', 'Cierra la app y vuelve a abrirla.'],
      [403, 'sin-respaldo', 'No se pudo hablar con tu servidor. Espera un momento y vuelve a intentar.'],
    ] as const) {
      red.alta = () => json(estado, { codigo });
      await expect(tel.rechazar(id)).rejects.toMatchObject({ estado, message: texto, quizaLlego: false });
      expect(await tel.respuestaDe(id)).toBe('ninguna');
    }
    red.alta = () => null;
    red.deposito = porTurno(() => json(401, { codigo: 'firma' }), sinRed);
    await expect(tel.rechazar(id)).rejects.toMatchObject({ estado: 0, quizaLlego: true });
    expect(await tel.respuestaDe(id)).toBe('repetir-rechazar');
  });

  it('un 429 al registrarse no impide leer el buzon que ya existe, y el alta se repite', async () => {
    const { almacen, cred, agente, j } = await conectado();
    const red = redEspia();
    red.alta = () => json(429, { codigo: 'cupo' });
    const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: red.f });
    for (let i = 1; i <= 2; i++) {
      const { s } = await mandarSolicitud(agente, j, 'permiso', DETALLE);
      expect(await tel.recibir(0)).toEqual([{ t: 'solicitud', id: b64u(s.id) }]);
      expect(red.altas()).toHaveLength(i);
    }
    // su agente ya mando la lista
    red.alta = () => null;
    for (let i = 0; i < 2; i++) await tel.recibir(0);
    expect(red.altas()).toHaveLength(3);
  });

  it('lo que dice cada fallo', () => {
    const sinConexion = 'No se pudo conectar. Revisa tu internet y vuelve a intentar.';
    expect(new ErrorRelevo(0).message).toBe(sinConexion);
    const servicio = 'El servicio no pudo atender tu pedido. Espera unos minutos y vuelve a intentar.';
    for (const estado of [400, 401, 403, 404, 500, 502, 503]) expect(new ErrorRelevo(estado).message).toBe(servicio);
    const lleno = 'Tu servidor no puede recibir más mensajes en este momento. Espera unos minutos y vuelve a intentar.';
    for (const codigo of ['cupo', 'lleno']) expect(new ErrorRelevo(429, codigo).message).toBe(lleno);
    for (const codigo of ['ritmo', undefined]) expect(new ErrorRelevo(429, codigo).message).toBe('Hubo demasiados intentos seguidos. Espera un rato y vuelve a intentar.');
    expect(new ErrorRelevo(426, 'actualizar')).toMatchObject({ message: 'Cierra la app y vuelve a abrirla.', codigo: 'actualizar' });
    expect(new ErrorRelevo(403, 'sin-respaldo').message).toBe('No se pudo hablar con tu servidor. Espera un momento y vuelve a intentar.');
  });

  it('al conectar, un cupo lleno manda a empezar con otro codigo', async () => {
    const texto = 'Este código ya se usó demasiadas veces. Empieza de nuevo en tu servidor para tener otro.';
    for (const donde of ['alta', 'deposito'] as const) {
      const red = redEspia();
      red[donde] = () => json(429, { codigo: 'cupo' });
      const tel = new Telefono({ almacen: new AlmacenMemoria(), credenciales: credencialesFalsas().c, base, fetch: red.f });
      await expect(tel.emparejar(leerEnlace(await (await agenteNuevo()).enlace()), 'x')).rejects.toMatchObject({ estado: 429, message: texto });
    }
  });

  it('un 401 con la hora del telefono mal dice que la revise; con la hora bien, no', async () => {
    const T = Date.UTC(2027, 0, 2);
    let hora: string | null = null;
    const c = new ClienteRelevo({
      base, buzon: 'x', firmar: async () => new Uint8Array(64), reloj: () => T,
      fetch: async () => new Response('{"codigo":"firma"}', { status: 401, headers: hora ? { date: hora } : {} }),
    });
    const dice = async (ms: number | null) => {
      hora = ms === null ? null : new Date(ms).toUTCString();
      return c.dejar('y', { t: 'x' }).then(() => '', (e: Error) => e.message);
    };
    const malaHora = 'Revisa la hora de tu teléfono: no está bien. Ponla en automático en los ajustes y vuelve a intentar.';
    const servicio = 'El servicio no pudo atender tu pedido. Espera unos minutos y vuelve a intentar.';
    expect(await Promise.all([await dice(T + 121_000), await dice(T - 121_000)])).toEqual([malaHora, malaHora]);
    expect([await dice(T + 119_000), await dice(null)]).toEqual([servicio, servicio]);
  });

  it('si atrasan el reloj del telefono, las firmas siguen al reloj', async () => {
    const T = Date.UTC(2027, 0, 2);
    let ahora = T;
    const horas: number[] = [];
    const c = new ClienteRelevo({
      base, buzon: 'x', firmar: async () => new Uint8Array(64), reloj: () => ahora,
      fetch: async (_u, init) => {
        horas.push(Number(new Headers(init?.headers).get('x-santo-firma')!.split('.')[0]) - T);
        return json(202, { ok: true });
      },
    });
    for (const d of [0, 0, -59_000, -600_000, -600_000]) {
      ahora = T + d;
      await c.dejar('y', { t: 'x' });
    }
    expect(horas).toEqual([0, 1, 2, -600_000, -599_999]);
  });

  it('a los 2 minutos sin que su servidor lo reconozca, dice que espere y, si sigue igual, como conectarlo; leer no cuenta, dejar si', async () => {
    const ESPERA = 'No se pudo hablar con tu servidor. Espera un momento y vuelve a intentar.';
    const SIGUE =
      'Tu servidor todavía no reconoce este teléfono. Si lo acabas de actualizar, espera unos minutos. Si sigue igual, entra en «Más» y conéctalo otra vez.';
    let salto = 0;
    const real = Date.now.bind(Date);
    const espia = vi.spyOn(Date, 'now').mockImplementation(() => real() + salto);
    try {
      const { tel, red } = await conectado();
      const sinRespaldo = () => json(403, { codigo: 'sin-respaldo' });
      red.deposito = sinRespaldo;
      await expect(tel.bloquear()).rejects.toThrow(ESPERA);
      salto += 110_000;
      await expect(tel.bloquear()).rejects.toThrow(ESPERA);
      await tel.recibir(0);
      salto += 10_000;
      await expect(tel.bloquear()).rejects.toThrow(SIGUE);
      // uno que entra vuelve a empezar la cuenta
      red.deposito = () => null;
      await tel.bloquear();
      red.deposito = sinRespaldo;
      salto += 121_000;
      await expect(tel.bloquear()).rejects.toThrow(ESPERA);
    } finally {
      espia.mockRestore();
    }
  });
});
