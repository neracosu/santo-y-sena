import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CARGA_PUSH_AVISO } from '../src/push.js';
import { crearRelevo, TOPES_RELEVO, type TopesRelevo } from '../src/servidor.js';
import { p256 } from '@noble/curves/nist.js';
import { huellaAlta, sellarRegistro } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import { symlinkSync } from 'node:fs';
import { duenoEd, duenoP256, type Dueno } from './ayuda.js';

// para contar las veces que se abre una prueba de alta, y para meterse mientras se abre
const apertura = vi.hoisted(() => ({ veces: 0, alAbrir: undefined as (() => void) | undefined }));
vi.mock('@santo-y-sena/nucleo/buzon', async (original) => {
  const m = await original<typeof import('@santo-y-sena/nucleo/buzon')>();
  return {
    ...m,
    abrirRegistro: async (...a: Parameters<typeof m.abrirRegistro>) => {
      apertura.veces++;
      const ed = await m.abrirRegistro(...a);
      apertura.alAbrir?.();
      return ed;
    },
  };
});

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  Object.assign(apertura, { veces: 0, alAbrir: undefined });
  vi.restoreAllMocks();
});

async function levantar(extra: { secretoProxy?: string; origenPuerta?: string; reloj?: { t: number }; datos?: string; pushes?: unknown[]; fallo?: number; topes?: Partial<TopesRelevo> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rl-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa);
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  writeFileSync(join(dir, 'package.json'), '{"secreto":1}');
  const datos = extra.datos ?? join(dir, 'b.json');
  const reloj = extra.reloj ?? { t: 1_800_000_000_000 };
  const pushes = extra.pushes ?? [];
  // el puerto es al azar: si esta ocupado (otra suite en la misma maquina), se prueba con otro
  let puerto = 0;
  let r!: ReturnType<typeof crearRelevo>;
  for (let intento = 0; ; intento++) {
    puerto = 20000 + Math.floor(Math.random() * 20000);
    r = crearRelevo({
      datos,
      puerto,
      dirPwa,
      reloj: () => reloj.t,
      ...(extra.topes ? { topes: extra.topes } : {}),
      ...(extra.origenPuerta !== undefined ? { origenPuerta: extra.origenPuerta } : {}),
      ...(extra.secretoProxy !== undefined ? { secretoProxy: extra.secretoProxy } : {}),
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
  cierres.push(() => r.cerrar());
  const base = `http://127.0.0.1:${puerto}`;
  baseReloj = { base, reloj };
  return { base, reloj, datos, dir, puerto, pushes, r };
}

let tsCrear = 0;
async function crear(base: string, id: string, d: Dueno, ts = 0, cabeceras: Record<string, string> = {}) {
  const cuerpo = JSON.stringify({ id, tipo: d.tipo, publica: d.publica });
  // el reloj del relevo de las pruebas es fijo o Date.now(): se firma con el que corresponda
  const t = ts || (base === baseReloj?.base ? baseReloj.reloj.t + ++tsCrear : Date.now() + ++tsCrear);
  const f = await d.firmar('POST', '/api/buzon', t, cuerpo);
  return fetch(`${base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f, ...cabeceras } });
}
let baseReloj: { base: string; reloj: { t: number } } | undefined;
async function dejar(base: string, id: string, cuerpo: unknown, cabeceras: Record<string, string> = {}) {
  return fetch(`${base}/api/buzon/${id}/mensajes`, { method: 'POST', body: JSON.stringify({ cuerpo }), headers: cabeceras });
}
async function leer(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, espera = 0, ts = s.reloj.t) {
  const ruta = `/api/buzon/${id}/mensajes`;
  const f = await d.firmar('GET', ruta, ts);
  return fetch(`${s.base}${ruta}?espera=${espera}`, { headers: { 'x-santo-firma': f } });
}

type Lectura = { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> };
// cada firma sirve una vez: las peticiones con acuse adelantan el reloj antes de firmar
async function leerConAcuse(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, espera = 0) {
  const ruta = `/api/buzon/${id}/mensajes`;
  const f = await d.firmar('GET', ruta, ++s.reloj.t);
  const r = await fetch(`${s.base}${ruta}?espera=${espera}&acuse=1`, { headers: { 'x-santo-firma': f } });
  expect(r.status).toBe(200);
  return (await r.json()) as Lectura;
}
async function acusar(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, cuerpo: unknown) {
  const ruta = `/api/buzon/${id}/acuse`;
  const texto = typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo);
  const f = await d.firmar('POST', ruta, ++s.reloj.t, texto);
  return fetch(`${s.base}${ruta}`, { method: 'POST', body: texto, headers: { 'x-santo-firma': f } });
}

describe('relevo', () => {
  it('salud', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/api/salud`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  it('crea, deja y lee (Ed25519 y P-256), y lo entregado no vuelve', async () => {
    const s = await levantar();
    for (const d of [duenoEd(), await duenoP256()]) {
      const id = 'b' + d.tipo;
      expect((await crear(s.base, id, d)).status).toBe(201);
      expect((await dejar(s.base, id, { t: 'solicitud', enc: 'a', ct: 'b' })).status).toBe(202);
      s.reloj.t += 1;
      const r = await leer(s, id, d);
      expect(r.status).toBe(200);
      const j = (await r.json()) as { mensajes: Array<{ n: number; cuerpo: unknown }> };
      expect(j.mensajes).toEqual([{ n: 1, cuerpo: { t: 'solicitud', enc: 'a', ct: 'b' } }]);
      s.reloj.t += 1;
      const r2 = await leer(s, id, d);
      expect(((await r2.json()) as { mensajes: unknown[] }).mensajes).toEqual([]);
    }
  });

  it('crear con otra llave da 409 y con la misma 201', async () => {
    const s = await levantar();
    const d = duenoEd();
    expect((await crear(s.base, 'x1', d)).status).toBe(201);
    expect((await crear(s.base, 'x1', d)).status).toBe(201);
    expect((await crear(s.base, 'x1', duenoEd())).status).toBe(409);
  });

  it('mensaje de 65537 bytes da 413 y el 61 en un minuto da 429', async () => {
    const s = await levantar({ topes: { depositosPorIpMin: 1000, mensajes: 1000 } });
    const d = duenoEd();
    await crear(s.base, 'm1', d);
    expect((await dejar(s.base, 'm1', 'a'.repeat(65537))).status).toBe(413);
    for (let i = 0; i < 60; i++) expect((await dejar(s.base, 'm1', { t: 'x' })).status).toBe(202);
    expect((await dejar(s.base, 'm1', { t: 'x' })).status).toBe(429);
    s.reloj.t += 60_001;
    expect((await dejar(s.base, 'm1', { t: 'x' })).status).toBe(202);
  });

  it('dejar en buzon inexistente da 404', async () => {
    const s = await levantar();
    expect((await dejar(s.base, 'nada', { t: 'x' })).status).toBe(404);
  });

  it('leer sin firma, con firma ajena, repetida o fuera de ventana da 401', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'f1', d);
    const ruta = '/api/buzon/f1/mensajes';
    expect((await fetch(`${s.base}${ruta}`)).status).toBe(401);
    expect((await leer(s, 'f1', duenoEd())).status).toBe(401);
    expect((await leer(s, 'f1', await duenoP256())).status).toBe(401);
    const f = await d.firmar('GET', ruta, s.reloj.t);
    const h = { 'x-santo-firma': f };
    expect((await fetch(`${s.base}${ruta}`, { headers: h })).status).toBe(200);
    expect((await fetch(`${s.base}${ruta}`, { headers: h })).status).toBe(401);
    expect((await leer(s, 'f1', d, 0, s.reloj.t - 121_000)).status).toBe(401);
    expect((await leer(s, 'f1', d, 0, s.reloj.t + 121_000)).status).toBe(401);
    expect((await leer(s, 'f1', d, 0, s.reloj.t - 120_000)).status).toBe(200);
    // firma de otro metodo o ruta no sirve
    const g = await d.firmar('DELETE', ruta, s.reloj.t + 5);
    expect((await fetch(`${s.base}${ruta}`, { headers: { 'x-santo-firma': g } })).status).toBe(401);
    // buzon desconocido: tambien 401
    expect((await leer(s, 'nada', d)).status).toBe(401);
  });

  it('sondeo largo despierta al llegar un mensaje', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'l1', d);
    const p = leer(s, 'l1', d, 25);
    await new Promise((r) => setTimeout(r, 100));
    await dejar(s.base, 'l1', { t: 'x' });
    const r = await p;
    expect(((await r.json()) as { mensajes: unknown[] }).mensajes.length).toBe(1);
  });

  it('sondeo largo vence con lista vacia', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'l2', d);
    const t0 = Date.now();
    const r = await leer(s, 'l2', d, 1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(((await r.json()) as { mensajes: unknown[] }).mensajes).toEqual([]);
  });

  it('una lectura cortada se repite y no pierde nada', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a1', d);
    await dejar(s.base, 'a1', { t: 'x' });
    const primera = await leerConAcuse(s, 'a1', d);
    expect(primera.mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
    expect(await leerConAcuse(s, 'a1', d)).toEqual(primera);
    expect((await acusar(s, 'a1', d, { epoca: primera.epoca, hasta: 1 })).status).toBe(204);
    expect(await leerConAcuse(s, 'a1', d)).toEqual({ epoca: primera.epoca, mensajes: [] });
  });

  it('acuse: 204 repetido, 409 de otra epoca, 400 fuera de rango, 401 sin firma o de otro dueño', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a2', d);
    await dejar(s.base, 'a2', { t: 'x' });
    const { epoca } = await leerConAcuse(s, 'a2', d);
    // lo que llega despues de la lectura no lo borra el acuse de lo leido
    await dejar(s.base, 'a2', { t: 'y' });

    const otra = await acusar(s, 'a2', d, { epoca: 'AAAAAAAAAAA', hasta: 1 });
    expect(otra.status).toBe(409);
    expect(await otra.json()).toMatchObject({ codigo: 'epoca' });
    const malos: unknown[] = [
      { epoca, hasta: 3 }, { epoca, hasta: -1 }, { epoca, hasta: 1.5 }, { epoca, hasta: '1' }, { epoca }, { hasta: 1 },
      { epoca, hasta: 1, mas: 1 }, { epoca: 1, hasta: 1 }, '{roto', '[]',
    ];
    for (const mal of malos) {
      const r = await acusar(s, 'a2', d, mal);
      expect(r.status, JSON.stringify(mal)).toBe(400);
      expect(await r.json()).toMatchObject({ codigo: 'invalido' });
    }
    expect((await acusar(s, 'a2', d, 'x'.repeat(257))).status).toBe(413);

    const cuerpo = JSON.stringify({ epoca, hasta: 2 });
    const sinFirma = await fetch(`${s.base}/api/buzon/a2/acuse`, { method: 'POST', body: cuerpo });
    expect(sinFirma.status).toBe(401);
    expect(await sinFirma.json()).toMatchObject({ codigo: 'firma' });
    expect((await acusar(s, 'a2', duenoEd(), cuerpo)).status).toBe(401);
    expect((await acusar(s, 'no-esta', d, cuerpo)).status).toBe(401);
    expect((await leerConAcuse(s, 'a2', d)).mensajes.map((m) => m.n)).toEqual([1, 2]);

    expect((await acusar(s, 'a2', d, { epoca, hasta: 1 })).status).toBe(204);
    expect((await acusar(s, 'a2', d, { epoca, hasta: 1 })).status).toBe(204);
    expect((await leerConAcuse(s, 'a2', d)).mensajes.map((m) => m.n)).toEqual([2]);
  });

  it('dos lecturas en espera reciben el mismo mensaje', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a3', d);
    const p1 = leerConAcuse(s, 'a3', d, 25);
    await new Promise((r) => setTimeout(r, 100));
    const p2 = leerConAcuse(s, 'a3', d, 25);
    await new Promise((r) => setTimeout(r, 100));
    await dejar(s.base, 'a3', { t: 'x' });
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
    expect(b).toEqual(a);
    expect(await leerConAcuse(s, 'a3', d)).toEqual(a);
  });

  it('un acuse que llega con una lectura en espera no la despierta ni borra lo que llegue despues', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a4', d);
    await dejar(s.base, 'a4', { t: 'x' });
    const { epoca } = await leerConAcuse(s, 'a4', d);
    expect((await acusar(s, 'a4', d, { epoca, hasta: 1 })).status).toBe(204);
    let llego = false;
    const p = leerConAcuse(s, 'a4', d, 25).then((j) => {
      llego = true;
      return j;
    });
    await new Promise((r) => setTimeout(r, 100));
    // acuse repetido (la respuesta del primero se perdio)
    expect((await acusar(s, 'a4', d, { epoca, hasta: 1 })).status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(llego).toBe(false);
    await dejar(s.base, 'a4', { t: 'y' });
    expect((await p).mensajes).toEqual([{ n: 2, cuerpo: { t: 'y' } }]);
    expect((await leerConAcuse(s, 'a4', d)).mensajes.map((m) => m.n)).toEqual([2]);
  });

  it('un lector de antes y uno con acuse esperando: el mensaje les llega a los dos', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a6', d);
    // el de antes llega primero: sin orden, al despertar borraria el mensaje antes de que lo vea el otro
    const viejo = leer(s, 'a6', d, 10);
    await new Promise((r) => setTimeout(r, 100));
    const nuevo = leerConAcuse(s, 'a6', d, 10);
    await new Promise((r) => setTimeout(r, 100));
    await dejar(s.base, 'a6', { t: 'x' });
    expect((await nuevo).mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
    expect(((await (await viejo).json()) as Lectura).mensajes).toEqual([{ n: 1, cuerpo: { t: 'x' } }]);
  });

  it('una lectura en espera que se corta no se lleva el mensaje', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a7', d);
    const ruta = '/api/buzon/a7/mensajes';
    for (const query of ['?espera=25&acuse=1', '?espera=25']) {
      const f = await d.firmar('GET', ruta, ++s.reloj.t);
      const corte = new AbortController();
      const p = fetch(`${s.base}${ruta}${query}`, { headers: { 'x-santo-firma': f }, signal: corte.signal });
      await new Promise((r) => setTimeout(r, 100));
      corte.abort();
      await expect(p).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 100));
      await dejar(s.base, 'a7', { t: query });
      const { epoca, mensajes } = await leerConAcuse(s, 'a7', d);
      expect(mensajes.map((m) => m.cuerpo)).toEqual([{ t: query }]);
      expect((await acusar(s, 'a7', d, { epoca, hasta: mensajes[0]!.n })).status).toBe(204);
    }
  });

  it('borrar el buzon durante una espera con acuse contesta una lista vacia sin epoca', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a8', d);
    const p = leerConAcuse(s, 'a8', d, 25);
    await new Promise((r) => setTimeout(r, 100));
    const f = await d.firmar('DELETE', '/api/buzon/a8', ++s.reloj.t);
    expect((await fetch(`${s.base}/api/buzon/a8`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
    expect(await p).toEqual({ epoca: '', mensajes: [] });
  });

  it('sin acuse=1 entrega y borra como siempre, sin epoca en la respuesta', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'a5', d);
    await dejar(s.base, 'a5', { t: 'x' });
    expect(await (await leer(s, 'a5', d)).json()).toEqual({ mensajes: [{ n: 1, cuerpo: { t: 'x' } }] });
    s.reloj.t += 1;
    expect(await (await leer(s, 'a5', d)).json()).toEqual({ mensajes: [] });
    // tambien cuando estaba esperando
    s.reloj.t += 1;
    const p = leer(s, 'a5', d, 25);
    await new Promise((r) => setTimeout(r, 100));
    await dejar(s.base, 'a5', { t: 'y' });
    expect(await (await p).json()).toEqual({ mensajes: [{ n: 2, cuerpo: { t: 'y' } }] });
    expect((await leerConAcuse(s, 'a5', d)).mensajes).toEqual([]);
  });

  it('PUT push y aviso con solo {"t":"hay-algo"}; 410 borra la suscripcion', async () => {
    const pushes: Array<{ sub: unknown; carga: string }> = [];
    const s = await levantar({ pushes });
    const d = duenoEd();
    await crear(s.base, 'p1', d);
    const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } };
    const cuerpo = JSON.stringify({ suscripcion: sub });
    const ruta = '/api/buzon/p1/push';
    const sinFirma = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo });
    expect(sinFirma.status).toBe(401);
    const f = await d.firmar('PUT', ruta, s.reloj.t, cuerpo);
    const r = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    expect(r.status).toBe(204);
    s.reloj.t += 1;
    await dejar(s.base, 'p1', { t: 'solicitud', enc: 'secreto', ct: 'secreto' });
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.carga).toBe('{"t":"hay-algo"}');
    expect(pushes[0]!.sub).toEqual(sub);
  });

  it('el push sale solo por una solicitud, una clave generada o un aviso de la puerta, cada uno con su carga; r-panel no avisa', async () => {
    const pushes: Array<{ sub: unknown; carga: string }> = [];
    const s = await levantar({ pushes });
    const d = duenoEd();
    await crear(s.base, 'p3', d);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await d.firmar('PUT', '/api/buzon/p3/push', s.reloj.t, cuerpo);
    expect((await fetch(`${s.base}/api/buzon/p3/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(204);
    for (const t of ['estado', 'resuelta', 'ktel', 'otro', 'r-panel', 'panel']) expect((await dejar(s.base, 'p3', { t, id: 'x' })).status).toBe(202);
    expect((await dejar(s.base, 'p3', 'texto')).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes).toEqual([]);
    expect((await dejar(s.base, 'p3', { t: 'generada', id: 'x', enc: 'e', ct: 'c' })).status).toBe(202);
    expect((await dejar(s.base, 'p3', { t: 'solicitud', enc: 'e', ct: 'c' })).status).toBe(202);
    expect((await dejar(s.base, 'p3', { t: 'aviso', enc: 'e', ct: 'c' })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.map((p) => p.carga)).toEqual(['{"t":"generada"}', '{"t":"hay-algo"}', CARGA_PUSH_AVISO]);
    expect(CARGA_PUSH_AVISO).toBe('{"t":"aviso"}');
  });

  it('push que da 410 elimina la suscripcion', async () => {
    const pushes: unknown[] = [];
    const s = await levantar({ pushes, fallo: 410 });
    const d = duenoEd();
    await crear(s.base, 'p2', d);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await d.firmar('PUT', '/api/buzon/p2/push', s.reloj.t, cuerpo);
    await fetch(`${s.base}/api/buzon/p2/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    await dejar(s.base, 'p2', { t: 'solicitud' });
    await new Promise((r) => setTimeout(r, 50));
    s.reloj.t += 10;
    await dejar(s.base, 'p2', { t: 'solicitud' });
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.length).toBe(1);
  });

  it('DELETE firmado borra el buzon', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'd1', d);
    const ruta = '/api/buzon/d1';
    const f = await d.firmar('DELETE', ruta, s.reloj.t);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE' })).status).toBe(401);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
    expect((await dejar(s.base, 'd1', { t: 'x' })).status).toBe(404);
  });

  it('crear exige la firma de la llave que se registra', async () => {
    const s = await levantar();
    const d = duenoEd();
    const cuerpo = JSON.stringify({ id: 'c1', tipo: d.tipo, publica: d.publica });
    // sin firma
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo })).status).toBe(401);
    // firmada por otra llave
    const otra = await duenoP256();
    const f1 = await otra.firmar('POST', '/api/buzon', s.reloj.t, cuerpo);
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f1 } })).status).toBe(401);
    // firmada sobre otro cuerpo
    const f2 = await d.firmar('POST', '/api/buzon', s.reloj.t, cuerpo + ' ');
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f2 } })).status).toBe(401);
    // fuera de ventana
    const f3 = await d.firmar('POST', '/api/buzon', s.reloj.t - 121_000, cuerpo);
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f3 } })).status).toBe(401);
    expect((await dejar(s.base, 'c1', { t: 'x' })).status).toBe(404);
    // bien firmada: se crea; repetir la misma firma no vale
    const f4 = await d.firmar('POST', '/api/buzon', s.reloj.t, cuerpo);
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f4 } })).status).toBe(201);
    expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f4 } })).status).toBe(401);
    expect((await dejar(s.base, 'c1', { t: 'x' })).status).toBe(202);
  });

  it('topes por defecto del relevo', () => {
    expect(TOPES_RELEVO).toMatchObject({ buzones: 64, mensajes: 50, bytesBuzon: 262_144, bytesTotal: 16_777_216, depositosPorIpMin: 30 });
  });

  it('64 buzones como mucho y el buzon lleno da 429 con acentos', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 1000, depositosPorIpMin: 1000 } });
    const duenos = Array.from({ length: 64 }, () => duenoEd());
    for (let i = 0; i < 64; i++) expect((await crear(s.base, 'n' + i, duenos[i]!)).status).toBe(201);
    const nuevo = duenoEd();
    const cuerpo = JSON.stringify({ id: 'n64', tipo: nuevo.tipo, publica: nuevo.publica });
    const alta = { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': await nuevo.firmar('POST', '/api/buzon', s.reloj.t, cuerpo) } };
    const r = await fetch(`${s.base}/api/buzon`, alta);
    expect(r.status).toBe(429);
    // el alta rechazada no gasto su firma: con lugar, la misma peticion entra
    const ruta = '/api/buzon/n63';
    const fb = await duenos[63]!.firmar('DELETE', ruta, s.reloj.t);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': fb } })).status).toBe(204);
    expect((await fetch(`${s.base}/api/buzon`, alta)).status).toBe(201);
    for (let i = 0; i < 50; i++) expect((await dejar(s.base, 'n0', { t: 'x' })).status).toBe(202);
    const l = await dejar(s.base, 'n0', { t: 'x' });
    expect(l.status).toBe(429);
    expect(await l.json()).toEqual({ error: 'El buzón está lleno.', codigo: 'lleno' });
  });

  it('con secreto de proxy, X-Forwarded-For solo cuenta si llega con X-Santo-Proxy correcto (otro proceso local no elige su IP)', async () => {
    const SECRETO = 'S'.repeat(43);
    const s = await levantar({ secretoProxy: SECRETO, topes: { depositosPorIpMin: 2, mensajes: 1000 } });
    const d = duenoEd();
    await crear(s.base, 'p1', d);
    // sin la cabecera (o con una mala), cambiar el X-Forwarded-For no da otra cuenta: todo cuenta como el par local
    const falsos: Record<string, string>[] = [
      { 'x-forwarded-for': '203.0.113.1' },
      { 'x-forwarded-for': '203.0.113.2' },
      { 'x-forwarded-for': '203.0.113.3', 'x-santo-proxy': 'S'.repeat(42) + 'T' },
      { 'x-forwarded-for': '203.0.113.4', 'x-santo-proxy': 'corto' },
    ];
    expect((await dejar(s.base, 'p1', { t: 'x' }, falsos[0]!)).status).toBe(202);
    expect((await dejar(s.base, 'p1', { t: 'x' }, falsos[1]!)).status).toBe(202);
    expect((await dejar(s.base, 'p1', { t: 'x' }, falsos[2]!)).status).toBe(429);
    expect((await dejar(s.base, 'p1', { t: 'x' }, falsos[3]!)).status).toBe(429);
    // Apache (que si conoce el secreto) sigue dando a cada cliente su cuenta
    const apache = (ip: string) => ({ 'x-forwarded-for': ip, 'x-santo-proxy': SECRETO });
    expect((await dejar(s.base, 'p1', { t: 'x' }, apache('198.51.100.1'))).status).toBe(202);
    expect((await dejar(s.base, 'p1', { t: 'x' }, apache('198.51.100.1'))).status).toBe(202);
    expect((await dejar(s.base, 'p1', { t: 'x' }, apache('198.51.100.1'))).status).toBe(429);
    expect((await dejar(s.base, 'p1', { t: 'x' }, apache('198.51.100.2'))).status).toBe(202);
  });

  it('un secreto de proxy corto o con caracteres raros no deja arrancar', () => {
    for (const mal of ['', 'corto', 'a'.repeat(31), `${'a'.repeat(40)} b`, `${'a'.repeat(40)}"`, 'a'.repeat(129)]) {
      expect(() => crearRelevo({ datos: '/tmp/no-se-usa.json', puerto: 0, dirPwa: '/tmp', secretoProxy: mal }), mal).toThrow();
    }
  });

  it('la raiz lleva a /app/ y la app sale con HSTS', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe('/app/');
    expect((await fetch(`${s.base}/`, { method: 'POST', redirect: 'manual' })).status).toBe(404);
    expect((await fetch(`${s.base}/app/`)).headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  it('limite por IP de depositos: X-Forwarded-For solo si el par es 127.0.0.1 (Apache)', async () => {
    const s = await levantar({ topes: { depositosPorIpMin: 3, mensajes: 1000 } });
    const d = duenoEd();
    await crear(s.base, 'i1', d);
    const desde = (ip: string) => ({ 'x-forwarded-for': `1.1.1.1, ${ip}` });
    for (let i = 0; i < 3; i++) expect((await dejar(s.base, 'i1', { t: 'x' }, desde('203.0.113.7'))).status).toBe(202);
    const r = await dejar(s.base, 'i1', { t: 'x' }, desde('203.0.113.7'));
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: 'Demasiados mensajes desde tu conexión; espera un minuto.', codigo: 'ritmo' });
    // otra IP (la ultima de la cadena, la que agrego Apache) tiene su propia cuenta
    expect((await dejar(s.base, 'i1', { t: 'x' }, desde('203.0.113.8'))).status).toBe(202);
    // al minuto se libera
    s.reloj.t += 60_001;
    expect((await dejar(s.base, 'i1', { t: 'x' }, desde('203.0.113.7'))).status).toBe(202);
  });

  it('limite por IP de creaciones de buzones', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 2 } });
    const desde = { 'x-forwarded-for': '198.51.100.4' };
    expect((await crear(s.base, 'k1', duenoEd(), 0, desde)).status).toBe(201);
    expect((await crear(s.base, 'k2', duenoEd(), 0, desde)).status).toBe(201);
    expect((await crear(s.base, 'k3', duenoEd(), 0, desde)).status).toBe(429);
    expect((await crear(s.base, 'k3', duenoEd(), 0, { 'x-forwarded-for': '198.51.100.5' })).status).toBe(201);
  });

  it('un buzon que su dueno no lee en 30 dias desaparece; leerlo lo mantiene', async () => {
    const s = await levantar();
    // de telefono: uno de agente que no presenta su prueba sale antes, a los 14 dias
    const a = await duenoP256();
    const b = await duenoP256();
    await crear(s.base, 'v1', a);
    await crear(s.base, 'v2', b);
    s.reloj.t += 20 * 86_400_000;
    expect((await leer(s, 'v2', b)).status).toBe(200);
    s.reloj.t += 10 * 86_400_000 + 1;
    // la purga corre en cada vuelta; aqui se fuerza con la del deposito
    expect((await dejar(s.base, 'v1', { t: 'x' })).status).toBe(404);
    expect((await dejar(s.base, 'v2', { t: 'x' })).status).toBe(202);
  });

  it('textos de error con acentos', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/api/buzon/x/mensajes`, { method: 'PUT' });
    expect(await r.json()).toEqual({ error: 'Método no permitido.' });
    const r2 = await fetch(`${s.base}/api/buzon/x/mensajes`);
    expect(await r2.json()).toEqual({ error: 'Firma no válida.', codigo: 'firma' });
    const r3 = await dejar(s.base, 'nada', { t: 'x' });
    expect(await r3.json()).toEqual({ error: 'No existe ese buzón.', codigo: 'no-existe' });
  });

  it('reiniciar con el mismo archivo conserva lo no entregado; archivo 600', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'r1', d);
    await dejar(s.base, 'r1', { t: 'x' });
    await s.r.cerrar();
    cierres = [];
    expect(statSync(s.datos).mode & 0o777).toBe(0o600);
    const s2 = await levantar({ datos: s.datos, reloj: s.reloj });
    s2.reloj.t += 1;
    const r = await leer(s2, 'r1', d);
    expect(((await r.json()) as { mensajes: unknown[] }).mensajes.length).toBe(1);
  });

  it('sirve /app/ con CSP exacta y no sale del directorio', async () => {
    const s = await levantar();
    const r = await fetch(`${s.base}/app/`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(r.headers.get('cache-control')).toBe('no-cache');
    for (const ruta of ['/app/../package.json', '/app/%2e%2e/package.json', '/app/..%2fpackage.json', '/app/nada.js']) {
      const st = await new Promise<number>((res, rej) => {
        const q = request({ host: '127.0.0.1', port: s.puerto, path: ruta, method: 'GET' }, (x) => {
          x.resume();
          res(x.statusCode ?? 0);
        });
        q.on('error', rej);
        q.end();
      });
      expect(st).toBe(404);
    }
  });

  it('con origenPuerta la CSP agrega ese origen a connect-src y nada mas', async () => {
    const s = await levantar({ origenPuerta: 'https://puerta.example.com' });
    const r = await fetch(`${s.base}/app/`);
    expect(r.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; connect-src 'self' https://puerta.example.com; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
  });

  it('un origenPuerta que no es un origen https bien formado impide arrancar', () => {
    for (const mal of [
      'http://puerta.example.com', 'https://puerta.example.com/', 'https://puerta.example.com/ruta', 'https://*.example.com', '*',
      'https://puerta.example.com?x=1', 'https://puerta.example.com#x', 'https://u:p@puerta.example.com', 'https://puerta.example.com; script-src *',
      'puerta.example.com', '', 'https://', 'https://puerta.example.com:99999', 'https://Puerta.Example.com', 'https://puerta.example.com:443',
    ]) {
      expect(() => crearRelevo({ datos: '/tmp/no-se-usa.json', puerto: 0, dirPwa: '/tmp', origenPuerta: mal }), mal).toThrow();
    }
    expect(() => crearRelevo({ datos: join(tmpdir(), `rl-${Date.now()}.json`), puerto: 0, dirPwa: '/tmp', origenPuerta: 'https://puerta.example.com:8443' })).not.toThrow();
  });

  it('no registra cuerpos', async () => {
    const espias = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'info')];
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'g1', d);
    await dejar(s.base, 'g1', { t: 'x', ct: 'CUERPO-SECRETO-123' });
    await dejar(s.base, 'g1', 'a'.repeat(70000));
    await fetch(`${s.base}/api/buzon/g1/mensajes`, { method: 'POST', body: '{roto CUERPO-SECRETO-123' });
    const vistos = JSON.stringify(espias.flatMap((e) => e.mock.calls));
    expect(vistos).not.toContain('CUERPO-SECRETO-123');
    expect(vistos).not.toContain('aaaaaaaaaa');
  });

  it('la variante de S alto de una firma P-256 usada no se acepta (maleabilidad)', async () => {
    const s = await levantar();
    const d = await duenoP256();
    await crear(s.base, 'h1', d);
    const ruta = '/api/buzon/h1/mensajes';
    const f = await d.firmar('GET', ruta, s.reloj.t);
    const [ts, sig] = f.split('.') as [string, string];
    const b = deB64u(sig);
    const sv = BigInt('0x' + Buffer.from(b.slice(32)).toString('hex'));
    const n = p256.Point.Fn.ORDER;
    const alto = new Uint8Array(64);
    alto.set(b.slice(0, 32));
    alto.set(Buffer.from((n - sv).toString(16).padStart(64, '0'), 'hex'), 32);
    expect((await fetch(`${s.base}${ruta}`, { headers: { 'x-santo-firma': f } })).status).toBe(200);
    const r = await fetch(`${s.base}${ruta}`, { headers: { 'x-santo-firma': `${ts}.${b64u(alto)}` } });
    expect(r.status).toBe(401);
  });

  it('rechaza suscripciones a destinos que no son servicios de push', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'q1', d);
    const ruta = '/api/buzon/q1/push';
    const malos = ['https://127.0.0.1/x', 'http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x', 'https://x.push.apple.com:8443/x', 'https://u@fcm.googleapis.com/x'];
    for (const endpoint of malos) {
      const cuerpo = JSON.stringify({ suscripcion: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
      const f = await d.firmar('PUT', ruta, s.reloj.t++, cuerpo);
      expect((await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(400);
    }
    for (const endpoint of ['https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/x', 'https://db5.notify.windows.com/x']) {
      const cuerpo = JSON.stringify({ suscripcion: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
      const f = await d.firmar('PUT', ruta, s.reloj.t++, cuerpo);
      expect((await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } })).status).toBe(204);
    }
  });

  it('un push que lanza de forma sincrona no tumba el proceso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-'));
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dir, 'b.json'), puerto, dirPwa: dir, push: () => { throw new Error('boom'); } });
    await r.escuchar();
    cierres.push(() => r.cerrar());
    const base = `http://127.0.0.1:${puerto}`;
    const d = duenoEd();
    await crear(base, 'z1', d);
    const ts = Date.now();
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await d.firmar('PUT', '/api/buzon/z1/push', ts, cuerpo);
    await fetch(`${base}/api/buzon/z1/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    expect((await dejar(base, 'z1', { t: 'solicitud' })).status).toBe(202);
    expect((await fetch(`${base}/api/salud`)).status).toBe(200);
  });

  it('no sirve un enlace simbolico que sale de dist', async () => {
    const s = await levantar();
    symlinkSync(join(s.dir, 'package.json'), join(s.dir, 'dist', 'enlace.json'));
    expect((await fetch(`${s.base}/app/enlace.json`)).status).toBe(404);
    expect((await fetch(`${s.base}/app/`)).status).toBe(200);
  });

  it('un 410 del push con guardar fallando no tumba el proceso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-'));
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const datosDir = join(dir, 'datos');
    mkdirSync(datosDir);
    const r = crearRelevo({
      datos: join(datosDir, 'b.json'),
      puerto,
      dirPwa: dir,
      push: async () => {
        chmodSync(datosDir, 0o500); // desde aqui guardar falla
        throw Object.assign(new Error('gone'), { statusCode: 410 });
      },
    });
    await r.escuchar();
    cierres.push(() => r.cerrar());
    const base = `http://127.0.0.1:${puerto}`;
    const d = duenoEd();
    await crear(base, 'w1', d);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await d.firmar('PUT', '/api/buzon/w1/push', Date.now(), cuerpo);
    await fetch(`${base}/api/buzon/w1/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    // el mensaje se guarda antes de que el push falle; despues guardar lanza
    expect((await dejar(base, 'w1', { t: 'solicitud' })).status).toBe(202);
    await new Promise((r) => setTimeout(r, 100));
    expect((await fetch(`${base}/api/salud`)).status).toBe(200);
    chmodSync(datosDir, 0o700);
  });
});

describe('relevo: revision del 20/12', () => {
  it('un cuerpo JSON que no es un objeto (null, numero, lista) da 400 y no 500', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'n1', d);
    for (const cuerpo of ['null', '7', '[]', '"x"']) {
      expect((await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': '1.x' } })).status).toBe(400);
      expect((await fetch(`${s.base}/api/buzon/n1/mensajes`, { method: 'POST', body: cuerpo })).status).toBe(400);
    }
    const ruta = '/api/buzon/n1/push';
    const f = await d.firmar('PUT', ruta, s.reloj.t, 'null');
    expect((await fetch(`${s.base}${ruta}`, { method: 'PUT', body: 'null', headers: { 'x-santo-firma': f } })).status).toBe(400);
  });

  it('las direcciones IPv6 de una misma red /64 comparten el limite por IP', async () => {
    const s = await levantar({ topes: { depositosPorIpMin: 3, mensajes: 1000 } });
    await crear(s.base, 'v6', duenoEd());
    const desde = (ip: string) => ({ 'x-forwarded-for': ip });
    for (let i = 0; i < 3; i++) expect((await dejar(s.base, 'v6', { t: 'x' }, desde(`2001:db8:1:2::${i + 1}`))).status).toBe(202);
    expect((await dejar(s.base, 'v6', { t: 'x' }, desde('2001:db8:1:2:ffff:1:2:9'))).status).toBe(429);
    expect((await dejar(s.base, 'v6', { t: 'x' }, desde('2001:DB8:1:2::77'))).status).toBe(429);
    // otra red /64 tiene su propia cuenta
    expect((await dejar(s.base, 'v6', { t: 'x' }, desde('2001:db8:1:3::1'))).status).toBe(202);
  });

  it('la firma con que se creo un buzon no sirve para recrearlo despues de borrarlo', async () => {
    const s = await levantar();
    const d = duenoEd();
    const ts = s.reloj.t + 5;
    expect((await crear(s.base, 'b1', d, ts)).status).toBe(201);
    const ruta = '/api/buzon/b1';
    const f = await d.firmar('DELETE', ruta, s.reloj.t + 6);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
    expect((await crear(s.base, 'b1', d, ts)).status).toBe(401);
    expect((await dejar(s.base, 'b1', { t: 'x' })).status).toBe(404);
  });

  it('un intento de crear un buzon ajeno con otra llave da 409 sin gastar memoria de firmas de ese buzon', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 1e9 } });
    const d = duenoEd();
    await crear(s.base, 'c1', d);
    for (let i = 0; i < 600; i++) expect((await crear(s.base, 'c1', duenoEd())).status).toBe(409);
    // el dueño sigue pudiendo usar su buzon
    s.reloj.t += 1;
    expect((await leer(s, 'c1', d)).status).toBe(200);
  });

  it('con el archivo de datos dañado arranca vacio y aparta el archivo malo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-malo-'));
    const datos = join(dir, 'b.json');
    writeFileSync(datos, '{"version":1,"buzones":{"x":{"tipo":"ed25519"', { mode: 0o600 });
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = await levantar({ datos });
    expect((await fetch(`${s.base}/api/salud`)).status).toBe(200);
    expect((await crear(s.base, 'm1', duenoEd())).status).toBe(201);
    expect(readdirSync(dir).some((n) => n.startsWith('b.json.malo-'))).toBe(true);
    expect(errores).toHaveBeenCalled();
  });

  it('un buzon con forma invalida en el archivo se descarta y los demas se conservan', async () => {
    const s = await levantar();
    const d = duenoEd();
    await crear(s.base, 'ok1', d);
    await dejar(s.base, 'ok1', { t: 'x' });
    await s.r.cerrar();
    cierres = [];
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as { buzones: Record<string, unknown> };
    j.buzones.roto = { tipo: 'ed25519', publica: 'x' };
    j.buzones.otro = null;
    writeFileSync(s.datos, JSON.stringify(j), { mode: 0o600 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s2 = await levantar({ datos: s.datos, reloj: s.reloj });
    s2.reloj.t += 1;
    expect(((await (await leer(s2, 'ok1', d)).json()) as { mensajes: unknown[] }).mensajes.length).toBe(1);
    expect((await dejar(s2.base, 'roto', { t: 'x' })).status).toBe(404);
  });

  it('las respuestas JSON llevan nosniff', async () => {
    const s = await levantar();
    expect((await fetch(`${s.base}/api/salud`)).headers.get('x-content-type-options')).toBe('nosniff');
    expect((await fetch(`${s.base}/api/buzon/nada/mensajes`, { method: 'POST', body: '{}' })).headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('alta del agente', () => {
  type Servidor = Awaited<ReturnType<typeof levantar>>;
  const DIA = 86_400_000;
  const agentesDe = (s: { datos: string }) =>
    JSON.parse(readFileSync(join(dirname(s.datos), 'agentes.json'), 'utf8')) as { agentes: Record<string, { probado: boolean; desde: number }>; gastadas: Record<string, number> };

  async function agente() {
    const x = await hpkeNuevo();
    return { id: b64u(x.publica), par: x.par, d: duenoEd() };
  }
  type Agente = Awaited<ReturnType<typeof agente>>;
  const pkDe = async (s: Servidor) => ((await (await fetch(`${s.base}/api/relevo`)).json()) as { pk: string }).pk;
  async function prueba(s: Servidor, a: Agente, publica = a.d.publica) {
    const r = await sellarRegistro(deB64u(await pkDe(s)), a.par, deB64u(publica));
    return { enc: b64u(r.enc), ct: b64u(r.ct) };
  }
  const codigos = new Map<string, Array<{ huella: string; creado: number; vence: number; nota: string }>>();
  // despues del arranque: uno creado en su mismo ms no vale
  function codigoDeAlta(s: Servidor, creado = ++s.reloj.t, dura = 3_600_000): string {
    const c = b64u(azar(16));
    const lista = codigos.get(s.datos) ?? [];
    codigos.set(s.datos, lista);
    lista.push({ huella: huellaAlta(c), creado, vence: creado + dura, nota: '' });
    writeFileSync(join(dirname(s.datos), 'altas.json'), JSON.stringify({ version: 1, codigos: lista }));
    return c;
  }
  async function alta(s: Servidor, a: { id: string; d: Dueno }, mas: Record<string, unknown> = {}) {
    const cuerpo = JSON.stringify({ id: a.id, tipo: a.d.tipo, publica: a.d.publica, ...mas });
    const f = await a.d.firmar('POST', '/api/buzon', ++s.reloj.t, cuerpo);
    const r = await fetch(`${s.base}/api/buzon`, { method: 'POST', body: cuerpo, headers: { 'x-santo-firma': f } });
    return { estado: r.status, ...((await r.json()) as { ok?: boolean; v?: number; error?: string; codigo?: string }) };
  }
  async function borrar(s: Servidor, a: Agente) {
    const ruta = `/api/buzon/${a.id}`;
    const f = await a.d.firmar('DELETE', ruta, ++s.reloj.t);
    expect((await fetch(`${s.base}${ruta}`, { method: 'DELETE', headers: { 'x-santo-firma': f } })).status).toBe(204);
  }
  async function reiniciar(s: Servidor) {
    await s.r.cerrar();
    cierres = [];
    return levantar({ datos: s.datos, reloj: s.reloj });
  }

  it('GET /api/relevo da v 2 y una llave de 32 bytes, otra tras reiniciar', async () => {
    const s = await levantar();
    const r = (await (await fetch(`${s.base}/api/relevo`)).json()) as { v: number; pk: string };
    expect(Object.keys(r).sort()).toEqual(['pk', 'v']);
    expect(r.v).toBe(2);
    expect(deB64u(r.pk).length).toBe(32);
    expect(await pkDe(s)).toBe(r.pk);
    expect(await pkDe(await reiniciar(s))).not.toBe(r.pk);
  });

  it('el 201 trae v 2', async () => {
    const s = await levantar();
    expect(await alta(s, { id: 'tel', d: await duenoP256() })).toEqual({ estado: 201, ok: true, v: 2 });
    const a = await agente();
    expect(await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) })).toEqual({ estado: 201, ok: true, v: 2 });
    expect(agentesDe(s).agentes[a.id]).toMatchObject({ probado: true, ed25519: a.d.publica });
    expect(Object.keys(agentesDe(s).gastadas).length).toBe(1);
  });

  it('con prueba de otro agente, de otra llave o para el relevo de antes: 403 prueba, y el codigo sigue sirviendo', async () => {
    let s = await levantar();
    const a = await agente();
    const otro = await agente();
    const deAntes = await prueba(s, a);
    s = await reiniciar(s);
    const c = codigoDeAlta(s);
    for (const mala of [await prueba(s, otro, a.d.publica), await prueba(s, a, otro.d.publica), deAntes, { enc: '', ct: '*' }]) {
      const r = await alta(s, a, { prueba: mala, alta: c });
      expect([r.estado, r.codigo]).toEqual([403, 'prueba']);
    }
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    // tampoco entra con una mala quien ya esta admitido
    expect((await alta(s, a, { prueba: deAntes })).codigo).toBe('prueba');
  });

  it('con codigo inventado, vencido o gastado: 403 alta-cerrada, con prueba o sin ella', async () => {
    const s = await levantar();
    const a = await agente();
    const gastado = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: gastado })).estado).toBe(201);
    const b = await agente();
    for (const c of [b64u(azar(16)), 'corto', codigoDeAlta(s, s.reloj.t - 3_600_000), gastado]) {
      for (const mas of [{ prueba: await prueba(s, b) }, {}]) {
        const r = await alta(s, b, { ...mas, alta: c });
        expect([r.estado, r.codigo]).toEqual([403, 'alta-cerrada']);
        expect(JSON.stringify(r)).not.toContain(c);
      }
    }
    expect(agentesDe(s).agentes).not.toHaveProperty(b.id);
  });

  it('dos altas a la vez con el mismo codigo: entra una sola', async () => {
    const s = await levantar();
    const [a, b] = [await agente(), await agente()];
    const c = codigoDeAlta(s);
    const [pa, pb] = [await prueba(s, a), await prueba(s, b)];
    const r = await Promise.all([alta(s, a, { prueba: pa, alta: c }), alta(s, b, { prueba: pb, alta: c })]);
    expect(r.map((x) => x.codigo ?? 'entro').sort()).toEqual(['alta-cerrada', 'entro']);
    expect(Object.keys(agentesDe(s).agentes).length).toBe(1);
  });

  it('prueba o alta con otra forma: 400 invalido', async () => {
    const s = await levantar();
    const a = await agente();
    for (const mas of [{ prueba: 'x' }, { prueba: null }, { prueba: [] }, { prueba: { enc: 'a' } }, { alta: 7 }, { alta: null }]) {
      const r = await alta(s, a, mas);
      expect([r.estado, r.codigo]).toEqual([400, 'invalido']);
    }
  });

  it('un admitido cuyo buzon vencio vuelve sin codigo, y si lo manda no se gasta', async () => {
    const s = await levantar();
    const a = await agente();
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    s.reloj.t += 31 * DIA;
    expect((await leer(s, a.id, a.d)).status).toBe(401);
    // con otra llave no lo toma nadie mientras tanto
    expect((await alta(s, { id: a.id, d: duenoEd() })).codigo).toBe('otra-llave');
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    await borrar(s, a);
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    const b = await agente();
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: c })).estado).toBe(201);
  });

  it('un buzon de agente en buzones.json que no este en agentes.json se adopta al arrancar, y probarse lo deja fijo', async () => {
    let s = await levantar();
    const [a, b] = [await agente(), await agente()];
    await alta(s, a);
    await alta(s, b);
    await alta(s, { id: 'tel', d: await duenoP256() });
    rmSync(join(s.dir, 'agentes.json'));
    s = await reiniciar(s);
    expect(Object.keys(agentesDe(s).agentes).sort()).toEqual([a.id, b.id].sort());
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    // reconfirmar sin prueba sirve, y no prueba nada
    expect((await alta(s, a)).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(true);
    s.reloj.t += 14 * DIA;
    expect((await dejar(s.base, a.id, { t: 'x' })).status).toBe(202);
    // el que no se probo pierde tambien su buzon
    expect((await dejar(s.base, b.id, { t: 'x' })).status).toBe(404);
    expect(Object.keys(agentesDe(s).agentes)).toEqual([a.id]);
  });

  it('volver a migrar le da otro plazo al agente que no se ha probado', async () => {
    let s = await levantar();
    const a = await agente();
    await alta(s, a);
    await s.r.cerrar();
    cierres = [];
    // el relevo viejo guardo el archivo otra vez como v1
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as Record<string, unknown>;
    s.reloj.t += 20 * DIA;
    writeFileSync(s.datos, JSON.stringify({ ...j, version: 1 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s = await levantar({ datos: s.datos, reloj: s.reloj });
    s.reloj.t += DIA;
    expect((await dejar(s.base, a.id, { t: 'x' })).status).toBe(202);
  });

  it('un adoptado sin buzon no lo crea solo con su prueba: le hace falta un codigo, y lo gasta', async () => {
    const s = await levantar();
    const a = await agente();
    await alta(s, a);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);
    await borrar(s, a);
    const sin = await alta(s, a, { prueba: await prueba(s, a) });
    expect([sin.estado, sin.codigo]).toEqual([403, 'alta-cerrada']);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: b64u(azar(16)) })).codigo).toBe('alta-cerrada');
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(true);
    expect(Object.keys(agentesDe(s).gastadas)).toEqual([huellaAlta(c)]);
  });

  it('borrar agentes.json no revive un codigo usado; uno creado despues de reiniciar sirve', async () => {
    let s = await levantar();
    const [a, b] = [await agente(), await agente()];
    const c = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).estado).toBe(201);
    rmSync(join(s.dir, 'agentes.json'));
    s = await reiniciar(s);
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: c })).codigo).toBe('alta-cerrada');
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: codigoDeAlta(s) })).estado).toBe(201);
  });

  it('con llaves distintas en los dos archivos manda la probada: el otro buzon se borra al arrancar', async () => {
    let s = await levantar();
    const [a, sinProbar] = [await agente(), await agente()];
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    await alta(s, sinProbar);
    await s.r.cerrar();
    cierres = [];
    const [k2, k3] = [duenoEd(), duenoEd()];
    const j = JSON.parse(readFileSync(s.datos, 'utf8')) as { buzones: Record<string, { publica: string }> };
    j.buzones[a.id]!.publica = k2.publica;
    j.buzones[sinProbar.id]!.publica = k3.publica;
    writeFileSync(s.datos, JSON.stringify(j));
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    s = await levantar({ datos: s.datos, reloj: s.reloj });
    expect(errores).toHaveBeenCalledTimes(1);
    const linea = String(errores.mock.calls[0]![0]);
    expect(linea).toContain('se borro 1 buzon');
    for (const x of [a.id, a.d.publica, k2.publica]) expect(linea).not.toContain(x);
    s.reloj.t++;
    expect((await leer(s, a.id, k2)).status).toBe(401);
    expect((await alta(s, { id: a.id, d: k2 })).codigo).toBe('otra-llave');
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    // sin ninguna probada, el buzon sigue como estaba
    expect((await leer(s, sinProbar.id, k3)).status).toBe(200);
  });

  it('un codigo que no sirve u otra llave se rechazan sin abrir la prueba, y los fallos no gastan el cupo por IP', async () => {
    const s = await levantar({ topes: { creacionesPorIpHora: 2 } });
    const [a, b] = [await agente(), await agente()];
    const usado = codigoDeAlta(s);
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: usado })).estado).toBe(201);
    expect(apertura.veces).toBe(1);
    const mala = { enc: '', ct: '' };
    for (const c of [b64u(azar(16)), 'corto', usado, codigoDeAlta(s, s.reloj.t - 3_600_000)]) {
      for (const p of [await prueba(s, b), mala]) expect((await alta(s, b, { prueba: p, alta: c })).codigo).toBe('alta-cerrada');
    }
    // otra llave: con el buzon puesto, y solo con el registro
    const ajena = { id: a.id, d: duenoEd() };
    expect((await alta(s, ajena, { prueba: mala })).codigo).toBe('otra-llave');
    await borrar(s, a);
    expect((await alta(s, ajena, { prueba: mala })).codigo).toBe('otra-llave');
    expect(apertura.veces).toBe(1);
    expect((await alta(s, b, { prueba: await prueba(s, b), alta: codigoDeAlta(s) })).estado).toBe(201);
    expect(apertura.veces).toBe(2);
  });

  it('un codigo anulado mientras se abre la prueba ya no sirve', async () => {
    const s = await levantar();
    const a = await agente();
    const c = codigoDeAlta(s);
    apertura.alAbrir = () => writeFileSync(join(s.dir, 'altas.json'), '{"version":1,"codigos":[]}');
    expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).codigo).toBe('alta-cerrada');
    expect(apertura.veces).toBe(1);
    expect(agentesDe(s).agentes).toEqual({});
  });

  it('sin lugar: 429 cupo; muchas altas: 429 ritmo; y el codigo sigue sirviendo', async () => {
    const s = await levantar({ topes: { agentes: 1, buzones: 2, creacionesPorIpHora: 3 } });
    const [a, b] = [await agente(), await agente()];
    await alta(s, a, { prueba: await prueba(s, a), alta: codigoDeAlta(s) });
    const c = codigoDeAlta(s);
    const conAgentes = await alta(s, b, { prueba: await prueba(s, b), alta: c });
    expect([conAgentes.estado, conAgentes.codigo]).toEqual([429, 'cupo']);
    await alta(s, { id: 't1', d: await duenoP256() });
    const conBuzones = await alta(s, { id: 't2', d: await duenoP256() });
    expect([conBuzones.estado, conBuzones.codigo]).toEqual([429, 'cupo']);
    await borrar(s, a);
    expect((await alta(s, a, { prueba: await prueba(s, a) })).estado).toBe(201);
    const porIp = await alta(s, { id: 't3', d: await duenoP256() });
    expect([porIp.estado, porIp.codigo]).toEqual([429, 'ritmo']);
    expect(Object.keys(agentesDe(s).gastadas).length).toBe(1);
    expect(agentesDe(s).agentes).not.toHaveProperty(b.id);
  });

  it('con altas.json dañado no vale ningun codigo, y se avisa una vez por hora sin decirlo', async () => {
    const s = await levantar();
    const a = await agente();
    const c = codigoDeAlta(s);
    writeFileSync(join(s.dir, 'altas.json'), `{"roto":"${c}"`);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const intento = async () => expect((await alta(s, a, { prueba: await prueba(s, a), alta: c })).codigo).toBe('alta-cerrada');
    await intento();
    await intento();
    expect(errores).toHaveBeenCalledTimes(1);
    s.reloj.t += 3_600_000;
    await intento();
    expect(errores).toHaveBeenCalledTimes(2);
    expect(String(errores.mock.calls)).toContain('altas.json');
    expect(String(errores.mock.calls)).not.toContain(c);
  });
});
