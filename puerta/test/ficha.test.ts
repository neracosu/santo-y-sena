// Escalon 4 (Task 11): la persona llena la pagina de entrada real a traves de la puerta y la puerta pone la clave en
// el lugar de la ficha. Unidades (Fichas, ponerClave, vigia en flujo) y a traves de la puerta con el agente de mentira
// y el panel de mentira en modo `persona` (sin Chromium).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Agent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import { campoDeFicha, FICHA, Fichas, ponerClave, vigiaDeFicha } from '../src/ficha.js';
import { crearPuerta } from '../src/servidor.js';
import { aplazoFicha } from '../src/sesiones.js';
import type { Clave } from '../src/tipos.js';
import { AgenteFalso, idPersonaAlAzar, sistemaGuardado } from './fijos/agente-falso.js';
import { CLAVE, panelClasico, USUARIO, type OpcionesPanel, type SistemaDeMentira } from './fijos/sistemas.js';
import { asegurarCalce, Cliente, DIR_CALCE, DOMINIO, type Puerta, type Respuesta } from './ayuda.js';

const FORM = 'application/x-www-form-urlencoded';
const IP = '203.0.113.9';
const C: Clave = { usuario: 'ana', clave: 'Cl@ve "rara" & = ; ñ' };
const F = 'sys-ficha-AAAAAAAAAAAAAAAAAAAAAA';
const G = 'sys-ficha-BBBBBBBBBBBBBBBBBBBBBB';

const espera = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function hasta(f: () => boolean, ms = 5000): Promise<void> {
  const fin = Date.now() + ms;
  while (!f()) {
    if (Date.now() > fin) throw new Error('no se cumplio a tiempo');
    await espera(10);
  }
}

// ---------------------------------------------------------------------------------------------
// unidades

describe('Fichas', () => {
  it('forma, un solo uso, 10 minutos, solo para su persona y su sistema (y un mal uso la gasta)', () => {
    let t = 1_000_000;
    const f = new Fichas(() => t);
    const a = f.nueva('p1', 'a');
    expect(a).toMatch(new RegExp(`^${FICHA.source}$`));
    expect(f.nueva('p1', 'a')).not.toBe(a);
    expect(f.usar(a, 'p1', 'a')).toBe(true);
    expect(f.usar(a, 'p1', 'a')).toBe(false);
    const b = f.nueva('p1', 'a');
    expect(f.usar(b, 'p2', 'a')).toBe(false);
    expect(f.usar(b, 'p1', 'a')).toBe(false); // la gasto el intento ajeno
    const c = f.nueva('p1', 'a');
    expect(f.usar(c, 'p1', 'b')).toBe(false);
    expect(f.usar(c, 'p1', 'a')).toBe(false);
    const d = f.nueva('p1', 'a');
    t += 10 * 60_000;
    expect(f.usar(d, 'p1', 'a')).toBe(false);
    expect(f.usar('sys-ficha-inventadaXXXXXXXXXXXXX', 'p1', 'a')).toBe(false);
  });

  it('tope de fichas vivas por persona y sistema: se olvidan las mas viejas', () => {
    const f = new Fichas(() => 0);
    const primeras = [f.nueva('p', 'a'), f.nueva('p', 'a')];
    for (let i = 0; i < 40; i++) f.nueva('p', 'a');
    const otra = f.nueva('q', 'a');
    expect(f.usar(primeras[0]!, 'p', 'a')).toBe(false);
    expect(f.usar(otra, 'q', 'a')).toBe(true);
    expect(f.cuantas()).toBeLessThanOrEqual(16);
  });
});

