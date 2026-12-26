import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64u, firmaNueva, firmar } from '@santo-y-sena/nucleo/primitivas';
import {
  abrir, aprobar, codificarAcuse, codificarAprobacion, codificarRechazo, codificarRegistro, codificarReto, codificarRevelacion,
  codificarSolicitud, codigoReceptor, crearInvitacion, formatearEnlace, iniciarApertura, leerAprobacion, leerEnlace,
  leerRegistroServido, leerReto, recibirSolicitud, type CableRegistro,
} from '@santo-y-sena/nucleo/enlaces';
import { DESCARGAS_POR_TROZO, Enlaces, TOPES_ARCHIVOS, type PlanArchivos, type TopesArchivos } from '../src/enlaces.js';
import { CARGA_PUSH_ENLACE } from '../src/push.js';
import { navegadorDe, type TopesEnlaces } from '../src/rutas-enlaces.js';
import { crearRelevo } from '../src/servidor.js';
import { ErrorDisco, Trozos } from '../src/trozos.js';
import { bytesFirmados, enc } from './ayuda.js';

const T0 = 1_800_000_000_000;
const UA_ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } };

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  vi.restoreAllMocks();
});

interface S { base: string; reloj: { t: number }; archivo: string; dir: string; dirPwa: string; pushes: Array<{ sub: unknown; carga: string }>; cerrar(): Promise<void> }

async function levantar(extra: { reloj?: { t: number }; dir?: string; topes?: Partial<TopesEnlaces>; fallo?: number; sinPagina?: boolean; sinEnlaces?: boolean } = {}): Promise<S> {
  const dir = extra.dir ?? mkdtempSync(join(tmpdir(), 'en-'));
  const dirPwa = join(dir, 'dist');
  if (!existsSync(dirPwa)) {
    mkdirSync(dirPwa);
    writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
    if (!extra.sinPagina) writeFileSync(join(dirPwa, 'recibir.html'), '<html>recibir</html>');
  }
  const archivo = join(dir, 'enlaces.json');
  const reloj = extra.reloj ?? { t: T0 };
  const pushes: Array<{ sub: unknown; carga: string }> = [];
  let r!: ReturnType<typeof crearRelevo>;
  let puerto = 0;
  for (let intento = 0; ; intento++) {
    puerto = 20000 + Math.floor(Math.random() * 20000);
    r = crearRelevo({
      datos: join(dir, 'b.json'),
      puerto,
      dirPwa,
      reloj: () => reloj.t,
      ...(extra.sinEnlaces ? {} : { enlaces: archivo }),
      ...(extra.topes ? { topesEnlaces: extra.topes } : {}),
      push: async (sub, carga) => {
        pushes.push({ sub, carga });
        if (extra.fallo) throw Object.assign(new Error('x'), { statusCode: extra.fallo });
      },
    });
    try {
      await r.escuchar();
      break;
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    }
  }
  let cerrado = false;
  const cerrar = async () => {
    if (cerrado) return;
    cerrado = true;
    await r.cerrar();
  };
  cierres.push(cerrar);
  return { base: `http://127.0.0.1:${puerto}`, reloj, archivo, dir, dirPwa, pushes, cerrar };
}

interface Emisor { publica: Uint8Array; privada: Uint8Array; ik: string }
function emisorNuevo(): Emisor {
  const k = firmaNueva();
  return { ...k, ik: b64u(k.publica) };
}

let cuenta = 0;
function firmaDe(e: Emisor, metodo: string, ruta: string, ts: number, texto: string): string {
  return `${ts}.${b64u(firmar(e.privada, bytesFirmados(metodo, ruta, ts, enc.encode(texto))))}`;
}
/** Peticion de E firmada con su IK_E. */
async function E(s: S, e: Emisor, metodo: string, ruta: string, cuerpo?: unknown, o: { ts?: number; query?: string; cabeceras?: Record<string, string> } = {}): Promise<Response> {
  const texto = cuerpo === undefined ? '' : JSON.stringify(cuerpo);
  const ts = o.ts ?? s.reloj.t + ++cuenta;
  return fetch(`${s.base}${ruta}${o.query ?? ''}`, {
    method: metodo,
    ...(cuerpo === undefined ? {} : { body: texto }),
    headers: { 'x-santo-firma': firmaDe(e, metodo, ruta, ts, texto), ...o.cabeceras },
  });
}
/** Peticion de R: sin firma. */
async function R(s: S, metodo: string, ruta: string, cuerpo?: unknown, cabeceras: Record<string, string> = {}): Promise<Response> {
  return fetch(`${s.base}${ruta}`, { method: metodo, ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo) }), headers: cabeceras });
}

interface Item { id: string; creada: number; vence: number; estado: string; fallos: number; solicitud?: { compromiso: string; desde: number; navegador: string; pk_r?: string; n_r?: string } }
async function estado(s: S, e: Emisor, query = ''): Promise<{ v: number; invitaciones: Item[] }> {
  const r = await E(s, e, 'GET', `/api/enlaces/emisor/${e.ik}`, undefined, { query });
  expect(r.status).toBe(200);
  return (await r.json()) as { v: number; invitaciones: Item[] };
}

async function registrar(s: S, e: Emisor = emisorNuevo(), secreto = 'la clave del wifi', vigenciaMs?: number, cabeceras: Record<string, string> = {}) {
  const inv = crearInvitacion(secreto, e, s.reloj.t, vigenciaMs);
  const r = await E(s, e, 'POST', '/api/enlaces', codificarRegistro(inv.registro), { cabeceras });
  return { e, inv, id: inv.registro.id, r };
}

async function solicitar(s: S, id: string, cabeceras: Record<string, string> = {}) {
  const ap = await iniciarApertura();
  const r = await R(s, 'POST', `/api/enlaces/${id}/solicitud`, codificarSolicitud(id, ap.compromiso), cabeceras);
  const j = (await r.json()) as { solicitud?: string; codigo?: string };
  return { r, ap, testigo: j.solicitud ?? '', j };
}

async function paso(s: S, id: string, testigo: string, query = ''): Promise<{ status: number; j: Record<string, unknown> }> {
  const r = await R(s, 'GET', `/api/enlaces/${id}/solicitud/${testigo}${query}`);
  return { status: r.status, j: (await r.json()) as Record<string, unknown> };
}

const nE = () => new Uint8Array(32).fill(5);
/** El reto nombra la solicitud que contesta: sin `compromiso`, toma el que E ve en el estado (o uno de relleno). */
async function reto(s: S, e: Emisor, id: string, n: Uint8Array = nE(), compromiso?: string): Promise<Response> {
  const c = compromiso ?? (await estado(s, e)).invitaciones.find((i) => i.id === id)?.solicitud?.compromiso ?? b64u(new Uint8Array(32));
  return E(s, e, 'POST', `/api/enlaces/${id}/reto`, { ...codificarReto(id, n), compromiso: c });
}
const rechazo = (s: S, e: Emisor, id: string, m: 'codigo' | 'rechazado-por-emisor' = 'codigo') =>
  E(s, e, 'POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, m));
const ENTREGA = { version: 1 as const, aprobado: new Uint8Array(137).fill(1), firma: new Uint8Array(64).fill(2), enc: new Uint8Array(32).fill(3), ct: new Uint8Array(48).fill(4) };

/** Lleva una invitacion hasta `aprobada` con datos de relleno (sin criptografia real). */
async function hastaAprobada(s: S) {
  const a = await registrar(s);
  const sol = await solicitar(s, a.id);
  expect((await reto(s, a.e, a.id)).status).toBe(204);
  expect((await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${sol.testigo}/revelacion`, codificarRevelacion(a.id, sol.ap.estado.publica, sol.ap.estado.nR))).status).toBe(204);
  expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/aprobacion`, codificarAprobacion(a.id, ENTREGA))).status).toBe(204);
  return { ...a, ...sol };
}

const VENCIDA = { status: 404, j: { error: 'Este enlace ya no está disponible.', codigo: 'vencida' } };
async function respuesta(r: Response): Promise<{ status: number; j: unknown }> {
  return { status: r.status, j: await r.json() };
}
const codigoDe = async (r: Response): Promise<string> => `${r.status} ${((await r.json()) as { codigo?: string }).codigo}`;

describe('enlaces: recorrido completo', () => {
  it('E crea, R abre con el codigo, y tras el acuse S ya no tiene c', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const secreto = 'la clave del wifi es Ñandú-42';
    // E crea y sube el registro
    const { registro, fragmento, guardado } = crearInvitacion(secreto, e, s.reloj.t);
    expect((await E(s, e, 'POST', '/api/enlaces', codificarRegistro(registro))).status).toBe(201);
    const enlace = formatearEnlace('https://app.example', registro.id, fragmento);
    let est = await estado(s, e);
    expect(est.invitaciones).toEqual([{ id: registro.id, creada: registro.creada, vence: registro.vence, estado: 'abierta', fallos: 0 }]);
    expect(readFileSync(s.archivo, 'utf8')).toContain(b64u(registro.cifrado));

    // R abre el enlace y pide el registro
    const leido = leerEnlace(enlace);
    const rr = await R(s, 'GET', `/api/enlaces/${leido.id}`);
    expect(rr.status).toBe(200);
    const crudo = (await rr.json()) as Record<string, unknown>;
    expect(Object.keys(crudo).sort()).toEqual(['c', 'id', 'ik_e', 'nonce', 'vence', 'version']);
    const registroR = leerRegistroServido(crudo);

    // paso 1: compromiso
    const ap = await iniciarApertura();
    const rs = await R(s, 'POST', `/api/enlaces/${leido.id}/solicitud`, codificarSolicitud(leido.id, ap.compromiso), { 'user-agent': UA_ANDROID });
    expect(rs.status).toBe(201);
    const { solicitud: testigo } = (await rs.json()) as { solicitud: string };
    expect(testigo).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await paso(s, leido.id, testigo)).j).toEqual({ version: 1, id: leido.id, paso: 0 });

    // paso 2: E ve la solicitud y manda el reto
    est = await estado(s, e);
    expect(est.invitaciones[0]!.estado).toBe('pendiente');
    expect(est.invitaciones[0]!.solicitud).toEqual({ compromiso: b64u(ap.compromiso), desde: Math.floor(s.reloj.t / 1000), navegador: 'Chrome en Android' });
    const n = recibirSolicitud(guardado, ap.compromiso, s.reloj.t);
    expect((await reto(s, e, registro.id, n)).status).toBe(204);

    // paso 3: R recibe el reto y revela
    const p1 = await paso(s, leido.id, testigo);
    expect(p1.j.paso).toBe(1);
    const nRecibido = leerReto(p1.j).nE;
    expect((await R(s, 'POST', `/api/enlaces/${leido.id}/solicitud/${testigo}/revelacion`, codificarRevelacion(leido.id, ap.estado.publica, ap.estado.nR))).status).toBe(204);
    expect((await paso(s, leido.id, testigo)).j).toEqual({ version: 1, id: leido.id, paso: 2 });
    const codigo = codigoReceptor(registroR, leido.fragmento, ap.estado, nRecibido);

    // pasos 4 y 5: E recibe la revelacion, teclea el codigo dictado y aprueba
    est = await estado(s, e);
    const sol = est.invitaciones[0]!.solicitud!;
    expect(sol.pk_r).toBe(b64u(ap.estado.publica));
    expect(sol.n_r).toBe(b64u(ap.estado.nR));
    const entrega = await aprobar({ emisor: e, guardado, registro, publicaR: ap.estado.publica, nR: ap.estado.nR, codigoEscrito: codigo, ahora: s.reloj.t });
    expect((await E(s, e, 'POST', `/api/enlaces/${registro.id}/aprobacion`, codificarAprobacion(registro.id, entrega))).status).toBe(204);
    expect((await estado(s, e)).invitaciones[0]!.estado).toBe('aprobada');

    // paso 6: R verifica, abre y acusa
    const p3 = await paso(s, leido.id, testigo);
    expect(p3.j.paso).toBe(3);
    const abierto = await abrir({ registro: registroR, fragmento: leido.fragmento, estado: ap.estado, entrega: leerAprobacion(p3.j).entrega, ahora: s.reloj.t });
    expect(abierto).toBe(secreto);
    expect((await R(s, 'GET', `/api/enlaces/${leido.id}`)).status).toBe(200); // hasta el acuse R puede reintentar
    expect((await R(s, 'POST', `/api/enlaces/${leido.id}/solicitud/${testigo}/acuse`, codificarAcuse(leido.id))).status).toBe(204);

    // S ya no tiene c ni nonce (ni en memoria ni en disco) y E lo ve como usada
    expect(await respuesta(await R(s, 'GET', `/api/enlaces/${leido.id}`))).toEqual(VENCIDA);
    const disco = readFileSync(s.archivo, 'utf8');
    expect(disco).not.toContain(b64u(registro.cifrado));
    expect(disco).not.toContain(b64u(registro.nonce));
    expect(disco).not.toContain(b64u(entrega.ct));
    est = await estado(s, e);
    expect(est.invitaciones).toEqual([{ id: registro.id, creada: registro.creada, vence: registro.vence, estado: 'usada', fallos: 0 }]);
    // repetir el acuse no rompe nada; el testigo ya no sirve para lo demas
    expect((await R(s, 'POST', `/api/enlaces/${leido.id}/solicitud/${testigo}/acuse`, codificarAcuse(leido.id))).status).toBe(204);
    expect((await paso(s, leido.id, testigo)).j).toEqual({ version: 1, id: leido.id, paso: 9, motivo: 'cerrada' });
    expect((await solicitar(s, leido.id)).r.status).toBe(404);
  });
});

