import { mkdirSync, mkdtempSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { crearRelevo } from '../src/servidor.js';
import { duenoEd, duenoP256, type Dueno } from './ayuda.js';

let cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  vi.restoreAllMocks();
});

async function levantar(extra: { reloj?: { t: number }; datos?: string; pushes?: unknown[]; fallo?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rl-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa);
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  writeFileSync(join(dir, 'package.json'), '{"secreto":1}');
  const datos = extra.datos ?? join(dir, 'b.json');
  const reloj = extra.reloj ?? { t: 1_800_000_000_000 };
  const pushes = extra.pushes ?? [];
  const puerto = 20000 + Math.floor(Math.random() * 20000);
  const r = crearRelevo({
    datos,
    puerto,
    dirPwa,
    reloj: () => reloj.t,
    push: async (sub, carga) => {
      pushes.push({ sub, carga });
      if (extra.fallo) throw Object.assign(new Error('x'), { statusCode: extra.fallo });
    },
  });
  await r.escuchar();
  cierres.push(() => r.cerrar());
  const base = `http://127.0.0.1:${puerto}`;
  return { base, reloj, datos, dir, puerto, pushes, r };
}

async function crear(base: string, id: string, d: Dueno) {
  return fetch(`${base}/api/buzon`, {
    method: 'POST',
    body: JSON.stringify({ id, tipo: d.tipo, publica: d.publica }),
  });
}
async function dejar(base: string, id: string, cuerpo: unknown) {
  return fetch(`${base}/api/buzon/${id}/mensajes`, { method: 'POST', body: JSON.stringify({ cuerpo }) });
}
async function leer(s: { base: string; reloj: { t: number } }, id: string, d: Dueno, espera = 0, ts = s.reloj.t) {
  const ruta = `/api/buzon/${id}/mensajes`;
  const f = await d.firmar('GET', ruta, ts);
  return fetch(`${s.base}${ruta}?espera=${espera}`, { headers: { 'x-santo-firma': f } });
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
    const s = await levantar();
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

  it('PUT push y aviso con solo {"t":"hay-algo"}; 410 borra la suscripcion', async () => {
    const pushes: Array<{ sub: unknown; carga: string }> = [];
    const s = await levantar({ pushes });
    const d = duenoEd();
    await crear(s.base, 'p1', d);
    const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'k', auth: 'a' } };
    const cuerpo = JSON.stringify({ suscripcion: sub });
    const ruta = '/api/buzon/p1/push';
    const sinFirma = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo });
    expect(sinFirma.status).toBe(401);
    const f = await d.firmar('PUT', ruta, s.reloj.t, cuerpo);
    const r = await fetch(`${s.base}${ruta}`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    expect(r.status).toBe(204);
    s.reloj.t += 1;
    await dejar(s.base, 'p1', { t: 'x', enc: 'secreto', ct: 'secreto' });
    await new Promise((r) => setTimeout(r, 50));
    expect(pushes.length).toBe(1);
    expect(pushes[0]!.carga).toBe('{"t":"hay-algo"}');
    expect(pushes[0]!.sub).toEqual(sub);
  });

  it('push que da 410 elimina la suscripcion', async () => {
    const pushes: unknown[] = [];
    const s = await levantar({ pushes, fallo: 410 });
    const d = duenoEd();
    await crear(s.base, 'p2', d);
    const cuerpo = JSON.stringify({ suscripcion: { endpoint: 'https://push.example/abc', keys: { p256dh: 'k', auth: 'a' } } });
    const f = await d.firmar('PUT', '/api/buzon/p2/push', s.reloj.t, cuerpo);
    await fetch(`${s.base}/api/buzon/p2/push`, { method: 'PUT', body: cuerpo, headers: { 'x-santo-firma': f } });
    await dejar(s.base, 'p2', { t: 'x' });
    await new Promise((r) => setTimeout(r, 50));
    s.reloj.t += 10;
    await dejar(s.base, 'p2', { t: 'x' });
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
});
