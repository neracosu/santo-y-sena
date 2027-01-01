// Las lecturas del buzon cuando se toca un aviso: la que esta en marcha se espera, nunca se corta.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Lecturas } from '../src/lecturas.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function pendiente(): { p: Promise<void>; bien: () => void; mal: () => void } {
  let bien!: () => void;
  let mal!: () => void;
  const p = new Promise<void>((ok, no) => {
    bien = () => ok();
    mal = () => no(new Error('sin red'));
  });
  return { p, bien, mal };
}

describe('lecturas para un toque', () => {
  it('sin ninguna en marcha: empieza una', async () => {
    const leer = vi.fn(async () => undefined);
    expect(await new Lecturas().paraUnToque(leer, 4000)).toBe(true);
    expect(leer).toHaveBeenCalledTimes(1);
  });

  it('con una en marcha: la espera y no empieza otra', async () => {
    const l = new Lecturas();
    const a = pendiente();
    void l.anotar(a.p);
    const leer = vi.fn(async () => undefined);
    let leido: boolean | undefined;
    void l.paraUnToque(leer, 4000).then((v) => void (leido = v));
    await vi.advanceTimersByTimeAsync(1000);
    expect(leido).toBeUndefined();
    a.bien();
    await vi.advanceTimersByTimeAsync(0);
    expect(leido).toBe(true);
    expect(leer).not.toHaveBeenCalled();
  });

  it('si la que estaba en marcha falla, empieza una', async () => {
    const l = new Lecturas();
    const a = pendiente();
    l.anotar(a.p).catch(() => undefined);
    const leer = vi.fn(async () => undefined);
    const leido = l.paraUnToque(leer, 4000);
    a.mal();
    expect(await leido).toBe(true);
    expect(leer).toHaveBeenCalledTimes(1);
  });

  it('pasado el plazo no se afirma nada, y la lectura sigue sola sin empezar otra', async () => {
    const l = new Lecturas();
    const a = pendiente();
    l.anotar(a.p).catch(() => undefined);
    const leer = vi.fn(async () => undefined);
    const leido = l.paraUnToque(leer, 4000);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await leido).toBe(false);
    a.mal();
    await vi.advanceTimersByTimeAsync(0);
    expect(leer).not.toHaveBeenCalled();
  });

  it('sin conexion: false', async () => {
    expect(await new Lecturas().paraUnToque(async () => Promise.reject(new Error('sin red')), 4000)).toBe(false);
  });

  it('reservar: hay un toque hasta que se suelta, una sola vez cada uno', () => {
    const l = new Lecturas();
    expect(l.hayToque).toBe(false);
    const uno = l.reservar();
    const otro = l.reservar();
    uno();
    uno();
    expect(l.hayToque).toBe(true);
    otro();
    expect(l.hayToque).toBe(false);
  });
});