describe('enlaces: registro y firma de E', () => {
  it('201, repetido 409, y lo mal formado 400', async () => {
    const s = await levantar();
    const a = await registrar(s);
    expect(a.r.status).toBe(201);
    expect(await a.r.json()).toEqual({});
    expect(statSync(s.archivo).mode & 0o777).toBe(0o600);
    expect(await codigoDe(await E(s, a.e, 'POST', '/api/enlaces', codificarRegistro(a.inv.registro)))).toBe('409 existe');
    // el mismo id con otra llave tampoco entra
    const otro = emisorNuevo();
    expect(await codigoDe(await E(s, otro, 'POST', '/api/enlaces', { ...codificarRegistro(a.inv.registro), ik_e: otro.ik }))).toBe('409 existe');

    const e = emisorNuevo();
    const bueno = (): CableRegistro => codificarRegistro(crearInvitacion('x', e, s.reloj.t).registro);
    const ahora = Math.floor(s.reloj.t / 1000);
    const malos: unknown[] = [
      { ...bueno(), version: 2 },
      { ...bueno(), nonce: 'AAAA' },
      { ...bueno(), vence: ahora + 7 * 86400 + 1 }, // mas de 7 dias
      { ...bueno(), creada: ahora - 100, vence: ahora - 1 }, // ya vencida
      { ...bueno(), creada: ahora + 3600, vence: ahora + 7200 }, // creada en el futuro
      { ...bueno(), vence: ahora }, // vence == creada
      [bueno()],
      'hola',
    ];
    for (const m of malos) expect(await codigoDe(await E(s, e, 'POST', '/api/enlaces', m))).toBe('400 invalido');
    const r = await fetch(`${s.base}/api/enlaces`, { method: 'POST', body: '{no es json', headers: { 'x-santo-firma': firmaDe(e, 'POST', '/api/enlaces', s.reloj.t, '{no es json') } });
    expect(await codigoDe(r)).toBe('400 invalido');
    expect((await estado(s, e)).invitaciones).toEqual([]);
  });

  it('firma: ausente, de otra llave, fuera de ventana y repetida dan 401; en las rutas con id, lo mismo que un id que no existe', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const inv = crearInvitacion('x', e, s.reloj.t);
    const cuerpo = codificarRegistro(inv.registro);
    expect(await codigoDe(await R(s, 'POST', '/api/enlaces', cuerpo))).toBe('401 firma');
    expect(await codigoDe(await E(s, emisorNuevo(), 'POST', '/api/enlaces', cuerpo))).toBe('401 firma');
    expect(await codigoDe(await E(s, e, 'POST', '/api/enlaces', cuerpo, { ts: s.reloj.t - 120_001 }))).toBe('401 firma');
    expect(await codigoDe(await E(s, e, 'POST', '/api/enlaces', cuerpo, { ts: s.reloj.t + 120_001 }))).toBe('401 firma');
    expect((await E(s, e, 'POST', '/api/enlaces', cuerpo, { ts: s.reloj.t - 119_000 })).status).toBe(201);
    const id = inv.registro.id;

    // las rutas con id se verifican con el ik_e guardado; sin firma valida responden como si el id no existiera
    const ajeno = emisorNuevo();
    expect(await codigoDe(await E(s, ajeno, 'POST', `/api/enlaces/${id}/liberar`, { version: 1, id }))).toBe('404 vencida');
    expect(await codigoDe(await E(s, ajeno, 'DELETE', `/api/enlaces/${id}`))).toBe('404 vencida');
    expect(await codigoDe(await R(s, 'POST', `/api/enlaces/${id}/reto`, codificarReto(id, nE())))).toBe('404 vencida');
    expect((await R(s, 'GET', `/api/enlaces/${id}`)).status).toBe(200); // nada de eso la borro
    expect(await codigoDe(await E(s, ajeno, 'GET', `/api/enlaces/emisor/${e.ik}`))).toBe('401 firma');
    expect(await codigoDe(await R(s, 'GET', `/api/enlaces/emisor/${e.ik}`))).toBe('401 firma');
    // firmada para otra ruta o con otro cuerpo
    const ts = s.reloj.t + 5000;
    const texto = JSON.stringify({ version: 1, id });
    const r1 = await fetch(`${s.base}/api/enlaces/${id}/liberar`, { method: 'POST', body: texto, headers: { 'x-santo-firma': firmaDe(e, 'POST', `/api/enlaces/${id}/rechazo`, ts, texto) } });
    expect(await codigoDe(r1)).toBe('404 vencida');
    const r2 = await fetch(`${s.base}/api/enlaces/${id}/liberar`, { method: 'POST', body: texto + ' ', headers: { 'x-santo-firma': firmaDe(e, 'POST', `/api/enlaces/${id}/liberar`, ts, texto) } });
    expect(await codigoDe(r2)).toBe('404 vencida');

    // la misma firma sirve una sola vez
    const cab = { 'x-santo-firma': firmaDe(e, 'POST', `/api/enlaces/${id}/liberar`, ts, texto) };
    expect((await fetch(`${s.base}/api/enlaces/${id}/liberar`, { method: 'POST', body: texto, headers: cab })).status).toBe(204);
    expect(await codigoDe(await fetch(`${s.base}/api/enlaces/${id}/liberar`, { method: 'POST', body: texto, headers: cab }))).toBe('404 vencida');
    const g = { 'x-santo-firma': firmaDe(e, 'GET', `/api/enlaces/emisor/${e.ik}`, ts, '') };
    expect((await fetch(`${s.base}/api/enlaces/emisor/${e.ik}`, { headers: g })).status).toBe(200);
    expect(await codigoDe(await fetch(`${s.base}/api/enlaces/emisor/${e.ik}`, { headers: g }))).toBe('401 firma');
  });

  it('cuerpo demasiado grande da 413 y un secreto de 64 KiB entra', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const r = await E(s, e, 'POST', '/api/enlaces', { version: 1, relleno: 'a'.repeat(120_000) });
    expect(await codigoDe(r)).toBe('413 grande');
    expect((await registrar(s, e, 'a'.repeat(65536))).r.status).toBe(201);
    const id = 'A'.repeat(22);
    expect(await codigoDe(await R(s, 'POST', `/api/enlaces/${id}/solicitud`, { version: 1, id, relleno: 'a'.repeat(5000) }))).toBe('413 grande');
  });

  it('cada emisor ve solo lo suyo; ik_e mal formado da 400', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const b = await registrar(s);
    s.reloj.t += 1000;
    const a2 = await registrar(s, a.e);
    expect((await estado(s, a.e)).invitaciones.map((i) => i.id)).toEqual([a.id, a2.id]);
    expect((await estado(s, b.e)).invitaciones.map((i) => i.id)).toEqual([b.id]);
    const sin = await estado(s, emisorNuevo());
    expect(sin).toEqual({ version: 1, v: 0, invitaciones: [] });
    expect(await codigoDe(await E(s, a.e, 'GET', '/api/enlaces/emisor/corto'))).toBe('400 invalido');
  });

  it('E cancela: S borra todo', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    const v = (await estado(s, a.e)).v;
    expect((await E(s, a.e, 'DELETE', `/api/enlaces/${a.id}`)).status).toBe(204);
    expect(readFileSync(s.archivo, 'utf8')).not.toContain(a.id);
    const est = await estado(s, a.e);
    expect(est.invitaciones).toEqual([]);
    expect(est.v).not.toBe(v);
    expect(await respuesta(await R(s, 'GET', `/api/enlaces/${a.id}`))).toEqual(VENCIDA);
    expect(await paso(s, a.id, sol.testigo)).toEqual(VENCIDA);
    expect(await respuesta(await E(s, a.e, 'DELETE', `/api/enlaces/${a.id}`))).toEqual(VENCIDA);
  });
});

describe('enlaces: orden de los pasos', () => {
  it('un mensaje fuera de orden da 409 orden y no cambia nada', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const id = a.id;
    // sin `ap` (antes de que exista la solicitud) van valores de relleno: esas llamadas no llegan a comparar nada
    let ap: Awaited<ReturnType<typeof iniciarApertura>> | undefined;
    const revelar = (t: string, pk?: Uint8Array) =>
      R(s, 'POST', `/api/enlaces/${id}/solicitud/${t}/revelacion`, codificarRevelacion(id, pk ?? ap?.estado.publica ?? new Uint8Array(32).fill(8), ap?.estado.nR ?? new Uint8Array(32).fill(9)));
    const aprobarRelleno = (ent = ENTREGA) => E(s, a.e, 'POST', `/api/enlaces/${id}/aprobacion`, codificarAprobacion(id, ent));
    const acusar = (t: string) => R(s, 'POST', `/api/enlaces/${id}/solicitud/${t}/acuse`, codificarAcuse(id));

    // sin solicitud
    expect(await codigoDe(await reto(s, a.e, id))).toBe('409 orden');
    expect(await codigoDe(await aprobarRelleno())).toBe('409 orden');
    expect(await codigoDe(await rechazo(s, a.e, id))).toBe('409 orden');
    expect((await E(s, a.e, 'POST', `/api/enlaces/${id}/liberar`, { version: 1, id })).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]!.fallos).toBe(0);

    const sol = await solicitar(s, id);
    const { testigo } = sol;
    ap = sol.ap;
    // antes del reto
    expect(await codigoDe(await revelar(testigo))).toBe('409 orden');
    expect(await codigoDe(await aprobarRelleno())).toBe('409 orden');
    expect(await codigoDe(await acusar(testigo))).toBe('409 orden');
    // el reto se puede repetir igual, no cambiar
    expect((await reto(s, a.e, id)).status).toBe(204);
    expect((await reto(s, a.e, id)).status).toBe(204);
    expect(await codigoDe(await reto(s, a.e, id, new Uint8Array(32).fill(6)))).toBe('409 orden');
    expect((await paso(s, id, testigo)).j).toEqual({ version: 1, id, paso: 1, n_e: b64u(nE()) });
    // antes de la revelacion
    expect(await codigoDe(await aprobarRelleno())).toBe('409 orden');
    expect(await codigoDe(await acusar(testigo))).toBe('409 orden');
    // la revelacion se puede repetir igual, no cambiar
    expect((await revelar(testigo)).status).toBe(204);
    expect((await revelar(testigo)).status).toBe(204);
    expect(await codigoDe(await revelar(testigo, new Uint8Array(32).fill(7)))).toBe('409 orden');
    expect(await codigoDe(await acusar(testigo))).toBe('409 orden');
    // la aprobacion igual
    expect((await aprobarRelleno()).status).toBe(204);
    expect((await aprobarRelleno()).status).toBe(204);
    expect(await codigoDe(await aprobarRelleno({ ...ENTREGA, ct: new Uint8Array(48).fill(9) }))).toBe('409 orden');
    // ya aprobada: ni reto, ni rechazo, ni liberar, ni otra solicitud
    expect(await codigoDe(await reto(s, a.e, id))).toBe('409 orden');
    expect(await codigoDe(await rechazo(s, a.e, id))).toBe('409 orden');
    expect(await codigoDe(await E(s, a.e, 'POST', `/api/enlaces/${id}/liberar`, { version: 1, id }))).toBe('409 orden');
    expect((await solicitar(s, id)).r.status).toBe(404);
    const p = await paso(s, id, testigo);
    expect(p.j).toEqual({ ...codificarAprobacion(id, ENTREGA), paso: 3 });
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'aprobada', fallos: 0 });
  });

  it('la revelacion debe corresponder al compromiso: si no, 400 invalido, sin cambiar nada ni avisar a E', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const id = a.id;
    const sol = await solicitar(s, id);
    expect((await reto(s, a.e, id)).status).toBe(204);
    const antes = await estado(s, a.e);
    const archivo = readFileSync(s.archivo, 'utf8');
    const revelar = (pk: Uint8Array, nR: Uint8Array) =>
      R(s, 'POST', `/api/enlaces/${id}/solicitud/${sol.testigo}/revelacion`, codificarRevelacion(id, pk, nR));
    // quien solo tiene el id (y su propio testigo) no puede hacer que E cuente un fallo con una revelacion cualquiera
    const otra = await iniciarApertura();
    expect(await codigoDe(await revelar(otra.estado.publica, sol.ap.estado.nR))).toBe('400 invalido');
    expect(await codigoDe(await revelar(sol.ap.estado.publica, otra.estado.nR))).toBe('400 invalido');
    expect(await codigoDe(await revelar(new Uint8Array(32), new Uint8Array(32)))).toBe('400 invalido');
    expect(await estado(s, a.e)).toEqual(antes);
    expect(antes.invitaciones[0]!.solicitud).not.toHaveProperty('pk_r');
    expect(readFileSync(s.archivo, 'utf8')).toBe(archivo);
    expect((await paso(s, id, sol.testigo)).j).toMatchObject({ paso: 1 });
    // la que si corresponde entra
    expect((await revelar(sol.ap.estado.publica, sol.ap.estado.nR)).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]!.solicitud).toMatchObject({ pk_r: b64u(sol.ap.estado.publica), n_r: b64u(sol.ap.estado.nR) });
  });

  it('el reto nombra la solicitud que contesta: con otro compromiso da orden y no guarda n_e', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const uno = await solicitar(s, a.id);
    const cuerpo = (c?: unknown) => ({ ...codificarReto(a.id, nE()), ...(c === undefined ? {} : { compromiso: c }) });
    const mandar = (c?: unknown) => E(s, a.e, 'POST', `/api/enlaces/${a.id}/reto`, cuerpo(c));
    // sin el campo, o mal formado: invalido
    expect(await codigoDe(await mandar())).toBe('400 invalido');
    expect(await codigoDe(await mandar('AA'))).toBe('400 invalido');
    expect(await codigoDe(await mandar(7))).toBe('400 invalido');
    // E vio la solicitud `uno`, pero S ya tiene otra: el reto de la vieja no entra
    expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/liberar`, { version: 1, id: a.id })).status).toBe(204);
    const dos = await solicitar(s, a.id);
    expect(await codigoDe(await mandar(b64u(uno.ap.compromiso)))).toBe('409 orden');
    expect((await paso(s, a.id, dos.testigo)).j).toEqual({ version: 1, id: a.id, paso: 0 });
    expect(readFileSync(s.archivo, 'utf8')).not.toContain(b64u(nE()));
    // con el compromiso de la solicitud abierta, entra
    expect((await mandar(b64u(dos.ap.compromiso))).status).toBe(204);
    expect((await paso(s, a.id, dos.testigo)).j).toEqual({ version: 1, id: a.id, paso: 1, n_e: b64u(nE()) });
    // repetirlo igual no rompe nada
    expect((await mandar(b64u(dos.ap.compromiso))).status).toBe(204);
  });

  it('el id del cuerpo debe ser el de la ruta, y el testigo el de la solicitud', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const b = await registrar(s);
    expect(await codigoDe(await R(s, 'POST', `/api/enlaces/${a.id}/solicitud`, codificarSolicitud(b.id, new Uint8Array(32))))).toBe('400 invalido');
    expect(await codigoDe(await R(s, 'POST', `/api/enlaces/${a.id}/solicitud`, { version: 1, id: a.id }))).toBe('400 invalido');
    const { testigo } = await solicitar(s, a.id);
    expect(await codigoDe(await E(s, a.e, 'POST', `/api/enlaces/${a.id}/reto`, codificarReto(b.id, nE())))).toBe('400 invalido');
    expect(await codigoDe(await E(s, a.e, 'POST', `/api/enlaces/${a.id}/reto`, { version: 1, id: a.id, n_e: 'AA' }))).toBe('400 invalido');
    expect(await codigoDe(await E(s, a.e, 'POST', `/api/enlaces/${a.id}/rechazo`, { version: 1, id: a.id, motivo: 'otro' }))).toBe('400 invalido');
    expect((await reto(s, a.e, a.id)).status).toBe(204);
    const otroTestigo = b64u(new Uint8Array(16).fill(1));
    expect(await paso(s, a.id, otroTestigo)).toEqual(VENCIDA);
    expect(await respuesta(await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${otroTestigo}/revelacion`, codificarRevelacion(a.id, new Uint8Array(32), new Uint8Array(32))))).toEqual(VENCIDA);
    // el testigo de una invitacion no sirve en otra
    expect(await paso(s, b.id, testigo)).toEqual(VENCIDA);
    expect((await paso(s, a.id, testigo)).j.paso).toBe(1);
  });

  it('rutas y metodos que no existen', async () => {
    const s = await levantar();
    const a = await registrar(s);
    expect((await R(s, 'GET', '/api/enlaces')).status).toBe(405);
    expect((await R(s, 'PUT', `/api/enlaces/${a.id}`, {})).status).toBe(405);
    expect((await R(s, 'GET', `/api/enlaces/${a.id}/reto`)).status).toBe(405);
    expect((await R(s, 'GET', `/api/enlaces/${a.id}/otra`)).status).toBe(404);
    // un id con otra forma se trata como uno que no existe
    expect(await respuesta(await R(s, 'GET', '/api/enlaces/corto'))).toEqual(VENCIDA);
    const sin = await levantar({ sinEnlaces: true });
    expect((await R(sin, 'GET', `/api/enlaces/${a.id}`)).status).toBe(404);
    expect((await fetch(`${sin.base}/i/${a.id}`)).status).toBe(404);
  });
});

