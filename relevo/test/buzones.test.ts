import { existsSync, mkdtempSync, readdirSync, statSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buzones } from '../src/buzones.js';
import { TOPES_BUZONES, VENCE_MAX_MS } from '../src/buzones.js';

const fallo = vi.hoisted(() => ({ corta: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    // con el disco casi lleno write(2) escribe lo que cabe y devuelve cuanto fue, sin error
    writeSync: (fd: number, datos: string) => {
      const b = Buffer.from(datos);
      return fs.writeSync(fd, b, 0, fallo.corta ? Math.floor(b.length / 2) : b.length);
    },
  };
});
afterEach(() => { fallo.corta = false; });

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

  it('topes: 384 buzones, 50 mensajes y 256 KiB por buzon, 16 MiB en total', () => {
    expect(TOPES_BUZONES).toEqual({ buzones: 384, mensajes: 50, bytesBuzon: 262_144, bytesTotal: 16_777_216, buzonesPorAgente: 12, bytesAgente: 524_288, inactivoMs: 30 * 86_400_000 });
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    b.crear('a', 'ed25519', 'K');
    for (let i = 0; i < 50; i++) expect(b.dejar('a', { t: 'x' })).toBe('ok');
    expect(b.dejar('a', { t: 'x' })).toBe('lleno');
    // por bytes: 4 de 60 KiB caben (240 KiB), el quinto no
    b.crear('g', 'ed25519', 'K');
    const grande = 'a'.repeat(60 * 1024);
    for (let i = 0; i < 4; i++) expect(b.dejar('g', grande)).toBe('ok');
    expect(b.dejar('g', grande)).toBe('lleno');
    expect(b.dejar('g', 'chico')).toBe('ok');
    // al tomar se liberan los bytes
    b.tomar('g');
    expect(b.dejar('g', grande)).toBe('ok');
    const c = nuevo(rel).b;
    for (let i = 0; i < 384; i++) expect(c.crear('m' + i, 'ed25519', 'K', false)).toBe('creado');
    expect(c.crear('otro', 'ed25519', 'K')).toBe('tope');
    // el que ya existe con la misma llave se confirma aunque este el tope
    expect(c.crear('m0', 'ed25519', 'K')).toBe('creado');
  });

  it('tope global de bytes', () => {
    const rel = { t: 1000 };
    const { b } = nuevo(rel);
    const b2 = new Buzones(join(mkdtempSync(join(tmpdir(), 'bz-')), 'b.json'), () => rel.t, { bytesTotal: 100_000 });
    void b;
    b2.crear('a', 'ed25519', 'K');
    b2.crear('c', 'ed25519', 'K');
    expect(b2.dejar('a', 'x'.repeat(60_000))).toBe('ok');
    expect(b2.dejar('c', 'x'.repeat(60_000))).toBe('lleno-total');
    b2.tomar('a');
    expect(b2.dejar('c', 'x'.repeat(60_000))).toBe('ok');
  });

  it('un buzon sin lectura de su dueno en 30 dias vence; leer lo mantiene', () => {
    const rel = { t: 1000 };
    const { b, ruta } = nuevo(rel);
    b.crear('viejo', 'ed25519', 'K');
    b.crear('vivo', 'ed25519', 'K');
    rel.t += 20 * 86_400_000;
    b.leido('vivo');
    rel.t += 10 * 86_400_000 + 1;
    expect(b.purgar()).toEqual(['viejo']);
    expect(b.obtener('viejo')).toBeUndefined();
    expect(b.obtener('vivo')).toBeDefined();
    // persiste la hora de lectura: tras recargar, vivo sigue y vence a los 30 dias de su ultima lectura
    const b2 = new Buzones(ruta, () => rel.t);
    expect(b2.obtener('vivo')).toBeDefined();
    rel.t += 20 * 86_400_000;
    expect(b2.purgar()).toEqual(['vivo']);
  });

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

