import { mkdtempSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Buzones } from '../src/buzones.js';
import { VENCE_MAX_MS } from '../src/buzones.js';

function nuevo(reloj: { t: number }, ruta?: string) {
  const r = ruta ?? join(mkdtempSync(join(tmpdir(), 'bz-')), 'b.json');
  return { ruta: r, b: new Buzones(r, () => reloj.t) };
}

describe('buzones', () => {
  it('crea idempotente y rechaza otra llave', () => {
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    expect(b.crear('a', 'ed25519', 'K1')).toBe('creado');
    expect(b.crear('a', 'ed25519', 'K1')).toBe('creado');
    expect(b.crear('a', 'ed25519', 'K2')).toBe('conflicto');
  });

  it('un mensaje de 24 h y 1 ms ya no se entrega, y lo entregado se borra', () => {
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    b.crear('a', 'ed25519', 'K');
    b.dejar('a', { t: 'x' });
    b.dejar('a', { t: 'y' });
    rel.t += VENCE_MAX_MS;
    expect(b.tomar('a').length).toBe(2);
    expect(b.tomar('a').length).toBe(0);
    b.dejar('a', { t: 'z' });
    rel.t += VENCE_MAX_MS + 1;
    expect(b.tomar('a').length).toBe(0);
  });

  it('persiste con modo 600 y sobrevive al reinicio', () => {
    const rel = { t: 1000 };
    const { b, ruta } = nuevo(rel);
    b.crear('a', 'ed25519', 'K');
    b.dejar('a', { t: 'x' });
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const b2 = new Buzones(ruta, () => rel.t);
    expect(b2.tomar('a').length).toBe(1);
    expect(readFileSync(ruta, 'utf8')).toContain('"K"');
  });

  it('tope de 200 pendientes y de 10000 buzones', () => {
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    b.crear('a', 'ed25519', 'K');
    for (let i = 0; i < 200; i++) rel.t += 1, expect(b.dejar('a', { t: 'x' })).toBe('ok');
    expect(b.dejar('a', { t: 'x' })).toBe('lleno');
    const c = nuevo(rel).b;
    for (let i = 0; i < 10000; i++) c.crear('m' + i, 'ed25519', 'K', false);
    expect(c.crear('otro', 'ed25519', 'K')).toBe('tope');
  }, 60_000);

  it('si guardar falla, la memoria queda como estaba (dejar, tomar, crear)', () => {
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    b.crear('a', 'ed25519', 'K');
    const g = vi.spyOn(b, 'guardar');
    g.mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => b.dejar('a', { t: 'x' })).toThrow();
    expect(b.hayPendientes('a')).toBe(false);
    expect(b.dejar('a', { t: 'x' })).toBe('ok');
    g.mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => b.tomar('a')).toThrow();
    expect(b.tomar('a').length).toBe(1);
    g.mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => b.crear('n', 'ed25519', 'K')).toThrow();
    expect(b.obtener('n')).toBeUndefined();
  });

  it('al cargar descarta suscripciones fuera de la lista de servicios push', () => {
    const rel = { t: 1000 };
    const { ruta } = nuevo(rel);
    const mk = (endpoint: string) => ({ tipo: 'ed25519', publica: 'K', siguiente: 1, mensajes: [], push: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });
    writeFileSync(ruta, JSON.stringify({ buzones: { a: mk('https://127.0.0.1/x'), b: mk('https://fcm.googleapis.com/x') } }));
    const b = new Buzones(ruta, () => rel.t);
    expect(b.obtener('a')?.push).toBeNull();
    expect(b.obtener('b')?.push?.endpoint).toBe('https://fcm.googleapis.com/x');
  });
});