describe('enlaces: una solicitud a la vez', () => {
  it('la segunda da 409 ocupada y E la ve como posiblemente filtrada; liberar la descarta sin contar fallo', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const uno = await solicitar(s, a.id);
    expect(uno.r.status).toBe(201);
    const v0 = (await estado(s, a.e)).v;
    const dos = await solicitar(s, a.id);
    expect(dos.r.status).toBe(409);
    expect(dos.j.codigo).toBe('ocupada');
    let est = await estado(s, a.e);
    expect(est.v).toBeGreaterThan(v0);
    expect(est.invitaciones[0]).toMatchObject({ estado: 'posiblemente-filtrada', fallos: 0, solicitud: { compromiso: b64u(uno.ap.compromiso) } });
    // otra mas no cambia nada (ni la version)
    expect((await solicitar(s, a.id)).r.status).toBe(409);
    expect((await estado(s, a.e)).v).toBe(est.v);

    expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/liberar`, { version: 1, id: a.id })).status).toBe(204);
    est = await estado(s, a.e);
    expect(est.invitaciones[0]).toEqual({ id: a.id, creada: a.inv.registro.creada, vence: a.inv.registro.vence, estado: 'abierta', fallos: 0 });
    // el testigo descartado ve el cierre y ya no sirve
    expect((await paso(s, a.id, uno.testigo)).j).toEqual({ version: 1, id: a.id, paso: 9, motivo: 'cerrada' });
    expect(await respuesta(await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${uno.testigo}/revelacion`, codificarRevelacion(a.id, uno.ap.estado.publica, uno.ap.estado.nR)))).toEqual(VENCIDA);
    const tres = await solicitar(s, a.id);
    expect(tres.r.status).toBe(201);
    expect(tres.testigo).not.toBe(uno.testigo);
    expect((await estado(s, a.e)).invitaciones[0]!.estado).toBe('pendiente');
  });

  it('una solicitud de 24 h caduca sin contar fallo y la siguiente la reemplaza', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const uno = await solicitar(s, a.id);
    s.reloj.t += 24 * 3600e3 - 1;
    expect((await solicitar(s, a.id, { 'x-forwarded-for': '10.0.0.2' })).r.status).toBe(409);
    expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/liberar`, { version: 1, id: a.id })).status).toBe(204);
    const dos = await solicitar(s, a.id, { 'x-forwarded-for': '10.0.0.3' });
    expect(dos.r.status).toBe(201);
    s.reloj.t += 24 * 3600e3;
    const tres = await solicitar(s, a.id, { 'x-forwarded-for': '10.0.0.4' });
    expect(tres.r.status).toBe(201);
    expect((await paso(s, a.id, dos.testigo)).j).toMatchObject({ paso: 9, motivo: 'cerrada' });
    expect((await paso(s, a.id, uno.testigo)).j).toMatchObject({ paso: 9, motivo: 'cerrada' });
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'pendiente', fallos: 0 });
  });

  it('con el aviso de filtrada la solicitud abierta puede terminar (E ya verifico el codigo)', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const uno = await solicitar(s, a.id);
    expect((await reto(s, a.e, a.id)).status).toBe(204);
    expect((await solicitar(s, a.id)).r.status).toBe(409);
    expect((await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${uno.testigo}/revelacion`, codificarRevelacion(a.id, uno.ap.estado.publica, uno.ap.estado.nR))).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'posiblemente-filtrada', solicitud: { pk_r: b64u(uno.ap.estado.publica) } });
    expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/aprobacion`, codificarAprobacion(a.id, ENTREGA))).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]!.estado).toBe('aprobada');
  });
});

describe('enlaces: R suelta su propia solicitud', () => {
  const soltar = (s: S, id: string, testigo: string, cuerpoId = id) =>
    R(s, 'POST', `/api/enlaces/${id}/solicitud/${testigo}/soltar`, { version: 1, id: cuerpoId });

  it('antes de la aprobacion deja la invitacion abierta sin contar fallo, y la siguiente solicitud entra sin aviso', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const uno = await solicitar(s, a.id);
    const v0 = (await estado(s, a.e)).v;
    // el testigo de otro, otro id en el cuerpo u otro metodo no sueltan nada
    expect(await respuesta(await soltar(s, a.id, b64u(new Uint8Array(16).fill(1))))).toEqual(VENCIDA);
    expect(await codigoDe(await soltar(s, a.id, uno.testigo, b64u(new Uint8Array(16).fill(2))))).toBe('400 invalido');
    expect((await R(s, 'GET', `/api/enlaces/${a.id}/solicitud/${uno.testigo}/soltar`)).status).toBe(405);
    expect((await estado(s, a.e)).v).toBe(v0);

    // E, que espera, se entera
    const espera = estado(s, a.e, `?v=${v0}&espera=20`);
    await new Promise((r) => setTimeout(r, 150));
    expect((await soltar(s, a.id, uno.testigo)).status).toBe(204);
    const tras = await espera;
    expect(tras.invitaciones[0]).toEqual({ id: a.id, creada: a.inv.registro.creada, vence: a.inv.registro.vence, estado: 'abierta', fallos: 0 });
    expect((await paso(s, a.id, uno.testigo)).j).toEqual({ version: 1, id: a.id, paso: 9, motivo: 'cerrada' });
    // repetirlo no cambia nada
    expect((await soltar(s, a.id, uno.testigo)).status).toBe(204);
    expect((await estado(s, a.e)).v).toBe(tras.v);

    // la misma persona recarga: su solicitud nueva entra y no hay aviso de filtrada
    const dos = await solicitar(s, a.id);
    expect(dos.r.status).toBe(201);
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'pendiente', fallos: 0 });
    // tambien despues del reto y de la revelacion
    expect((await reto(s, a.e, a.id)).status).toBe(204);
    expect((await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${dos.testigo}/revelacion`, codificarRevelacion(a.id, dos.ap.estado.publica, dos.ap.estado.nR))).status).toBe(204);
    expect((await soltar(s, a.id, dos.testigo)).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'abierta', fallos: 0 });
    expect((await R(s, 'GET', `/api/enlaces/${a.id}`)).status).toBe(200);
  });

  it('ya aprobada no se suelta; con el aviso de filtrada tampoco (quien lo quita es E)', async () => {
    const s = await levantar();
    const a = await hastaAprobada(s);
    expect(await codigoDe(await soltar(s, a.id, a.testigo))).toBe('409 orden');
    expect((await paso(s, a.id, a.testigo)).j).toMatchObject({ paso: 3 });
    expect((await R(s, 'POST', `/api/enlaces/${a.id}/solicitud/${a.testigo}/acuse`, codificarAcuse(a.id))).status).toBe(204);
    // tras el acuse el testigo ya esta cerrado: soltar no cambia nada
    expect((await soltar(s, a.id, a.testigo)).status).toBe(204);
    expect((await estado(s, a.e)).invitaciones[0]).toMatchObject({ estado: 'usada' });

    const b = await registrar(s);
    const uno = await solicitar(s, b.id);
    expect((await solicitar(s, b.id)).r.status).toBe(409);
    expect((await estado(s, b.e)).invitaciones[0]!.estado).toBe('posiblemente-filtrada');
    expect(await codigoDe(await soltar(s, b.id, uno.testigo))).toBe('409 orden');
    expect((await estado(s, b.e)).invitaciones[0]!.estado).toBe('posiblemente-filtrada');
  });
});

describe('enlaces: rechazo y quinto fallo', () => {
  it('el rechazo cuenta, cierra la solicitud y R lo ve; al quinto S borra c y nonce', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const id = a.id;
    for (let i = 1; i <= 5; i++) {
      const sol = await solicitar(s, id);
      expect(sol.r.status).toBe(201);
      const motivo = i % 2 === 0 ? 'rechazado-por-emisor' : 'codigo';
      const r = await rechazo(s, a.e, id, motivo);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ version: 1, id, fallos: i });
      expect((await paso(s, id, sol.testigo)).j).toEqual({ version: 1, id, paso: 9, motivo });
      // el testigo ya no sirve
      expect(await respuesta(await R(s, 'POST', `/api/enlaces/${id}/solicitud/${sol.testigo}/acuse`, codificarAcuse(id)))).toEqual(VENCIDA);
      // repetir el rechazo no vuelve a contar
      expect(await codigoDe(await rechazo(s, a.e, id))).toBe('409 orden');
      const it = (await estado(s, a.e)).invitaciones[0]!;
      expect(it).toEqual({ id, creada: a.inv.registro.creada, vence: a.inv.registro.vence, estado: i < 5 ? 'abierta' : 'destruida', fallos: i });
      if (i < 5) {
        expect((await R(s, 'GET', `/api/enlaces/${id}`)).status).toBe(200);
        expect(readFileSync(s.archivo, 'utf8')).toContain(b64u(a.inv.registro.cifrado));
      }
    }
    expect(await respuesta(await R(s, 'GET', `/api/enlaces/${id}`))).toEqual(VENCIDA);
    expect((await solicitar(s, id)).r.status).toBe(404);
    const disco = readFileSync(s.archivo, 'utf8');
    expect(disco).not.toContain(b64u(a.inv.registro.cifrado));
    expect(disco).not.toContain(b64u(a.inv.registro.nonce));
    expect(disco).toContain(id);
    expect(await codigoDe(await reto(s, a.e, id))).toBe('409 orden');
    expect(await codigoDe(await E(s, a.e, 'POST', `/api/enlaces/${id}/liberar`, { version: 1, id }))).toBe('409 orden');
    // E todavia la puede cancelar
    expect((await E(s, a.e, 'DELETE', `/api/enlaces/${id}`)).status).toBe(204);
  });
});

