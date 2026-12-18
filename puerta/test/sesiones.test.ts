import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
    let t = 1000;
    const ses = crear({ entradas, fuente: fuente(), reloj: () => t });
    const e = await ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(ErrorEntrada);
    expect((e as ErrorEntrada).motivo).toBe('rechazada');
    expect((e as ErrorEntrada).message).not.toMatch(/usuario-secreto|clave-secreta/);
    expect(ses.activas()).toBe(0);
    t += 60_000; // pasada la espera tras el rechazo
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
    // la huella reconoce la clave sin guardarla (hash rodante y HMAC con una llave al azar)
    expect(Object.keys(s).sort()).toEqual(['compartida', 'entrada', 'frasco', 'huella', 'llegada', 'ua']);
    expect(s.huella.lleva('x clave-secreta y')).toBe(true);
    expect(s.huella.lleva('nada que ver')).toBe(false);
    expect(s.huella.tachar('a clave-secreta b', '[oculto]')).toBe('a [oculto] b');
    expect(JSON.stringify(s)).not.toMatch(/usuario-secreto|clave-secreta/);
    ses.marcarCaida('ana', 'panel');
    await ses.de('ana', sis());
    expect(f.pedidos).toHaveLength(2); // se vuelve a pedir en cada entrada
  });

  it('cerrar durante una entrada: la promesa rechaza, el frasco se vacia y un de() posterior espera a la entrada vieja', async () => {
    let soltar!: () => void;
    const compuerta = new Promise<void>((r) => { soltar = r; });
    let enCurso = 0;
    let pico = 0;
    let n = 0;
    const entradas = {
      entrar: vi.fn(async (): Promise<ResultadoEntrada> => {
        enCurso++;
        pico = Math.max(pico, enCurso);
        const mia = ++n;
        if (mia === 1) await compuerta;
        enCurso--;
        return { ok: true, cookies: [cookie(`v${mia}`)], ua: 'UA', llegada: 'http://127.0.0.1:1/dentro', receta: null };
      }),
    };
    {
      const ses = crear({ entradas, fuente: fuente() });
      const vieja = ses.de('ana', sis()).then(() => null, (x: unknown) => x);
      await vi.waitFor(() => expect(entradas.entrar).toHaveBeenCalledTimes(1));
      ses.cerrar('ana');
      const nueva = ses.de('ana', sis());
      await new Promise((r) => setTimeout(r, 30));
      expect(entradas.entrar).toHaveBeenCalledTimes(1); // la segunda espera a la vieja
      soltar();
      const e = await vieja;
      expect(e).toBeInstanceOf(ErrorEntrada);
      expect((e as ErrorEntrada).motivo).toBe('cerrada');
      const s2 = await nueva;
      expect(s2.ua).toBe('UA');
      expect(entradas.entrar).toHaveBeenCalledTimes(2);
      expect(pico).toBe(1);
      expect(ses.activas()).toBe(1); // solo la nueva
    }
  });

  it('tras un rechazo no vuelve a intentar hasta pasados 60 s, y cada rechazo seguido duplica la espera hasta 15 min', async () => {
    const { entradas } = falsas({ fallos: Array(12).fill('rechazada') });
    let t = 0;
    const ses = crear({ entradas, fuente: fuente(), reloj: () => t });
    const intentar = async (): Promise<unknown> => ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    const llamadas = (): number => entradas.entrar.mock.calls.length;

    expect(((await intentar()) as ErrorEntrada).motivo).toBe('rechazada');
    expect(llamadas()).toBe(1);
    t = 59_999;
    expect(((await intentar()) as ErrorEntrada).motivo).toBe('rechazada'); // espera: no toca el sistema
    expect(llamadas()).toBe(1);
    t = 60_000;
    await intentar();
    expect(llamadas()).toBe(2); // segundo rechazo: ahora 120 s
    t = 60_000 + 119_999;
    await intentar();
    expect(llamadas()).toBe(2);
    t = 60_000 + 120_000;
    await intentar();
    expect(llamadas()).toBe(3); // tercero: 240 s
    // seguir hasta el tope de 15 min
    let esperaEsperada = 240_000;
    let desde = t;
    for (let i = 0; i < 4; i++) {
      t = desde + esperaEsperada - 1;
      await intentar();
      const antes = llamadas();
      t = desde + esperaEsperada;
      await intentar();
      expect(llamadas()).toBe(antes + 1);
      desde = t;
      esperaEsperada = Math.min(esperaEsperada * 2, 900_000);
    }
    expect(esperaEsperada).toBe(900_000);
    // en el tope sigue siendo 15 min
    t = desde + 899_999;
    const antes = llamadas();
    await intentar();
    expect(llamadas()).toBe(antes);
    t = desde + 900_000;
    await intentar();
    expect(llamadas()).toBe(antes + 1);
  });

  it('cerrar de nuevo una entrada en cola detras de una vieja: no pide la clave ni entra', async () => {
    let soltar!: () => void;
    const compuerta = new Promise<void>((r) => { soltar = r; });
    const entradas = {
      entrar: vi.fn(async (): Promise<ResultadoEntrada> => {
        await compuerta;
        return { ok: true, cookies: [cookie('v')], ua: 'UA', llegada: 'http://127.0.0.1:1/d', receta: null };
      }),
    };
    const f = fuente();
    const ses = crear({ entradas, fuente: f });
    const primera = ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    await vi.waitFor(() => expect(entradas.entrar).toHaveBeenCalledTimes(1));
    ses.cerrar('ana');
    const segunda = ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    ses.cerrar('ana'); // la segunda aun esta en cola detras de la primera
    soltar();
    expect(((await primera) as ErrorEntrada).motivo).toBe('cerrada');
    expect(((await segunda) as ErrorEntrada).motivo).toBe('cerrada');
    expect(f.pedidos).toHaveLength(1);
    expect(entradas.entrar).toHaveBeenCalledTimes(1);
    expect(ses.activas()).toBe(0);
  });

  it('una entrada buena reinicia la cuenta de rechazos: tras dos rechazos y una buena, el siguiente espera 60 s y no 240', async () => {
    const { entradas } = falsas({ fallos: ['rechazada', 'rechazada'] });
    let t = 0;
    const ses = crear({ entradas, fuente: fuente(), reloj: () => t });
    const intentar = async (): Promise<unknown> => ses.de('ana', sis()).then(() => null, (x: unknown) => x);
    await intentar(); // rechazo 1: espera 60 s
    t = 60_000;
    await intentar(); // rechazo 2: espera 120 s
    t = 180_000;
    expect(await intentar()).toBeNull(); // entrada buena
    expect(entradas.entrar).toHaveBeenCalledTimes(3);
    ses.marcarCaida('ana', 'panel');
    entradas.entrar.mockResolvedValueOnce({ ok: false, motivo: 'rechazada' });
    await intentar(); // rechazo seguido de una buena: vale como el primero
    expect(entradas.entrar).toHaveBeenCalledTimes(4);
    t = 180_000 + 59_999;
    await intentar();
    expect(entradas.entrar).toHaveBeenCalledTimes(4);
    t = 180_000 + 60_000;
    await intentar();
    expect(entradas.entrar).toHaveBeenCalledTimes(5);
  });

  it('una entrada buena o cerrar reinician la espera; los demas motivos no esperan', async () => {
    const { entradas } = falsas({ fallos: ['rechazada', 'rechazada', 'tiempo', 'rechazada'] });
    let t = 0;
    const ses = crear({ entradas, fuente: fuente(), reloj: () => t });
    const intentar = async (id = 'panel'): Promise<unknown> => ses.de('ana', sis(id)).then(() => null, (x: unknown) => x);
    await intentar(); // rechazada -> espera 60 s
    ses.cerrar('ana');
    await intentar(); // cerrar reinicia: entra de inmediato (segundo fallo programado: rechazada)
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
    ses.cerrar('ana');
    await intentar(); // 'tiempo' no genera espera
    await intentar();
    expect(entradas.entrar).toHaveBeenCalledTimes(4); // el segundo ya es 'rechazada' programado
    t = 60_000;
    expect(await intentar()).toBeNull(); // entrada buena
    ses.marcarCaida('ana', 'panel');
    expect(await intentar()).toBeNull(); // sin espera acumulada tras la buena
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

  it('marcarCaida con la sesion vista: no marca una sesion nueva que ya la reemplazo; vigente lo dice', async () => {
    const { entradas } = falsas();
    const ses = crear({ entradas, fuente: fuente() });
    const vieja = await ses.de('ana', sis('uno'));
    expect(ses.vigente('ana', 'uno', vieja)).toBe(true);
    ses.marcarCaida('ana', 'uno', vieja);
    expect(ses.vigente('ana', 'uno', vieja)).toBe(false);
    const nueva = await ses.de('ana', sis('uno'));
    expect(nueva).not.toBe(vieja);
    ses.marcarCaida('ana', 'uno', vieja); // una peticion en vuelo con la vieja
    expect(ses.vigente('ana', 'uno', nueva)).toBe(true);
    expect(await ses.de('ana', sis('uno'))).toBe(nueva);
    expect(entradas.entrar).toHaveBeenCalledTimes(2);
  });

  it('cerrarTodas cierra las sesiones de todas las personas y vacia sus frascos', async () => {
    const { entradas } = falsas();
    const ses = crear({ entradas, fuente: fuente() });
    const a = await ses.de('ana', sis('uno'));
    await ses.de('beto', sis('dos'));
    ses.cerrarTodas();
    expect(ses.activas()).toBe(0);
    expect(a.frasco.cabecera('http://127.0.0.1:1/')).toBe('');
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
  it('con la llegada en la ruta de la entrada (compartida), la Location ya no cuenta; 401 y perdioSesion si', () => {
    const misma = { entrada: 'http://127.0.0.1:9/', llegada: 'http://127.0.0.1:9/?_task=mail', compartida: true } as Sesion;
    expect(pareceCaida({ ...base, estado: 302, location: '/?_task=addressbook' }, misma)).toBe(false);
    expect(pareceCaida({ ...base, estado: 401 }, misma)).toBe(true);
    expect(pareceCaida({ ...base, perdioSesion: true }, misma)).toBe(true);
  });
  it('Sesiones marca compartida cuando la llegada comparte ruta con la entrada', async () => {
    const entradas = { entrar: async (): Promise<ResultadoEntrada> => ({ ok: true, cookies: [cookie('v')], ua: 'UA', llegada: 'http://127.0.0.1:1/?_task=mail', receta: null, entrada: 'http://127.0.0.1:1/' }) };
    const ses = new Sesiones({ entradas, fuente: { obtener: async () => ({ usuario: 'u', clave: 'c' }) } });
    try {
      const sis: Sistema = { id: 's', nombre: 's', inicio: 'http://127.0.0.1:1/', alias: 's', permitirInternos: true };
      expect((await ses.de('ana', sis)).compartida).toBe(true);
    } finally {
      ses.detener();
    }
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

  it('el pulso no marca caida a una sesion nueva por la respuesta de la vieja', async () => {
    // el sistema retiene la respuesta del pulso hasta que la prueba la suelta
    let soltar!: () => void;
    const compuerta = new Promise<void>((r) => { soltar = r; });
    let llego!: () => void;
    const recibida = new Promise<void>((r) => { llego = r; });
    const servidor = createServer((req, res) => {
      if (req.url === '/dentro') {
        llego();
        void compuerta.then(() => {
          res.writeHead(302, { location: '/login' });
          res.end();
        });
      } else {
        res.writeHead(200);
        res.end();
      }
    });
    await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
    let n = 0;
    const entradas = {
      entrar: vi.fn(async (): Promise<ResultadoEntrada> => ({ ok: true, cookies: [cookie(`v${++n}`)], ua: 'UA', llegada: `${url}/dentro`, receta: null, entrada: `${url}/login` })),
    };
    const ses = new Sesiones({ entradas, fuente: buenas, pulsoMs: 3_600_000 });
    try {
      await ses.de('ana', sis('panel', url));
      const p = ses.pulso();
      await recibida; // la peticion de la sesion vieja esta en vuelo
      ses.marcarCaida('ana', 'panel');
      await ses.de('ana', sis('panel', url)); // instala la nueva
      soltar(); // ahora llega el 302 de la vieja
      await p;
      expect(ses.activas()).toBe(1);
      expect(entradas.entrar).toHaveBeenCalledTimes(2);
    } finally {
      ses.detener();
      servidor.closeAllConnections();
      await new Promise<void>((r) => servidor.close(() => r()));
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
