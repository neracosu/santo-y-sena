// Reglas dentro del sistema (Task 9): clave, rutas sensibles, descargas y ritmo, en unidades y a traves de la puerta
// con el agente de mentira y el panel de mentira (sin Chromium: la entrada es un POST /login directo).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Agent, request } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import type { ResultadoEntrada } from '../src/entrada/navegador.js';
import { INCLUIDAS } from '../src/incluidas.js';
import {
  alResponder, antesDeReenviar, Aprobaciones, DEMASIADAS, ESPERAS_POR_PERSONA, ESPERAS_TOTALES, esperarAprobacion, metodoEfectivo, OCUPADA,
  caminoConPuntos, parametrosDeRuta, Retenido, Ritmo, rutaCanonica,
} from '../src/reglas.js';
import { crearPuerta } from '../src/servidor.js';
import type { Sistema } from '../src/tipos.js';
import { AgenteFalso, idPersonaAlAzar, sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, panelClasico, RESPALDO, USUARIO, type SistemaDeMentira } from './fijos/sistemas.js';
import { abrirWs, asegurarCalce, Cliente, DIR_CALCE, DOMINIO, montar as montarFijo, type Puerta } from './ayuda.js';

const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function hasta(f: () => boolean, ms = 5000): Promise<void> {
  const fin = Date.now() + ms;
  while (!f()) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await espera(10);
  }
}
const FORM = 'application/x-www-form-urlencoded';
const IP = '203.0.113.9';
const PASE = '__Host-sys-pase';

// ---------------------------------------------------------------------------------------------
// unidades

const sis = (extra: Partial<SistemaGuardado> = {}, reglas: Partial<SistemaGuardado['reglas']> = {}): SistemaGuardado => {
  const s = sistemaGuardado('a', 'https://panel.ejemplo.com/', extra);
  return { ...s, reglas: { ...s.reglas, ...reglas } };
};
const ritmoLibre = (): Ritmo => new Ritmo(() => 0);

describe('rutaCanonica', () => {
  it('una sola forma para //, /./, /../, %2e, ;parametros y %XX; sin la consulta', () => {
    const casos: Array<[string, string]> = [
      ['/security/x', '/security/x'],
      ['//security//x', '/security/x'],
      ['/./security/./x', '/security/x'],
      ['/otra/../security/x', '/security/x'],
      ['/otra/%2e%2e/security/x', '/security/x'],
      ['/otra/%2E./security/x', '/security/x'],
      ['/otra/..;y/security/x', '/security/x'],
      ['/security;jsessionid=1/x;a=b', '/security/x'],
      ['/%73ecurity/x?password=1#f', '/security/x'],
      ['/Security/X', '/Security/X'],
      ['/a%20b/%C3%B1/', '/a%20b/%C3%B1/'],
      ['/a%3bb', '/a%3Bb'],
      ['/../..', '/'],
    ];
    for (const [crudo, canon] of casos) {
      expect(rutaCanonica(crudo)?.ruta, crudo).toBe(canon);
      // es idempotente: lo que se reenvia se lee igual
      expect(rutaCanonica(canon)?.ruta, canon).toBe(canon);
    }
  });
  it('se busca en minusculas, decodificado, con los parametros y decodificado dos veces', () => {
    const r = rutaCanonica('/Pass%77ord;x=SECURITY/a%252fb')!;
    expect(r.formas).toContain('/password/a%2fb');
    expect(r.formas.some((f) => f.includes('security'))).toBe(true);
    expect(r.formas).toContain('/password/a/b');
  });
  it('ilegible o ambigua: %XX malo, barra o barra invertida codificada, nulo, controles', () => {
    for (const c of ['/a%2fb', '/a%2Fb', '/a%5cb', '/a%00', '/a%zz', '/a%4', '/a\\b', '/a b', 'x/y', '/a\tb']) expect(rutaCanonica(c), c).toBeNull();
  });
});

describe('antesDeReenviar', () => {
  it('palabras genericas, de la plantilla y del sistema; pide con la ruta canonica', () => {
    const s = sis();
    for (const r of ['/password', '/user/passwd', '/SECURITY', '/2fa', '/twofactor/x', '/email/cambiar', '/api-token', '/x/api_token', '/users/new', '/wp/user-new']) {
      expect(antesDeReenviar(s, 'p', 'GET', r, ritmoLibre()), r).toMatchObject({ que: 'pide', clase: 'sensible', regla: 'sensible' });
    }
    expect(antesDeReenviar(s, 'p', 'POST', '/x/pass%77ord/;y?q=1', ritmoLibre())).toEqual({ que: 'pide', clase: 'sensible', regla: 'sensible', ruta: '/x/password/', camino: '/x/password/', metodo: 'POST' });
    expect(antesDeReenviar(s, 'p', 'GET', '/inicio?password_hint=1', ritmoLibre())).toMatchObject({ que: 'bloquea', regla: 'clave' });
    expect(antesDeReenviar(s, 'p', 'GET', '/inicio?accion=password', ritmoLibre())).toEqual({ que: 'pasa' });
    expect(antesDeReenviar(sis({ plantilla: 'cpanel' }), 'p', 'GET', '/frontend/jupiter/contact/index.html', ritmoLibre())).toMatchObject({ que: 'pide' });
    expect(antesDeReenviar(s, 'p', 'GET', '/frontend/jupiter/contact/index.html', ritmoLibre())).toEqual({ que: 'pasa' });
    expect(antesDeReenviar(sis({}, { sensibles: ['Facturas'] }), 'p', 'GET', '/admin/facturas', ritmoLibre())).toMatchObject({ que: 'pide' });
    expect(antesDeReenviar(s, 'p', 'GET', '/a%2fpassword', ritmoLibre())).toMatchObject({ que: 'bloquea', regla: 'ruta' });
    // la consulta previa de CORS no se pregunta; la clave en su consulta igual se bloquea
    expect(antesDeReenviar(s, 'p', 'OPTIONS', '/password', ritmoLibre())).toEqual({ que: 'pasa' });
    expect(antesDeReenviar(s, 'p', 'OPTIONS', '/x?pwd=1', ritmoLibre())).toMatchObject({ que: 'bloquea', regla: 'clave' });
  });
  it('wordpress: subir o activar un plugin o un tema, las opciones y el lote de la API piden permiso', () => {
    const wp = sis({ plantilla: 'wordpress' });
    for (const [metodo, r] of [
      ['POST', '/wp-admin/update.php?action=upload-plugin'], ['POST', '/wp-admin/update.php?action=upload-theme'],
      ['GET', '/wp-admin/plugins.php?action=activate&plugin=x%2Fx.php'], ['GET', '/wp-admin/themes.php?action=activate&stylesheet=x'],
      ['POST', '/wp-admin/options.php'], ['POST', '/wp-json/batch/v1'], ['POST', '/?rest_route=/batch/v1'],
    ] as const) {
      expect(antesDeReenviar(wp, 'p', metodo, r, ritmoLibre()), r).toMatchObject({ que: 'pide' });
    }
    // lo corriente sigue pasando
    expect(antesDeReenviar(wp, 'p', 'GET', '/wp-admin/edit.php', ritmoLibre())).toMatchObject({ que: 'pasa' });
  });

  it('un segmento de punto (., .., .;x, ..;x, %2e) se rechaza: 400 con la regla ruta (Ruling 47)', () => {
    const wp = sis({ plantilla: 'wordpress' });
    for (const r of [
      '/wp-admin/profile.php/..;/x', '/wp-admin/user-edit.php/..;x/y?user_id=1', '/wp-admin/export.php/..;/a?download=true',
      '/a/%2e%2e;b/c', '/a/./b', '/a/../b', '/a/%2E%2e/b', '/a/%2e/b', '/a/.;x/b', '/a/%2e;x/b', '/a/..', '/a/%252e%252e/b', '/./',
    ]) {
      expect(antesDeReenviar(wp, 'p', 'GET', r, ritmoLibre()), r).toMatchObject({ que: 'bloquea', regla: 'ruta' });
      expect(caminoConPuntos(r), r).toBe(true);
    }
    // un punto que no es un segmento entero sigue pasando, y en la consulta no cuenta
    for (const r of ['/a/.b/c', '/a/b../c', '/a/...;x', '/a/b.php', '/x?volver=/a/../b', '/.well-known/x']) expect(caminoConPuntos(r), r).toBe(false);
  });
  it('descargas por ruta de la plantilla: bloquear, pedir o permitir', () => {
    const r = '/cpsess0123456789/backup/descargar';
    expect(antesDeReenviar(sis({ plantilla: 'cpanel' }, { descargas: 'bloquear' }), 'p', 'GET', r, ritmoLibre())).toMatchObject({ que: 'bloquea', regla: 'descarga' });
    expect(antesDeReenviar(sis({ plantilla: 'cpanel' }, { descargas: 'pedir' }), 'p', 'GET', r, ritmoLibre())).toMatchObject({ que: 'pide', clase: 'descarga', ruta: r });
    expect(antesDeReenviar(sis({ plantilla: 'cpanel' }, { descargas: 'permitir' }), 'p', 'GET', r, ritmoLibre())).toEqual({ que: 'pasa' });
  });
  it('las incluidas traen receta y salida', () => {
    for (const k of ['cpanel', 'whm', 'wordpress'] as const) {
      expect(INCLUIDAS[k].receta.usuario).not.toBe('');
      expect(INCLUIDAS[k].salir.startsWith('/')).toBe(true);
      expect(INCLUIDAS[k].sensibles.length).toBeGreaterThan(0);
    }
  });
});