describe('buzones: entregar sin borrar y acusar', () => {
  function conTres() {
    const rel = { t: 1000 };
    const x = nuevo(rel);
    x.b.crear('a', 'ed25519', 'K');
    for (const t of ['x', 'y', 'z']) x.b.dejar('a', { t });
    return { ...x, rel, e: x.b.pendientes('a').epoca };
  }
  const ns = (b: Buzones) => b.pendientes('a').mensajes.map((m) => m.n);

  it('pendientes no borra; acusar borra hasta n y guarda', () => {
    const { b, ruta, e } = conTres();
    expect(e).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(ns(b)).toEqual([1, 2, 3]);
    expect(ns(b)).toEqual([1, 2, 3]);
    expect(b.acusar('a', e, 2)).toBe('ok');
    expect(b.pendientes('a').mensajes).toEqual([{ n: 3, cuerpo: { t: 'z' } }]);
    const b2 = new Buzones(ruta, () => 1000);
    expect(ns(b2)).toEqual([3]);
    expect(b2.pendientes('a').epoca).toBe(e);
  });

  it('acusar libera el espacio', () => {
    const b = new Buzones(join(mkdtempSync(join(tmpdir(), 'bz-')), 'b.json'), () => 1000, { bytesTotal: 100_000 });
    b.crear('a', 'ed25519', 'K');
    b.crear('c', 'ed25519', 'K');
    b.dejar('a', 'x'.repeat(60_000));
    expect(b.dejar('c', 'x'.repeat(60_000))).toBe('lleno-total');
    expect(b.acusar('a', b.pendientes('a').epoca, 1)).toBe('ok');
    expect(b.dejar('c', 'x'.repeat(60_000))).toBe('ok');
  });

  it('acusar dos veces es ok', () => {
    const { b, e } = conTres();
    expect(b.acusar('a', e, 2)).toBe('ok');
    expect(b.acusar('a', e, 2)).toBe('ok');
    expect(ns(b)).toEqual([3]);
  });

  it('otra epoca no borra nada', () => {
    const { b } = conTres();
    expect(b.acusar('a', 'AAAAAAAAAAA', 3)).toBe('epoca');
    expect(b.acusar('no-esta', 'AAAAAAAAAAA', 0)).toBe('epoca');
    expect(ns(b)).toEqual([1, 2, 3]);
  });

  it('hasta fuera de rango es invalido', () => {
    const { b, e } = conTres();
    for (const hasta of [4, -1, 1.5, Number.NaN]) expect(b.acusar('a', e, hasta)).toBe('invalido');
    expect(b.acusar('a', e, 0)).toBe('ok');
    expect(ns(b)).toEqual([1, 2, 3]);
  });

  it('si se borra y se crea de nuevo, la epoca cambia', () => {
    const { b, e } = conTres();
    b.borrar('a');
    b.crear('a', 'ed25519', 'K');
    expect(b.pendientes('a').epoca).not.toBe(e);
    expect(b.acusar('a', e, 0)).toBe('epoca');
  });

  it('un buzon del archivo sin epoca recibe una al cargar, y queda guardada', () => {
    const { ruta } = nuevo({ t: 1000 });
    writeFileSync(ruta, JSON.stringify({ buzones: { a: { tipo: 'ed25519', publica: 'K', siguiente: 1, mensajes: [], push: null, leido: 1000 } } }));
    const e = new Buzones(ruta, () => 1000).pendientes('a').epoca;
    expect(e).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(new Buzones(ruta, () => 1000).pendientes('a').epoca).toBe(e);
  });

  it('si guardar falla, acusar deja la memoria como estaba', () => {
    const { b, e } = conTres();
    vi.spyOn(b, 'guardar').mockImplementationOnce(() => {
      throw new Error('ENOSPC');
    });
    expect(() => b.acusar('a', e, 3)).toThrow();
    expect(ns(b)).toEqual([1, 2, 3]);
    expect(b.acusar('a', e, 3)).toBe('ok');
    expect(ns(b)).toEqual([]);
  });
});

describe('buzones: el disco falla al guardar el JSON', () => {
  it('una escritura corta nunca reemplaza el archivo bueno por uno cortado', () => {
    const { ruta, b } = nuevo({ t: 1000 });
    b.crear('a', 'ed25519', 'K');
    fallo.corta = true;
    let entro = true;
    try {
      b.crear('b', 'ed25519', 'K');
    } catch {
      entro = false;
    }
    fallo.corta = false;
    const otro = new Buzones(ruta, () => 1000);
    expect(otro.obtener('a')).toBeDefined();
    expect(otro.obtener('b') !== undefined).toBe(entro);
    expect(readdirSync(dirname(ruta))).toEqual(['b.json']);
  });

  it.skipIf(!existsSync('/dev/full'))('sin espacio: lanza, no queda temporal y el archivo bueno sigue igual', () => {
    const { ruta, b } = nuevo({ t: 1000 });
    b.crear('a', 'ed25519', 'K');
    const antes = readFileSync(ruta, 'utf8');
    symlinkSync('/dev/full', join(dirname(ruta), '.b.json.tmp'));
    expect(() => b.crear('b', 'ed25519', 'K')).toThrow(/ENOSPC/);
    expect(readFileSync(ruta, 'utf8')).toBe(antes);
    expect(readdirSync(dirname(ruta))).toEqual(['b.json']);
  });
});
