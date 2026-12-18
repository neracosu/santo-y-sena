// Salir de verdad del sistema real, vencimiento de sesiones y avisos de la entrada (Sesiones).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from 'undici';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import { ErrorEntrada, Sesiones } from '../src/sesiones.js';
import type { Clave, FuenteDeClaves, Sistema } from '../src/tipos.js';
import { sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, USUARIO, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function hasta(f: () => boolean, ms = 5000): Promise<void> {
  const fin = Date.now() + ms;
  while (!f()) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await espera(20);
  }
}

// entra al panel de mentira por HTTP y devuelve la cookie de sesion real y la pagina de llegada
async function entrarReal(url: string): Promise<{ sesion: string; llegada: string }> {
  const r = await request(`${url}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ usuario: USUARIO, clave: CLAVE }).toString(),
  });
  await r.body.dump();
  const sc = ([] as string[]).concat(r.headers['set-cookie'] ?? []).find((c) => c.startsWith('sesion='))!;
  return { sesion: sc.split(';')[0]!.slice('sesion='.length), llegada: `${url}${String(r.headers.location)}` };
}
async function sigueAdentro(llegada: string, sesion: string): Promise<boolean> {
  const r = await request(llegada, { headers: { cookie: `sesion=${sesion}` } });
  await r.body.dump();
  return r.statusCode === 200;
}

describe('Sesiones: salir del sistema real, vencer y avisar', () => {
  let panel: SistemaDeMentira | null = null;
  const abiertas: Sesiones[] = [];
  afterEach(async () => {
    abiertas.splice(0).forEach((x) => x.detener());
    await panel?.cerrar();
    panel = null;
    vi.restoreAllMocks();
  });

  const sistemaDe = (url: string, salir: string | null, extra: Partial<Sistema> = {}): Sistema => ({
    id: 'panel', nombre: 'Panel', inicio: `${url}/`, alias: 'panel', permitirInternos: true,
    guardado: sistemaGuardado('panel', `${url}/`, { reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir } }),
    ...extra,
  });
  const clave: Clave = { usuario: USUARIO, clave: CLAVE };
  const fuente = (c: () => Clave = () => clave): FuenteDeClaves => ({ obtener: async () => c() });
  // una entrada real contra el panel de mentira
  const entradasReales = (url: string) => ({
    entrar: vi.fn(async (): Promise<ResultadoEntrada> => {
      const { sesion, llegada } = await entrarReal(url);
      return {
        ok: true, cookies: [{ name: 'sesion', value: sesion, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
        ua: 'UA-prueba', llegada, receta: null, entrada: `${url}/`,
      };
    }),
  });
  const crear = (o: ConstructorParameters<typeof Sesiones>[0]): Sesiones => {
    const x = new Sesiones(o);
    abiertas.push(x);
    return x;
  };
  const salidas = (): Array<{ ruta: string; cookie: string | undefined }> =>
    panel!.vistos.filter((v) => v.ruta.startsWith('/salir') || v.ruta === '/lento' || v.ruta === '/fuera').map((v) => ({ ruta: v.ruta, cookie: v.cabeceras.cookie }));

  it('al cerrar la sesion hace GET a reglas.salir con la cookie real y la sesion real deja de valer', async () => {
    panel = await panelClasico();
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const s = await ses.de('ana', sistemaDe(panel.url, '/salir'));
    const cookie = s.frasco.cabecera(s.llegada);
    expect(await sigueAdentro(s.llegada, cookie.split('=')[1]!)).toBe(true);
    ses.cerrar('ana', 'panel');
    expect(ses.activas()).toBe(0); // la sesion de la puerta murio en el acto
    await hasta(() => salidas().length === 1);
    expect(salidas()[0]).toEqual({ ruta: '/salir', cookie });
    expect(await sigueAdentro(s.llegada, cookie.split('=')[1]!)).toBe(false);
  });

  it('si algo lanza al preparar la salida, cerrar() igual vacia el frasco y deja fuera a la persona', async () => {
    panel = await panelClasico();
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const s = await ses.de('ana', sistemaDe(panel.url, '/salir'));
    vi.spyOn(s.frasco, 'cabecera').mockImplementation(() => {
      throw new Error('boom');
    });
    const vaciar = vi.spyOn(s.frasco, 'vaciar');
    expect(() => ses.cerrar('ana', 'panel')).not.toThrow();
    expect(vaciar).toHaveBeenCalledTimes(1);
    expect(ses.activas()).toBe(0);
  });

  it('sin reglas.salir ni plantilla no pide nada; con la plantilla usa su ruta de salida', async () => {
    panel = await panelClasico();
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    await ses.de('ana', sistemaDe(panel.url, null));
    ses.cerrar('ana', 'panel');
    await espera(300);
    expect(salidas()).toEqual([]);
    // plantilla cpanel: /logout/?locale=es (el panel de mentira da 404, pero se pide con la cookie)
    const ses2 = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const sis = sistemaDe(panel.url, null);
    sis.guardado = { ...sis.guardado!, plantilla: 'cpanel' };
    await ses2.de('ana', sis);
    ses2.cerrar('ana', 'panel');
    await hasta(() => panel!.vistos.some((v) => v.ruta === '/logout/?locale=es'));
    expect(panel.vistos.find((v) => v.ruta === '/logout/?locale=es')!.cabeceras.cookie).toMatch(/^sesion=/);
  });

  it('la ruta propia del dueño manda sobre la de la plantilla', async () => {
    panel = await panelClasico();
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const sis = sistemaDe(panel.url, '/salir');
    sis.guardado = { ...sis.guardado!, plantilla: 'cpanel' };
    await ses.de('ana', sis);
    ses.cerrar('ana', 'panel');
    await hasta(() => salidas().length === 1);
    expect(panel.vistos.some((v) => v.ruta === '/logout/?locale=es')).toBe(false);
  });

  it('no sigue redirecciones y no sale a otro origen', async () => {
    panel = await panelClasico();
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    await ses.de('ana', sistemaDe(panel.url, '/fuera')); // 302 a https://fuera.ejemplo/
    ses.cerrar('ana', 'panel');
    await hasta(() => salidas().length === 1);
    await espera(200);
    expect(salidas()).toHaveLength(1);
    // una ruta de otro origen ni se intenta
    const crearSalida = vi.fn();
    const ses2 = crear({ entradas: entradasReales(panel.url), fuente: fuente(), crearSalida });
    await ses2.de('ana', sistemaDe(panel.url, 'https://otro.ejemplo/salir'));
    ses2.cerrar('ana', 'panel');
    await espera(200);
    expect(crearSalida).not.toHaveBeenCalled();
  });

  it('pasa por la guarda de destinos: a un destino interno no se pide nada y el fallo deja un mensaje fijo', async () => {
    panel = await panelClasico();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // sin permitirInternos: la guarda por defecto (salidaPara) rechaza http y 127.0.0.1
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const sis = sistemaDe(panel.url, '/salir');
    const s = await ses.de('ana', sis);
    void s;
    sis.permitirInternos = false;
    ses.cerrar('ana', 'panel');
    await hasta(() => error.mock.calls.length > 0);
    expect(error.mock.calls[0]).toEqual(['puerta: no se pudo cerrar la sesión en el sistema real']);
    expect(salidas()).toEqual([]);
  });

  it('una salida que cuelga se corta a su tope y nunca frena el cierre', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente(), salidaMs: 400 });
    await ses.de('ana', sistemaDe(panel.url, '/lento'));
    const t0 = Date.now();
    ses.cerrar('ana', 'panel');
    expect(Date.now() - t0).toBeLessThan(100);
    expect(ses.activas()).toBe(0);
    await hasta(() => error.mock.calls.length > 0, 3000);
    expect(error.mock.calls[0]).toEqual(['puerta: no se pudo cerrar la sesión en el sistema real']);
  });

  it('al apagar espera las salidas como mucho el tope total y despues las corta', async () => {
    panel = await panelClasico({ lento: 'cuelga' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente(), salidaMs: 5000 });
    await ses.de('ana', sistemaDe(panel.url, '/lento'));
    await ses.de('beto', sistemaDe(panel.url, '/lento'));
    const t0 = Date.now();
    await ses.cerrarTodasYSalir(500);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(ses.activas()).toBe(0);
    // y con salidas que si contestan, no espera de mas
    await panel.cerrar();
    panel = await panelClasico();
    const ses2 = crear({ entradas: entradasReales(panel.url), fuente: fuente() });
    const s = await ses2.de('ana', sistemaDe(panel.url, '/salir'));
    const t1 = Date.now();
    await ses2.cerrarTodasYSalir(5000);
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(salidas()).toHaveLength(1);
    expect(await sigueAdentro(s.llegada, s.frasco.cabecera(s.llegada).split('=')[1] ?? 'x')).toBe(false);
  });

  it('una sesion que nace mientras se cierra tambien sale del sistema real', async () => {
    panel = await panelClasico();
    const base = entradasReales(panel.url);
    const lenta = { entrar: vi.fn(async () => { await espera(300); return base.entrar(); }) };
    const ses = crear({ entradas: lenta, fuente: fuente() });
    const entrando = ses.de('ana', sistemaDe(panel.url, '/salir'));
    entrando.catch(() => undefined);
    await espera(50);
    ses.cerrar('ana', 'panel');
    await expect(entrando).rejects.toBeInstanceOf(ErrorEntrada);
    await hasta(() => salidas().length === 1);
    expect(ses.activas()).toBe(0);
  });

  it('vencer: sin uso por 15 min o pasada la jornada de 8 h la sesion se cierra y sale del sistema real', async () => {
    panel = await panelClasico();
    const reloj = { t: 1_000_000 };
    const ses = crear({ entradas: entradasReales(panel.url), fuente: fuente(), reloj: () => reloj.t, pulsoMs: 3_600_000 });
    await ses.de('ana', sistemaDe(panel.url, '/salir'));
    reloj.t += 14 * 60_000;
    ses.vencer();
    expect(ses.activas()).toBe(1);
    await ses.de('ana', sistemaDe(panel.url, '/salir')); // el uso la mantiene
    reloj.t += 14 * 60_000;
    ses.vencer();
    expect(ses.activas()).toBe(1);
    reloj.t += 2 * 60_000;
    await ses.pulso(); // el pulso tambien vence
    expect(ses.activas()).toBe(0);
    await hasta(() => salidas().length === 1);
    // la jornada: usada sin parar, pero a las 8 h se cierra
    const ses2 = crear({ entradas: entradasReales(panel.url), fuente: fuente(), reloj: () => reloj.t, pulsoMs: 3_600_000 });
    await ses2.de('beto', sistemaDe(panel.url, '/salir'));
    for (let h = 0; h < 7; h++) {
      reloj.t += 60 * 60_000;
      await ses2.de('beto', sistemaDe(panel.url, '/salir'));
      ses2.vencer();
    }
    expect(ses2.activas()).toBe(1);
    reloj.t += 61 * 60_000;
    await ses2.de('beto', sistemaDe(panel.url, '/salir'));
    ses2.vencer();
    expect(ses2.activas()).toBe(0);
    await hasta(() => salidas().length === 2);
  });

  describe('avisos', () => {
    const falsas = (plan: Array<'ok' | 'rechazada' | 'sin-campos' | 'tiempo' | 'navegador'>) => ({
      entrar: vi.fn(async (): Promise<ResultadoEntrada> => {
        const x = plan.shift() ?? 'ok';
        if (x !== 'ok') return { ok: false, motivo: x };
        return { ok: true, cookies: [{ name: 'sesion', value: 'v', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }], ua: 'UA', llegada: 'http://127.0.0.1:1/dentro', receta: null, entrada: 'http://127.0.0.1:1/' };
      }),
    });
    const sis: Sistema = { id: 'panel', nombre: 'Panel', inicio: 'http://127.0.0.1:1/', alias: 'panel', permitirInternos: true };
    const cae = async (ses: Sesiones): Promise<unknown> => {
      ses.marcarCaida('ana', 'panel');
      return ses.de('ana', sis).catch((e: unknown) => e);
    };

    it('rechazada con una clave que antes servia manda clave-cambiada, una sola vez', async () => {
      const aviso = vi.fn();
      const ses = crear({ entradas: falsas(['ok', 'rechazada']), fuente: fuente(), aviso });
      await ses.de('ana', sis);
      expect(aviso).not.toHaveBeenCalled();
      const e = await cae(ses);
      expect(e).toBeInstanceOf(ErrorEntrada);
      expect(aviso.mock.calls).toEqual([['clave-cambiada', 'ana', 'panel']]);
    });

    it('rechazada con una clave que nunca sirvio, o con otra distinta, es entrada-fallida', async () => {
      const aviso = vi.fn();
      let actual = clave;
      const ses = crear({ entradas: falsas(['rechazada', 'ok', 'rechazada']), fuente: fuente(() => actual), aviso });
      await ses.de('ana', sis).catch(() => undefined);
      expect(aviso.mock.calls).toEqual([['entrada-fallida', 'ana', 'panel']]);
      aviso.mockClear();
      ses.cerrar('ana'); // casilla nueva; lo que sirvio queda anotado
      // sirvio una vez; el dueño cambia la clave en la boveda (otra huella) y el sistema la rechaza
      await ses.de('ana', sis).catch(() => undefined);
      actual = { usuario: USUARIO, clave: 'otra-clave-distinta' };
      ses.marcarCaida('ana', 'panel');
      await ses.de('ana', sis).catch(() => undefined);
      expect(aviso.mock.calls).toEqual([['entrada-fallida', 'ana', 'panel']]);
    });

    it('sin-campos, tiempo y navegador son entrada-fallida; claves y cerrada no avisan', async () => {
      const aviso = vi.fn();
      const ses = crear({ entradas: falsas(['sin-campos', 'tiempo', 'navegador']), fuente: fuente(), aviso, reloj: (() => { let t = 0; return () => (t += 3_600_000); })() });
      for (let i = 0; i < 3; i++) await ses.de('ana', sis).catch(() => undefined);
      expect(aviso.mock.calls).toEqual([
        ['entrada-fallida', 'ana', 'panel'], ['entrada-fallida', 'ana', 'panel'], ['entrada-fallida', 'ana', 'panel'],
      ]);
      aviso.mockClear();
      const sinClave: FuenteDeClaves = { obtener: async () => { throw new Error('x'); } };
      const ses2 = crear({ entradas: falsas([]), fuente: sinClave, aviso });
      await ses2.de('ana', sis).catch(() => undefined);
      expect(aviso).not.toHaveBeenCalled();
    });

    it('un aviso que falla no frena la entrada', async () => {
      const ses = crear({ entradas: falsas(['tiempo']), fuente: fuente(), aviso: () => { throw new Error('x'); } });
      await expect(ses.de('ana', sis)).rejects.toMatchObject({ motivo: 'tiempo' });
    });
  });
});