describe('alResponder', () => {
  const adjunto = { 'content-disposition': 'Attachment; filename="r.tgz"' };
  it('Content-Disposition attachment segun la regla del sistema; HEAD y lo que no es adjunto pasan', () => {
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'GET', '/r', adjunto)).toMatchObject({ que: 'bloquea', regla: 'descarga' });
    expect(alResponder(sis({}, { descargas: 'pedir' }), 'GET', '/r?x=1', adjunto)).toEqual({ que: 'pide', clase: 'descarga', regla: 'descarga', ruta: '/r', camino: '/r', metodo: 'GET' });
    expect(alResponder(sis({}, { descargas: 'permitir' }), 'GET', '/r', adjunto)).toEqual({ que: 'pasa' });
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'HEAD', '/r', adjunto)).toEqual({ que: 'pasa' });
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'GET', '/r', { 'content-disposition': 'inline' })).toEqual({ que: 'pasa' });
  });
});

describe('Ritmo', () => {
  it('ventana de un minuto por persona y sistema; los rechazos no cuentan; un aviso cada 10 minutos', () => {
    const t = { v: 0 };
    const r = new Ritmo(() => t.v);
    for (let i = 0; i < 3; i++) expect(r.cuenta('p', 'a', 3)).toBe(true);
    expect(r.cuenta('p', 'a', 3)).toBe(false);
    expect(r.cuenta('p', 'b', 3)).toBe(true);
    expect(r.cuenta('q', 'a', 3)).toBe(true);
    expect(r.avisar('p', 'a')).toBe(true);
    expect(r.avisar('p', 'a')).toBe(false);
    t.v = 60_000;
    expect(r.cuenta('p', 'a', 3)).toBe(true);
    expect(r.avisar('p', 'a')).toBe(false);
    t.v = 11 * 60_000;
    expect(r.avisar('p', 'a')).toBe(true);
  });
});

