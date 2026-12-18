// La prueba diaria de salud: el Vigia (una vez por dia, aviso solo de bien a mal) y la prueba de entrada contra
// sistemas de mentira. La entrada con Chromium se cambia por un POST directo; lo demas (navegar, salir) es real.
import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { request } from 'undici';
import { sistemaDeGuardado } from '../src/servidor.js';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import { Vigia, probarEntrada, type DepsPrueba, type Salud } from '../src/salud.js';
import { salidaPara } from '../src/salida.js';
import type { Sistema } from '../src/tipos.js';
import { sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, USUARIO, appDeUnaPagina, panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const cierres: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cierres.splice(0)) await c();
});
const guardar = <T extends SistemaDeMentira>(x: T): T => {
  cierres.push(() => x.cerrar());
  return x;
};

const DIA = 24 * 60 * 60_000;
const bien = (): Salud => ({ ok: true, hora: 'h', nota: 'ok' });
const mal = (): Salud => ({ ok: false, hora: 'h', nota: 'mal' });

describe('Vigia', () => {
  const sg = (id: string) => sistemaGuardado(id, `https://${id}.ejemplo.com/`);

  it('prueba cada sistema una vez por dia aunque la jornada se de tres veces', () => {
    const t = { v: 1_000_000 };
    const probados: string[] = [];
    const v = new Vigia({ reloj: () => t.v, probar: async (s) => (probados.push(s.id), bien()), alCambiar: () => undefined });
    for (let i = 0; i < 3; i++) v.alTenerJornada([sg('a'), sg('b')]);
    return Promise.resolve().then(async () => {
      await new Promise((r) => setTimeout(r, 20));
      expect(probados.sort()).toEqual(['a', 'b']);
      t.v += DIA - 1;
      v.alTenerJornada([sg('a')]);
      await new Promise((r) => setTimeout(r, 20));
      expect(probados).toHaveLength(2);
      t.v += 2;
      v.alTenerJornada([sg('a')]);
      await new Promise((r) => setTimeout(r, 20));
      expect(probados).toHaveLength(3);
      expect(v.de('a')).toEqual(bien());
      expect(v.de('zzz')).toBeNull();
    });
  });

  it('de bien a mal avisa una vez; de mal a mal no vuelve a avisar; de mal a bien se anota', async () => {
    const resultados = [bien(), mal(), mal(), bien(), mal()];
    const cambios: Array<[string, boolean]> = [];
    const v = new Vigia({ probar: async () => resultados.shift()!, alCambiar: (id, s) => cambios.push([id, s.ok]) });
    v.alTenerJornada([sg('a')]);
    await new Promise((r) => setTimeout(r, 20)); // el 1.o (bien) lo da la jornada
    await v.ahora('a');
    await v.ahora('a');
    await v.ahora('a');
    await v.ahora('a');
    expect(cambios).toEqual([['a', true], ['a', false], ['a', true], ['a', false]]);
  });

  it('una prueba que no pudo correr no cambia la salud ni cuenta como hecha hoy', async () => {
    let n = 0;
    const cambios: boolean[] = [];
    const v = new Vigia({
      probar: async () => {
        if (++n === 1) throw new Error('sin clave');
        return bien();
      },
      alCambiar: (_id, s) => cambios.push(s.ok),
    });
    v.alTenerJornada([sg('a')]);
    await new Promise((r) => setTimeout(r, 20));
    expect(v.de('a')).toBeNull();
    expect(cambios).toEqual([]);
    v.alTenerJornada([sg('a')]); // sigue pendiente: se vuelve a intentar
    await new Promise((r) => setTimeout(r, 20));
    expect(v.de('a')).toEqual(bien());
    expect((await v.ahora('desconocido')).ok).toBe(false);
  });

  it('dos pedidos a la vez del mismo sistema comparten una sola prueba', async () => {
    let n = 0;
    let suelta!: () => void;
    const espera = new Promise<void>((r) => (suelta = r));
    const v = new Vigia({ probar: async () => (n++, await espera, bien()), alCambiar: () => undefined });
    v.alTenerJornada([sg('a')]);
    const p = Promise.all([v.ahora('a'), v.ahora('a')]);
    suelta();
    await p;
    expect(n).toBe(1);
  });
});

// ---- la prueba de entrada ----

// entrada de mentira: el POST /login del panel clasico da la cookie de sesion HttpOnly
async function entrarAPanel(s: Sistema, c: { usuario: string; clave: string }): Promise<ResultadoEntrada> {
  const base = new URL(s.inicio).origin;
  const r = await request(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `usuario=${c.usuario}&clave=${c.clave}`,
  });
  await r.body.dump();
  const sc = ([] as string[]).concat(r.headers['set-cookie'] ?? []);
  if (r.statusCode !== 302 || sc.length === 0) return { ok: false, motivo: 'rechazada' };
  const cookies = sc.map((l) => {
    const [name, value] = l.split(';')[0]!.split('=') as [string, string];
    return { name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: /httponly/i.test(l), secure: false };
  });
  return { ok: true, cookies, ua: 'UA-prueba', llegada: new URL(r.headers.location as string, base).href, receta: null, entrada: `${base}/` };
}

function deps(extra: Partial<DepsPrueba> = {}): DepsPrueba & { salidas: number } {
  const estado = { salidas: 0 };
  return Object.assign(estado, {
    entrar: entrarAPanel,
    salida: (s: Sistema) => salidaPara(s),
    salir: () => {
      estado.salidas++;
    },
    ...extra,
  });
}

const sistemaDe = (url: string): Sistema => ({ ...sistemaDeGuardado(sistemaGuardado('p', `${url}/`), true) });