describe('enlaces: inexistente es igual que vencida', () => {
  it('las mismas respuestas, byte a byte, en cada ruta', async () => {
    const s = await levantar();
    // vigencia de 30 s: vence antes de que toque la purga (cada minuto), asi que se prueba la regla y no el borrado
    const a = await registrar(s, emisorNuevo(), 'x', 30e3);
    const sol = await solicitar(s, a.id);
    s.reloj.t += 30e3; // el segundo exacto en que vence
    expect(readFileSync(s.archivo, 'utf8')).toContain(a.id);
    const fantasma = b64u(new Uint8Array(16).fill(0xab));
    const texto = async (r: Response) => `${r.status} ${r.headers.get('content-type')} ${(await r.text()).replaceAll(fantasma, a.id)}`;
    for (const id of [a.id, fantasma]) {
      const rutasR: Array<[string, string, unknown?]> = [
        ['GET', `/api/enlaces/${id}`],
        ['POST', `/api/enlaces/${id}/solicitud`, codificarSolicitud(id, new Uint8Array(32))],
        ['GET', `/api/enlaces/${id}/solicitud/${sol.testigo}`],
        ['POST', `/api/enlaces/${id}/solicitud/${sol.testigo}/revelacion`, codificarRevelacion(id, new Uint8Array(32), new Uint8Array(32))],
        ['POST', `/api/enlaces/${id}/solicitud/${sol.testigo}/acuse`, codificarAcuse(id)],
        ['POST', `/api/enlaces/${id}/solicitud/${sol.testigo}/soltar`, codificarAcuse(id)],
      ];
      for (const [m, ruta, cuerpo] of rutasR) {
        expect(await texto(await R(s, m, ruta, cuerpo)), `${m} ${ruta}`).toBe('404 application/json; charset=utf-8 {"error":"Este enlace ya no está disponible.","codigo":"vencida"}');
      }
      const rutasE: Array<[string, string, unknown?]> = [
        ['POST', `/api/enlaces/${id}/reto`, codificarReto(id, nE())],
        ['POST', `/api/enlaces/${id}/aprobacion`, codificarAprobacion(id, ENTREGA)],
        ['POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, 'codigo')],
        ['POST', `/api/enlaces/${id}/liberar`, { version: 1, id }],
        ['DELETE', `/api/enlaces/${id}`],
      ];
      for (const [m, ruta, cuerpo] of rutasE) {
        expect(await texto(await E(s, a.e, m, ruta, cuerpo)), `${m} ${ruta}`).toBe('404 application/json; charset=utf-8 {"error":"Este enlace ya no está disponible.","codigo":"vencida"}');
      }
    }
    expect((await estado(s, a.e)).invitaciones).toEqual([]);
    expect(readFileSync(s.archivo, 'utf8')).toContain(a.id); // seguia en el archivo: nada de lo anterior fue por la purga
  });

  it('sin firma valida, las rutas de E responden lo mismo, byte a byte, exista o no el id: viva, usada, destruida o inexistente', async () => {
    const s = await levantar({ topes: { solicitudesPorIpMin: 100 } });
    const viva = await registrar(s);
    const usada = await hastaAprobada(s);
    expect((await R(s, 'POST', `/api/enlaces/${usada.id}/solicitud/${usada.testigo}/acuse`, codificarAcuse(usada.id))).status).toBe(204);
    const destruida = await registrar(s);
    for (let n = 0; n < 5; n++) {
      expect((await solicitar(s, destruida.id)).r.status).toBe(201);
      expect((await rechazo(s, destruida.e, destruida.id)).status).toBe(200);
    }
    const fantasma = b64u(new Uint8Array(16).fill(0xab));
    const casos: Array<[string, string, Emisor | undefined]> = [
      ['viva', viva.id, viva.e], ['usada', usada.id, usada.e], ['destruida', destruida.id, destruida.e], ['inexistente', fantasma, undefined],
    ];
    const estados = (await Promise.all(casos.slice(0, 3).map(async ([, id, e]) => (await estado(s, e!)).invitaciones.find((i) => i.id === id)!.estado)));
    expect(estados).toEqual(['abierta', 'usada', 'destruida']);
    const ajeno = emisorNuevo();
    const texto = async (r: Response, id: string) => `${r.status} ${r.headers.get('content-type')} ${(await r.text()).replaceAll(id, 'ID')}`;
    const ESPERADO = '404 application/json; charset=utf-8 {"error":"Este enlace ya no está disponible.","codigo":"vencida"}';
    for (const [nombre, id, dueno] of casos) {
      const rutasE: Array<[string, string, unknown?]> = [
        ['POST', `/api/enlaces/${id}/reto`, { ...codificarReto(id, nE()), compromiso: b64u(new Uint8Array(32)) }],
        ['POST', `/api/enlaces/${id}/aprobacion`, codificarAprobacion(id, ENTREGA)],
        ['POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, 'codigo')],
        ['POST', `/api/enlaces/${id}/liberar`, { version: 1, id }],
        ['DELETE', `/api/enlaces/${id}`],
      ];
      for (const [m, ruta, cuerpo] of rutasE) {
        const marca = `${nombre}: ${m} ${ruta.replace(id, 'ID')}`;
        // sin firma, con la firma de otra llave, y con la del dueno fuera de la ventana
        expect(await texto(await R(s, m, ruta, cuerpo), id), `${marca} sin firma`).toBe(ESPERADO);
        expect(await texto(await E(s, ajeno, m, ruta, cuerpo), id), `${marca} otra llave`).toBe(ESPERADO);
        expect(await texto(await E(s, dueno ?? ajeno, m, ruta, cuerpo, { ts: s.reloj.t - 120_001 }), id), `${marca} fuera de ventana`).toBe(ESPERADO);
      }
    }
    // nada de eso cambio nada: el dueno, con su firma, si ve la diferencia (y solo el)
    expect((await estado(s, viva.e)).invitaciones[0]).toMatchObject({ estado: 'abierta', fallos: 0 });
    expect(await codigoDe(await rechazo(s, usada.e, usada.id))).toBe('409 orden');
    expect(await codigoDe(await rechazo(s, destruida.e, destruida.id))).toBe('409 orden');
    expect((await E(s, destruida.e, 'DELETE', `/api/enlaces/${destruida.id}`)).status).toBe(204);
  });

  it('1 s antes de vencer todavia sirve', async () => {
    const s = await levantar();
    const a = await registrar(s, emisorNuevo(), 'x', 30e3);
    s.reloj.t += 30e3 - 1000;
    expect((await R(s, 'GET', `/api/enlaces/${a.id}`)).status).toBe(200);
    expect((await estado(s, a.e)).invitaciones).toHaveLength(1);
  });
});

describe('enlaces: purga y persistencia', () => {
  it('la purga borra del disco lo vencido y sube la version del emisor', async () => {
    const s = await levantar();
    const e = emisorNuevo();
    const corta = await registrar(s, e, 'corta', 3600e3);
    s.reloj.t += 1000;
    const larga = await registrar(s, e, 'larga', 7200e3);
    const v = (await estado(s, e)).v;
    s.reloj.t += 3600e3; // pasa mas de un minuto: la siguiente peticion purga
    expect((await fetch(`${s.base}/api/enlaces/${larga.id}`)).status).toBe(200);
    const disco = readFileSync(s.archivo, 'utf8');
    expect(disco).not.toContain(corta.id);
    expect(disco).not.toContain(b64u(corta.inv.registro.cifrado));
    expect(disco).toContain(larga.id);
    const est = await estado(s, e);
    expect(est.invitaciones.map((i) => i.id)).toEqual([larga.id]);
    expect(est.v).not.toBe(v);
    // el id purgado se puede volver a ver como inexistente
    expect(await respuesta(await R(s, 'GET', `/api/enlaces/${corta.id}`))).toEqual(VENCIDA);
    s.reloj.t += 7200e3;
    expect((await fetch(`${s.base}/api/salud`)).status).toBe(200);
    expect((await estado(s, e)).invitaciones).toEqual([]);
    expect(JSON.parse(readFileSync(s.archivo, 'utf8'))).toEqual({ version: 1, sal: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), invitaciones: {}, emisores: {} });
  });

  it('tras reiniciar sigue todo donde estaba', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id, { 'user-agent': UA_ANDROID });
    expect((await reto(s, a.e, a.id)).status).toBe(204);
    expect((await E(s, a.e, 'PUT', `/api/enlaces/emisor/${a.e.ik}/push`, { version: 1, suscripcion: SUB })).status).toBe(204);
    const antes = await estado(s, a.e);
    await s.cerrar();

    const s2 = await levantar({ dir: s.dir, reloj: s.reloj });
    expect(await estado(s2, a.e)).toEqual(antes);
    expect((await paso(s2, a.id, sol.testigo)).j).toEqual({ version: 1, id: a.id, paso: 1, n_e: b64u(nE()) });
    expect((await R(s2, 'POST', `/api/enlaces/${a.id}/solicitud/${sol.testigo}/revelacion`, codificarRevelacion(a.id, sol.ap.estado.publica, sol.ap.estado.nR))).status).toBe(204);
    const rr = await R(s2, 'GET', `/api/enlaces/${a.id}`);
    expect(leerRegistroServido(await rr.json())).toEqual({ ...a.inv.registro, creada: 0 });
    // la suscripcion tambien sobrevive
    expect((await rechazo(s2, a.e, a.id)).status).toBe(200);
    await solicitar(s2, a.id);
    await vi.waitFor(() => expect(s2.pushes).toHaveLength(1));
    expect(readdirSync(s.dir).filter((f) => f.includes('.tmp'))).toEqual([]);
  });

  it('un archivo dañado se aparta y se empieza vacio; una entrada con mala forma se descarta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'en-'));
    const archivo = join(dir, 'enlaces.json');
    writeFileSync(archivo, '{"version":1,"invitaciones":{"a":');
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await levantar({ dir });
    expect(readdirSync(dir).some((f) => f.startsWith('enlaces.json.malo-'))).toBe(true);
    expect(errores).toHaveBeenCalledTimes(1);
    const a = await registrar(s);
    expect(a.r.status).toBe(201);
    await s.cerrar();

    const j = JSON.parse(readFileSync(archivo, 'utf8')) as { invitaciones: Record<string, unknown> };
    j.invitaciones['B'.repeat(22)] = { ikE: 7, c: null };
    j.invitaciones['C'.repeat(21) + 'A'] = { ...(j.invitaciones[a.id] as object), solicitud: { testigo: 5 } };
    writeFileSync(archivo, JSON.stringify(j));
    const s2 = await levantar({ dir });
    expect(errores).toHaveBeenCalledTimes(2);
    expect((await estado(s2, a.e)).invitaciones.map((i) => i.id)).toEqual([a.id]);
  });

  it('el almacen solo: si no se puede guardar, el cambio no queda', () => {
    const dir = mkdtempSync(join(tmpdir(), 'en-'));
    const reloj = { t: T0 };
    const cambios: string[] = [];
    const al = new Enlaces(join(dir, 'e.json'), () => reloj.t, {}, (ik, id) => cambios.push(`${ik.slice(0, 2)}:${id}`));
    const e = emisorNuevo();
    const r = codificarRegistro(crearInvitacion('x', e, reloj.t).registro);
    al.registrar(r);
    expect(cambios).toHaveLength(1);
    const v = al.version(e.ik);
    const sinDisco = new Enlaces(join(dir, 'no-existe', 'e.json'), () => reloj.t);
    expect(() => sinDisco.registrar(r)).toThrow();
    expect(sinDisco.estadoEmisor(e.ik)).toEqual({ version: 1, v: 0, invitaciones: [] });
    expect(() => sinDisco.registro(r.id)).toThrow();
    // y lo leido del disco es lo mismo que habia
    const otra = new Enlaces(join(dir, 'e.json'), () => reloj.t);
    expect(otra.estadoEmisor(e.ik)).toEqual(al.estadoEmisor(e.ik));
    expect(otra.version(e.ik)).toBe(v);
    expect(otra.registro(r.id)).toEqual({ version: 1, id: r.id, c: r.c, nonce: r.nonce, ik_e: r.ik_e, vence: r.vence });
  });
});

