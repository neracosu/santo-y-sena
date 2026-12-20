// Extensiones del relevo (rutas bajo /api/equipos/) y los ganchos de los enlaces para los aprobadores de respaldo.
// La extension de estas pruebas es de juguete: no guarda custodias ni sabe de equipos; solo usa el contexto.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { b64u, firmaNueva, firmar, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import {
  aprobar, codificarAcuse, codificarAprobacion, codificarRechazo, codificarRegistro, codificarReto, codificarRevelacion,
  codificarSolicitud, codigoReceptor, crearInvitacion, iniciarApertura, leerAprobacion, leerRegistroServido, leerReto,
  recibirSolicitud,
} from '@santo-y-sena/nucleo/enlaces';
import {
  abrirAprobada, abrirCustodia, aprobarComoRespaldo, codificarAprobacionRespaldo, crearCustodia, leerAprobacionRespaldo,
} from '@santo-y-sena/nucleo/equipos';
import { cargarExtensiones } from '../src/cargar-extensiones.js';
import type { Extension, ServiciosExtension } from '../src/extensiones.js';
import { crearRelevo } from '../src/servidor.js';
import { bytesFirmados, enc } from './ayuda.js';

const T0 = 1_800_000_000_000;
let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
});

interface S { base: string; reloj: { t: number }; archivo: string; dir: string; cambios: Array<[string, string]>; purgas: { n: number }; servicios(): ServiciosExtension }

/** Extension de juguete: deja ver el contexto y llama a los ganchos de los enlaces sin comprobar nada. */
function juguete(cambios: Array<[string, string]>, purgas: { n: number }, guardar: (s: ServiciosExtension) => void): Extension {
  let sv!: ServiciosExtension;
  return {
    iniciar(s) {
      sv = s;
      guardar(s);
      s.enlaces?.alCambiar((ikE, id) => cambios.push([ikE, id]));
    },
    purgar() {
      purgas.n++;
    },
    async manejar(req, res, c) {
      if (c.ruta === '/api/equipos/eco' || c.ruta === '/api/equipos') {
        const cuerpo = c.metodo === 'POST' ? await c.leerCuerpo(req, 64) : Buffer.alloc(0);
        const ik = req.headers['x-ik'] as string | undefined;
        c.json(res, 200, {
          metodo: c.metodo, ruta: c.ruta, query: c.query, ip: c.ip, claveIp: c.claveIp, ahora: c.reloj(),
          firma: ik === undefined ? null : c.firma(req, ik, c.metodo, c.ruta, cuerpo),
        });
        return true;
      }
      if (c.ruta === '/api/equipos/revienta') throw new Error('con detalles que no deben salir');
      const m = /^\/api\/equipos\/r\/([^/]+)\/([^/]+)\/(reto|aprobacion|rechazo|item)$/.exec(c.ruta);
      if (!m || !sv.enlaces) return false;
      const [, ikB, id, accion] = m as unknown as [string, string, string, string];
      if (accion === 'item') {
        c.json(res, 200, { item: sv.enlaces.item(id) ?? null, ik_e: sv.enlaces.emisorDe(id) ?? null });
        return true;
      }
      const j = c.objetoJson(await c.leerCuerpo(req, 2048));
      if (accion === 'reto') sv.enlaces.reto(id, ikB, j);
      else if (accion === 'aprobacion') sv.enlaces.aprobacion(id, ikB, j);
      else {
        c.json(res, 200, { fallos: sv.enlaces.rechazo(id, ikB, j) });
        return true;
      }
      c.json(res, 204);
      return true;
    },
  };
}

async function levantar(o: { sinExtension?: boolean; sinEnlaces?: boolean; reloj?: { t: number }; dir?: string } = {}): Promise<S> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'ext-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa, { recursive: true });
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  const reloj = o.reloj ?? { t: T0 };
  const cambios: Array<[string, string]> = [];
  const purgas = { n: 0 };
  let sv: ServiciosExtension | undefined;
  let r!: ReturnType<typeof crearRelevo>;
  let puerto = 0;
  for (let intento = 0; ; intento++) {
    puerto = 20000 + Math.floor(Math.random() * 20000);
    r = crearRelevo({
      datos: join(dir, 'b.json'), puerto, dirPwa, reloj: () => reloj.t,
      ...(o.sinEnlaces ? {} : { enlaces: join(dir, 'enlaces.json') }),
      ...(o.sinExtension ? {} : { extensiones: [juguete(cambios, purgas, (s) => { sv = s; })] }),
    });
    try {
      await r.escuchar();
      break;
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    }
  }
  cierres.push(() => r.cerrar());
  return { base: `http://127.0.0.1:${puerto}`, reloj, archivo: join(dir, 'enlaces.json'), dir, cambios, purgas, servicios: () => sv! };
}