describe('probarEntrada', () => {
  it('panelClasico: entra sola, abre 3 pantallas con GET y sale; la nota es fija', async () => {
    const panel = guardar(await panelClasico());
    const d = deps();
    const r = await probarEntrada(d, sistemaDe(panel.url), { usuario: USUARIO, clave: CLAVE });
    expect(r.ok).toBe(true);
    // el panel de mentira solo tiene su inicio y una pagina mas
    expect(r.nota).toBe('Entró sola y abrió 2 pantallas (no hay más enlaces).');
    expect(d.salidas).toBe(1);
    // solo GET fuera del propio login; nada de salir ni de formularios
    expect(panel.vistos.filter((v) => v.metodo !== 'GET').map((v) => `${v.metodo} ${v.ruta}`)).toEqual(['POST /login']);
    expect(panel.vistos.some((v) => v.ruta.startsWith('/salir'))).toBe(false);
    expect(JSON.stringify(r)).not.toContain(CLAVE);
  });

  it('un sistema con enlaces de sobra: abre exactamente 3 pantallas, solo GET, sin los de salir ni borrar', async () => {
    const vistos: string[] = [];
    const srv = createServer((req, res) => {
      vistos.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<a href="/uno">1</a><a href="/dos">2</a><a href="/salir">x</a><a href="/borrar/9">y</a><a href="/tres">3</a><a href="/cuatro">4</a>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    cierres.push(() => new Promise<void>((r) => (srv.close(() => r()), srv.closeAllConnections())));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const entrar = async (): Promise<ResultadoEntrada> => ({ ok: true, cookies: [], ua: 'UA', llegada: `${url}/`, receta: null });
    const d = deps({ entrar });
    const r = await probarEntrada(d, sistemaDe(url), { usuario: USUARIO, clave: CLAVE });
    expect(r).toMatchObject({ ok: true, nota: 'Entró sola y abrió 3 pantallas.' });
    expect(vistos).toEqual(['GET /', 'GET /uno', 'GET /dos']);
    expect(d.salidas).toBe(1);
  });

  it('appDeUnaPagina (una sola pantalla): ok y lo dice en la nota', async () => {
    const app = guardar(await appDeUnaPagina());
    const entrar = async (s: Sistema): Promise<ResultadoEntrada> => {
      const base = new URL(s.inicio).origin;
      const r = await request(`${base}/entrar`);
      await r.body.dump();
      const [name, value] = String(r.headers['set-cookie']).split(';')[0]!.split('=') as [string, string];
      return { ok: true, cookies: [{ name, value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }], ua: 'UA', llegada: `${base}/`, receta: null };
    };
    const d = deps({ entrar });
    const r = await probarEntrada(d, sistemaDe(app.url), { usuario: USUARIO, clave: CLAVE });
    expect(r.ok).toBe(true);
    expect(r.nota).toBe('Entró sola y abrió 1 pantalla (no hay más enlaces).');
    expect(d.salidas).toBe(1);
  });

  it('la clave mala: no entra, nota fija y ninguna sesion que cerrar', async () => {
    const panel = guardar(await panelClasico());
    const d = deps();
    const r = await probarEntrada(d, sistemaDe(panel.url), { usuario: USUARIO, clave: 'mala' });
    expect(r).toMatchObject({ ok: false, nota: 'No pudo entrar: el sistema no aceptó la clave.' });
    expect(d.salidas).toBe(0);
  });

  it('una pantalla que no abre mal (sesion perdida) es mala y aun asi sale del sistema', async () => {
    const panel = guardar(await panelClasico());
    // cookie que el sistema no reconoce: /sessN/inicio responde 302 a / (la entrada)
    const falsa = async (s: Sistema): Promise<ResultadoEntrada> => {
      const base = new URL(s.inicio).origin;
      return { ok: true, cookies: [{ name: 'sesion', value: 'nada', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }], ua: 'UA', llegada: `${base}/sess0000000000/inicio`, receta: null, entrada: `${base}/` };
    };
    const d = deps({ entrar: falsa });
    const r = await probarEntrada(d, sistemaDe(panel.url), { usuario: USUARIO, clave: CLAVE });
    expect(r).toMatchObject({ ok: false, nota: 'Entró sola, pero la pantalla 1 no abrió bien.' });
    expect(d.salidas).toBe(1);
  });

  it('un fallo de la entrada o del navegador da una nota fija sin el texto del error', async () => {
    const panel = guardar(await panelClasico());
    const d = deps({
      entrar: async () => {
        throw new Error(`secreto ${CLAVE}`);
      },
    });
    const r = await probarEntrada(d, sistemaDe(panel.url), { usuario: USUARIO, clave: CLAVE });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(CLAVE);
    const t = await probarEntrada(deps({ entrar: async () => ({ ok: false, motivo: 'tiempo' }) }), sistemaDe(panel.url), { usuario: USUARIO, clave: CLAVE });
    expect(t.nota).toBe('No pudo entrar: el sistema tardó demasiado.');
  });
});

describe('Entradas.entrarDePrueba', () => {
  it('toma y suelta su cupo de sondeo: varias pruebas seguidas no se quedan esperando', async () => {
    const { Entradas } = await import('../src/entrada/navegador.js');
    const e = new Entradas({ chromium: '/no-existe', simultaneas: 2 });
    const s: Sistema = { id: 'p', nombre: 'p', inicio: 'https://prueba.ejemplo.net/', alias: 'p' };
    for (let i = 0; i < 4; i++) expect(await e.entrarDePrueba(s, { usuario: 'u', clave: 'c' })).toEqual({ ok: false, motivo: 'navegador' });
    await e.cerrar();
    expect(await e.entrarDePrueba(s, { usuario: 'u', clave: 'c' })).toEqual({ ok: false, motivo: 'navegador' });
  });
});