describe('Aprobaciones', () => {
  it('10 minutos por (persona, sistema, metodo, ruta, clase); iguales a la vez comparten un pedido', async () => {
    const t = { v: 0 };
    const a = new Aprobaciones(() => t.v);
    let pedidos = 0;
    let soltar!: (v: true | string) => void;
    const pedir = (): Promise<true | string> => {
      pedidos++;
      return new Promise((r) => (soltar = r));
    };
    const p1 = a.pedir('p', 'a', 'post', '/x', 'sensible', pedir);
    const p2 = a.pedir('p', 'a', 'POST', '/x', 'sensible', pedir);
    expect(pedidos).toBe(1);
    soltar(true);
    expect(await p1).toBe(true);
    expect(await p2).toBe(true);
    expect(a.vigente('p', 'a', 'POST', '/x', 'sensible')).toBe(true);
    expect(a.vigente('p', 'a', 'POST', '/x', 'descarga')).toBe(false);
    expect(a.vigente('p', 'a', 'GET', '/x', 'sensible')).toBe(false);
    expect(a.vigente('q', 'a', 'POST', '/x', 'sensible')).toBe(false);
    t.v = 10 * 60_000 + 1;
    expect(a.vigente('p', 'a', 'POST', '/x', 'sensible')).toBe(false);
  });
  it('un rechazo no queda; un corte borra las vigentes y la que esta en espera ya no queda vigente', async () => {
    const a = new Aprobaciones(() => 0);
    expect(await a.pedir('p', 'a', 'GET', '/x', 'sensible', async () => 'rechazada')).toBe('rechazada');
    expect(a.vigente('p', 'a', 'GET', '/x', 'sensible')).toBe(false);
    await a.pedir('p', 'a', 'GET', '/y', 'sensible', async () => true);
    let soltar!: (v: true) => void;
    const pendiente = a.pedir('p', 'a', 'GET', '/z', 'sensible', () => new Promise((r) => (soltar = r)));
    a.olvidar({ persona: 'p' });
    soltar(true);
    expect(await pendiente).toBe(true);
    expect(a.vigente('p', 'a', 'GET', '/y', 'sensible')).toBe(false);
    expect(a.vigente('p', 'a', 'GET', '/z', 'sensible')).toBe(false);
  });
  it(`a lo sumo ${ESPERAS_POR_PERSONA} peticiones esperando por persona y ${ESPERAS_TOTALES} en toda la puerta`, () => {
    const a = new Aprobaciones(() => 0);
    for (let i = 0; i < ESPERAS_POR_PERSONA; i++) expect(a.entrar('p')).toBe(true);
    expect(a.entrar('p')).toBe(DEMASIADAS);
    a.salir('p');
    expect(a.entrar('p')).toBe(true);
    for (let i = ESPERAS_POR_PERSONA; i < ESPERAS_TOTALES; i++) expect(a.entrar(`q${i % 7}`)).toBe(true);
    expect(a.enCola()).toBe(ESPERAS_TOTALES);
    expect(a.entrar('nueva')).toBe(OCUPADA);
    const r = new Retenido(10);
    expect(r.tomar(8)).toBe(true);
    expect(r.tomar(3)).toBe(false);
    r.soltar(8);
    expect(r.tomar(10)).toBe(true);
  });
  it('metodo efectivo y parametros de enrutamiento', () => {
    expect(metodoEfectivo('POST', '/x?_method=put', null)).toBe('PUT');
    expect(metodoEfectivo('POST', '/x', { nombres: ['_method'], pares: [{ nombre: '_method', valor: 'delete' }] })).toBe('DELETE');
    expect(metodoEfectivo('GET', '/x?_method=TRACE', null)).toBeNull();
    expect(metodoEfectivo('GET', '/x?_method=PUT&_method=DELETE', null)).toBeNull();
    expect(metodoEfectivo('GET', '/x?_method[]=PUT', null)).toBeNull();
    expect(metodoEfectivo('options', '/x', null)).toBe('OPTIONS');
    const wp = sis({ plantilla: 'wordpress' });
    expect(parametrosDeRuta(wp, '/?x=1&rest_route=%2Fwp%2Fv2%2Fusers&action=a', null)).toEqual([['action', 'a'], ['rest_route', '/wp/v2/users']]);
    expect(parametrosDeRuta(sis(), '/?rest_route=/wp/v2/users', null)).toEqual([]);
    expect(parametrosDeRuta(wp, `/?page=${'x'.repeat(300)}`, null)).toBeNull();
    expect(parametrosDeRuta(wp, `/?page=${'x'.repeat(200)}`, null)![0]![1].length).toBe(200);
    expect(parametrosDeRuta(wp, '/?action=a&action=b', null)).toBeNull();
    expect(parametrosDeRuta(wp, '/?action=a&action=a', null)).toEqual([['action', 'a']]);
    expect(parametrosDeRuta(wp, '/?action[]=a', null)).toBeNull();
    expect(parametrosDeRuta(wp, '/?+Rest.Route=x', null)).toEqual([['rest_route', 'x']]);
    // el valor tambien con su ruta resuelta
    expect(antesDeReenviar(wp, 'p', 'GET', '/?rest_route=/wp/v2/./x/../users//1', ritmoLibre())).toMatchObject({ que: 'pide' });
  });
  it('esperarAprobacion: tope de tiempo y aborto', async () => {
    expect(await esperarAprobacion(new Promise(() => undefined), 20, new AbortController().signal)).toBe('sin-respuesta');
    const c = new AbortController();
    const e = esperarAprobacion(new Promise(() => undefined), 5000, c.signal);
    c.abort();
    expect(await e).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// a traves de la puerta

// entrada sin navegador: POST /login al panel de mentira, como lo haria Chromium
const entradas = {
  async entrar(s: Sistema, c: { usuario: string; clave: string }): Promise<ResultadoEntrada> {
    const base = new URL(s.inicio).origin;
    const r = await request(`${base}/login`, { method: 'POST', body: `usuario=${c.usuario}&clave=${c.clave}`, headers: { 'content-type': FORM } });
    await r.body.dump();
    const sc = ([] as string[]).concat(r.headers['set-cookie'] ?? []);
    const valor = sc.map((x) => /^sesion=([^;]+)/.exec(x)?.[1]).find((x) => x !== undefined);
    if (!valor) return { ok: false, motivo: 'rechazada' };
    return {
      ok: true,
      cookies: [{ name: 'sesion', value: valor, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false }],
      ua: 'UA-prueba',
      llegada: `${base}${String(r.headers.location)}`,
      receta: null,
      entrada: `${base}/`,
    };
  },
  async cerrar() {},
};

interface Montaje {
  agente: AgenteFalso;
  real: SistemaDeMentira;
  puerta: Puerta;
  registro: string;
  persona: string;
  reloj: { t: number };
  host: string;
  c: Cliente;
  pedir(ruta: string, o?: { metodo?: string; cuerpo?: string | Buffer | Readable; tipo?: string; cabeceras?: Record<string, string> }): ReturnType<Cliente['pedir']>;
  vio(ruta: string): number;
  reglas(r: Partial<SistemaGuardado['reglas']>, extra?: Partial<SistemaGuardado>): Promise<void>;
  cerrar(): Promise<void>;
}

const abiertos: Array<{ cerrar(): Promise<void> }> = [];
afterEach(async () => {
  for (const m of abiertos.splice(0)) await m.cerrar();
});

async function montar(espAprobacionMs = 5000, extra: { resincronizarMs?: number; topeRetenido?: number } = {}): Promise<Montaje> {
  asegurarCalce();
  const dir = mkdtempSync(join(tmpdir(), 'puerta-reglas-'));
  const registro = join(dir, 'registro.jsonl');
  const reloj = { t: Date.now() };
  const agente = new AgenteFalso(() => reloj.t);
  const real = await panelClasico();
  const persona = idPersonaAlAzar();
  agente.ponerPersona({ id: persona, nombre: 'Ana', sistemas: ['a'] });
  const base = sistemaGuardado('a', `${real.url}/`);
  agente.ponerSistema(base, { usuario: USUARIO, clave: CLAVE });
  agente.jornada.add('a');
  agente.darEntrada(persona, IP);
  const puerta = await crearPuerta({
    dominio: DOMINIO, puerto: 0, secreto: randomBytes(32), autoridad: agente, chromium: '/no', dirCalce: DIR_CALCE, registro, entradas,
    reloj: () => reloj.t, soloPruebas: { permitirInternos: true, resincronizarMs: 100, esperaAprobacionMs: espAprobacionMs, ...extra },
  });
  const http = new Agent({ keepAliveTimeout: 1000 });
  const host = puerta.origenes.hostDe('a', new URL(real.url).origin)!;
  const c = new Cliente(puerta.puerto, http, IP);
  const vf = agente.firmarVale({ host, idPersona: persona, idSistema: 'a', ip: IP, tope: reloj.t + 8 * 3600_000 });
  expect((await c.pedir(`https://${host}/__puerta/canjear?vf=${vf}&volver=%2F`)).estado).toBe(302);
  const m: Montaje = {
    agente, real, puerta, registro, persona, reloj, host, c,
    pedir: (ruta, o = {}) =>
      c.pedir(`https://${host}${ruta}`, {
        ...(o.metodo ? { metodo: o.metodo } : {}),
        ...(o.cuerpo !== undefined ? { cuerpo: o.cuerpo } : {}),
        cabeceras: { ...(o.tipo ? { 'content-type': o.tipo } : {}), ...(o.cabeceras ?? {}) },
      }),
    vio: (ruta) => real.vistos.filter((v) => v.ruta.split('?')[0] === ruta).length,
    async reglas(r, extra = {}) {
      const nuevo = { ...base, ...extra, reglas: { ...base.reglas, ...r } };
      agente.ponerSistema(nuevo, { usuario: USUARIO, clave: CLAVE });
      await hasta(() => JSON.stringify(puerta.origenes.sistema('a')?.guardado) === JSON.stringify(nuevo));
    },
    async cerrar() {
      await http.close();
      await puerta.cerrar();
      await real.cerrar();
    },
  };
  abiertos.push(m);
  return m;
}

// HTTP/1.1 a mano: el cliente de undici normaliza la ruta (/./, /../, %2e) antes de mandarla
function crudo(m: Montaje, ruta: string): Promise<number> {
  return new Promise((res) => {
    const s = connect(m.puerta.puerto, '127.0.0.1');
    let datos = '';
    s.on('data', (t) => (datos += t.toString('latin1')));
    s.on('close', () => res(Number(/^HTTP\/1\.1 (\d{3})/.exec(datos)?.[1] ?? 0)));
    s.on('error', () => undefined);
    s.write(`GET ${ruta} HTTP/1.1\r\nhost: ${m.host}\r\ncookie: ${PASE}=${m.c.cookie(m.host, PASE)}\r\nx-forwarded-for: ${IP}\r\nconnection: close\r\n\r\n`);
  });
}

// HTTP/1.1 a mano con cabeceras repetidas o como vengan (undici y node las juntan); devuelve el estado
function crudoCon(m: Montaje, metodo: string, ruta: string, cabeceras: string[], cuerpo = ''): Promise<number> {
  return new Promise((res) => {
    const s = connect(m.puerta.puerto, '127.0.0.1');
    let datos = '';
    s.on('data', (t) => (datos += t.toString('latin1')));
    s.on('close', () => res(Number(/^HTTP\/1\.1 (\d{3})/.exec(datos)?.[1] ?? 0)));
    s.on('error', () => undefined);
    const b = Buffer.from(cuerpo, 'latin1');
    s.write(
      `${metodo} ${ruta} HTTP/1.1\r\nhost: ${m.host}\r\ncookie: ${PASE}=${m.c.cookie(m.host, PASE)}\r\nx-forwarded-for: ${IP}\r\n` +
        cabeceras.map((c) => `${c}\r\n`).join('') + `content-length: ${b.length}\r\nconnection: close\r\n\r\n`,
    );
    s.write(b);
  });
}

// tras mover el reloj de prueba, una sincronizacion con el agente (cada 100 ms) para no caer en la suspension
const sincronizada = (m: Montaje): Promise<void> => hasta(() => m.puerta.contexto.suspendida('') === null);

const lineasRegistro = (ruta: string): Array<Record<string, unknown>> =>
  readFileSync(ruta, 'utf8').trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);

const SECRETO = 'valor-secreto-del-cuerpo';

describe('la regla del campo de clave', () => {
  it('urlencoded, multipart, JSON, en trozos y en la consulta: 403 y el sistema no ve la peticion', async () => {
    const m = await montar();
    const multipart = `--f\r\nContent-Disposition: form-data; name="usuario"\r\n\r\nana\r\n--f\r\nContent-Disposition: form-data; name="password2"\r\n\r\n${SECRETO}\r\n--f--\r\n`;
    const casos: Array<{ cuerpo: string | Readable; tipo: string; ruta?: string }> = [
      { cuerpo: `usuario=ana&newpass=${SECRETO}`, tipo: FORM },
      { cuerpo: multipart, tipo: 'multipart/form-data; boundary=f' },
      { cuerpo: JSON.stringify({ user: { pwd: SECRETO } }), tipo: 'application/json; charset=utf-8' },
      // en trozos (Transfer-Encoding: chunked), con el nombre partido entre dos trozos
      { cuerpo: Readable.from([Buffer.from('usuario=ana&new'), Buffer.from(`pass=${SECRETO}`)]), tipo: 'APPLICATION/X-WWW-FORM-URLENCODED; Charset=UTF-8' },
      { cuerpo: `dato=x`, tipo: FORM, ruta: `/cambiar-clave?nueva%5Fclave=${SECRETO}` },
    ];
    for (const k of casos) {
      const r = await m.pedir(k.ruta ?? '/cambiar-clave', { metodo: 'POST', cuerpo: k.cuerpo, tipo: k.tipo });
      expect(r.estado, k.tipo).toBe(403);
      expect(r.texto).toContain('Sistema a: cambiar la clave o el correo no se puede desde la puerta.');
    }
    expect(m.vio('/cambiar-clave')).toBe(0);
    // un cuerpo comprimido no se puede revisar: tampoco pasa
    const gz = await m.pedir('/cambiar-clave', { metodo: 'POST', cuerpo: 'x', tipo: FORM, cabeceras: { 'content-encoding': 'gzip' } });
    expect(gz.estado).toBe(415);
    expect(m.vio('/cambiar-clave')).toBe(0);
    // el valor «password» en un campo llamado comentario pasa, y el cuerpo llega intacto
    const ok = await m.pedir('/eco', { metodo: 'POST', cuerpo: 'comentario=password', tipo: FORM });
    expect(ok.estado).toBe(200);
    expect(ok.texto).toContain('eco-recibido');
    expect(m.real.vistos.find((v) => v.ruta === '/eco')!.cuerpo.toString()).toBe('comentario=password');
    // la linea del registro lleva la regla y nunca el cuerpo ni la consulta
    const bloqueos = lineasRegistro(m.registro).filter((l) => l.regla === 'clave');
    expect(bloqueos.length).toBe(casos.length + 1);
    expect(bloqueos.every((l) => l.estado === 403 || l.estado === 415)).toBe(true);
    expect(readFileSync(m.registro, 'utf8')).not.toContain(SECRETO);
  });

  it('un cuerpo de 5 MB con el campo de clave despues de los primeros 256 KiB pasa entero (limite declarado)', async () => {
    const m = await montar();
    const cabeza = Buffer.from('a=' + 'x'.repeat(300 * 1024) + '&password=1&b=');
    const total = 5 * 1024 * 1024;
    const cuerpo = Buffer.concat([cabeza, Buffer.alloc(total - cabeza.length, 0x79)]);
    const r = await m.pedir('/subir', { metodo: 'POST', cuerpo, tipo: FORM });
    expect(r.estado).toBe(200);
    expect(JSON.parse(r.texto)).toEqual({ bytes: total });
    // y en trozos, sin Content-Length
    const trozos = Readable.from((function* () {
      for (let i = 0; i < cuerpo.length; i += 64 * 1024) yield cuerpo.subarray(i, i + 64 * 1024);
    })());
    const r2 = await m.pedir('/subir', { metodo: 'POST', cuerpo: trozos, tipo: FORM });
    expect(JSON.parse(r2.texto)).toEqual({ bytes: total });
  });
});

describe('rutas sensibles', () => {
  it('espera a Autoridad.ruta: aprobada, el sistema recibe el cuerpo intacto y la siguiente igual pasa sin pedir', async () => {
    const m = await montar();
    let soltar!: (v: true | string) => void;
    m.agente.esperaRuta = new Promise((r) => (soltar = r));
    const pendiente = m.pedir('/security/ajustes', { metodo: 'POST', cuerpo: `dato=${'z'.repeat(1000)}`, tipo: FORM });
    await hasta(() => m.agente.rutas.length === 1);
    expect(m.agente.rutas[0]).toEqual({ idPersona: m.persona, idSistema: 'a', metodo: 'POST', ruta: '/security/ajustes', clase: 'sensible' });
    await espera(50);
    // mientras espera, nada llego al sistema real
    expect(m.vio('/security/ajustes')).toBe(0);
    soltar(true);
    const r = await pendiente;
    expect(r.estado).toBe(404); // la respuesta del panel de mentira: la peticion paso
    expect(m.real.vistos.find((v) => v.ruta === '/security/ajustes')!.cuerpo.toString()).toBe(`dato=${'z'.repeat(1000)}`);
    m.agente.esperaRuta = null;
    m.agente.respuestaRuta = 'rechazada'; // si volviera a preguntar, se notaria
    // la misma (persona, sistema, metodo, ruta), escrita de otra forma, pasa sin pedir durante 10 minutos
    expect((await m.pedir('/%73ecurity//ajustes;x=1', { metodo: 'POST', cuerpo: 'dato=2', tipo: FORM })).estado).toBe(404);
    expect(m.agente.cuenta('puerta.ruta')).toBe(1);
    expect(m.real.vistos.filter((v) => v.ruta === '/security/ajustes').length).toBe(2);
    // otro metodo es otra aprobacion
    expect((await m.pedir('/security/ajustes')).estado).toBe(403);
    expect(m.agente.cuenta('puerta.ruta')).toBe(2);
    m.reloj.t += 10 * 60_000 + 1000;
    await sincronizada(m);
    expect((await m.pedir('/security/ajustes', { metodo: 'POST', cuerpo: 'dato=3', tipo: FORM })).estado).toBe(403);
  });

  it('rechazada → noAprobada y el sistema no ve nada; sin respuesta a tiempo, igual; con la boveda cerrada, su pagina', async () => {
    const m = await montar(300);
    m.agente.respuestaRuta = 'rechazada';
    const r = await m.pedir('/password/nueva', { metodo: 'POST', cuerpo: 'dato=1', tipo: FORM });
    expect(r.estado).toBe(403);
    expect(r.texto).toContain('Quien administra Sistema a no aprobó esta acción.');
    m.agente.esperaRuta = new Promise(() => undefined);
    const lenta = await m.pedir('/email/cambiar');
    expect(lenta.estado).toBe(403);
    expect(lenta.texto).toContain('no aprobó');
    m.agente.esperaRuta = null;
    m.agente.respuestaRuta = 'boveda';
    expect((await m.pedir('/2fa')).texto).toContain('La bóveda está cerrada');
    expect(m.vio('/password/nueva') + m.vio('/email/cambiar') + m.vio('/2fa')).toBe(0);
    const lineas = lineasRegistro(m.registro).filter((l) => l.regla === 'sensible');
    expect(lineas.map((l) => l.estado)).toEqual([403, 403, 503]);
  });

  it('la ruta aprobada es la canonica y es la que se reenvia; una barra codificada no pasa', async () => {
    const m = await montar();
    const casos: Array<[string, string]> = [
      ['/Security//x', '/Security/x'],
      ['/security//y', '/security/y'],
      ['/%73ecurity/z?q=1', '/security/z'],
      ['/security;jsessionid=1/w', '/security/w'],
    ];
    for (const [c] of casos) expect(await crudo(m, c), c).toBe(404);
    expect(m.agente.rutas.map((x) => x.ruta)).toEqual(casos.map(([, c]) => c));
    for (const [c, canon] of casos) {
      const visto = m.real.vistos.find((v) => v.ruta.split('?')[0] === canon);
      expect(visto, c).toBeDefined();
      expect(visto!.ruta).toBe(canon + (c.includes('?') ? '?q=1' : ''));
    }
    expect(await crudo(m, '/a%2fsecurity')).toBe(400);
    expect(m.real.vistos.some((v) => v.ruta.includes('%2f'))).toBe(false);
  });

  it('un segmento de punto no llega al sistema real ni pide: 400 en HTTP y en el WebSocket (Ruling 47)', async () => {
    const m = await montar();
    const antes = m.real.vistos.length;
    for (const r of ['/wp-admin/profile.php/..;/x', '/a/%2e%2e;b/c', '/a/./b', '/security/..;/x', '/x/%2e%2e/security/v']) {
      expect(await crudo(m, r), r).toBe(400);
      expect(await crudoCon(m, 'POST', r, [`content-type: ${FORM}`], 'dato=1'), r).toBe(400);
    }
    const ws = await abrirWs(m.puerta.puerto, m.host, { ruta: '/security/..;/ws', cookie: `${PASE}=${m.c.cookie(m.host, PASE)}`, ip: IP });
    expect(ws.estado).toBe(400);
    ws.destruir();
    expect(m.real.vistos.length).toBe(antes);
    expect(m.agente.rutas).toEqual([]);
    expect(lineasRegistro(m.registro).filter((l) => l.regla === 'ruta').length).toBe(11);
  });

  it('un corte mientras espera la aborta y no se reenvia nada despues; tambien si la persona se va', async () => {
    const m = await montar();
    let soltar!: (v: true | string) => void;
    m.agente.esperaRuta = new Promise((r) => (soltar = r));
    const pendiente = m.pedir('/security/a', { metodo: 'POST', cuerpo: 'dato=1', tipo: FORM }).then(
      (r) => r.estado,
      () => 'cortada',
    );
    await hasta(() => m.agente.rutas.length === 1);
    m.agente.cortar(m.persona);
    expect(await pendiente).toBe('cortada');
    soltar(true);
    await espera(100);
    expect(m.vio('/security/a')).toBe(0);
    // la persona se va mientras espera
    const m2 = await montar();
    let soltar2!: (v: true | string) => void;
    m2.agente.esperaRuta = new Promise((r) => (soltar2 = r));
    const c = new AbortController();
    const p2 = request(`http://127.0.0.1:${m2.puerta.puerto}/security/b`, {
      method: 'POST', body: 'dato=1', signal: c.signal,
      headers: { host: m2.host, 'content-type': FORM, cookie: `${PASE}=${m2.c.cookie(m2.host, PASE)}`, 'x-forwarded-for': IP },
    }).catch(() => 'abortada');
    await hasta(() => m2.agente.rutas.length === 1);
    c.abort();
    expect(await p2).toBe('abortada');
    await espera(50);
    soltar2(true);
    await espera(100);
    expect(m2.vio('/security/b')).toBe(0);
    expect(m2.puerta.contexto.enVuelo.total()).toBe(0);
  });

  it('el WebSocket a una ruta sensible tambien pide', async () => {
    const m = await montar();
    m.agente.respuestaRuta = 'rechazada';
    const ws = await abrirWs(m.puerta.puerto, m.host, { ruta: '/security/ws?x=1', cookie: `${PASE}=${m.c.cookie(m.host, PASE)}`, ip: IP });
    expect(ws.estado).toBe(403);
    ws.destruir();
    expect(m.agente.rutas).toEqual([{ idPersona: m.persona, idSistema: 'a', metodo: 'GET', ruta: '/security/ws', clase: 'sensible' }]);
    expect(m.vio('/security/ws')).toBe(0);
    m.agente.respuestaRuta = true;
    const ws2 = await abrirWs(m.puerta.puerto, m.host, { ruta: '/security//ws?x=1', cookie: `${PASE}=${m.c.cookie(m.host, PASE)}`, ip: IP });
    ws2.destruir();
    // aprobada, el upgrade llega al sistema real con la ruta canonica (el panel de mentira no hace WebSocket)
    await hasta(() => m.vio('/security/ws') === 1);
    expect(m.real.vistos.find((v) => v.ruta.startsWith('/security/ws'))!.ruta).toBe('/security/ws?x=1');
    const lineas = lineasRegistro(m.registro).filter((l) => l.regla === 'sensible');
    expect(lineas.length).toBeGreaterThanOrEqual(2);
  });
});

describe('descargas', () => {
  it('bloquear: descargaBloqueada y ni un byte del archivo; pedir: espera la aprobacion; permitir: pasa', async () => {
    const m = await montar();
    await m.reglas({ descargas: 'bloquear' });
    const b = await m.pedir('/respaldo');
    expect(b.estado).toBe(403);
    expect(b.texto).toContain('Las descargas de Sistema a están bloqueadas.');
    expect(b.texto).not.toContain('CONTENIDO');
    expect(b.cabeceras['content-disposition']).toBeUndefined();

    await m.reglas({ descargas: 'pedir' });
    m.agente.respuestaRuta = 'rechazada';
    const no = await m.pedir('/respaldo');
    expect(no.estado).toBe(403);
    expect(no.texto).not.toContain('CONTENIDO');
    m.agente.respuestaRuta = true;
    const si = await m.pedir('/respaldo');
    expect(si.estado).toBe(200);
    expect(si.texto).toBe(RESPALDO.repeat(1000));
    expect(m.agente.rutas.map((x) => [x.metodo, x.ruta, x.clase])).toEqual([['GET', '/respaldo', 'descarga'], ['GET', '/respaldo', 'descarga']]);

    await m.reglas({ descargas: 'permitir' });
    const libre = await m.pedir('/respaldo');
    expect(libre.texto).toBe(RESPALDO.repeat(1000));
    expect(m.agente.cuenta('puerta.ruta')).toBe(2);
    const lineas = lineasRegistro(m.registro).filter((l) => l.regla === 'descarga');
    expect(lineas.map((l) => l.estado)).toEqual([403, 403, 200]);
  });
});

describe('ritmo', () => {
  it('la peticion 601 en un minuto da 429 y un solo aviso; al minuto siguiente pasa', async () => {
    const m = await montar();
    let buenas = 0;
    for (let i = 0; i < 600; i += 30) {
      const lote = await Promise.all(Array.from({ length: 30 }, () => m.pedir('/estatico/app.js')));
      buenas += lote.filter((r) => r.estado === 200).length;
    }
    expect(buenas).toBe(600);
    const r = await m.pedir('/estatico/app.js');
    expect(r.estado).toBe(429);
    expect(r.texto).toContain('Vas demasiado rápido en Sistema a. Espera un minuto.');
    expect((await m.pedir('/estatico/app.js')).estado).toBe(429);
    expect(m.agente.avisos).toEqual([{ clase: 'ritmo', idPersona: m.persona, idSistema: 'a' }]);
    // el WebSocket tambien cuenta
    const ws = await abrirWs(m.puerta.puerto, m.host, { ruta: '/ws', cookie: `${PASE}=${m.c.cookie(m.host, PASE)}`, ip: IP });
    expect(ws.estado).toBe(429);
    ws.destruir();
    m.reloj.t += 60_000;
    await sincronizada(m);
    expect((await m.pedir('/estatico/app.js')).estado).toBe(200);
    expect(m.agente.avisos.length).toBe(1);
    expect(lineasRegistro(m.registro).filter((l) => l.regla === 'ritmo').map((l) => l.estado)).toEqual([429, 429, 429]);
  });
});

describe('sin reglas', () => {
  it('un sistema fijo de la entrega 1 (sin guardado) no aplica reglas', async () => {
    const real = await panelClasico();
    const m = await montarFijo([{ id: 'f', real }], { entradas });
    abiertos.push(m);
    const c = m.cliente();
    await m.entrar(c, 'f');
    const r = await c.pedir(`https://${m.host('f')}/cambiar-clave`, { metodo: 'POST', cuerpo: 'password=x', cabeceras: { 'content-type': FORM } });
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('clave-cambiada');
  });
});

// ---------------------------------------------------------------------------------------------
// los atajos de la revision (ronda 1): cada uno reproducido antes de cerrarlo

describe('atajos: el Content-Type y la frontera como los lee PHP', () => {
  it('separadores `,` y espacio, tipo desconocido, xboundary, cabecera plegada y Content-Type repetido: 403', async () => {
    const m = await montar();
    const parte = (f: string, disp: string): string => `--${f}\r\n${disp}\r\n\r\n${SECRETO}\r\n--${f}--\r\n`;
    const casos: Array<[string, string]> = [
      ['application/x-www-form-urlencoded,x', `password=${SECRETO}`],
      ['application/x-www-form-urlencoded x', `password=${SECRETO}`],
      ['application/x-www-form-urlencoded\t;charset=utf-8', `password=${SECRETO}`],
      ['application/x-cosa-rara', `password=${SECRETO}`],
      ['application/json,x', JSON.stringify({ password: SECRETO })],
      ['multipart/form-data,boundary=A', parte('A', 'Content-Disposition: form-data; name="password"')],
      ['multipart/form-data; xboundary=A; boundary=B', parte('A', 'Content-Disposition: form-data; name="password"')],
      ['multipart/form-data; boundary=A,B', parte('A', 'Content-Disposition: form-data; name="password"')],
      ['multipart/form-data; boundary=f', parte('f', 'Content-Disposition: form-data;\r\n name="password"')],
      ['multipart/form-data; boundary=f', parte('f', 'Content-Disposition:\r\n\tform-data; name="password"')],
    ];
    for (const [tipo, cuerpo] of casos) expect(await crudoCon(m, 'POST', '/eco', [`content-type: ${tipo}`], cuerpo), tipo).toBe(403);
    // dos Content-Type: se inspecciona bajo cada uno
    expect(await crudoCon(m, 'POST', '/eco', ['content-type: application/octet-stream', `content-type: ${FORM}`], `password=${SECRETO}`)).toBe(403);
    expect(await crudoCon(m, 'POST', '/eco', [`content-type: ${FORM}`, 'content-type: application/octet-stream'], `password=${SECRETO}`)).toBe(403);
    expect(m.vio('/eco')).toBe(0);
    // un binario conocido no se inspecciona; un formulario sin campo de clave pasa intacto
    expect(await crudoCon(m, 'POST', '/eco', ['content-type: image/png'], 'password=1')).toBe(200);
    expect(await crudoCon(m, 'POST', '/eco', ['content-type: application/x-cosa-rara'], 'comentario=password')).toBe(200);
    expect(m.vio('/eco')).toBe(2);
  });
});

describe('atajos: el metodo efectivo', () => {
  it('las cabeceras de override no llegan al sistema real', async () => {
    const m = await montar();
    const r = await m.pedir('/eco', {
      metodo: 'POST', cuerpo: 'dato=1', tipo: FORM,
      cabeceras: { 'x-http-method-override': 'DELETE', 'x-http-method': 'DELETE', 'x-method-override': 'DELETE' },
    });
    expect(r.estado).toBe(200);
    const visto = m.real.vistos.find((v) => v.ruta === '/eco')!;
    for (const h of ['x-http-method-override', 'x-http-method', 'x-method-override']) expect(visto.cabeceras[h], h).toBeUndefined();
  });

  it('una aprobacion de GET no vale para `_method=PUT`; OPTIONS con `_method` pide; `_method` malo da 400', async () => {
    const m = await montar();
    expect((await m.pedir('/security/k')).estado).toBe(404);
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/security/k?_method=PUT')).estado).toBe(403);
    expect((await m.pedir('/security/k', { metodo: 'POST', cuerpo: '_method=DELETE', tipo: FORM })).estado).toBe(403);
    expect((await m.pedir('/security/k', { metodo: 'POST', cuerpo: JSON.stringify({ _method: 'patch' }), tipo: 'application/json' })).estado).toBe(403);
    expect((await m.pedir('/security/k?_method=DELETE', { metodo: 'OPTIONS' })).estado).toBe(403);
    // el metodo real y, cuando difiere, el efectivo en la ruta (Ruling 33)
    expect(m.agente.rutas.map((x) => [x.metodo, x.ruta])).toEqual([
      ['GET', '/security/k'],
      ['GET', '/security/k?_method=PUT'],
      ['POST', '/security/k?_method=DELETE'],
      ['POST', '/security/k?_method=PATCH'],
      ['OPTIONS', '/security/k?_method=DELETE'],
    ]);
    // OPTIONS sin `_method` sigue sin preguntar
    expect((await m.pedir('/security/k', { metodo: 'OPTIONS' })).estado).not.toBe(403);
    expect(m.agente.rutas.length).toBe(5);
    expect((await m.pedir('/eco?_method=TRACE')).estado).toBe(400);
    expect((await m.pedir('/eco', { metodo: 'POST', cuerpo: '_method=CONNECT', tipo: FORM })).estado).toBe(400);
    expect(lineasRegistro(m.registro).filter((l) => l.regla === 'metodo').length).toBe(2);
    expect(m.vio('/eco')).toBe(0);
  });
});

describe('atajos: APIs que eligen la accion por la consulta', () => {
  it('wordpress: rest_route y action (consulta o formulario) entran en la ruta canonica', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/?rest_route=/wp/v2/users/1&x=1')).estado).toBe(403);
    expect((await m.pedir('/wp-admin/admin-ajax.php', { metodo: 'POST', cuerpo: 'action=install-plugin&slug=x', tipo: FORM })).estado).toBe(403);
    expect((await m.pedir('/wp-admin/admin-ajax.php?action=edit-theme-plugin-file', { metodo: 'POST', cuerpo: 'x=1', tipo: FORM })).estado).toBe(403);
    expect(m.agente.rutas.map((x) => [x.metodo, x.ruta])).toEqual([
      ['GET', '/?rest_route=/wp/v2/users/1'],
      ['POST', '/wp-admin/admin-ajax.php?action=install-plugin'],
      ['POST', '/wp-admin/admin-ajax.php?action=edit-theme-plugin-file'],
    ]);
    // una accion que no es sensible pasa
    expect((await m.pedir('/wp-admin/admin-ajax.php', { metodo: 'POST', cuerpo: 'action=heartbeat', tipo: FORM })).estado).toBe(404);
    expect(m.agente.rutas.length).toBe(3);
  });

  it('cpanel: cpanel_jsonapi_module/func; UAPI lleva el modulo en la ruta', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'cpanel' });
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/json-api/cpanel?cpanel_jsonapi_module=Passwd&cpanel_jsonapi_func=change_password&cpanel_jsonapi_apiversion=2&otro=1')).estado).toBe(403);
    expect((await m.pedir('/execute/Passwd/change_password')).estado).toBe(403);
    expect(m.agente.rutas.map((x) => x.ruta)).toEqual([
      '/json-api/cpanel?cpanel_jsonapi_apiversion=2&cpanel_jsonapi_func=change_password&cpanel_jsonapi_module=Passwd',
      '/execute/Passwd/change_password',
    ]);
  });
});