describe('ponerClave', () => {
  const enc = new URLSearchParams({ x: C.clave }).toString().slice(2);

  it('urlencoded: la clave codificada en el lugar de la ficha y lo demas intacto', () => {
    const r = ponerClave(FORM, Buffer.from(`usuario=ana&clave=${F}&_t=1`), F, C);
    expect(r?.toString('latin1')).toBe(`usuario=ana&clave=${enc}&_t=1`);
    expect(new URLSearchParams(r!.toString()).get('clave')).toBe(C.clave);
    expect(campoDeFicha(FORM, Buffer.from(`user+pass=${F}`), F)).toBe('user pass');
  });

  it('multipart: la clave en bytes UTF-8 en el valor de la parte', () => {
    const tipo = 'multipart/form-data; boundary=xyz';
    const cuerpo = `--xyz\r\nContent-Disposition: form-data; name="log"\r\n\r\nana\r\n--xyz\r\nContent-Disposition: form-data; name="pwd"\r\n\r\n${F}\r\n--xyz--\r\n`;
    const r = ponerClave(tipo, Buffer.from(cuerpo), F, C);
    expect(r?.toString('utf8')).toBe(cuerpo.replace(F, C.clave));
    // una clave con salto de linea podria partir el cuerpo: no se pone
    expect(ponerClave(tipo, Buffer.from(cuerpo), F, { usuario: 'a', clave: `x\r\n--xyz\r\nContent-Disposition: form-data; name="otro"\r\n\r\ny` })).toBeNull();
  });

  it('JSON: la clave escapada como cadena JSON', () => {
    const r = ponerClave('application/json', Buffer.from(JSON.stringify({ user: { login: 'ana', password: F }, n: 1 })), F, C);
    expect(JSON.parse(r!.toString('utf8'))).toEqual({ user: { login: 'ana', password: C.clave }, n: 1 });
  });

  it('null: la ficha no es el valor completo, se repite, esta en dos campos, en un nombre, escrita de otra forma o en un campo que no es de clave', () => {
    const casos: Array<[string | undefined, string]> = [
      [FORM, `clave=x${F}`],
      [FORM, `clave=${F}x`],
      [FORM, `clave=${F}&clave=otra`],
      [FORM, `clave[]=${F}&clave[]=otra`],
      [FORM, `clave=${F}&cla%76e=otra`],
      [FORM, `usuario=${F}&clave=${F}`],
      [FORM, `clave=${F}&otra=%73ys-ficha-AAAAAAAAAAAAAAAAAAAAAA`],
      [FORM, `clave=${F}&pass=${G}`],
      [FORM, `${F}=1`],
      [FORM, `clave=%73ys-ficha-AAAAAAAAAAAAAAAAAAAAAA`],
      [FORM, `comentario=${F}`],
      [FORM, `correo=${F}`],
      ['application/json', `{"password":"x${F}"}`],
      ['application/json', `{"password":"${F}","password":"otra"}`],
      ['application/json', `{"password":"${F}"`],
      ['application/json', `{"a":"\\u0073ys-ficha-AAAAAAAAAAAAAAAAAAAAAA","b":["${F}"],"password":"y"}`],
      ['application/json', `["${F}"]`],
      ['multipart/form-data; boundary=q', `--q\r\nContent-Disposition: form-data; name="pwd"; filename="a"\r\n\r\n${F}\r\n--q--\r\n`],
      // el tipo no dice cual formato: no se adivina
      [undefined, `clave=${F}`],
      ['text/plain', `clave=${F}`],
      [`${FORM}, application/json`, `clave=${F}`],
      ['multipart/form-data; boundary=q; boundary=r', `--q\r\nContent-Disposition: form-data; name="pwd"\r\n\r\n${F}\r\n--q--\r\n`],
    ];
    for (const [tipo, cuerpo] of casos) expect(ponerClave(tipo, Buffer.from(cuerpo), F, C), `${tipo} ${cuerpo}`).toBeNull();
    // una ficha que no tiene la forma de una ficha
    expect(ponerClave(FORM, Buffer.from('clave=sys-ficha-corta'), 'sys-ficha-corta', C)).toBeNull();
  });
});

describe('vigiaDeFicha', () => {
  it('deja pasar lo que no trae ficha y corta, sin soltar ni un trozo de ella, lo que la trae partida entre trozos', async () => {
    const limpio: Buffer[] = [];
    await pipeline(Readable.from([Buffer.from('a'.repeat(100)), Buffer.from('b'.repeat(5))]), vigiaDeFicha(() => undefined), async function* (s) {
      for await (const t of s) limpio.push(t as Buffer);
    });
    expect(Buffer.concat(limpio).toString()).toBe('a'.repeat(100) + 'b'.repeat(5));

    const salio: Buffer[] = [];
    const halladas: string[] = [];
    const trozos = [Buffer.from('x'.repeat(50) + F.slice(0, 7)), Buffer.from(F.slice(7, 20)), Buffer.from(F.slice(20) + 'y')];
    await expect(pipeline(Readable.from(trozos), vigiaDeFicha((f) => halladas.push(f)), async function* (s) {
      for await (const t of s) salio.push(t as Buffer);
    })).rejects.toThrow();
    expect(halladas).toEqual([F]);
    expect(Buffer.concat(salio).toString()).not.toContain('sys-fi');
  });
});

