import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CookieExportada } from '../src/frasco.js';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import type { Receta } from '../src/entrada/receta.js';
import { ErrorEntrada, Sesiones, pareceCaida, type Sesion } from '../src/sesiones.js';
import type { Clave, FuenteDeClaves, Sistema } from '../src/tipos.js';
import { CLAVE, USUARIO, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const sis = (id = 'panel', inicio = 'http://127.0.0.1:1/'): Sistema => ({ id, nombre: id, inicio, alias: id, permitirInternos: true });
const clave: Clave = { usuario: 'usuario-secreto', clave: 'clave-secreta' };
const fuente = (): FuenteDeClaves & { pedidos: string[] } => {
  const pedidos: string[] = [];
  return { pedidos, obtener: async (a) => { pedidos.push(a); return clave; } };
};
const cookie = (valor: string): CookieExportada => ({ name: 'sesion', value: valor, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false });
const receta: Receta = { formulario: 'http://127.0.0.1:1/', accion: 'http://127.0.0.1:1/login', campos: { usuario: 'usuario', clave: 'clave' } };

function falsas(opts: { retardoMs?: number; fallos?: Array<'rechazada' | 'tiempo'>; receta?: Receta | null } = {}) {
  let n = 0;
  const llamadas: Array<{ s: Sistema; c: Clave }> = [];
  const entradas = {
    entrar: vi.fn(async (s: Sistema, c: Clave): Promise<ResultadoEntrada> => {
      llamadas.push({ s, c });
      if (opts.retardoMs) await new Promise((r) => setTimeout(r, opts.retardoMs));
      const f = opts.fallos?.shift();
      if (f) return { ok: false, motivo: f };
      n++;
      return { ok: true, cookies: [cookie(`v${n}`)], ua: 'UA-prueba', llegada: 'http://127.0.0.1:1/dentro', receta: opts.receta ?? null, entrada: 'http://127.0.0.1:1/' };
    }),
  };
  return { entradas, llamadas };
}

describe('Sesiones', () => {
  const abiertas: Sesiones[] = [];
  const crear = (o: ConstructorParameters<typeof Sesiones>[0]): Sesiones => {
    const x = new Sesiones(o);
    abiertas.push(x);
    return x;
  };
  afterEach(() => {
    abiertas.splice(0).forEach((x) => x.detener());
  });

  it('de() dos veces seguidas entra una sola vez', async () => {
    const { entradas } = falsas();
    const f = fuente();
    const ses = crear({ entradas, fuente: f });
    const a = await ses.de('ana', sis());
    const b = await ses.de('ana', sis());
    expect(b).toBe(a);
    expect(entradas.entrar).toHaveBeenCalledTimes(1);
    expect(f.pedidos).toEqual(['panel']);
    expect(ses.activas()).toBe(1);
  });

  it('10 llamadas simultaneas tras marcarCaida producen una entrada y todas reciben la misma sesion', async () => {
    const { entradas } = falsas({ retardoMs: 40 });
    const ses = crear({ entradas, fuente: fuente() });
    const primera = await ses.de('ana', sis());
    ses.marcarCaida('ana', 'panel');
    expect(ses.activas()).toBe(0);
    const todas = await Promise.all(Array.from({ length: 10 }, () => ses.de('ana', sis())));
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
    expect(new Set(todas).size).toBe(1);
    expect(todas[0]).not.toBe(primera);
    expect(ses.activas()).toBe(1);
  });

  it('dos personas en el mismo sistema tienen frascos distintos', async () => {
    const { entradas } = falsas();
    const ses = crear({ entradas, fuente: fuente() });
    const a = await ses.de('ana', sis());
    const b = await ses.de('beto', sis());
    expect(a.frasco).not.toBe(b.frasco);
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
    expect(ses.activas()).toBe(2);
  });

  it('si la entrada falla rechaza con ErrorEntrada(motivo) y el siguiente intento vuelve a probar', async () => {
    const { entradas } = falsas({ fallos: ['rechazada'] });
    const ses = crear({ entradas, fuente: fuente() });
    const e = await ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(ErrorEntrada);
    expect((e as ErrorEntrada).motivo).toBe('rechazada');
    expect((e as ErrorEntrada).message).not.toMatch(/usuario-secreto|clave-secreta/);
    expect(ses.activas()).toBe(0);
    const ok = await ses.de('ana', sis());
    expect(ok.ua).toBe('UA-prueba');
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
  });

  it('los que esperan una entrada que falla reciben el mismo rechazo y el candado se libera', async () => {
    const { entradas } = falsas({ retardoMs: 30, fallos: ['tiempo'] });
    const ses = crear({ entradas, fuente: fuente() });
    const rs = await Promise.allSettled([ses.de('ana', sis()), ses.de('ana', sis()), ses.de('ana', sis())]);
    expect(rs.every((r) => r.status === 'rejected' && (r.reason as ErrorEntrada).motivo === 'tiempo')).toBe(true);
    expect(entradas.entrar).toHaveBeenCalledTimes(1);
    await expect(ses.de('ana', sis())).resolves.toBeTruthy();
  });

  it('si la fuente de claves falla, ErrorEntrada sin arrastrar el mensaje original', async () => {
    const { entradas } = falsas();
    const ses = crear({ entradas, fuente: { obtener: async () => { throw new Error('contenido-privado'); } } });
    const e = await ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(ErrorEntrada);
    expect(String((e as Error).message)).not.toContain('contenido-privado');
    expect(entradas.entrar).not.toHaveBeenCalled();
  });

  it('con receta, la segunda entrada usa repetir y solo cae al navegador si la receta falla (y se descarta)', async () => {
    const { entradas, llamadas } = falsas({ receta });
    const repetirFalso = vi.fn(async (r: Receta, c: Clave, s: Sistema, ua?: string): Promise<ResultadoEntrada> => {
      void c; void s; void ua;
      return { ok: true, cookies: [cookie('por-receta')], ua: 'UA-receta', llegada: 'http://127.0.0.1:1/dentro', receta: r };
    });
    const ses = crear({ entradas, fuente: fuente(), repetir: repetirFalso });
    const primera = await ses.de('ana', sis());
    expect(repetirFalso).not.toHaveBeenCalled();
    expect(primera.entrada).toBe('http://127.0.0.1:1/');

    ses.marcarCaida('ana', 'panel');
    const segunda = await ses.de('ana', sis());
    expect(repetirFalso).toHaveBeenCalledTimes(1);
    expect(repetirFalso.mock.calls[0]![0]).toEqual(receta);
    expect(repetirFalso.mock.calls[0]![1]).toEqual(clave);
    expect(entradas.entrar).toHaveBeenCalledTimes(1);
    expect(segunda.ua).toBe('UA-receta');
    expect(segunda.entrada).toBe(primera.entrada);

    // ahora la receta falla: cae al navegador, que vuelve a aprender una
    repetirFalso.mockResolvedValueOnce({ ok: false, motivo: 'rechazada' });
    ses.marcarCaida('ana', 'panel');
    await ses.de('ana', sis());
    expect(repetirFalso).toHaveBeenCalledTimes(2);
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
    expect(llamadas).toHaveLength(2);
  });

  it('una receta que falla se descarta: si el navegador no trae otra, no se vuelve a intentar', async () => {
    const e1 = falsas({ receta });
    const repetirFalso = vi.fn(async (): Promise<ResultadoEntrada> => ({ ok: false, motivo: 'rechazada' }));
    const ses = crear({ entradas: e1.entradas, fuente: fuente(), repetir: repetirFalso });
    await ses.de('ana', sis());
    ses.marcarCaida('ana', 'panel');
    e1.entradas.entrar.mockResolvedValueOnce({ ok: true, cookies: [cookie('x')], ua: 'u', llegada: 'http://127.0.0.1:1/d', receta: null });
    await ses.de('ana', sis());
    expect(repetirFalso).toHaveBeenCalledTimes(1);
    ses.marcarCaida('ana', 'panel');
    await ses.de('ana', sis());
    expect(repetirFalso).toHaveBeenCalledTimes(1);
  });

  it('la clave se pide justo antes de entrar y no queda guardada en la sesion', async () => {
    const { entradas, llamadas } = falsas();
    const f = fuente();
    const ses = crear({ entradas, fuente: f });
    const s = await ses.de('ana', sis());
    expect(llamadas[0]!.c).toBe(clave);
    expect(Object.keys(s).sort()).toEqual(['entrada', 'frasco', 'llegada', 'ua']);
    expect(JSON.stringify(s)).not.toMatch(/usuario-secreto|clave-secreta/);
    ses.marcarCaida('ana', 'panel');
    await ses.de('ana', sis());
    expect(f.pedidos).toHaveLength(2); // se vuelve a pedir en cada entrada
  });

  it('cerrar borra una sesion o todas las de la persona', async () => {
    const { entradas } = falsas();
    const ses = crear({ entradas, fuente: fuente() });
    await ses.de('ana', sis('uno'));
    await ses.de('ana', sis('dos'));
    await ses.de('beto', sis('uno'));
    ses.cerrar('ana', 'uno');
    expect(ses.activas()).toBe(2);
    ses.cerrar('ana');
    expect(ses.activas()).toBe(1);
    await ses.de('ana', sis('uno'));
    expect(entradas.entrar).toHaveBeenCalledTimes(4);
  });
});

describe('pareceCaida', () => {
  const sesion = { entrada: 'http://127.0.0.1:9/login', llegada: 'http://127.0.0.1:9/inicio' } as Sesion;
  const base = { estado: 200, location: null, perdioSesion: false };
  it('401, Location hacia la entrada o perdioSesion', () => {
    expect(pareceCaida({ ...base, estado: 401 }, sesion)).toBe(true);
    expect(pareceCaida({ ...base, estado: 302, location: '/login' }, sesion)).toBe(true);
    expect(pareceCaida({ ...base, estado: 302, location: 'http://127.0.0.1:9/login?next=/x' }, sesion)).toBe(true);
    expect(pareceCaida({ ...base, perdioSesion: true }, sesion)).toBe(true);
  });
  it('403, 200 o una redireccion a otra parte no son caida', () => {
    expect(pareceCaida({ ...base, estado: 403 }, sesion)).toBe(false);
    expect(pareceCaida(base, sesion)).toBe(false);
    expect(pareceCaida({ ...base, estado: 302, location: '/otra' }, sesion)).toBe(false);
  });
});

// Entra de verdad al panel con HTTP puro (sin navegador) para probar el pulso.
function entradasReales(): { entrar: (s: Sistema, c: Clave) => Promise<ResultadoEntrada>; n: () => number } {
  let n = 0;
  return {
    n: () => n,
    entrar: async (s, c) => {
      n++;
      const r = await fetch(`${s.inicio}/login`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ usuario: c.usuario, clave: c.clave }),
      });
      const m = /sesion=([^;]+)/.exec(r.headers.getSetCookie().join('\n'));
      if (!m) return { ok: false, motivo: 'rechazada' };
      return { ok: true, cookies: [cookie(m[1]!)], ua: 'UA', llegada: new URL(r.headers.get('location')!, s.inicio).href, receta: null, entrada: `${s.inicio}/` };
    },
  };
}

