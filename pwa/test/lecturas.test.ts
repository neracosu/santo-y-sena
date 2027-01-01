// Las lecturas del buzon cuando se toca un aviso: la que esta en marcha se espera, nunca se corta.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crearSondeo, Lecturas, PLAZO_LECTURA_MS } from '../src/lecturas.js';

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

describe('una lectura a la vez', () => {
  it('«libre» espera a la que esta en marcha, termine bien o mal', async () => {
    for (const fin of ['bien', 'mal'] as const) {
      const l = new Lecturas();
      const a = pendiente();
      l.anotar(a.p).catch(() => undefined);
      expect(l.hayEnMarcha).toBe(true);
      const libre = vi.fn();
      void l.libre().then(libre);
      await vi.advanceTimersByTimeAsync(1000);
      expect(libre).not.toHaveBeenCalled();
      a[fin]();
      await vi.advanceTimersByTimeAsync(0);
      expect(libre).toHaveBeenCalledTimes(1);
      expect(l.hayEnMarcha).toBe(false);
    }
  });

  it('una que paso todos los plazos ya no frena a nadie, ni al sondeo ni a un toque', async () => {
    const l = new Lecturas();
    void l.anotar(pendiente().p);
    const libre = vi.fn();
    void l.libre().then(libre);
    await vi.advanceTimersByTimeAsync(PLAZO_LECTURA_MS - 1);
    expect(libre).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(libre).toHaveBeenCalledTimes(1);
    const leer = vi.fn(async () => undefined);
    expect(await l.paraUnToque(leer, 4000)).toBe(true);
    expect(leer).toHaveBeenCalledTimes(1);
  });
});

describe('el sondeo', () => {
  function montar() {
    const lecturas = new Lecturas();
    const o = { vista: true, hayBuzon: true };
    const hechas: Array<{ espera: number; bien: () => void; mal: () => void }> = [];
    const sondear = crearSondeo({
      lecturas,
      aLaVista: () => o.vista,
      hayBuzon: async () => o.hayBuzon,
      leer: (espera) => {
        const a = pendiente();
        hechas.push({ espera, ...a });
        return lecturas.anotar(a.p);
      },
    });
    const un = () => vi.advanceTimersByTimeAsync(0);
    return { lecturas, o, hechas, sondear, un };
  }

  it('la primera no espera; las demas, 25 s', async () => {
    const { hechas, sondear, un } = montar();
    void sondear();
    await un();
    hechas[0]!.bien();
    await un();
    expect(hechas.map((h) => h.espera)).toEqual([0, 25]);
  });

  it('al ocultarse, la que esta en marcha sigue y no empieza otra hasta volver', async () => {
    const { o, hechas, sondear, un, lecturas } = montar();
    void sondear();
    await un();
    o.vista = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(lecturas.hayEnMarcha).toBe(true);
    hechas[0]!.bien();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(hechas).toHaveLength(1);
    o.vista = true;
    void sondear();
    await un();
    expect(hechas).toHaveLength(2);
  });

  it('volver con la lectura todavia en marcha no empieza otra: se espera a esa', async () => {
    const { o, hechas, sondear, un } = montar();
    void sondear();
    await un();
    o.vista = false;
    await vi.advanceTimersByTimeAsync(1000);
    o.vista = true;
    void sondear();
    void sondear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(hechas).toHaveLength(1);
    hechas[0]!.bien();
    await un();
    // sigue un solo sondeo
    expect(hechas).toHaveLength(2);
    hechas[1]!.bien();
    await un();
    expect(hechas).toHaveLength(3);
  });

  it('volver mientras espera por un fallo de red lee enseguida', async () => {
    const { hechas, sondear, un } = montar();
    void sondear();
    await un();
    hechas[0]!.mal();
    await un();
    expect(hechas).toHaveLength(1);
    void sondear();
    await un();
    expect(hechas).toHaveLength(2);
    // el anterior despierta y se va
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hechas).toHaveLength(2);
  });

  it('tras un fallo la pausa crece', async () => {
    const { hechas, sondear, un } = montar();
    void sondear();
    await un();
    hechas[0]!.mal();
    await vi.advanceTimersByTimeAsync(2000);
    expect(hechas).toHaveLength(2);
    hechas[1]!.mal();
    await vi.advanceTimersByTimeAsync(3999);
    expect(hechas).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(hechas).toHaveLength(3);
  });

  it('con un toque pendiente, o sin buzon, no lee', async () => {
    const a = montar();
    const soltar = a.lecturas.reservar();
    void a.sondear();
    await a.un();
    expect(a.hechas).toHaveLength(0);
    soltar();
    void a.sondear();
    await a.un();
    expect(a.hechas).toHaveLength(1);

    const b = montar();
    b.o.hayBuzon = false;
    void b.sondear();
    await b.un();
    expect(b.hechas).toHaveLength(0);
  });
});