// ---------------------------------------------------------------------------------------------
// a traves de la puerta

const entradas = {
  llamadas: 0,
  async entrar() {
    entradas.llamadas++;
    return { ok: false as const, motivo: 'navegador' as const };
  },
  async cerrar() {},
};

interface Montaje {
  agente: AgenteFalso;
  real: SistemaDeMentira;
  real2: SistemaDeMentira;
  puerta: Puerta;
  registro: string;
  p1: string;
  p2: string;
  host: string;
  host2: string; // sistema b (otro panel, tambien en modo persona)
  c1: Cliente;
  c2: Cliente;
  // volver a entrar desde el portal: un vale firmado nuevo canjeado por ese cliente
  volver(c: Cliente, persona: string, id: string, h: string): Promise<void>;
  cerrar(): Promise<void>;
}

// las reglas por defecto con la ruta de salida del panel de mentira
const REGLAS_SALIR: SistemaGuardado['reglas'] = { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: '/salir' };

const abiertos: Montaje[] = [];
afterEach(async () => {
  for (const m of abiertos.splice(0)) await m.cerrar();
});

async function montar(opts: OpcionesPanel = {}, clave = CLAVE, extra: Partial<SistemaGuardado> = {}): Promise<Montaje> {
  asegurarCalce();
  const dir = mkdtempSync(join(tmpdir(), 'puerta-ficha-'));
  const registro = join(dir, 'registro.jsonl');
  const agente = new AgenteFalso();
  const real = await panelClasico(opts);
  const real2 = await panelClasico();
  const p1 = idPersonaAlAzar();
  const p2 = idPersonaAlAzar();
  agente.ponerPersona({ id: p1, nombre: 'Ana', sistemas: ['a', 'b'] });
  agente.ponerPersona({ id: p2, nombre: 'Beto', sistemas: ['a'] });
  agente.ponerSistema(sistemaGuardado('a', `${real.url}/`, { entrada: 'persona', ...extra }), { usuario: USUARIO, clave });
  agente.ponerSistema(sistemaGuardado('b', `${real2.url}/`, { entrada: 'persona' }), { usuario: USUARIO, clave: CLAVE });
  agente.jornada.add('a');
  agente.jornada.add('b');
  agente.darEntrada(p1, IP);
  agente.darEntrada(p2, IP);
  const puerta = await crearPuerta({
    dominio: DOMINIO, puerto: 0, secreto: randomBytes(32), autoridad: agente, chromium: '/no', dirCalce: DIR_CALCE, registro, entradas,
    soloPruebas: { permitirInternos: true, resincronizarMs: 100 },
  });
  const http = new Agent({ keepAliveTimeout: 1000 });
  const host = puerta.origenes.hostDe('a', new URL(real.url).origin)!;
  const host2 = puerta.origenes.hostDe('b', new URL(real2.url).origin)!;
  const c1 = new Cliente(puerta.puerto, http, IP);
  const c2 = new Cliente(puerta.puerto, http, IP);
  const canjear = async (c: Cliente, persona: string, id: string, h: string): Promise<void> => {
    const vf = agente.firmarVale({ host: h, idPersona: persona, idSistema: id, ip: IP, tope: Date.now() + 8 * 3600_000 });
    expect((await c.pedir(`https://${h}/__puerta/canjear?vf=${vf}&volver=%2F`)).estado).toBe(302);
  };
  await canjear(c1, p1, 'a', host);
  await canjear(c1, p1, 'b', host2);
  await canjear(c2, p2, 'a', host);
  const m: Montaje = {
    agente, real, real2, puerta, registro, p1, p2, host, host2, c1, c2,
    volver: canjear,
    async cerrar() {
      await http.close();
      await puerta.cerrar();
      await real.cerrar();
      await real2.cerrar();
    },
  };
  abiertos.push(m);
  return m;
}