describe('atajos: topes de las esperas', () => {
  it('la novena peticion que espera de una persona recibe 429, aunque sean iguales', async () => {
    const m = await montar(20_000);
    let soltar!: (v: true | string) => void;
    m.agente.esperaRuta = new Promise((r) => (soltar = r));
    const pendientes = Array.from({ length: 8 }, () => m.pedir('/security/igual').then((r) => r.estado));
    await hasta(() => m.puerta.contexto.aprobaciones.enCola(m.persona) === 8);
    const novena = await m.pedir('/security/igual');
    expect(novena.estado).toBe(429);
    soltar('rechazada');
    expect(await Promise.all(pendientes)).toEqual(Array(8).fill(403));
  });

  it('el tope global de bytes retenidos: lo que no cabe recibe 503 y se libera al terminar', async () => {
    const m = await montar(20_000, { topeRetenido: 100 * 1024 });
    let soltar!: (v: true | string) => void;
    m.agente.esperaRuta = new Promise((r) => (soltar = r));
    const pendiente = m.pedir('/security/grande', { metodo: 'POST', cuerpo: `dato=${'a'.repeat(90 * 1024)}`, tipo: FORM });
    await hasta(() => m.agente.rutas.length === 1);
    const otra = await m.pedir('/eco', { metodo: 'POST', cuerpo: `dato=${'b'.repeat(20 * 1024)}`, tipo: FORM });
    expect(otra.estado).toBe(503);
    expect(otra.texto).toContain('La puerta está ocupada');
    soltar(true);
    expect((await pendiente).estado).toBe(404);
    expect((await m.pedir('/eco', { metodo: 'POST', cuerpo: `dato=${'b'.repeat(20 * 1024)}`, tipo: FORM })).estado).toBe(200);
  });
});