describe('enlaces: limites', () => {
  it('creaciones por hora por IP', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 2 } });
    expect((await registrar(s)).r.status).toBe(201);
    expect((await registrar(s)).r.status).toBe(201);
    expect(await codigoDe((await registrar(s)).r)).toBe('429 limite');
    // otra IP (la que dice el proxy) tiene su propio cupo
    expect((await registrar(s, emisorNuevo(), 'x', undefined, { 'x-forwarded-for': '203.0.113.9' })).r.status).toBe(201);
    s.reloj.t += 3_600_001;
    expect((await registrar(s)).r.status).toBe(201);
  });

  it('invitaciones vivas por emisor y en total', async () => {
    const s = await levantar({ topes: { porEmisor: 2, total: 4 } });
    const e = emisorNuevo();
    const a = await registrar(s, e);
    expect((await registrar(s, e)).r.status).toBe(201);
    expect(await codigoDe((await registrar(s, e)).r)).toBe('429 limite');
    // al cancelar una, cabe otra
    expect((await E(s, e, 'DELETE', `/api/enlaces/${a.id}`)).status).toBe(204);
    expect((await registrar(s, e)).r.status).toBe(201);
    expect((await registrar(s)).r.status).toBe(201);
    expect((await registrar(s)).r.status).toBe(201);
    expect(await codigoDe((await registrar(s)).r)).toBe('429 limite');
  });

  it('bytes en total', async () => {
    const s = await levantar({ topes: { bytesTotal: 3000 } });
    expect((await registrar(s, emisorNuevo(), 'a'.repeat(1500))).r.status).toBe(201);
    expect(await codigoDe((await registrar(s, emisorNuevo(), 'a'.repeat(1500))).r)).toBe('429 limite');
    expect((await registrar(s, emisorNuevo(), 'a'.repeat(100))).r.status).toBe(201);
  });

  it('bytes vivos por emisor y por IP creadora: una sola IP no llena el tope global; el de IP sobrevive al reinicio', async () => {
    const topes = { bytesPorEmisor: 3000, bytesPorIp: 5000 };
    const s = await levantar({ topes });
    const grande = 'a'.repeat(1500); // unos 2022 caracteres de cifrado
    const e1 = emisorNuevo();
    expect((await registrar(s, e1, grande)).r.status).toBe(201);
    expect(await codigoDe((await registrar(s, e1, grande)).r)).toBe('429 limite');
    expect((await registrar(s, e1, 'a'.repeat(100))).r.status).toBe(201);
    // otro emisor desde la misma IP: cabe uno mas, y con el siguiente la IP se pasa
    const e2 = emisorNuevo();
    const dos = await registrar(s, e2, grande);
    expect(dos.r.status).toBe(201);
    expect(await codigoDe((await registrar(s, emisorNuevo(), grande)).r)).toBe('429 limite');
    // desde otra IP si entra: el tope global sigue lejos
    expect((await registrar(s, emisorNuevo(), grande, undefined, { 'x-forwarded-for': '203.0.113.9' })).r.status).toBe(201);
    // al cancelar uno, la IP recupera ese espacio
    expect((await E(s, e2, 'DELETE', `/api/enlaces/${dos.id}`)).status).toBe(204);
    const tres = await registrar(s, emisorNuevo(), grande);
    expect(tres.r.status).toBe(201);
    // cuando S borra el cifrado (aqui, por el quinto fallo) tambien
    for (let n = 0; n < 5; n++) {
      expect((await solicitar(s, tres.id)).r.status).toBe(201);
      expect((await rechazo(s, tres.e, tres.id)).status).toBe(200);
    }
    const cuatro = await registrar(s, emisorNuevo(), grande);
    expect(cuatro.r.status).toBe(201);
    expect(await codigoDe((await registrar(s, emisorNuevo(), grande)).r)).toBe('429 limite');
    // en el archivo no queda la IP, y de una invitacion sin cifrado no queda ni su marca
    const archivo = JSON.parse(readFileSync(s.archivo, 'utf8')) as { invitaciones: Record<string, { ip?: string }> };
    expect(readFileSync(s.archivo, 'utf8')).not.toMatch(/127\.0\.0\.1|203\.0\.113\.9/);
    expect(archivo.invitaciones[cuatro.id]!.ip).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(archivo.invitaciones[tres.id]).not.toHaveProperty('ip');
    // tras reiniciar, la misma IP sigue con lo suyo contado
    await s.cerrar();
    const s2 = await levantar({ dir: s.dir, reloj: s.reloj, topes });
    expect(await codigoDe((await registrar(s2, emisorNuevo(), grande)).r)).toBe('429 limite');
    expect((await registrar(s2, emisorNuevo(), grande, undefined, { 'x-forwarded-for': '198.51.100.7' })).r.status).toBe(201);
  });

  it('solicitudes por minuto por IP', async () => {
    const s = await levantar({ topes: { solicitudesPorIpMin: 3 } });
    const a = await registrar(s);
    expect((await solicitar(s, a.id)).r.status).toBe(201);
    expect((await solicitar(s, a.id)).r.status).toBe(409);
    expect((await solicitar(s, b64u(new Uint8Array(16)))).r.status).toBe(404);
    const cuarta = await solicitar(s, a.id);
    expect(cuarta.r.status).toBe(429);
    expect(cuarta.j.codigo).toBe('limite');
    expect((await solicitar(s, a.id, { 'x-forwarded-for': '203.0.113.9' })).r.status).toBe(409);
    s.reloj.t += 60_001;
    expect((await solicitar(s, a.id)).r.status).toBe(409);
  });
});

describe('enlaces: esperas largas', () => {
  it('E espera con su version y despierta cuando llega una solicitud', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const est = await estado(s, a.e);
    const t0 = Date.now();
    const espera = estado(s, a.e, `?v=${est.v}&espera=20`);
    await new Promise((r) => setTimeout(r, 150));
    const sol = await solicitar(s, a.id);
    const nuevo = await espera;
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(nuevo.v).toBeGreaterThan(est.v);
    expect(nuevo.invitaciones[0]).toMatchObject({ estado: 'pendiente', solicitud: { compromiso: b64u(sol.ap.compromiso) } });
    // con una version vieja responde de una vez
    const t1 = Date.now();
    expect((await estado(s, a.e, `?v=${est.v}&espera=20`)).v).toBe(nuevo.v);
    expect(Date.now() - t1).toBeLessThan(5000);
  });

  it('R espera su paso y despierta con el reto y con el rechazo', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    const t0 = Date.now();
    const espera = paso(s, a.id, sol.testigo, '?paso=0&espera=20');
    await new Promise((r) => setTimeout(r, 150));
    expect((await reto(s, a.e, a.id)).status).toBe(204);
    expect((await espera).j).toEqual({ version: 1, id: a.id, paso: 1, n_e: b64u(nE()) });
    const espera2 = paso(s, a.id, sol.testigo, '?paso=1&espera=20');
    await new Promise((r) => setTimeout(r, 150));
    expect((await rechazo(s, a.e, a.id, 'rechazado-por-emisor')).status).toBe(200);
    expect((await espera2).j).toEqual({ version: 1, id: a.id, paso: 9, motivo: 'rechazado-por-emisor' });
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  it('si E cancela, el R que espera recibe vencida', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    const espera = paso(s, a.id, sol.testigo, '?paso=0&espera=20');
    await new Promise((r) => setTimeout(r, 150));
    expect((await E(s, a.e, 'DELETE', `/api/enlaces/${a.id}`)).status).toBe(204);
    expect(await espera).toEqual(VENCIDA);
  });

  it('sin cambios vuelve al cumplirse la espera con el mismo estado', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    const est = await estado(s, a.e);
    const t0 = Date.now();
    const [e2, p2] = await Promise.all([estado(s, a.e, `?v=${est.v}&espera=1`), paso(s, a.id, sol.testigo, '?paso=0&espera=1')]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(e2).toEqual(est);
    expect(p2.j).toEqual({ version: 1, id: a.id, paso: 0 });
    // espera fuera de rango o mal escrita: se toma como 0 o se recorta, nunca falla
    expect((await paso(s, a.id, sol.testigo, '?paso=0&espera=abc')).status).toBe(200);
    expect((await paso(s, a.id, sol.testigo, '?paso=x')).status).toBe(200);
  });
});

describe('enlaces: esperas que no deben retenerse', () => {
  it('un testigo ya cerrado nunca espera, sea cual sea el paso pedido; y el que espera con un paso alto despierta al cerrarse', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    // abierta, con un paso pedido que nunca llegara: espera, y el cierre la despierta
    const t0 = Date.now();
    const espera = paso(s, a.id, sol.testigo, '?paso=50&espera=20');
    await new Promise((r) => setTimeout(r, 150));
    expect((await rechazo(s, a.e, a.id)).status).toBe(200);
    expect((await espera).j).toEqual({ version: 1, id: a.id, paso: 9, motivo: 'codigo' });
    expect(Date.now() - t0).toBeLessThan(10_000);
    // ya cerrada: responde de una vez con cualquier paso
    for (const pedido of [0, 3, 9, 10, 999_999]) {
      const t1 = Date.now();
      expect((await paso(s, a.id, sol.testigo, `?paso=${pedido}&espera=20`)).j).toEqual({ version: 1, id: a.id, paso: 9, motivo: 'codigo' });
      expect(Date.now() - t1, `paso=${pedido}`).toBeLessThan(5000);
    }
  });

  it('tope de esperas abiertas por clave: pasado el tope se responde sin esperar', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const sol = await solicitar(s, a.id);
    const t0 = Date.now();
    const abiertas = Array.from({ length: 16 }, () => paso(s, a.id, sol.testigo, '?paso=0&espera=6'));
    await new Promise((r) => setTimeout(r, 500));
    const t1 = Date.now();
    expect((await paso(s, a.id, sol.testigo, '?paso=0&espera=6')).j).toEqual({ version: 1, id: a.id, paso: 0 });
    expect(Date.now() - t1).toBeLessThan(3000);
    // las 16 primeras si esperaron
    for (const r of await Promise.all(abiertas)) expect(r.j).toEqual({ version: 1, id: a.id, paso: 0 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5900);
  });
});