function desescapar(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// la configuracion que la puerta le pasa al calce en la pagina
function configDe(r: Respuesta): { entrada?: { ficha: string; usuario: string } } {
  const m = /data-config="([^"]*)"/.exec(r.texto);
  if (!m) throw new Error('sin calce');
  return JSON.parse(desescapar(m[1]!)) as { entrada?: { ficha: string; usuario: string } };
}

async function fichaDe(c: Cliente, host: string): Promise<string> {
  const r = await c.pedir(`https://${host}/`);
  expect(r.estado).toBe(200);
  const f = configDe(r).entrada?.ficha;
  expect(f).toMatch(new RegExp(`^${FICHA.source}$`));
  return f!;
}

const enviar = (c: Cliente, host: string, cuerpo: string, tipo = FORM, ruta = '/login'): Promise<Respuesta> =>
  c.pedir(`https://${host}${ruta}`, { metodo: 'POST', cuerpo, cabeceras: { 'content-type': tipo } });

const logins = (m: Montaje): number => m.real.vistos.filter((v) => v.metodo === 'POST' && v.ruta === '/login').length;

describe('escalon 4 a traves de la puerta', () => {
  it('la pagina trae la ficha y el usuario, nunca la clave; el envio llega con la clave real; la cookie HttpOnly queda en el frasco', async () => {
    const m = await montar();
    const pagina = await m.c1.pedir(`https://${m.host}/`);
    expect(pagina.estado).toBe(200);
    expect(pagina.texto).toContain('<form method="post" action="/login">');
    const conf = configDe(pagina);
    expect(conf.entrada?.usuario).toBe(USUARIO);
    expect(pagina.texto).not.toContain(CLAVE);
    const ficha = conf.entrada!.ficha;
    // sin Chromium: la sesion nace vacia y la pagina de entrada real pasa por la puerta
    expect(entradas.llamadas).toBe(0);
    expect(m.real.vistos.filter((v) => v.metodo === 'GET' && v.ruta === '/').length).toBe(1);

    const r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
    expect(r.estado).toBe(302);
    const visto = m.real.vistos.find((v) => v.metodo === 'POST' && v.ruta === '/login')!;
    expect(visto.cuerpo.toString()).toBe(`usuario=${USUARIO}&clave=${CLAVE}`);
    expect(Number(visto.cabeceras['content-length'])).toBe(visto.cuerpo.length);
    // la cookie de sesion (HttpOnly) no llega al navegador; la legible si
    const sc = ([] as string[]).concat(r.cabeceras['set-cookie'] ?? []);
    expect(sc.some((x) => x.startsWith('sesion='))).toBe(false);
    expect(sc.some((x) => x.startsWith('csrftoken='))).toBe(true);
    const destino = new URL(String(r.cabeceras.location), `https://${m.host}/`);
    expect(destino.hostname).toBe(m.host);
    const dentro = await m.c1.pedir(destino.href);
    expect(dentro.estado).toBe(200);
    expect(dentro.texto).toContain('Inicio del panel');
    expect(entradas.llamadas).toBe(0);

    // la misma ficha otra vez: 403 y el sistema no recibe nada
    const otra = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
    expect(otra.estado).toBe(403);
    expect(logins(m)).toBe(1);
    // ya adentro, la pagina de entrada lleva a la de llegada y no da fichas
    const inicio = await m.c1.pedir(`https://${m.host}/`);
    expect(inicio.estado).toBe(302);
    // la ficha nunca queda en el registro
    expect(readFileSync(m.registro, 'utf8')).not.toContain(ficha);
    expect(readFileSync(m.registro, 'utf8')).not.toMatch(FICHA);
  });

  it('una ficha de otra persona o de otro sistema: 403, el sistema no recibe nada y la ficha queda gastada', async () => {
    const m = await montar();
    const deBeto = await fichaDe(m.c2, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${deBeto}`)).estado).toBe(403);
    expect(logins(m)).toBe(0);
    // Beto ya no la puede usar
    expect((await enviar(m.c2, m.host, `usuario=${USUARIO}&clave=${deBeto}`)).estado).toBe(403);
    expect(logins(m)).toBe(0);
    const deB = await fichaDe(m.c1, m.host2);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${deB}`)).estado).toBe(403);
    expect(logins(m)).toBe(0);
    expect(m.real2.vistos.filter((v) => v.metodo === 'POST').length).toBe(0);
  });

  it('la ficha dentro de un valor mas largo, en la consulta, repetida o en un campo que no es de clave: 403 y nada llega', async () => {
    const m = await montar();
    const f1 = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=x${f1}`)).estado).toBe(403);
    // no se sustituyo a medias, y la ficha quedo gastada
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f1}`)).estado).toBe(403);
    const f2 = await fichaDe(m.c1, m.host);
    expect((await m.c1.pedir(`https://${m.host}/?f=${f2}`)).estado).toBe(403);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f2}`)).estado).toBe(403);
    const f3 = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f3}&clave=otra`)).estado).toBe(403);
    const f4 = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${f4}&clave=${f4}`)).estado).toBe(403);
    const f5 = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `comentario=${f5}`, FORM, '/eco')).estado).toBe(403);
    // en una cabecera tampoco
    const f6 = await fichaDe(m.c1, m.host);
    expect((await m.c1.pedir(`https://${m.host}/`, { cabeceras: { 'x-dato': f6 } })).estado).toBe(403);
    expect(logins(m)).toBe(0);
    expect(m.real.vistos.some((v) => /sys-ficha-/.test(v.ruta + v.cuerpo.toString('latin1') + JSON.stringify(v.cabeceras)))).toBe(false);
  });

  it('el envio con ficha no cuenta para la regla del campo de clave; sin ficha, el campo de clave se bloquea como siempre', async () => {
    const m = await montar();
    const sin = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=adivinada`);
    expect(sin.estado).toBe(403);
    expect(sin.texto).toContain('cambiar la clave o el correo no se puede desde la puerta');
    expect(logins(m)).toBe(0);
    const ficha = await fichaDe(m.c1, m.host);
    // otro campo con nombre de clave en el mismo envio sigue bloqueado (la exencion es solo del campo de la ficha)
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}&nueva_password=x`)).estado).toBe(403);
    expect(logins(m)).toBe(0);
    const f2 = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f2}`)).estado).toBe(302);
    expect(logins(m)).toBe(1);
  });

  it('una respuesta de error que hace eco de la clave sale tachada; el rechazo abre la espera y avisa', async () => {
    const m = await montar({ ecoAlRechazar: true }, 'clave-que-no-sirve');
    const ficha = await fichaDe(m.c1, m.host);
    const r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
    expect(r.estado).toBe(200);
    expect(m.real.vistos.find((v) => v.ruta === '/login')!.cuerpo.toString()).toBe(`usuario=${USUARIO}&clave=clave-que-no-sirve`);
    expect(r.texto).toContain('La clave «[oculto]» no es correcta.');
    expect(r.texto).not.toContain('clave-que-no-sirve');
    // el formulario que volvio pide la clave otra vez: es un rechazo, y esa sesion no recibe otra ficha (Ruling 48)
    expect(configDe(r).entrada).toBeUndefined();
    await hasta(() => m.agente.avisos.some((a) => a.clase === 'entrada-fallida' && a.idSistema === 'a'));
    expect(configDe(await m.c1.pedir(`https://${m.host}/`)).entrada).toBeUndefined();
    // otro intento es volver a entrar desde el portal; durante la espera por el rechazo, nada llega al sistema
    const vistosAntes = m.real.vistos.length;
    await m.volver(m.c1, m.p1, 'a', m.host);
    const e = await m.c1.pedir(`https://${m.host}/`);
    expect(e.estado).toBe(502);
    expect(m.real.vistos.length).toBe(vistosAntes);
    expect(logins(m)).toBe(1);
  });

  it('con errorAlRechazar (302 a /error, sin campo de clave): no se sabe si entro y queda como entrada, sin aviso; volver a entrar desde el portal da otra sesion con ficha', async () => {
    const m = await montar({ errorAlRechazar: true }, 'otra-clave-mala', { reglas: REGLAS_SALIR });
    const pagina = await m.c1.pedir(`https://${m.host}/`);
    expect(m.c1.cookie(m.host, 'visita')).toBe('1');
    const r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${configDe(pagina).entrada!.ficha}`);
    expect(r.estado).toBe(302);
    const destino = new URL(String(r.cabeceras.location), `https://${m.host}/`);
    expect(destino.pathname).toBe('/error');
    const error = await m.c1.pedir(destino.href);
    expect(error.estado).toBe(200);
    expect(error.texto).not.toContain('otra-clave-mala');
    // una sola ficha por sesion: ya no hay otra, y no se avisa ni se espera por un rechazo que no se vio (Ruling 48)
    expect(configDe(error).entrada).toBeUndefined();
    await espera(100);
    expect(m.agente.avisos.some((a) => a.clase === 'entrada-fallida')).toBe(false);
    expect(m.puerta.contexto.sesiones.restanteRechazo(m.p1, 'a')).toBe(0);
    // volver a entrar desde el portal: la sesion vieja sale del sistema real con lo que la puerta sabia de ella
    await m.volver(m.c1, m.p1, 'a', m.host);
    await hasta(() => m.real.vistos.some((v) => v.ruta === '/salir' && String(v.cabeceras.cookie).includes('visita=1')));
    const nueva = await m.c1.pedir(`https://${m.host}/`);
    expect(nueva.estado).toBe(200);
    expect(configDe(nueva).entrada?.ficha).toMatch(FICHA);
  });

  const motivosDeEntrada = (m: Montaje): unknown[] =>
    readFileSync(m.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.evento === 'entrada').map((l) => l.motivo);

  for (const forma of [true, 'vuelta', 'login'] as const) {
    it(`un rechazo contestado con redireccion ${forma === true ? 'a la pagina de entrada' : forma === 'vuelta' ? 'que termina en la pagina de entrada' : 'al formulario en otra ruta'} es un rechazo: espera y aviso (Ruling 54)`, async () => {
      const m = await montar({ vuelveAlRechazar: forma }, 'clave-mala-otra-vez');
      const ficha = await fichaDe(m.c1, m.host);
      let r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
      expect(r.estado).toBe(302);
      // con la redireccion sola todavia no se sabe: ni entrada ni rechazo
      expect(motivosDeEntrada(m)).toEqual([]);
      // el navegador sigue la redireccion hasta la pagina que vuelve a pedir la clave
      for (let i = 0; i < 3 && r.estado === 302; i++) r = await m.c1.pedir(new URL(String(r.cabeceras.location), `https://${m.host}/`).href);
      expect(r.estado).toBe(200);
      expect(r.texto).toContain('<form method="post" action="/login">');
      expect(configDe(r).entrada).toBeUndefined();
      await hasta(() => m.agente.avisos.some((a) => a.clase === 'entrada-fallida' && a.idSistema === 'a'));
      expect(m.puerta.contexto.sesiones.restanteRechazo(m.p1, 'a')).toBeGreaterThan(0);
      expect(motivosDeEntrada(m)).toEqual(['rechazada']);
      // una segunda pagina con campo de clave no cuenta otro rechazo
      await m.c1.pedir(`https://${m.host}/`);
      await espera(50);
      expect(motivosDeEntrada(m)).toEqual(['rechazada']);
      // volver a entrar desde el portal no salta la espera: nada llega al sistema
      const vistosAntes = m.real.vistos.length;
      await m.volver(m.c1, m.p1, 'a', m.host);
      expect((await m.c1.pedir(`https://${m.host}/`)).estado).toBe(502);
      expect(m.real.vistos.length).toBe(vistosAntes);
    });
  }

  it('si nadie pide la pagina siguiente a la redireccion, al vencer el plazo queda como entrada (no se sabe), sin aviso', async () => {
    const m = await montar({ vuelveAlRechazar: true }, 'clave-mala-otra-vez');
    const antes = aplazoFicha.ms;
    aplazoFicha.ms = 150;
    try {
      const ficha = await fichaDe(m.c1, m.host);
      expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(302);
      await hasta(() => motivosDeEntrada(m).length > 0);
      expect(motivosDeEntrada(m)).toEqual(['ok']);
      expect(m.agente.avisos.some((a) => a.clase === 'entrada-fallida')).toBe(false);
      // lo que no se sabe no es un exito: queda la espera base antes de otra entrada
      expect(m.puerta.contexto.sesiones.restanteRechazo(m.p1, 'a')).toBeGreaterThan(0);
    } finally {
      aplazoFicha.ms = antes;
    }
  });

  it('mandar la ficha y volver a entrar sin mirar la pagina siguiente no salta la espera', async () => {
    const m = await montar({ vuelveAlRechazar: true }, 'clave-mala-otra-vez');
    const ficha = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(302);
    const vistosAntes = m.real.vistos.length;
    await m.volver(m.c1, m.p1, 'a', m.host);
    expect(m.puerta.contexto.sesiones.restanteRechazo(m.p1, 'a')).toBeGreaterThan(0);
    expect((await m.c1.pedir(`https://${m.host}/`)).estado).toBe(502);
    expect(m.real.vistos.length).toBe(vistosAntes);
    expect(logins(m)).toBe(1);
  });

  it('la salida de la propia persona no borra la espera por un rechazo', async () => {
    const m = await montar({}, 'clave-que-no-sirve');
    const ficha = await fichaDe(m.c1, m.host);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(200);
    await hasta(() => m.agente.avisos.some((a) => a.clase === 'entrada-fallida'));
    const ses = m.puerta.contexto.sesiones;
    expect(ses.restanteRechazo(m.p1, 'a')).toBeGreaterThan(0);
    ses.cerrar(m.p1, 'a', { conservaEspera: true });
    expect(ses.restanteRechazo(m.p1, 'a')).toBeGreaterThan(0);
    const vistosAntes = m.real.vistos.length;
    await m.volver(m.c1, m.p1, 'a', m.host);
    expect((await m.c1.pedir(`https://${m.host}/`)).estado).toBe(502);
    expect(m.real.vistos.length).toBe(vistosAntes);
  });

  it('la pagina de entrada con ficha no se sirve desde cache: sin validadores hacia el sistema y no-store hacia el navegador', async () => {
    const m = await montar({ cache: true });
    const r = await m.c1.pedir(`https://${m.host}/`, { cabeceras: { 'if-none-match': '"v1"', 'if-modified-since': 'Mon, 01 Jan 2024 00:00:00 GMT' } });
    expect(r.estado).toBe(200);
    expect(configDe(r).entrada?.ficha).toMatch(FICHA);
    const visto = m.real.vistos.find((v) => v.metodo === 'GET' && v.ruta === '/')!;
    expect(visto.cabeceras['if-none-match']).toBeUndefined();
    expect(visto.cabeceras['if-modified-since']).toBeUndefined();
    expect(r.cabeceras['cache-control']).toBe('no-store');
    for (const h of ['etag', 'last-modified', 'expires']) expect(r.cabeceras[h], h).toBeUndefined();
    // y con ella se entra
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${configDe(r).entrada!.ficha}`)).estado).toBe(302);
  });

  it('un sistema que no pone cookie HttpOnly al entrar (PHP): la persona queda dentro sin aviso; sin mas fichas, el campo de clave se bloquea y el corte sale del sistema real', async () => {
    const m = await montar({ php: true }, CLAVE, { reglas: REGLAS_SALIR });
    const ficha = await fichaDe(m.c1, m.host);
    const id = m.c1.cookie(m.host, 'PHPSESSID');
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    const r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
    expect(r.estado).toBe(302);
    expect(m.real.dentro!(id!)).toBe(true);
    const dentro = await m.c1.pedir(new URL(String(r.cabeceras.location), `https://${m.host}/`).href);
    expect(dentro.texto).toContain('Dentro del panel php');
    // la pagina de dentro trae un campo de clave: ni ficha ni clave para el
    expect(configDe(dentro).entrada).toBeUndefined();
    const confirmar = await enviar(m.c1, m.host, 'clave=cualquiera', FORM, '/dentro/confirmar');
    expect(confirmar.estado).toBe(403);
    expect(m.real.vistos.some((v) => v.ruta === '/dentro/confirmar')).toBe(false);
    await espera(100);
    expect(m.agente.avisos.some((a) => a.clase === 'entrada-fallida')).toBe(false);
    const entradas = readFileSync(m.registro, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.evento === 'entrada');
    expect(entradas.map((l) => l.motivo)).toEqual(['ok']);
    // el corte sale del sistema real con la cookie que la persona tambien tenia
    m.agente.cortar(m.p1, 'a');
    await hasta(() => !m.real.dentro!(id!));
    expect(m.real.vistos.some((v) => v.ruta === '/salir' && String(v.cabeceras.cookie).includes(id!))).toBe(true);
  });

  it('una sola ficha por sesion: con la clave rechazada, la otra ficha viva no sale y el corte igual intenta la salida real', async () => {
    const m = await montar({ php: true }, 'clave-mala', { reglas: REGLAS_SALIR });
    const f1 = await fichaDe(m.c1, m.host);
    const f2 = await fichaDe(m.c1, m.host);
    const id = m.c1.cookie(m.host, 'PHPSESSID')!;
    const r = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f1}`);
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('Usuario o clave incorrectos.');
    expect(configDe(r).entrada).toBeUndefined();
    await hasta(() => m.agente.avisos.some((a) => a.clase === 'entrada-fallida' && a.idSistema === 'a'));
    const otra = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${f2}`);
    expect(otra.estado).toBe(403);
    expect(logins(m)).toBe(1);
    // la sesion pudo quedar dentro: el corte intenta salir con todo lo que la puerta sabe de ella
    m.agente.cortar(m.p1, 'a');
    await hasta(() => m.real.vistos.some((v) => v.ruta === '/salir' && String(v.cabeceras.cookie).includes(id)));
  });

  it('sin jornada: faltaJornada al abrir el sistema y al enviar, y el sistema no recibe la clave', async () => {
    const m = await montar();
    m.agente.jornada.delete('a');
    const r = await m.c1.pedir(`https://${m.host}/`);
    expect(r.estado).toBe(503);
    expect(r.texto).toContain('Falta el permiso de hoy');
    expect(m.real.vistos.length).toBe(0);
    m.agente.jornada.add('a');
    const ficha = await fichaDe(m.c1, m.host);
    m.agente.jornada.delete('a');
    const e = await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`);
    expect(e.estado).toBe(503);
    expect(e.texto).toContain('Falta el permiso de hoy');
    expect(logins(m)).toBe(0);
  });

  it('una ficha despues de los primeros 256 KiB (lo que pasa en flujo) no sale ni a medias: 403 y queda gastada', async () => {
    const m = await montar();
    const ficha = await fichaDe(m.c1, m.host);
    const cuerpo = Buffer.from(`a=${'x'.repeat(300 * 1024)}&clave=${ficha}&b=${'y'.repeat(64 * 1024)}`);
    const r = await m.c1.pedir(`https://${m.host}/eco`, { metodo: 'POST', cuerpo: Readable.from([cuerpo.subarray(0, 100_000), cuerpo.subarray(100_000)]), cabeceras: { 'content-type': FORM } });
    expect(r.estado).toBe(403);
    expect(m.real.vistos.some((v) => v.cuerpo.toString('latin1').includes('sys-fi'))).toBe(false);
    expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(403);
    expect(logins(m)).toBe(0);
  });

  it('JSON y multipart a traves de la puerta', async () => {
    const m = await montar();
    const f1 = await fichaDe(m.c1, m.host);
    const j = await enviar(m.c1, m.host, JSON.stringify({ usuario: USUARIO, clave: f1 }), 'application/json', '/eco');
    expect(j.estado).toBe(200);
    expect(JSON.parse(m.real.vistos.find((v) => v.ruta === '/eco')!.cuerpo.toString())).toEqual({ usuario: USUARIO, clave: CLAVE });
    expect(j.texto).not.toContain(CLAVE);
  });

  it('la clave solo sale hacia el origen exacto de inicio: un envio con ficha a otro origen del sistema da 403', async () => {
    const otro = await panelClasico();
    try {
      const m = await montar({}, CLAVE);
      // otro puerto del mismo host: el mismo dominio registrable, otro origen
      const h = m.puerta.origenes.hostDe('a', new URL(otro.url).origin);
      expect(h).not.toBeNull();
      const vf = m.agente.firmarVale({ host: h!, idPersona: m.p1, idSistema: 'a', ip: IP, tope: Date.now() + 8 * 3600_000 });
      expect((await m.c1.pedir(`https://${h}/__puerta/canjear?vf=${vf}&volver=%2F`)).estado).toBe(302);
      const ficha = await fichaDe(m.c1, m.host);
      expect((await enviar(m.c1, h!, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(403);
      expect(otro.vistos.filter((v) => v.metodo === 'POST').length).toBe(0);
      // y quedo gastada
      expect((await enviar(m.c1, m.host, `usuario=${USUARIO}&clave=${ficha}`)).estado).toBe(403);
    } finally {
      await otro.cerrar();
    }
  });
});