describe('atajos: la suspension aborta la espera', () => {
  it('sin sincronizar mas de 90 s, la peticion que espera recibe la pagina de la puerta enseguida', async () => {
    const m = await montar(30_000, { resincronizarMs: 60_000 });
    m.agente.esperaRuta = new Promise(() => undefined);
    const inicio = Date.now();
    const pendiente = m.pedir('/security/s', { metodo: 'POST', cuerpo: 'dato=1', tipo: FORM });
    await hasta(() => m.agente.rutas.length === 1);
    m.reloj.t += 91_000;
    const r = await pendiente;
    expect(r.estado).toBe(503);
    expect(Date.now() - inicio).toBeLessThan(5000);
    expect(m.vio('/security/s')).toBe(0);
  });
});

describe('atajos: el WebSocket usa la misma ruta canonica', () => {
  it('rest_route en la consulta del upgrade pide la aprobacion con esa ruta', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    m.agente.respuestaRuta = 'rechazada';
    const ws = await abrirWs(m.puerta.puerto, m.host, { ruta: '/ws?rest_route=/wp/v2/users&x=1', cookie: `${PASE}=${m.c.cookie(m.host, PASE)}`, ip: IP });
    expect(ws.estado).toBe(403);
    ws.destruir();
    expect(m.agente.rutas).toEqual([{ idPersona: m.persona, idSistema: 'a', metodo: 'GET', ruta: '/ws?rest_route=/wp/v2/users', clase: 'sensible' }]);
    expect(m.vio('/ws')).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// ronda 2: los nombres como los lee PHP, el tope de fronteras y los parametros ambiguos

describe('atajos ronda 2: nombres de parametro como PHP', () => {
  it('+_method, %20_method, +rest_route, rest[route y +action en el cuerpo piden', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/wp-json/wp/v2/users/me?+_method=POST&email=x', { metodo: 'OPTIONS' })).estado).toBe(403);
    expect((await m.pedir('/wp-json/wp/v2/users/1?%20_method=PUT')).estado).toBe(403);
    expect((await m.pedir('/?+rest_route=/wp/v2/users/1')).estado).toBe(403);
    expect((await m.pedir('/?rest[route=/wp/v2/users/1')).estado).toBe(403);
    expect((await m.pedir('/wp-admin/admin-ajax.php', { metodo: 'POST', cuerpo: '+action=install-plugin&slug=x', tipo: FORM })).estado).toBe(403);
    expect(m.agente.rutas.map((x) => [x.metodo, x.ruta])).toEqual([
      ['OPTIONS', '/wp-json/wp/v2/users/me?_method=POST'],
      ['GET', '/wp-json/wp/v2/users/1?_method=PUT'],
      ['GET', '/?rest_route=/wp/v2/users/1'],
      ['GET', '/?rest_route=/wp/v2/users/1'],
      ['POST', '/wp-admin/admin-ajax.php?action=install-plugin'],
    ]);
  });

  it('un parametro de enrutamiento con valores distintos, o mas largo que el tope, da 400 y no llega', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    expect((await m.pedir('/wp-admin/admin-ajax.php?action=heartbeat&action=install-plugin')).estado).toBe(400);
    expect((await m.pedir('/wp-admin/admin-ajax.php?action=heartbeat', { metodo: 'POST', cuerpo: 'action=install-plugin', tipo: FORM })).estado).toBe(400);
    expect((await m.pedir(`/?rest_route=/${'x'.repeat(250)}/wp/v2/users`)).estado).toBe(400);
    // el mismo valor repetido pasa
    expect((await m.pedir('/wp-admin/admin-ajax.php?action=heartbeat&action=heartbeat')).estado).toBe(404);
    expect(m.agente.rutas.length).toBe(0);
    expect(m.vio('/wp-admin/admin-ajax.php')).toBe(1);
  });
});

describe('atajos ronda 2: tope de fronteras y de Content-Type', () => {
  it('mas de 8 fronteras o mas de 1 KiB de Content-Type: 400 regla clave, nada se reenvia', async () => {
    const m = await montar();
    const muchas = 'multipart/form-data' + Array.from({ length: 9 }, (_, i) => `,boundary=b${i}`).join('');
    expect(await crudoCon(m, 'POST', '/eco', [`content-type: ${muchas}`], 'dato=1')).toBe(400);
    expect(await crudoCon(m, 'POST', '/eco', [`content-type: application/x-cosa; x=${'y'.repeat(1100)}`], 'dato=1')).toBe(400);
    expect(await crudoCon(m, 'POST', '/eco', [`content-type: text/plain; a=${'y'.repeat(600)}`, `content-type: text/plain; b=${'y'.repeat(600)}`], 'dato=1')).toBe(400);
    expect(m.vio('/eco')).toBe(0);
    const pocas = 'multipart/form-data' + Array.from({ length: 4 }, (_, i) => `,boundary=b${i}`).join('');
    expect(await crudoCon(m, 'POST', '/eco', [`content-type: ${pocas}`], 'dato=1')).toBe(200);
    const lineas = lineasRegistro(m.registro).filter((l) => l.estado === 400);
    expect(lineas.length).toBe(3);
    expect(lineas.every((l) => l.regla === 'clave')).toBe(true);
  });

  it('el 503 por bytes retenidos lleva regla en el registro', async () => {
    const m = await montar(20_000, { topeRetenido: 1024 });
    expect((await m.pedir('/eco', { metodo: 'POST', cuerpo: `dato=${'b'.repeat(4096)}`, tipo: FORM })).estado).toBe(503);
    expect(lineasRegistro(m.registro).find((l) => l.estado === 503)?.regla).toBe('clave');
  });
});

// ---------------------------------------------------------------------------------------------
// ronda 3: lo mas restrictivo del metodo real y el efectivo (Ruling 33), `_method` con su capitalizacion exacta y
// sin parametros de enrutamiento en un cuerpo JSON (Ruling 34)

describe('ronda 3: unidades', () => {
  const wpBloquear = sis({ plantilla: 'wordpress' }, { descargas: 'bloquear' });
  const adjunto = { 'content-disposition': 'attachment; filename="e.xml"' };
  it('un `_method=HEAD` (o `_METHOD`) no salta la regla de descargas, ni por ruta ni al responder', () => {
    for (const r of ['/wp-admin/export.php?download=true&_method=HEAD', '/wp-admin/export.php?download=true&_METHOD=HEAD']) {
      expect(antesDeReenviar(wpBloquear, 'p', 'GET', r, ritmoLibre()), r).toMatchObject({ que: 'bloquea', regla: 'descarga' });
    }
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'GET', '/r?_method=HEAD', adjunto)).toMatchObject({ que: 'bloquea', regla: 'descarga' });
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'HEAD', '/r?_method=GET', adjunto)).toMatchObject({ que: 'bloquea', regla: 'descarga' });
    // HEAD de verdad, sin otro metodo, sigue exento
    expect(alResponder(sis({}, { descargas: 'bloquear' }), 'HEAD', '/r', adjunto)).toEqual({ que: 'pasa' });
  });
  it('la ruta que se pide y la llave llevan los dos metodos cuando difieren', () => {
    const wp = sis({ plantilla: 'wordpress' });
    expect(antesDeReenviar(wp, 'p', 'POST', '/wp-json/wp/v2/users/me?_method=GET', ritmoLibre())).toMatchObject({
      que: 'pide', metodo: 'POST', ruta: '/wp-json/wp/v2/users/me?_method=GET', camino: '/wp-json/wp/v2/users/me',
    });
    expect(antesDeReenviar(wp, 'p', 'GET', '/wp-json/wp/v2/users/me?_method=POST', ritmoLibre())).toMatchObject({ metodo: 'GET', ruta: '/wp-json/wp/v2/users/me?_method=POST' });
    expect(antesDeReenviar(wp, 'p', 'POST', '/wp-json/wp/v2/users/me?_method=post', ritmoLibre())).toMatchObject({ metodo: 'POST', ruta: '/wp-json/wp/v2/users/me' });
    // OPTIONS solo queda exento si no trae otro metodo
    expect(antesDeReenviar(sis(), 'p', 'OPTIONS', '/password?_method=GET', ritmoLibre())).toMatchObject({ que: 'pide', metodo: 'OPTIONS', ruta: '/password?_method=GET' });
  });
  it('`_method` se compara con su capitalizacion exacta, como PHP', () => {
    expect(metodoEfectivo('POST', '/x?_METHOD=GET', null)).toBe('POST');
    expect(metodoEfectivo('POST', '/x?_Method=PUT', null)).toBe('POST');
    expect(metodoEfectivo('POST', '/x?+_method=PUT', null)).toBe('PUT');
    expect(metodoEfectivo('POST', '/x?_METHOD=TRACE', null)).toBe('POST');
  });
  it('las claves de un JSON no son parametros de enrutamiento; las de un formulario si', () => {
    const wp = sis({ plantilla: 'wordpress' });
    const json = (o: unknown): { tipo: string; primeros: Buffer } => ({ tipo: 'application/json', primeros: Buffer.from(JSON.stringify(o)) });
    for (const o of [{ title: 'x', meta: { page: 2 } }, { action: { a: 1 } }, { action: null }, { rest_route: '/wp/v2/users' }, { a: { action: 'install-plugin' } }]) {
      expect(antesDeReenviar(wp, 'p', 'POST', '/wp-json/wp/v2/posts/1', ritmoLibre(), json(o)), JSON.stringify(o)).toEqual({ que: 'pasa' });
    }
    // un tipo que se adivina tambien se lee como JSON: tampoco enruta
    expect(antesDeReenviar(wp, 'p', 'POST', '/wp-json/wp/v2/posts/1', ritmoLibre(), { tipo: 'text/plain', primeros: Buffer.from('{"page":2}') })).toEqual({ que: 'pasa' });
    expect(antesDeReenviar(wp, 'p', 'POST', '/wp-admin/admin-ajax.php', ritmoLibre(), { tipo: FORM, primeros: Buffer.from('action=install-plugin') })).toMatchObject({
      que: 'pide', ruta: '/wp-admin/admin-ajax.php?action=install-plugin',
    });
    // la regla de la clave sobre un JSON no cambia
    expect(antesDeReenviar(wp, 'p', 'POST', '/wp-json/wp/v2/posts/1', ritmoLibre(), json({ meta: { user_pass: 'x' } }))).toMatchObject({ que: 'bloquea', regla: 'clave' });
  });
});