describe('enlaces: aviso push a E', () => {
  it('con suscripcion, cada solicitud nueva avisa con la carga fija; null la quita', async () => {
    const s = await levantar();
    const a = await registrar(s);
    const ruta = `/api/enlaces/emisor/${a.e.ik}/push`;
    expect(await codigoDe(await E(s, a.e, 'PUT', ruta, { version: 1, suscripcion: { endpoint: 'https://example.com/x', keys: { p256dh: 'p', auth: 'a' } } }))).toBe('400 invalido');
    expect(await codigoDe(await E(s, a.e, 'PUT', ruta, { suscripcion: SUB }))).toBe('400 invalido');
    expect(await codigoDe(await R(s, 'PUT', ruta, { version: 1, suscripcion: SUB }))).toBe('401 firma');
    // sin invitaciones no se guarda nada
    const nadie = emisorNuevo();
    expect(await respuesta(await E(s, nadie, 'PUT', `/api/enlaces/emisor/${nadie.ik}/push`, { version: 1, suscripcion: SUB }))).toEqual(VENCIDA);

    expect((await E(s, a.e, 'PUT', ruta, { version: 1, suscripcion: SUB })).status).toBe(204);
    await solicitar(s, a.id);
    await vi.waitFor(() => expect(s.pushes).toEqual([{ sub: SUB, carga: CARGA_PUSH_ENLACE }]));
    expect(CARGA_PUSH_ENLACE).toBe('{"t":"enlace"}');
    // la segunda (rechazada) no avisa de nuevo
    await solicitar(s, a.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.pushes).toHaveLength(1);

    expect((await E(s, a.e, 'PUT', ruta, { version: 1, suscripcion: null })).status).toBe(204);
    expect((await E(s, a.e, 'POST', `/api/enlaces/${a.id}/liberar`, { version: 1, id: a.id })).status).toBe(204);
    expect((await solicitar(s, a.id)).r.status).toBe(201);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.pushes).toHaveLength(1);
    expect(readFileSync(s.archivo, 'utf8')).not.toContain('fcm.googleapis.com');
  });

  it('repetir la misma suscripcion no reescribe el archivo, y los cambios tienen tope por IP y por emisor', async () => {
    const s = await levantar({ topes: { cambiosPushPorHora: 3 } });
    const a = await registrar(s);
    const ruta = `/api/enlaces/emisor/${a.e.ik}/push`;
    const poner = (sub: unknown, cabeceras: Record<string, string> = {}) => E(s, a.e, 'PUT', ruta, { version: 1, suscripcion: sub }, { cabeceras });
    const otra = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/otra-${n}`, keys: { p256dh: 'p', auth: 'a' } });
    // quitar la que no hay tampoco escribe
    const inodo = () => statSync(s.archivo).ino;
    const i0 = inodo();
    expect((await poner(null)).status).toBe(204);
    expect(inodo()).toBe(i0);
    expect((await poner(SUB)).status).toBe(204);
    const i1 = inodo();
    expect(i1).not.toBe(i0);
    // la misma, muchas veces: 204, sin tocar el disco y sin gastar el cupo de cambios
    for (let n = 0; n < 10; n++) expect((await poner({ keys: { auth: 'a', p256dh: 'p' }, endpoint: SUB.endpoint })).status).toBe(204);
    expect(inodo()).toBe(i1);
    // cambios de verdad: el cupo es 3 por hora (ya va 1)
    expect((await poner(otra(1))).status).toBe(204);
    expect((await poner(otra(2))).status).toBe(204);
    const i3 = inodo();
    expect(await codigoDe(await poner(otra(3)))).toBe('429 limite');
    expect(inodo()).toBe(i3);
    expect(readFileSync(s.archivo, 'utf8')).toContain('otra-2');
    // el cupo tambien es del emisor: desde otra IP sigue sin poder; repetir la que ya esta si puede
    expect(await codigoDe(await poner(otra(3), { 'x-forwarded-for': '203.0.113.9' }))).toBe('429 limite');
    expect((await poner(otra(2))).status).toBe(204);
    // y de la IP: otro emisor desde la misma IP tampoco puede
    const b = await registrar(s);
    expect(await codigoDe(await E(s, b.e, 'PUT', `/api/enlaces/emisor/${b.e.ik}/push`, { version: 1, suscripcion: SUB }))).toBe('429 limite');
    expect((await E(s, b.e, 'PUT', `/api/enlaces/emisor/${b.e.ik}/push`, { version: 1, suscripcion: SUB }, { cabeceras: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(204);
    s.reloj.t += 3_600_001;
    expect((await poner(otra(3))).status).toBe(204);
  });

  it('una suscripcion que responde 410 se borra', async () => {
    const s = await levantar({ fallo: 410 });
    const a = await registrar(s);
    expect((await E(s, a.e, 'PUT', `/api/enlaces/emisor/${a.e.ik}/push`, { version: 1, suscripcion: SUB })).status).toBe(204);
    expect(readFileSync(s.archivo, 'utf8')).toContain('fcm.googleapis.com');
    await solicitar(s, a.id);
    await vi.waitFor(() => expect(readFileSync(s.archivo, 'utf8')).not.toContain('fcm.googleapis.com'));
    expect((await rechazo(s, a.e, a.id)).status).toBe(200);
    await solicitar(s, a.id);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.pushes).toHaveLength(1);
  });
});

describe('enlaces: la pagina de R', () => {
  it('GET /i/<id> sirve recibir.html con las cabeceras de la app y no-store', async () => {
    const s = await levantar();
    const id = b64u(new Uint8Array(16).fill(1));
    const r = await fetch(`${s.base}/i/${id}`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('<html>recibir</html>');
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000');
    const app = await fetch(`${s.base}/app/`);
    expect(r.headers.get('content-security-policy')).toBe(app.headers.get('content-security-policy'));
    expect(app.headers.get('cache-control')).toBe('no-cache');
    // la misma pagina exista o no la invitacion, y con cualquier consulta
    expect((await fetch(`${s.base}/i/${id}?x=1`)).status).toBe(200);
    const h = await fetch(`${s.base}/i/${id}`, { method: 'HEAD' });
    expect(h.status).toBe(200);
    expect(await h.text()).toBe('');
    for (const malo of ['corto', id + 'A', id.slice(0, 21) + '.', id.slice(0, 21) + '%41', `${id}/`, `${id}/x`, '']) {
      expect((await fetch(`${s.base}/i/${malo}`)).status, malo).toBe(404);
    }
    expect((await fetch(`${s.base}/i/${id}`, { method: 'POST' })).status).toBe(405);
  });

  it('sin recibir.html en la carpeta de la app, 404', async () => {
    const s = await levantar({ sinPagina: true });
    expect((await fetch(`${s.base}/i/${b64u(new Uint8Array(16))}`)).status).toBe(404);
  });
});

describe('navegadorDe', () => {
  it('familia y sistema, sin el User-Agent crudo', () => {
    const casos: Array<[string | undefined, string]> = [
      [UA_ANDROID, 'Chrome en Android'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 'Safari en iPhone'],
      ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1', 'Chrome en iPad'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge en Windows'],
      ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15', 'Safari en macOS'],
      ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Firefox en Linux'],
      ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36', 'Samsung Internet en Android'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0', 'Opera en Windows'],
      ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome en ChromeOS'],
      ['curl/8.5.0', 'Navegador desconocido'],
      ['<script>alert(1)</script>', 'Navegador desconocido'],
      ['Firefox/1.0 ' + 'x'.repeat(5000), 'Firefox'],
      [undefined, 'Navegador desconocido'],
      ['', 'Navegador desconocido'],
    ];
    for (const [ua, esperado] of casos) expect(navegadorDe(ua)).toBe(esperado);
  });
});

describe('archivos', () => {
  const MIB = 1_048_576;
  /** Lo que declara un archivo cuyo escalon es `relleno`. */
  const declarado = (relleno: number) => {
    const trozos = Math.ceil(relleno / 262_144);
    return { trozos, bytes: relleno + 16 * trozos };
  };
  const CHICO = declarado(1024); // un trozo de 1040
  const DOS = declarado(524_288); // dos trozos de 262160
  const trozo = (largo: number, relleno = 7): Buffer => Buffer.alloc(largo, relleno);
  const T = 262_160;

  interface Almacen { al: Enlaces; trozos: Trozos; dir: string; ruta: string; carpeta: string; reloj: { t: number }; cambios: string[] }
  function abrirAlmacen(o: { dir?: string; reloj?: { t: number }; topes?: Partial<TopesArchivos>; trozos?: (carpeta: string) => Trozos } = {}): Almacen {
    const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'ar-'));
    const reloj = o.reloj ?? { t: T0 };
    const ruta = join(dir, 'e.json');
    const carpeta = join(dir, 'archivos');
    const trozos = o.trozos?.(carpeta) ?? new Trozos(carpeta);
    const cambios: string[] = [];
    const al = new Enlaces(ruta, () => reloj.t, {}, (_ik, id) => cambios.push(id), { trozos, ...(o.topes ? { topes: o.topes } : {}) });
    return { al, trozos, dir, ruta, carpeta, reloj, cambios };
  }
  function invitar(s: { al: Enlaces; reloj: { t: number } }, e: Emisor = emisorNuevo(), vigenciaMs?: number) {
    const r = codificarRegistro(crearInvitacion('x', e, s.reloj.t, vigenciaMs).registro);
    s.al.registrar(r, '1.2.3.4');
    return { e, r, id: r.id };
  }
  const declarar = (s: { al: Enlaces }, id: string, d = CHICO, o: { claveIp?: string; plan?: PlanArchivos | null; vetado?: boolean } = {}): void =>
    s.al.declararArchivo(id, d, { claveIp: o.claveIp ?? '1.2.3.4', plan: o.plan ?? null, vetado: o.vetado ?? false });
  /** El codigo del ErrorEnlaces que lanza `f`. */
  function codigo(f: () => unknown): string | undefined {
    try {
      f();
    } catch (e) {
      return (e as { codigo?: string }).codigo ?? String(e);
    }
    return undefined;
  }
  /** Invitacion con un archivo de un trozo ya completo. */
  function conArchivo(s: Almacen, vigenciaMs?: number) {
    const a = invitar(s, undefined, vigenciaMs);
    declarar(s, a.id);
    expect(s.al.guardarTrozo(a.id, 0, trozo(1040))).toEqual({ faltan: 0 });
    return a;
  }
  /** Una solicitud revelada y, si se pide, aprobada. */
  async function pedir(s: Almacen, id: string, aprobada = true): Promise<string> {
    const ap = await iniciarApertura();
    const { testigo } = s.al.solicitar(id, b64u(ap.compromiso), 'x');
    s.al.reto(id, b64u(nE()), b64u(ap.compromiso));
    s.al.revelar(id, testigo, b64u(ap.estado.publica), b64u(ap.estado.nR));
    if (aprobada) s.al.aprobar(id, { aprobado: 'a', firma: 'f', enc: 'e', ct: 'c' });
    return testigo;
  }
  const estadoDe = (s: Almacen, e: Emisor) => s.al.estadoEmisor(e.ik).invitaciones;

  it('los topes por omision', () => {
    expect(TOPES_ARCHIVOS).toEqual({
      archivo: 1_048_576, vivosPorEmisor: 8_388_608, vivosPorIp: 8_388_608, porIpHora: 10,
      total: 5_368_709_120, totalSinCuenta: 1_073_741_824, incompletaMs: 3_600_000,
    });
    const { al } = abrirAlmacen();
    expect(al.topeArchivo(null)).toBe(MIB);
    expect(al.topeArchivo({ tope: 5, cuenta: 'c', cupo: 9 })).toBe(5);
  });

  it('declarar y subir: hasta el ultimo trozo el enlace no existe para R, y E ve como va', () => {
    const s = abrirAlmacen();
    const { e, r, id } = invitar(s);
    expect(s.al.archivoDe(id)).toBeUndefined();
    expect(estadoDe(s, e)[0]).not.toHaveProperty('archivo');
    declarar(s, id, DOS);
    const oculto = () => {
      expect(codigo(() => s.al.registro(id))).toBe('vencida');
      expect(codigo(() => s.al.solicitar(id, 'c', 'x'))).toBe('vencida');
    };
    oculto();
    expect(estadoDe(s, e)[0]!.archivo).toEqual({ ...DOS, completo: false });
    expect(s.al.archivoDe(id)).toEqual({ ...DOS, completo: false, tiene: [] });
    expect(s.al.guardarTrozo(id, 1, trozo(T, 1))).toEqual({ faltan: 1 });
    oculto();
    expect(s.al.archivoDe(id)).toEqual({ ...DOS, completo: false, tiene: [1] });
    s.cambios.length = 0;
    const v = s.al.version(e.ik);
    expect(s.al.guardarTrozo(id, 0, trozo(T, 0))).toEqual({ faltan: 0 });
    expect(s.cambios).toEqual([id]);
    expect(s.al.version(e.ik)).toBe(v + 1);
    expect(s.al.archivoDe(id)).toEqual({ ...DOS, completo: true, tiene: [0, 1] });
    expect(estadoDe(s, e)[0]!.archivo).toEqual({ ...DOS, completo: true });
    expect(s.al.registro(id).c).toBe(r.c);
    expect(s.al.solicitar(id, 'c', 'x').ikE).toBe(e.ik);
  });

  it('lo guardado: la cuenta y la marca de la red, nunca la IP; y reabrir conserva el archivo y sus trozos', () => {
    const s = abrirAlmacen();
    const a = invitar(s);
    declarar(s, a.id, DOS, { claveIp: '9.8.7.6', plan: { tope: MIB, cuenta: 'equipo:x', cupo: 10 * MIB } });
    s.al.guardarTrozo(a.id, 0, trozo(T, 1));
    const texto = readFileSync(s.ruta, 'utf8');
    expect(texto).not.toContain('9.8.7.6');
    const j = JSON.parse(texto) as { invitaciones: Record<string, { archivo: unknown }> };
    expect(j.invitaciones[a.id]!.archivo).toEqual({ ...DOS, completo: false, declarado: T0, cuenta: 'equipo:x', red: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) });
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(s2.al.archivoDe(a.id)).toEqual({ ...DOS, completo: false, tiene: [0] });
    expect(s2.al.usoDeCuenta('equipo:x')).toBe(DOS.bytes);
    expect(s2.al.guardarTrozo(a.id, 1, trozo(T, 2))).toEqual({ faltan: 0 });
    const s3 = abrirAlmacen({ dir: s.dir });
    expect(s3.al.archivoDe(a.id)).toEqual({ ...DOS, completo: true, tiene: [0, 1] });
    expect(Buffer.from(s3.trozos.leer(a.id, 0)!).equals(trozo(T, 1))).toBe(true);
  });

  it('un campo archivo con forma invalida descarta la invitacion', () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = abrirAlmacen();
    const a = conArchivo(s);
    const texto = readFileSync(s.ruta, 'utf8');
    const malos = [{ trozos: 2 }, { bytes: 1041 }, { completo: 'si' }, { declarado: null }, { cuenta: 3 }, { red: undefined }];
    for (const malo of malos) {
      const j = JSON.parse(texto) as { invitaciones: Record<string, { archivo: object }> };
      Object.assign(j.invitaciones[a.id]!.archivo, malo);
      const dir = mkdtempSync(join(tmpdir(), 'ar-'));
      writeFileSync(join(dir, 'e.json'), JSON.stringify(j));
      expect(abrirAlmacen({ dir }).al.item(a.id), JSON.stringify(malo)).toBeUndefined();
    }
    expect(errores).toHaveBeenCalledTimes(malos.length);
  });

  it('declararArchivo: solo una vez, sobre una invitacion abierta y con numeros que salen de un archivo', async () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    expect(codigo(() => declarar(s, 'A'.repeat(22)))).toBe('vencida');
    for (const d of [{ trozos: 1, bytes: 1041 }, { trozos: 2, bytes: 1056 }, { trozos: 0, bytes: 1024 }, { trozos: NaN, bytes: 1040 }]) {
      expect(codigo(() => declarar(s, id, d)), JSON.stringify(d)).toBe('invalido');
    }
    expect(codigo(() => declarar(s, id, CHICO, { vetado: true }))).toBe('vetado');
    expect(s.al.archivoDe(id)).toBeUndefined();
    declarar(s, id);
    expect(codigo(() => declarar(s, id))).toBe('orden');
    // con una solicitud abierta, y ya usada
    const b = invitar(s);
    s.al.solicitar(b.id, 'c', 'x');
    expect(codigo(() => declarar(s, b.id))).toBe('orden');
    const c = invitar(s);
    s.al.acusar(c.id, await pedir(s, c.id));
    expect(codigo(() => declarar(s, c.id))).toBe('orden');
  });

  it('tope por archivo: el del plan o el de sin cuenta', () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    expect(codigo(() => declarar(s, id, declarado(2 * MIB)))).toBe('limite');
    const plan = { tope: 2 * MIB, cuenta: 'c', cupo: 8 * MIB };
    expect(codigo(() => declarar(s, id, declarado(3 * MIB), { plan }))).toBe('limite');
    declarar(s, id, declarado(2 * MIB), { plan });
    declarar(s, invitar(s).id, declarado(MIB));
  });

  it('tope de vivos por emisor: cuenta desde la declaracion, y con plan no rige', () => {
    const s = abrirAlmacen({ topes: { vivosPorEmisor: 2_200_000 } });
    const e = emisorNuevo();
    declarar(s, invitar(s, e).id, declarado(MIB));
    declarar(s, invitar(s, e).id, declarado(MIB));
    const { id } = invitar(s, e);
    expect(codigo(() => declarar(s, id, declarado(MIB)))).toBe('limite');
    declarar(s, invitar(s).id, declarado(MIB)); // otro emisor si
    declarar(s, id, declarado(MIB), { plan: { tope: MIB, cuenta: 'c', cupo: 2 * MIB } });
  });

  it('lo que va a cargo de un plan no gasta los topes sin cuenta del mismo emisor ni de la misma IP', () => {
    const s = abrirAlmacen();
    const e = emisorNuevo();
    const plan = { tope: 32 * MIB, cuenta: 'c', cupo: 32 * MIB };
    declarar(s, invitar(s, e).id, declarado(20 * MIB), { plan });
    // siguen cabiendo los 8 MiB de siempre: siete de 1 MiB cifrado, y el octavo ya pasa por las etiquetas
    for (let k = 0; k < 7; k++) declarar(s, invitar(s, e).id, declarado(MIB));
    const { id } = invitar(s, e);
    expect(codigo(() => declarar(s, id, declarado(MIB)))).toBe('limite');
    declarar(s, id, declarado(MIB / 2));
  });

  it('topes por IP, de todos los sin cuenta y del plan', () => {
    const ip = abrirAlmacen({ topes: { vivosPorIp: 1040 } });
    declarar(ip, invitar(ip).id);
    const b = invitar(ip);
    expect(codigo(() => declarar(ip, b.id))).toBe('limite');
    declarar(ip, b.id, CHICO, { claveIp: '5.6.7.8' });

    const sin = abrirAlmacen({ topes: { totalSinCuenta: 2080 } });
    const plan = { tope: MIB, cuenta: 'c', cupo: 2080 };
    declarar(sin, invitar(sin).id, CHICO, { plan }); // no gasta del cupo sin cuenta
    declarar(sin, invitar(sin).id);
    declarar(sin, invitar(sin).id);
    const c = invitar(sin);
    expect(codigo(() => declarar(sin, c.id))).toBe('limite');
    declarar(sin, c.id, CHICO, { plan });
    expect(sin.al.usoDeCuenta('c')).toBe(2080);
    expect(sin.al.usoDeCuenta('otra')).toBe(0);
    const d = invitar(sin);
    expect(codigo(() => declarar(sin, d.id, CHICO, { plan }))).toBe('limite');
    declarar(sin, d.id, CHICO, { plan: { ...plan, cuenta: 'otra' } });
  });

  it('tope total: lleno, tambien con plan; una subida abandonada deja de estorbar', () => {
    const s = abrirAlmacen({ topes: { total: 2080 } });
    const plan = { tope: MIB, cuenta: 'c', cupo: MIB };
    const abandonada = invitar(s);
    declarar(s, abandonada.id);
    declarar(s, invitar(s).id, CHICO, { plan });
    const { id } = invitar(s);
    expect(codigo(() => declarar(s, id))).toBe('lleno');
    expect(codigo(() => declarar(s, id, CHICO, { plan }))).toBe('lleno');
    s.reloj.t += 3_600_000;
    declarar(s, id); // la purga se intenta antes de responder
    expect(s.al.item(abandonada.id)).toBeUndefined();
  });

  it('guardarTrozo: orden, rango y largo', () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    expect(codigo(() => s.al.guardarTrozo('A'.repeat(22), 0, trozo(1040)))).toBe('vencida');
    expect(codigo(() => s.al.guardarTrozo(id, 0, trozo(1040)))).toBe('orden');
    declarar(s, id, DOS);
    for (const n of [-1, 2, 0.5, NaN]) expect(codigo(() => s.al.guardarTrozo(id, n, trozo(T))), String(n)).toBe('invalido');
    for (const largo of [0, T - 1, T + 1]) expect(codigo(() => s.al.guardarTrozo(id, 0, trozo(largo))), String(largo)).toBe('invalido');
    expect(s.trozos.presentes(id)).toEqual([]);
  });

  it('repetir un trozo no cambia nada; otro distinto lo reemplaza hasta completar y despues es orden', () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    declarar(s, id, DOS);
    expect(s.al.guardarTrozo(id, 0, trozo(T, 1))).toEqual({ faltan: 1 });
    expect(s.al.guardarTrozo(id, 0, trozo(T, 1))).toEqual({ faltan: 1 });
    expect(s.al.guardarTrozo(id, 0, trozo(T, 2))).toEqual({ faltan: 1 });
    expect(Buffer.from(s.trozos.leer(id, 0)!).equals(trozo(T, 2))).toBe(true);
    expect(s.al.guardarTrozo(id, 1, trozo(T, 3))).toEqual({ faltan: 0 });
    s.cambios.length = 0;
    expect(s.al.guardarTrozo(id, 1, trozo(T, 3))).toEqual({ faltan: 0 });
    expect(codigo(() => s.al.guardarTrozo(id, 1, trozo(T, 4)))).toBe('orden');
    expect(codigo(() => s.al.guardarTrozo(id, 2, trozo(T, 4)))).toBe('orden');
    expect(Buffer.from(s.trozos.leer(id, 1)!).equals(trozo(T, 3))).toBe(true);
    expect(s.cambios).toEqual([]);
  });

  it('si al completar no se puede guardar el JSON, repetir el ultimo trozo lo termina', () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    declarar(s, id);
    const falla = vi.spyOn(s.al, 'guardar').mockImplementationOnce(() => { throw new Error('disco'); });
    expect(() => s.al.guardarTrozo(id, 0, trozo(1040))).toThrow('disco');
    expect(s.al.archivoDe(id)!.completo).toBe(false);
    falla.mockRestore();
    expect(s.al.guardarTrozo(id, 0, trozo(1040))).toEqual({ faltan: 0 });
    expect(s.al.archivoDe(id)!.completo).toBe(true);
  });

  it('disco lleno al escribir un trozo: lleno, nada a medias, y los enlaces de texto siguen entrando', () => {
    class SinEspacio extends Trozos {
      lleno = false;
      override escribir(id: string, n: number, datos: Buffer): void {
        if (this.lleno) throw new ErrorDisco('ENOSPC');
        super.escribir(id, n, datos);
      }
    }
    let t!: SinEspacio;
    const s = abrirAlmacen({ trozos: (c) => (t = new SinEspacio(c)) });
    const { id } = invitar(s);
    declarar(s, id, DOS);
    s.al.guardarTrozo(id, 0, trozo(T));
    t.lleno = true;
    expect(codigo(() => s.al.guardarTrozo(id, 1, trozo(T)))).toBe('lleno');
    expect(s.trozos.presentes(id)).toEqual([0]);
    expect(s.al.archivoDe(id)).toEqual({ ...DOS, completo: false, tiene: [0] });
    const b = invitar(s);
    expect(s.al.registro(b.id).id).toBe(b.id);
    t.lleno = false;
    expect(s.al.guardarTrozo(id, 1, trozo(T))).toEqual({ faltan: 0 });
  });

  it('trozoPara: solo con la entrega ya guardada para ese testigo', async () => {
    const s = abrirAlmacen();
    const { id } = conArchivo(s);
    const testigo = await pedir(s, id, false);
    expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('orden');
    s.al.aprobar(id, { aprobado: 'a', firma: 'f', enc: 'e', ct: 'c' });
    expect(s.al.trozoPara(id, testigo, 0)).toEqual(trozo(1040));
    expect(codigo(() => s.al.trozoPara(id, 'B'.repeat(22), 0))).toBe('vencida');
    expect(codigo(() => s.al.trozoPara('A'.repeat(22), testigo, 0))).toBe('vencida');
    for (const n of [-1, 1, 0.5, NaN]) expect(codigo(() => s.al.trozoPara(id, testigo, n)), String(n)).toBe('vencida');
    s.trozos.borrar(id);
    expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('vencida');
    // un enlace de solo texto no tiene trozos
    const b = invitar(s);
    const tb = await pedir(s, b.id);
    expect(codigo(() => s.al.trozoPara(b.id, tb, 0))).toBe('vencida');
  });

  it('trozoPara: cada trozo se sirve hasta 8 veces, por separado, y despues es vencida', async () => {
    const s = abrirAlmacen();
    const { id } = invitar(s);
    declarar(s, id, DOS);
    for (const n of [0, 1]) s.al.guardarTrozo(id, n, trozo(T, n));
    const testigo = await pedir(s, id, false);
    // lo que no se sirvio no cuenta
    for (let k = 0; k < 9; k++) expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('orden');
    s.al.aprobar(id, { aprobado: 'a', firma: 'f', enc: 'e', ct: 'c' });
    for (let k = 0; k < 9; k++) expect(codigo(() => s.al.trozoPara(id, 'B'.repeat(22), 0))).toBe('vencida');
    expect(DESCARGAS_POR_TROZO).toBe(8);
    for (let k = 1; k <= 8; k++) expect(Buffer.from(s.al.trozoPara(id, testigo, 0)).equals(trozo(T, 0)), String(k)).toBe(true);
    for (let k = 0; k < 2; k++) expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('vencida');
    expect(Buffer.from(s.al.trozoPara(id, testigo, 1)!).equals(trozo(T, 1))).toBe(true);
    // no se guarda en disco: un reinicio la pone en cero
    expect(Buffer.from(abrirAlmacen({ dir: s.dir }).al.trozoPara(id, testigo, 0)!).equals(trozo(T, 0))).toBe(true);
    // y agotarla no impide el acuse
    s.al.acusar(id, testigo);
  });

  it('la cuenta de descargas se olvida con los trozos: acuse, cancelar, vencer y orden del operador', async () => {
    const s = abrirAlmacen({ topes: { descargasPorTrozo: 1 } });
    const cuentas = () => [...(s.al as unknown as { descargas: Map<string, unknown> }).descargas.keys()];
    const bajado = async () => {
      const { id } = conArchivo(s, 3_600_000);
      const testigo = await pedir(s, id);
      s.al.trozoPara(id, testigo, 0);
      expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('vencida');
      expect(cuentas()).toEqual([id]);
      return { id, testigo };
    };
    const a = await bajado();
    s.al.acusar(a.id, a.testigo);
    expect(cuentas()).toEqual([]);
    s.al.cancelar((await bajado()).id);
    expect(cuentas()).toEqual([]);
    s.al.quitarArchivo((await bajado()).id);
    expect(cuentas()).toEqual([]);
    await bajado();
    s.reloj.t += 3_600_000;
    s.al.purgar();
    expect(cuentas()).toEqual([]);
  });

  it('el acuse borra los trozos, deja el campo y libera los topes', async () => {
    const s = abrirAlmacen({ topes: { total: 1040 } });
    const { e, id } = conArchivo(s);
    const testigo = await pedir(s, id);
    expect(s.trozos.presentes(id)).toEqual([0]);
    s.al.acusar(id, testigo);
    expect(existsSync(join(s.carpeta, id))).toBe(false);
    expect(s.al.archivoDe(id)).toEqual({ ...CHICO, completo: true, tiene: [] });
    expect(estadoDe(s, e)[0]).toMatchObject({ estado: 'usada', archivo: { ...CHICO, completo: true } });
    expect(codigo(() => s.al.trozoPara(id, testigo, 0))).toBe('vencida');
    expect(codigo(() => s.al.guardarTrozo(id, 0, trozo(1040)))).toBe('orden');
    declarar(s, invitar(s).id);
    // y al reabrir sigue igual
    expect(abrirAlmacen({ dir: s.dir }).al.archivoDe(id)).toEqual({ ...CHICO, completo: true, tiene: [] });
  });

  it('cancelar, el quinto rechazo y el vencimiento borran los trozos', () => {
    const s = abrirAlmacen();
    const a = conArchivo(s);
    s.al.cancelar(a.id);
    expect(existsSync(join(s.carpeta, a.id))).toBe(false);

    const b = conArchivo(s);
    for (let k = 1; k <= 5; k++) {
      expect(s.trozos.presentes(b.id)).toEqual([0]);
      s.al.solicitar(b.id, 'c', 'x');
      expect(s.al.rechazar(b.id, 'codigo')).toBe(k);
    }
    expect(existsSync(join(s.carpeta, b.id))).toBe(false);

    const c = conArchivo(s, 3_600_000);
    const d = conArchivo(s);
    s.reloj.t += 3_600_000;
    s.al.purgar();
    expect(existsSync(join(s.carpeta, c.id))).toBe(false);
    expect(s.trozos.presentes(d.id)).toEqual([0]);
  });

  it('volver a registrar un id vencido sin purgar no hereda los trozos de antes', () => {
    const s = abrirAlmacen();
    const { e, r, id } = conArchivo(s, 3_600_000);
    s.reloj.t += 3_600_000;
    const ahora = Math.floor(s.reloj.t / 1000);
    s.al.registrar({ ...r, ik_e: e.ik, creada: ahora, vence: ahora + 3600 });
    expect(existsSync(join(s.carpeta, id))).toBe(false);
    expect(s.al.archivoDe(id)).toBeUndefined();
  });

  it('el JSON se guarda antes de borrar: si guardar falla, los trozos quedan', async () => {
    const s = abrirAlmacen();
    const a = conArchivo(s);
    const testigo = await pedir(s, a.id);
    const b = conArchivo(s, 3_600_000);
    // con una carpeta donde va el archivo JSON no se puede guardar nada
    renameSync(s.ruta, `${s.ruta}.bak`);
    mkdirSync(s.ruta);
    expect(() => s.al.acusar(a.id, testigo)).toThrow();
    expect(() => s.al.cancelar(a.id)).toThrow();
    expect(() => s.al.quitarArchivo(a.id)).toThrow();
    expect(s.al.trozoPara(a.id, testigo, 0)).toEqual(trozo(1040));
    s.reloj.t += 3_600_000;
    expect(() => s.al.purgar()).toThrow();
    expect(s.trozos.presentes(b.id)).toEqual([0]);
    // con el siguiente guardado que entra se borran los que quedaron pendientes
    rmdirSync(s.ruta);
    invitar(s);
    expect(existsSync(join(s.carpeta, b.id))).toBe(false);
    expect(s.trozos.presentes(a.id)).toEqual([0]);
  });

  it('quitarArchivo: destruye el enlace; sin archivo vivo devuelve false', async () => {
    const s = abrirAlmacen();
    const { e, id } = conArchivo(s);
    const testigo = await pedir(s, id);
    expect(s.al.quitarArchivo(id)).toBe(true);
    expect(existsSync(join(s.carpeta, id))).toBe(false);
    expect(estadoDe(s, e)[0]).toMatchObject({ estado: 'destruida', fallos: 0, archivo: { ...CHICO, completo: true } });
    expect(codigo(() => s.al.registro(id))).toBe('vencida');
    expect(s.al.estadoSolicitud(id, testigo)).toEqual({ paso: 9, motivo: 'cerrada' });
    expect(s.al.quitarArchivo(id)).toBe(false);
    expect(s.al.quitarArchivo('A'.repeat(22))).toBe(false);
    expect(s.al.quitarArchivo(invitar(s).id)).toBe(false);
    const corta = conArchivo(s, 3_600_000);
    s.reloj.t += 3_600_000;
    expect(s.al.quitarArchivo(corta.id)).toBe(false);
  });

  it('purgar cancela una subida incompleta a la hora de declarada, no antes', () => {
    const s = abrirAlmacen();
    const a = invitar(s);
    declarar(s, a.id, DOS);
    s.al.guardarTrozo(a.id, 0, trozo(T));
    const completa = conArchivo(s);
    const texto = invitar(s);
    s.reloj.t += 3_599_999;
    s.al.purgar();
    expect(s.trozos.presentes(a.id)).toEqual([0]);
    s.reloj.t += 1;
    s.cambios.length = 0;
    s.al.purgar();
    expect(s.cambios).toEqual([a.id]);
    expect(s.al.item(a.id)).toBeUndefined();
    expect(existsSync(join(s.carpeta, a.id))).toBe(false);
    expect(s.al.archivoDe(completa.id)!.tiene).toEqual([0]);
    expect(s.al.registro(texto.id).id).toBe(texto.id);
  });

  it('al arrancar: barre lo huerfano y destruye el completo al que le falta un trozo', () => {
    const s = abrirAlmacen();
    const buena = conArchivo(s);
    const rota = conArchivo(s);
    const subiendo = invitar(s);
    declarar(s, subiendo.id, DOS);
    s.trozos.borrar(rota.id);
    const huerfana = 'H'.repeat(22);
    s.trozos.escribir(huerfana, 0, trozo(10));
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(readdirSync(s.carpeta)).toEqual([buena.id]);
    expect(s2.al.registro(buena.id).id).toBe(buena.id);
    expect(s2.al.item(rota.id)).toMatchObject({ estado: 'destruida', archivo: { ...CHICO, completo: true } });
    expect(codigo(() => s2.al.registro(rota.id))).toBe('vencida');
    expect(s2.al.archivoDe(subiendo.id)).toEqual({ ...DOS, completo: false, tiene: [] });
    expect(errores).toHaveBeenCalledTimes(1);
    expect(errores.mock.calls[0]![0]).toMatch(/\b1 enlace/);
    expect(String(errores.mock.calls[0]![0])).not.toContain(rota.id);
    // quedo guardado: el siguiente arranque ya no avisa
    abrirAlmacen({ dir: s.dir });
    expect(errores).toHaveBeenCalledTimes(1);
  });

  it('la purga reintenta los borrados pendientes, aunque no haya nada mas que purgar', () => {
    class Terco extends Trozos {
      falla = false;
      override borrar(id: string): void {
        if (this.falla) throw new Error('EIO');
        super.borrar(id);
      }
    }
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    let t!: Terco;
    const s = abrirAlmacen({ trozos: (c) => (t = new Terco(c)) });
    // el borrado fallo despues de guardar
    const a = conArchivo(s);
    t.falla = true;
    s.al.cancelar(a.id);
    s.al.purgar();
    expect(s.trozos.presentes(a.id)).toEqual([0]);
    expect(errores).toHaveBeenCalled();
    t.falla = false;
    s.al.purgar();
    expect(existsSync(join(s.carpeta, a.id))).toBe(false);
    // el guardado de la purga fallo
    const b = conArchivo(s, 3_600_000);
    s.reloj.t += 3_600_000;
    const guardar = vi.spyOn(s.al, 'guardar').mockImplementationOnce(() => { throw new Error('disco'); });
    expect(() => s.al.purgar()).toThrow('disco');
    expect(s.trozos.presentes(b.id)).toEqual([0]);
    s.al.purgar();
    expect(existsSync(join(s.carpeta, b.id))).toBe(false);
    // y sin pendientes no se vuelve a escribir
    guardar.mockClear();
    s.al.purgar();
    expect(guardar).not.toHaveBeenCalled();
  });

  it('un borrado pendiente no se lleva los trozos de un archivo nuevo con el mismo id', () => {
    class Terco extends Trozos {
      falla = false;
      override borrar(id: string): void {
        if (this.falla) throw new Error('EIO');
        super.borrar(id);
      }
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let t!: Terco;
    const s = abrirAlmacen({ trozos: (c) => (t = new Terco(c)) });
    const { r, id } = conArchivo(s);
    t.falla = true;
    s.al.cancelar(id);
    s.al.registrar(r);
    expect(() => declarar(s, id)).toThrow('EIO');
    t.falla = false;
    declarar(s, id);
    s.al.guardarTrozo(id, 0, trozo(1040, 9));
    s.al.purgar();
    invitar(s);
    expect(s.trozos.leer(id, 0)).toEqual(trozo(1040, 9));
  });

  it('al arrancar: una subida con todos sus trozos en disco queda completa', () => {
    const s = abrirAlmacen();
    const { e, id } = invitar(s);
    declarar(s, id, DOS);
    s.al.guardarTrozo(id, 0, trozo(T));
    s.trozos.escribir(id, 1, trozo(T)); // el corte llego entre el ultimo trozo y el JSON
    const v = s.al.version(e.ik);
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(s2.al.archivoDe(id)).toEqual({ ...DOS, completo: true, tiene: [0, 1] });
    expect(s2.al.registro(id).id).toBe(id);
    expect(s2.al.version(e.ik)).toBe(v + 1);
    expect(readFileSync(s.ruta, 'utf8')).toContain('"completo":true');
  });

  it('al arrancar: un trozo cortado es como si faltara', () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = abrirAlmacen();
    const completa = conArchivo(s);
    s.trozos.escribir(completa.id, 0, trozo(1039));
    const subiendo = invitar(s);
    declarar(s, subiendo.id, DOS);
    s.al.guardarTrozo(subiendo.id, 0, trozo(T));
    s.trozos.escribir(subiendo.id, 1, trozo(T - 1));
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(s2.al.item(completa.id)!.estado).toBe('destruida');
    expect(codigo(() => s2.al.registro(completa.id))).toBe('vencida');
    expect(existsSync(join(s.carpeta, completa.id))).toBe(false);
    expect(errores).toHaveBeenCalledTimes(1);
    expect(s2.al.archivoDe(subiendo.id)).toEqual({ ...DOS, completo: false, tiene: [0] });
    expect(s2.al.guardarTrozo(subiendo.id, 1, trozo(T))).toEqual({ faltan: 0 });
  });

  it('al arrancar: no poder leer los trozos no impide arrancar ni destruye el enlace', () => {
    class Ilegible extends Trozos {
      override presentes(): number[] {
        throw new Error('EACCES');
      }
    }
    const s = abrirAlmacen();
    const { id } = conArchivo(s);
    const s2 = abrirAlmacen({ dir: s.dir, trozos: (c) => new Ilegible(c) });
    expect(s2.al.registro(id).id).toBe(id);
    expect(s.trozos.presentes(id)).toEqual([0]);
  });

  it('con el archivo de enlaces dañado se aparta y los trozos se conservan: restaurarlo los recupera', () => {
    const s = abrirAlmacen();
    const { id } = conArchivo(s);
    const bueno = readFileSync(s.ruta, 'utf8');
    writeFileSync(s.ruta, bueno.slice(0, -5));
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(s2.al.item(id)).toBeUndefined();
    expect(s2.trozos.presentes(id)).toEqual([0]);
    expect(errores.mock.calls.filter((c) => /trozos.*se conservan/.test(String(c[0])))).toHaveLength(1);
    writeFileSync(s.ruta, bueno);
    expect(abrirAlmacen({ dir: s.dir }).al.archivoDe(id)).toEqual({ ...CHICO, completo: true, tiene: [0] });
  });

  it('mientras exista el archivo apartado ningun arranque barre; al quitarlo, si', () => {
    const s = abrirAlmacen();
    const vieja = conArchivo(s);
    writeFileSync(s.ruta, '{dañado');
    const errores = vi.spyOn(console, 'error').mockImplementation(() => {});
    const avisos = () => errores.mock.calls.filter((c) => /trozos.*se conservan/.test(String(c[0]))).length;
    const nueva = conArchivo(abrirAlmacen({ dir: s.dir })); // aparta el dañado y guarda uno nuevo
    expect(avisos()).toBe(1);
    const s2 = abrirAlmacen({ dir: s.dir });
    expect(s2.al.item(nueva.id)).toBeDefined();
    expect(s2.al.item(vieja.id)).toBeUndefined();
    expect(readdirSync(s.carpeta).sort()).toEqual([vieja.id, nueva.id].sort());
    expect(avisos()).toBe(2);
    for (const x of readdirSync(s.dir)) if (x.startsWith('e.json.malo-')) renameSync(join(s.dir, x), join(s.dir, 'revisado'));
    abrirAlmacen({ dir: s.dir });
    expect(readdirSync(s.carpeta)).toEqual([nueva.id]);
    expect(avisos()).toBe(2);
  });

  it('sin archivo de enlaces, todo lo que haya en la carpeta es huerfano', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ar-'));
    new Trozos(join(dir, 'archivos')).escribir('H'.repeat(22), 0, trozo(10));
    expect(readdirSync(abrirAlmacen({ dir }).carpeta)).toEqual([]);
  });

  it('sin almacen de trozos todo metodo de archivos es vencida y lo demas sigue igual', () => {
    const al = new Enlaces(join(mkdtempSync(join(tmpdir(), 'ar-')), 'e.json'), () => T0);
    const s = { al, reloj: { t: T0 } };
    const { id } = invitar(s);
    for (const f of [
      () => al.topeArchivo(null), () => declarar(s, id), () => al.guardarTrozo(id, 0, trozo(1040)), () => al.archivoDe(id),
      () => al.trozoPara(id, 'B'.repeat(22), 0), () => al.quitarArchivo(id), () => al.usoDeCuenta('c'),
    ]) expect(codigo(f)).toBe('vencida');
    expect(al.registro(id).id).toBe(id);
  });
});