describe('pulso', () => {
  let panel: SistemaDeMentira;
  afterEach(async () => {
    await panel.cerrar();
  });
  const buenas = { obtener: async (): Promise<Clave> => ({ usuario: USUARIO, clave: CLAVE }) };
  const s = (): Sistema => sis('panel', panel.url);

  it('pide llegada solo si hubo uso desde el pulso anterior y marca caida cuando el sistema la deja caer', async () => {
    panel = await panelClasico({ venceMs: 200 });
    const real = entradasReales();
    let t = 100;
    const ses = new Sesiones({ entradas: real, fuente: buenas, reloj: () => t, pulsoMs: 3_600_000 });
    try {
      await ses.de('ana', s());
      const antes = panel.vistos.length;
      t = 200;
      await ses.pulso(); // hubo uso (t=100) desde el arranque
      expect(panel.vistos.length).toBe(antes + 1);
      expect(panel.vistos.at(-1)!.metodo).toBe('GET');
      expect(panel.vistos.at(-1)!.cabeceras.cookie).toMatch(/sesion=/);
      expect(ses.activas()).toBe(1);

      t = 300;
      await ses.pulso(); // sin uso desde el pulso anterior
      expect(panel.vistos.length).toBe(antes + 1);

      await new Promise((r) => setTimeout(r, 250)); // la sesion del panel vence
      t = 400;
      await ses.de('ana', s()); // uso
      t = 500;
      await ses.pulso();
      expect(ses.activas()).toBe(0); // 302 hacia la entrada: caida
      await ses.de('ana', s());
      expect(real.n()).toBe(2);
    } finally {
      ses.detener();
    }
  });

  it('el temporizador dispara el pulso solo y detener() lo apaga', async () => {
    panel = await panelClasico();
    const real = entradasReales();
    const ses = new Sesiones({ entradas: real, fuente: buenas, pulsoMs: 40 });
    try {
      await ses.de('ana', s());
      const antes = panel.vistos.length;
      await vi.waitFor(() => expect(panel.vistos.length).toBeGreaterThan(antes), { timeout: 3000, interval: 20 });
    } finally {
      ses.detener();
    }
    const tras = panel.vistos.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(panel.vistos.length).toBe(tras);
  });
});