describe('ronda 3: a traves de la puerta', () => {
  it('descargas bloqueadas: `_method=HEAD` y `_METHOD=HEAD` no pasan, ni por ruta ni por la respuesta', async () => {
    const m = await montar();
    await m.reglas({ descargas: 'bloquear' }, { plantilla: 'wordpress' });
    expect((await m.pedir('/wp-admin/export.php?download=true&_method=HEAD')).estado).toBe(403);
    expect((await m.pedir('/wp-admin/export.php?download=true&_METHOD=HEAD')).estado).toBe(403);
    expect((await m.pedir('/wp-admin/export.php', { metodo: 'POST', cuerpo: '_method=HEAD&download=true', tipo: FORM })).estado).toBe(403);
    expect(m.vio('/wp-admin/export.php')).toBe(0);
    // el adjunto de la respuesta, con `_method=HEAD` en la consulta de un GET
    const r = await m.pedir('/respaldo?_method=HEAD');
    expect(r.estado).toBe(403);
    expect(r.texto).not.toContain('CONTENIDO');
    expect(lineasRegistro(m.registro).filter((l) => l.regla === 'descarga').map((l) => l.estado)).toEqual([403, 403, 403, 403]);
  });

  it('una aprobacion de GET no sirve para un POST disfrazado de GET, ni al reves', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    expect((await m.pedir('/wp-json/wp/v2/users/me')).estado).toBe(404);
    m.agente.respuestaRuta = 'rechazada';
    const cuerpo = JSON.stringify({ email: 'otro@ejemplo.com', roles: ['administrator'] });
    expect((await m.pedir('/wp-json/wp/v2/users/me?_METHOD=GET', { metodo: 'POST', cuerpo, tipo: 'application/json' })).estado).toBe(403);
    expect((await m.pedir('/wp-json/wp/v2/users/me?_method=GET', { metodo: 'POST', cuerpo, tipo: 'application/json' })).estado).toBe(403);
    // `_method` en el cuerpo de un POST no cambia que es un POST
    expect((await m.pedir('/wp-json/wp/v2/users/me', { metodo: 'POST', cuerpo: '_method=GET&email=x', tipo: FORM })).estado).toBe(403);
    expect((await m.pedir('/wp-json/wp/v2/users/me', { metodo: 'POST', cuerpo: JSON.stringify({ _method: 'GET', email: 'x' }), tipo: 'application/json' })).estado).toBe(403);
    expect(m.agente.rutas.map((x) => [x.metodo, x.ruta])).toEqual([
      ['GET', '/wp-json/wp/v2/users/me'],
      ['POST', '/wp-json/wp/v2/users/me'],
      ['POST', '/wp-json/wp/v2/users/me?_method=GET'],
      ['POST', '/wp-json/wp/v2/users/me?_method=GET'],
      ['POST', '/wp-json/wp/v2/users/me?_method=GET'],
    ]);
    // al reves: con una de POST vigente, un GET con `_method=POST` tambien pide
    m.agente.respuestaRuta = true;
    expect((await m.pedir('/wp-json/wp/v2/users/1', { metodo: 'POST', cuerpo: 'x=1', tipo: FORM })).estado).toBe(404);
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/wp-json/wp/v2/users/1?_method=POST')).estado).toBe(403);
    expect(m.agente.rutas.slice(5).map((x) => [x.metodo, x.ruta])).toEqual([
      ['POST', '/wp-json/wp/v2/users/1'],
      ['GET', '/wp-json/wp/v2/users/1?_method=POST'],
    ]);
    expect(m.vio('/wp-json/wp/v2/users/me')).toBe(1);
  });

  it('un JSON legitimo con `page`, `action` objeto o null pasa; el formulario sigue enrutando', async () => {
    const m = await montar();
    await m.reglas({}, { plantilla: 'wordpress' });
    for (const o of [{ title: 'x', meta: { page: 2 } }, { action: { a: 1 } }, { x: { action: null } }]) {
      expect((await m.pedir('/wp-json/wp/v2/posts/1', { metodo: 'POST', cuerpo: JSON.stringify(o), tipo: 'application/json' })).estado, JSON.stringify(o)).toBe(404);
    }
    expect(m.vio('/wp-json/wp/v2/posts/1')).toBe(3);
    expect(lineasRegistro(m.registro).filter((l) => l.estado === 400).length).toBe(0);
    m.agente.respuestaRuta = 'rechazada';
    expect((await m.pedir('/wp-admin/admin-ajax.php', { metodo: 'POST', cuerpo: 'action=install-plugin', tipo: FORM })).estado).toBe(403);
    expect(m.agente.rutas.map((x) => x.ruta)).toEqual(['/wp-admin/admin-ajax.php?action=install-plugin']);
  });
});