interface Llave { publica: Uint8Array; privada: Uint8Array; ik: string }
const llave = (): Llave => {
  const k = firmaNueva();
  return { ...k, ik: b64u(k.publica) };
};
let cuenta = 0;
async function pedir(s: S, metodo: string, ruta: string, cuerpo?: unknown, quien?: Llave, cab: Record<string, string> = {}): Promise<Response> {
  const texto = cuerpo === undefined ? '' : JSON.stringify(cuerpo);
  const ts = s.reloj.t + ++cuenta;
  const sinQuery = ruta.split('?')[0]!;
  return fetch(`${s.base}${ruta}`, {
    method: metodo,
    ...(cuerpo === undefined ? {} : { body: texto }),
    headers: { ...(quien ? { 'x-santo-firma': `${ts}.${b64u(firmar(quien.privada, bytesFirmados(metodo, sinQuery, ts, enc.encode(texto))))}` } : {}), ...cab },
  });
}

describe('extensiones: rutas', () => {
  it('sin extensiones, /api/equipos responde lo mismo que cualquier ruta que no existe', async () => {
    const s = await levantar({ sinExtension: true });
    for (const ruta of ['/api/equipos', '/api/equipos/eco', '/api/equipos/a/b']) {
      const r = await pedir(s, 'GET', ruta);
      const otra = await pedir(s, 'GET', '/api/nada');
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(await otra.text());
    }
  });

  it('con extension: atiende lo suyo, y lo que no atiende sigue siendo el 404 de siempre', async () => {
    const s = await levantar();
    const r = await pedir(s, 'GET', '/api/equipos/eco?x=1', undefined, undefined, { 'x-forwarded-for': '2001:db8:1:2:3:4:5:6' });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({
      metodo: 'GET', ruta: '/api/equipos/eco', query: 'x=1', ip: '2001:db8:1:2:3:4:5:6', claveIp: '2001:db8:1:2::/64', ahora: T0, firma: null,
    });
    expect((await pedir(s, 'GET', '/api/equipos')).status).toBe(200);
    const nada = await pedir(s, 'GET', '/api/equipos/otra');
    expect(nada.status).toBe(404);
    expect(await nada.json()).toEqual({ error: 'No encontrado.' });
  });

  it('/api/salud dice `equipos: true` solo con extensiones cargadas; sin ellas responde lo de siempre', async () => {
    // la app lo usa para saber si ofrecer equipos sin provocar un 404 en cada arranque
    const con = await levantar();
    expect(await (await pedir(con, 'GET', '/api/salud')).json()).toEqual({ ok: true, equipos: true });
    const sin = await levantar({ sinExtension: true });
    expect(await (await pedir(sin, 'GET', '/api/salud')).text()).toBe('{"ok":true}');
  });

  it('solo se consulta bajo /api/equipos: lo demas del relevo no cambia', async () => {
    const s = await levantar();
    expect((await pedir(s, 'GET', '/api/salud')).status).toBe(200);
    expect((await pedir(s, 'GET', '/api/equiposx')).status).toBe(404);
    expect((await pedir(s, 'GET', '/api/buzon/eco')).status).toBe(405);
    expect((await pedir(s, 'GET', '/api/enlaces/AAAAAAAAAAAAAAAAAAAAAA')).status).toBe(404);
  });

  it('el contexto verifica x-santo-firma (Ed25519) y cada firma vale una sola vez', async () => {
    const s = await levantar();
    const k = llave();
    const cuerpo = '{"a":1}';
    const ts = s.reloj.t;
    const firma = `${ts}.${b64u(firmar(k.privada, bytesFirmados('POST', '/api/equipos/eco', ts, enc.encode(cuerpo))))}`;
    const una = () => fetch(`${s.base}/api/equipos/eco`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': firma, 'x-ik': k.ik } });
    expect(((await (await una()).json()) as { firma: boolean }).firma).toBe(true);
    expect(((await (await una()).json()) as { firma: boolean }).firma).toBe(false); // repetida
    // de otra llave, y fuera de la ventana
    expect(((await (await pedir(s, 'POST', '/api/equipos/eco', { a: 2 }, llave(), { 'x-ik': k.ik })).json()) as { firma: boolean }).firma).toBe(false);
    s.reloj.t += 121_000;
    cuenta = -200_000;
    expect(((await (await pedir(s, 'POST', '/api/equipos/eco', { a: 3 }, k, { 'x-ik': k.ik })).json()) as { firma: boolean }).firma).toBe(false);
    cuenta = 0;
  });

  it('errores con la forma de 14.1: cuerpo grande, y un fallo interno sin detalles', async () => {
    const s = await levantar();
    const g = await pedir(s, 'POST', '/api/equipos/eco', { relleno: 'x'.repeat(200) });
    expect(g.status).toBe(413);
    expect(((await g.json()) as { codigo: string }).codigo).toBe('grande');
    const f = await pedir(s, 'GET', '/api/equipos/revienta');
    expect(f.status).toBe(500);
    expect(await f.text()).not.toContain('detalles');
  });

  it('la purga del relevo llama a la de la extension, y sin enlaces el contexto no los ofrece', async () => {
    const s = await levantar({ sinEnlaces: true });
    expect(s.servicios().enlaces).toBeUndefined();
    s.reloj.t += 61_000;
    await pedir(s, 'GET', '/api/equipos/eco');
    expect(s.purgas.n).toBe(1);
  });
});

// ---------- ganchos de los enlaces para un respaldo ----------

async function montar(s: S) {
  const e = llave();
  const b = { ...llave(), hpke: await hpkeNuevo() };
  const inv = crearInvitacion('la clave del wifi', e, s.reloj.t);
  expect((await pedir(s, 'POST', '/api/enlaces', codificarRegistro(inv.registro), e)).status).toBe(201);
  const custodia = await crearCustodia({ emisor: e, guardado: inv.guardado, registro: inv.registro, respaldo: { ik: b.publica, hpke: b.hpke.publica }, ahora: s.reloj.t });
  const abierta = await abrirCustodia({ custodia, respaldo: { publica: b.publica, par: b.hpke.par }, emisorPublica: e.publica, ahora: s.reloj.t });
  return { e, b, inv, id: inv.registro.id, custodia, abierta };
}
type M = Awaited<ReturnType<typeof montar>>;

async function solicitar(s: S, id: string) {
  const ap = await iniciarApertura();
  const r = await pedir(s, 'POST', `/api/enlaces/${id}/solicitud`, codificarSolicitud(id, ap.compromiso));
  expect(r.status).toBe(201);
  return { ap, testigo: ((await r.json()) as { solicitud: string }).solicitud };
}
const paso = async (s: S, id: string, testigo: string) => (await (await pedir(s, 'GET', `/api/enlaces/${id}/solicitud/${testigo}`)).json()) as Record<string, unknown>;
const comoB = (s: S, m: M, accion: string, cuerpo: unknown, ikB = m.b.ik) => pedir(s, 'POST', `/api/equipos/r/${ikB}/${m.id}/${accion}`, cuerpo);
const item = async (s: S, id: string) => (await (await pedir(s, 'GET', `/api/equipos/r/x/${id}/item`)).json()) as { item: Record<string, unknown> | null; ik_e: string | null };
const codigoDe = async (r: Response) => ((await r.json()) as { codigo?: string }).codigo;

/** B atiende la solicitud hasta dejar la aprobacion lista para mandar. */
async function hastaEntrega(s: S, m: M) {
  const { ap, testigo } = await solicitar(s, m.id);
  const n = recibirSolicitud(m.abierta.guardado, ap.compromiso, s.reloj.t);
  expect((await comoB(s, m, 'reto', { ...codificarReto(m.id, n), compromiso: b64u(ap.compromiso) })).status).toBe(204);
  const p1 = await paso(s, m.id, testigo);
  const registroR = leerRegistroServido(await (await pedir(s, 'GET', `/api/enlaces/${m.id}`)).json());
  const codigo = codigoReceptor(registroR, m.inv.fragmento, ap.estado, leerReto(p1).nE);
  expect((await pedir(s, 'POST', `/api/enlaces/${m.id}/solicitud/${testigo}/revelacion`, codificarRevelacion(m.id, ap.estado.publica, ap.estado.nR))).status).toBe(204);
  const entrega = await aprobarComoRespaldo({
    respaldo: m.b, custodia: m.abierta, registro: registroR, publicaR: ap.estado.publica, nR: ap.estado.nR, codigoEscrito: codigo, ahora: s.reloj.t,
  });
  return { ap, testigo, registroR, entrega, codigo };
}

describe('enlaces: un respaldo atiende la solicitud', () => {
  it('recorrido: B hace el reto y aprueba; R recibe la aprobacion-respaldo y sabe quien aprobo; E lo ve', async () => {
    const s = await levantar();
    const m = await montar(s);
    expect(await item(s, m.id)).toEqual({ item: { id: m.id, creada: m.inv.registro.creada, vence: m.inv.registro.vence, estado: 'abierta', fallos: 0 }, ik_e: m.e.ik });
    const { ap, testigo, registroR, entrega } = await hastaEntrega(s, m);
    // E ve que la atiende un respaldo
    const deE = (await (await pedir(s, 'GET', `/api/enlaces/emisor/${m.e.ik}`, undefined, m.e)).json()) as { invitaciones: Array<{ solicitud: { respaldo?: string } }> };
    expect(deE.invitaciones[0]!.solicitud.respaldo).toBe(m.b.ik);
    expect((await comoB(s, m, 'aprobacion', codificarAprobacionRespaldo(m.id, entrega))).status).toBe(204);
    // repetir la misma no rompe nada
    expect((await comoB(s, m, 'aprobacion', codificarAprobacionRespaldo(m.id, entrega))).status).toBe(204);
    expect((await item(s, m.id)).item!.estado).toBe('aprobada');

    const p3 = await paso(s, m.id, testigo);
    expect(Object.keys(p3).sort()).toEqual(['aprobado', 'ct', 'delegacion', 'enc', 'firma', 'firma_delegacion', 'id', 'paso', 'version']);
    const abierta = await abrirAprobada({ registro: registroR, fragmento: m.inv.fragmento, estado: ap.estado, entrega: leerAprobacionRespaldo(p3).entrega, ahora: s.reloj.t });
    expect(abierta.secreto).toBe('la clave del wifi');
    expect(abierta.aprobador).toBe('respaldo');
    expect(b64u((abierta as { respaldo: Uint8Array }).respaldo)).toBe(m.b.ik);

    // la delegacion sobrevive a un reinicio de S, y el acuse cierra como siempre
    expect(readFileSync(s.archivo, 'utf8')).toContain(b64u(entrega.delegacion));
    expect((await pedir(s, 'POST', `/api/enlaces/${m.id}/solicitud/${testigo}/acuse`, codificarAcuse(m.id))).status).toBe(204);
    expect((await item(s, m.id)).item!.estado).toBe('usada');
    expect(s.cambios.every(([ikE, id]) => ikE === m.e.ik && id === m.id)).toBe(true);
    expect(s.cambios.length).toBeGreaterThanOrEqual(6);
  });

  it('la aprobacion de E no cambia: sin delegacion en el paso 3', async () => {
    const s = await levantar();
    const m = await montar(s);
    const { ap, testigo } = await solicitar(s, m.id);
    const n = recibirSolicitud(m.inv.guardado, ap.compromiso, s.reloj.t);
    expect((await pedir(s, 'POST', `/api/enlaces/${m.id}/reto`, { ...codificarReto(m.id, n), compromiso: b64u(ap.compromiso) }, m.e)).status).toBe(204);
    const registroR = leerRegistroServido(await (await pedir(s, 'GET', `/api/enlaces/${m.id}`)).json());
    const codigo = codigoReceptor(registroR, m.inv.fragmento, ap.estado, n);
    await pedir(s, 'POST', `/api/enlaces/${m.id}/solicitud/${testigo}/revelacion`, codificarRevelacion(m.id, ap.estado.publica, ap.estado.nR));
    // un respaldo no aprueba ni rechaza la solicitud que esta atendiendo E
    const deB = { version: 1 as const, aprobado: new Uint8Array(137).fill(1), firma: new Uint8Array(64).fill(2), enc: new Uint8Array(32).fill(3), ct: new Uint8Array(48).fill(4), delegacion: m.custodia.delegacion, firmaDelegacion: m.custodia.firmaDelegacion };
    expect(await codigoDe(await comoB(s, m, 'aprobacion', codificarAprobacionRespaldo(m.id, deB)))).toBe('orden');
    expect(await codigoDe(await comoB(s, m, 'rechazo', codificarRechazo(m.id, 'codigo')))).toBe('orden');
    const entrega = await aprobar({ emisor: m.e, guardado: m.inv.guardado, registro: m.inv.registro, publicaR: ap.estado.publica, nR: ap.estado.nR, codigoEscrito: codigo, ahora: s.reloj.t });
    expect((await pedir(s, 'POST', `/api/enlaces/${m.id}/aprobacion`, codificarAprobacion(m.id, entrega), m.e)).status).toBe(204);
    const p3 = await paso(s, m.id, testigo);
    expect(Object.keys(p3).sort()).toEqual(['aprobado', 'ct', 'enc', 'firma', 'id', 'paso', 'version']);
    const abierta = await abrirAprobada({ registro: registroR, fragmento: m.inv.fragmento, estado: ap.estado, entrega: leerAprobacion(p3).entrega, ahora: s.reloj.t });
    expect(abierta.aprobador).toBe('emisor');
  });

  it('una sola aprobacion entre aprobadores: tras el reto de B, la aprobacion de E es `orden`; y al reves, un segundo reto', async () => {
    const s = await levantar();
    const m = await montar(s);
    const { ap, entrega } = await hastaEntrega(s, m);
    const relleno = { version: 1 as const, aprobado: new Uint8Array(137).fill(1), firma: new Uint8Array(64).fill(2), enc: new Uint8Array(32).fill(3), ct: new Uint8Array(48).fill(4) };
    expect(await codigoDe(await pedir(s, 'POST', `/api/enlaces/${m.id}/aprobacion`, codificarAprobacion(m.id, relleno), m.e))).toBe('orden');
    // otro reto (de E o de otro respaldo) para la misma solicitud no entra
    const otro = { ...codificarReto(m.id, new Uint8Array(32).fill(9)), compromiso: b64u(ap.compromiso) };
    expect(await codigoDe(await pedir(s, 'POST', `/api/enlaces/${m.id}/reto`, otro, m.e))).toBe('orden');
    expect(await codigoDe(await comoB(s, m, 'reto', otro, llave().ik))).toBe('orden');
    // el mismo reto de B repetido si
    expect((await comoB(s, m, 'aprobacion', codificarAprobacionRespaldo(m.id, entrega))).status).toBe(204);
    // ya aprobada: ni E ni otra aprobacion distinta
    expect(await codigoDe(await pedir(s, 'POST', `/api/enlaces/${m.id}/aprobacion`, codificarAprobacion(m.id, relleno), m.e))).toBe('orden');
    const otraEntrega = { ...entrega, ct: new Uint8Array(48).fill(7) };
    expect(await codigoDe(await comoB(s, m, 'aprobacion', codificarAprobacionRespaldo(m.id, otraEntrega)))).toBe('orden');
  });

  it('S cuenta los fallos entre todos los aprobadores y destruye al quinto', async () => {
    const s = await levantar();
    const m = await montar(s);
    const rechazoE = () => pedir(s, 'POST', `/api/enlaces/${m.id}/rechazo`, codificarRechazo(m.id, 'codigo'), m.e);
    const rechazoB = () => comoB(s, m, 'rechazo', codificarRechazo(m.id, 'codigo'));
    const quien = [rechazoB, rechazoE, rechazoB, rechazoE, rechazoB];
    for (let k = 0; k < 5; k++) {
      await solicitar(s, m.id);
      const r = await quien[k]!();
      expect(r.status).toBe(200);
      expect(((await r.json()) as { fallos: number }).fallos).toBe(k + 1);
    }
    expect((await item(s, m.id)).item).toMatchObject({ estado: 'destruida', fallos: 5 });
    expect((await pedir(s, 'GET', `/api/enlaces/${m.id}`)).status).toBe(404);
    // sin solicitud abierta, un rechazo no cuenta
    expect(await codigoDe(await rechazoB())).toBe('orden');
  });

  it('E puede rechazar la solicitud que atiende un respaldo; otro respaldo no', async () => {
    const s = await levantar();
    const m = await montar(s);
    await hastaEntrega(s, m);
    expect(await codigoDe(await comoB(s, m, 'rechazo', codificarRechazo(m.id, 'codigo'), llave().ik))).toBe('orden');
    const r = await pedir(s, 'POST', `/api/enlaces/${m.id}/rechazo`, codificarRechazo(m.id, 'rechazado-por-emisor'), m.e);
    expect(((await r.json()) as { fallos: number }).fallos).toBe(1);
  });

  it('S no guarda una aprobacion de respaldo cuya delegacion no es de ese IK_E, de ese id o de ese IK_B', async () => {
    const s = await levantar();
    const m = await montar(s);
    const { entrega } = await hastaEntrega(s, m);
    const cable = codificarAprobacionRespaldo(m.id, entrega);
    // firmada por otro que no es E
    const intruso = llave();
    const falsa = crearInvitacion('x', intruso, s.reloj.t);
    const cFalsa = await crearCustodia({ emisor: intruso, guardado: falsa.guardado, registro: falsa.registro, respaldo: { ik: m.b.publica, hpke: m.b.hpke.publica }, ahora: s.reloj.t });
    expect(await codigoDe(await comoB(s, m, 'aprobacion', { ...cable, delegacion: b64u(cFalsa.delegacion), firma_delegacion: b64u(cFalsa.firmaDelegacion) }))).toBe('invalido');
    // delegacion verdadera con la firma cambiada
    const mala = entrega.firmaDelegacion.slice();
    mala[0]! ^= 1;
    expect(await codigoDe(await comoB(s, m, 'aprobacion', { ...cable, firma_delegacion: b64u(mala) }))).toBe('invalido');
    // la presenta otro IK_B (que hizo... nada): la delegacion no lo nombra
    expect(await codigoDe(await comoB(s, m, 'aprobacion', cable, llave().ik))).toBe('invalido');
    // sin los campos de la delegacion, o con el id de otra
    expect(await codigoDe(await comoB(s, m, 'aprobacion', codificarAprobacion(m.id, entrega)))).toBe('invalido');
    expect(await codigoDe(await comoB(s, m, 'aprobacion', { ...cable, id: falsa.registro.id }))).toBe('invalido');
    expect((await item(s, m.id)).item!.estado).toBe('pendiente');
    expect((await comoB(s, m, 'aprobacion', cable)).status).toBe(204);
  });

  it('un id que no existe es `vencida` tambien para un respaldo, y `item` no dice nada', async () => {
    const s = await levantar();
    const m = await montar(s);
    const id = 'AAAAAAAAAAAAAAAAAAAAAA';
    const r = await pedir(s, 'POST', `/api/equipos/r/${m.b.ik}/${id}/rechazo`, codificarRechazo(id, 'codigo'));
    expect(r.status).toBe(404);
    expect(await codigoDe(r)).toBe('vencida');
    expect(await item(s, id)).toEqual({ item: null, ik_e: null });
  });
});

describe('extensiones: carga por configuracion', () => {
  it('sin la variable no carga nada; con ella importa cada modulo y llama a crearExtension(opciones)', async () => {
    expect(await cargarExtensiones(undefined, { env: {} })).toEqual([]);
    expect(await cargarExtensiones('', { env: {} })).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), 'mod-'));
    const uno = join(dir, 'uno.mjs');
    const dos = join(dir, 'dos.mjs');
    writeFileSync(uno, 'export function crearExtension(o) { return { nombre: "uno", ve: o.env.X, manejar: async () => false }; }');
    writeFileSync(dos, 'export async function crearExtension() { return { nombre: "dos", manejar: async () => true }; }');
    const lista = (await cargarExtensiones(`${uno}:${dos}`, { env: { X: 'si' } })) as unknown as Array<{ nombre: string; ve?: string }>;
    expect(lista.map((e) => e.nombre)).toEqual(['uno', 'dos']);
    expect(lista[0]!.ve).toBe('si');
  });

  it('un modulo que no existe, una ruta relativa o uno sin crearExtension detienen el arranque', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mod-'));
    const malo = join(dir, 'malo.mjs');
    writeFileSync(malo, 'export const otra = 1;');
    await expect(cargarExtensiones(malo, { env: {} })).rejects.toThrow(/crearExtension/);
    await expect(cargarExtensiones(join(dir, 'no-esta.mjs'), { env: {} })).rejects.toThrow();
    await expect(cargarExtensiones('relativa/ext.mjs', { env: {} })).rejects.toThrow(/absoluta/);
  });
});
