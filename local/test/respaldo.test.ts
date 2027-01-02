// El agente ante el relevo: registro con prueba, respaldo de sus telefonos y depositos firmados. Relevo real en un puerto
// al azar, detras de un espia que anota cada pedido y puede contestar en su lugar.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u, firmar, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import { CABECERA_DE } from '../../relevo/src/autorizar.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import { agenteDePrueba, codigoDeAlta, cuerpoDeAlta, duenoP256, pedirFirmado, telefonoDePrueba, type Dueno } from '../../relevo/test/ayuda.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { pedir, type Pedido } from '../src/protocolo.js';
import { bytesFirmaRelevo, cargarDispositivo, ClienteRelevo, ErrorLista, ErrorRelevo, type Dispositivo, type ListaRespaldo } from '../src/relevo-cliente.js';
import { buzonDe, leerTelefonos, type TelefonoGuardado } from '../src/telefonos.js';
import { TOPES_PRUEBA } from './fijos/telefono.js';

// cada espera por condicion (`hasta`) falla sola a los 8 s, diciendo que no se cumplio; con el servidor cargado, las escrituras
// con fsync de una prueba pasan de los 5 s de siempre
vi.setConfig({ testTimeout: 20_000 });

const dormir = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

async function hasta(f: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (await f()) return;
    await dormir(20);
  }
  throw new Error('no se cumplio a tiempo');
}

// ---------- relevo real detras de un espia ----------

type Anotado = { metodo: string; ruta: string; cabeceras: IncomingHttpHeaders; cuerpo: string; estado: number };
type Respuesta = { estado: number; cuerpo?: unknown };

class Espia {
  base = '';
  readonly dir = mkdtempSync(join(tmpdir(), 'santo-respaldo-relevo-'));
  readonly pedidos: Anotado[] = [];
  /** si devuelve algo, se contesta eso y el relevo no se entera */
  enLugar: ((p: { metodo: string; ruta: string; n: number }) => Respuesta | undefined | Promise<Respuesta | undefined>) | undefined;
  /** reloj del relevo respecto al de verdad */
  desfase = 0;
  private destino = '';
  private relevo: { cerrar(): Promise<void> } | undefined;
  private srv: Server | undefined;

  async abrir(): Promise<void> {
    await this.levantar();
    const srv = createServer((req, res) => {
      const trozos: Buffer[] = [];
      req.on('data', (t: Buffer) => trozos.push(t));
      req.on('end', () => {
        const contestar = async (): Promise<void> => {
          const metodo = req.method ?? '';
          const ruta = (req.url ?? '').split('?')[0]!;
          const cuerpo = Buffer.concat(trozos);
          const p: Anotado = { metodo, ruta, cabeceras: req.headers, cuerpo: cuerpo.toString('utf8'), estado: 0 };
          this.pedidos.push(p);
          const propia = await this.enLugar?.({ metodo, ruta, n: this.de(metodo, ruta).length });
          if (propia) {
            p.estado = propia.estado;
            res.writeHead(propia.estado, { 'content-type': 'application/json' });
            res.end(propia.cuerpo === undefined ? undefined : JSON.stringify(propia.cuerpo));
            return;
          }
          const corte = new AbortController();
          res.on('close', () => corte.abort());
          const cabeceras = Object.fromEntries(
            Object.entries(req.headers).filter((e): e is [string, string] => typeof e[1] === 'string' && /^(content-type|x-santo-)/.test(e[0])),
          );
          const r = await fetch(this.destino + req.url, { method: metodo, headers: cabeceras, signal: corte.signal, ...(cuerpo.length > 0 ? { body: cuerpo } : {}) });
          const texto = await r.text();
          p.estado = r.status;
          res.writeHead(r.status, { 'content-type': 'application/json' });
          res.end(texto);
        };
        contestar().catch(() => res.destroy());
      });
    });
    this.srv = srv;
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    this.base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  }

  private async levantar(): Promise<void> {
    for (let intento = 0; ; intento++) {
      const puerto = 20000 + Math.floor(Math.random() * 20000);
      const r = crearRelevo({ datos: join(this.dir, 'buzones.json'), puerto, dirPwa: this.dir, topes: TOPES_PRUEBA, reloj: () => Date.now() + this.desfase });
      try {
        await r.escuchar();
        this.relevo = r;
        this.destino = `http://127.0.0.1:${puerto}`;
        return;
      } catch (e) {
        if (intento > 5) throw e;
      }
    }
  }

  /** Lo apaga, borra esos archivos suyos y lo enciende otra vez. */
  async reiniciar(...sin: string[]): Promise<void> {
    await this.relevo?.cerrar();
    for (const f of sin) rmSync(join(this.dir, f));
    await this.levantar();
  }

  async cerrar(): Promise<void> {
    const srv = this.srv!;
    await new Promise<void>((res) => {
      srv.close(() => res());
      srv.closeAllConnections();
    });
    await this.relevo?.cerrar();
    rmSync(this.dir, { recursive: true, force: true });
  }

  de(metodo: string, ruta: string): Anotado[] {
    return this.pedidos.filter((p) => p.metodo === metodo && p.ruta === ruta);
  }

  /** Las altas de agente, con su cuerpo leido. */
  registros(): Array<{ id: string; prueba?: unknown; alta?: string }> {
    return this.de('POST', '/api/buzon').map((p) => JSON.parse(p.cuerpo) as { id: string; tipo: string; prueba?: unknown; alta?: string }).filter((j) => j.tipo === 'ed25519');
  }

  puts(id: string): Anotado[] {
    return this.de('PUT', `/api/buzon/${id}/telefonos`);
  }

  depositos(id: string): Anotado[] {
    return this.de('POST', `/api/buzon/${id}/mensajes`);
  }

  /** Lo que el relevo tiene anotado de un agente. */
  agente(id: string): { probado: boolean; telefonos: string[]; sesiones: unknown[] } | undefined {
    const j = JSON.parse(readFileSync(join(this.dir, 'agentes.json'), 'utf8')) as { agentes: Record<string, never> };
    return j.agentes[id];
  }

  codigo(): string {
    return codigoDeAlta(this.dir, Date.now() + this.desfase);
  }

  private ultimo = 0;
  /** El relevo sin pasar por el espia: lo que se le pide asi no se anota. */
  directo() {
    return { base: this.destino, dir: this.dir, ts: () => (this.ultimo = Math.max(Date.now() + this.desfase, this.ultimo + 1)) };
  }

  /** Un agente que ya habia entrado, con esos telefonos en su lista. No queda anotado. */
  async conocido(d: Dispositivo, telefonos: string[]): Promise<void> {
    const s = this.directo();
    const dueno: Dueno = {
      tipo: 'ed25519', publica: b64u(d.firma.publica),
      firmar: async (m, ruta, ts, c = '') => `${ts}.${b64u(firmar(d.firma.privada, bytesFirmaRelevo(m, ruta, ts, new TextEncoder().encode(c))))}`,
    };
    const cuerpo = await cuerpoDeAlta(s, { id: d.buzon, par: d.parAgente, d: dueno }, this.codigo());
    expect((await pedirFirmado(s, dueno, 'POST', '/api/buzon', cuerpo)).status).toBe(201);
    expect((await pedirFirmado(s, dueno, 'PUT', `/api/buzon/${d.buzon}/telefonos`, { telefonos, sesiones: [] })).status).toBe(204);
    // la proxima lista tiene que llevar una hora mayor
    await dormir(5);
  }
}

// ---------- telefonos ----------

/** Un telefono que solo sabe registrar su buzon derivado, leerlo y dejarle algo a su agente. */
async function telefono(agente: string) {
  const dueno = await duenoP256();
  const id = idBuzonTelefono(deB64u(dueno.publica));
  let ts = 0;
  const s = () => ({ base: espia.base, ts: () => (ts = Math.max(Date.now(), ts + 1)) + espia.desfase });
  return {
    dueno,
    id,
    registrar: async (): Promise<number> => (await pedirFirmado(s(), dueno, 'POST', '/api/buzon', { id, tipo: 'p256', publica: dueno.publica, agente })).status,
    dejar: async (cuerpo: unknown): Promise<number> =>
      (await pedirFirmado(s(), dueno, 'POST', `/api/buzon/${agente}/mensajes`, { cuerpo }, { cabeceras: { [CABECERA_DE]: id } })).status,
    async leer(): Promise<Array<{ t?: string }>> {
      const r = await pedirFirmado(s(), dueno, 'GET', `/api/buzon/${id}/mensajes`, '', { query: '?acuse=1' });
      expect(r.status).toBe(200);
      return ((await r.json()) as { mensajes: Array<{ cuerpo: { t?: string } }> }).mensajes.map((m) => m.cuerpo);
    },
  };
}

let espia: Espia;
let dir: string;

beforeEach(async () => {
  espia = new Espia();
  await espia.abrir();
  dir = mkdtempSync(join(tmpdir(), 'santo-respaldo-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await espia.cerrar();
  rmSync(dir, { recursive: true, force: true });
});

const falla = async (p: Promise<unknown>): Promise<ErrorRelevo> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(ErrorRelevo);
  return e as ErrorRelevo;
};

describe('cliente del relevo: registro, respaldo y firma', () => {
  let disp: Dispositivo;
  let lista: ListaRespaldo | null;
  const rutaAlta = () => join(dir, 'alta.codigo');
  const cliente = (reloj?: () => number, esperas: readonly number[] = [10, 10]) =>
    new ClienteRelevo(espia.base, disp, reloj, esperas, { lista: () => lista, rutaAlta: rutaAlta() });

  beforeEach(async () => {
    disp = await cargarDispositivo(join(dir, 'dispositivo.json'));
    lista = { telefonos: [], sesiones: [] };
    writeFileSync(rutaAlta(), espia.codigo(), { mode: 0o600 });
  });

  /** Un telefono en la lista y con su buzon en el relevo, que ya conocia al agente de antes. */
  const conectado = async () => {
    const t = await telefono(disp.buzon);
    lista!.telefonos.push(t.dueno.publica);
    await espia.conocido(disp, lista!.telefonos);
    expect(await t.registrar()).toBe(201);
    return t;
  };

  it('se registra con prueba y codigo, borra el archivo tras el 201 y manda telefonos y sesiones', async () => {
    const codigo = espia.codigo();
    writeFileSync(rutaAlta(), `${codigo}\n`, { mode: 0o600 });
    const t = await telefono(disp.buzon);
    lista!.telefonos.push(t.dueno.publica);
    lista!.sesiones.push({ id: b64u(azar(16)), dura: 600 });
    const c = cliente();
    expect(c.pendiente).toBe(false);
    await c.preparar();
    expect(await t.registrar()).toBe(201);
    expect(espia.registros()).toMatchObject([{ id: disp.buzon, alta: codigo, prueba: { enc: expect.any(String), ct: expect.any(String) } }]);
    expect(existsSync(rutaAlta())).toBe(false);
    expect(espia.agente(disp.buzon)).toMatchObject({ probado: true, telefonos: [t.dueno.publica], sesiones: [{ id: lista!.sesiones[0]!.id }] });
    expect(c.pendiente).toBe(false);
    // sin nada pendiente no vuelve a hablar
    const van = espia.pedidos.length;
    await c.preparar();
    expect(espia.pedidos).toHaveLength(van);
  });

  it('con un codigo que no sirve falla, conserva el archivo y el mensaje dice que hacer', async () => {
    const malo = b64u(azar(16));
    writeFileSync(rutaAlta(), malo, { mode: 0o600 });
    const c = cliente();
    const e = await falla(c.preparar());
    expect([e.estado, e.codigo]).toEqual([403, 'alta-cerrada']);
    expect(e.message).toBe('Falta dar de alta este servidor. Para arreglarlo, vuelve a correr instalar.sh como administrador de este servidor.');
    expect(readFileSync(rutaAlta(), 'utf8')).toBe(malo);
    expect(c.pendiente).toBe(true);
    expect(espia.registros()).toHaveLength(1);
    // un codigo nuevo se toma en el intento siguiente
    writeFileSync(rutaAlta(), espia.codigo(), { mode: 0o600 });
    await c.preparar();
    expect(c.pendiente).toBe(false);
    expect(existsSync(rutaAlta())).toBe(false);
  });

  it('lo que deja va firmado y nombra a su buzon', async () => {
    const t = await conectado();
    await cliente().mandar(t.id, { t: 'estado' });
    expect(espia.depositos(t.id)).toHaveLength(1);
    expect(espia.depositos(t.id)[0]!.cabeceras).toMatchObject({ 'x-santo-de': disp.buzon, 'x-santo-firma': expect.stringMatching(/^\d+\.[\w-]{86}$/) });
    expect(await t.leer()).toEqual([{ t: 'estado' }]);
  });

  it('diez envios a la vez comparten un registro y un respaldo, tambien al rehacerse; con el reloj quieto no se repite una firma', async () => {
    const t = await conectado();
    const quieto = Date.now();
    const c = cliente(() => quieto);
    const diez = () => Promise.all(Array.from({ length: 10 }, () => c.mandar(t.id, { t: 'estado' })));
    await diez();
    expect(espia.registros()).toHaveLength(1);
    expect(espia.puts(disp.buzon)).toHaveLength(1);
    expect(await t.leer()).toHaveLength(10);

    await espia.reiniciar('buzones.json');
    expect(await t.registrar()).toBe(201);
    await diez();
    expect(espia.registros()).toHaveLength(2);
    expect(espia.puts(disp.buzon)).toHaveLength(2);
    expect(await t.leer()).toHaveLength(10);
  });

  it('un cambio durante el vuelo sale en otro PUT, de uno en uno', async () => {
    const c = cliente();
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    let dentro = 0;
    let juntos = 0;
    espia.enLugar = async ({ metodo, n }) => {
      if (metodo !== 'PUT') return undefined;
      juntos = Math.max(juntos, ++dentro);
      if (n === 1) await suelto;
      dentro--;
      return undefined;
    };
    const p = c.preparar();
    await hasta(() => espia.puts(disp.buzon).length === 1);
    const t = await duenoP256();
    lista!.telefonos.push(t.publica);
    c.pedirRespaldo();
    const q = c.preparar();
    soltar();
    await Promise.all([p, q]);
    expect(espia.puts(disp.buzon)).toHaveLength(2);
    expect(juntos).toBe(1);
    expect(espia.agente(disp.buzon)!.telefonos).toEqual([t.publica]);
  });

  it.each([401, 403])('%i al mandar: registra, respalda y repite una vez', async (estado) => {
    const t = await conectado();
    const c = cliente();
    await c.preparar();
    espia.enLugar = ({ ruta, n }) => (ruta === `/api/buzon/${t.id}/mensajes` && n === 1 ? { estado, cuerpo: { codigo: 'firma' } } : undefined);
    await c.mandar(t.id, { t: 'estado' });
    expect(espia.registros()).toHaveLength(2);
    expect(espia.puts(disp.buzon)).toHaveLength(2);
    expect(espia.depositos(t.id).map((p) => p.estado)).toEqual([estado, 202]);

    espia.enLugar = ({ ruta }) => (ruta === `/api/buzon/${t.id}/mensajes` ? { estado, cuerpo: { codigo: 'sin-respaldo' } } : undefined);
    const e = await falla(c.mandar(t.id, { t: 'estado' }));
    expect([e.estado, e.codigo, e.quizaLlego]).toEqual([estado, 'sin-respaldo', false]);
    expect(espia.registros()).toHaveLength(3);
    expect(espia.depositos(t.id)).toHaveLength(4);
  });

  it('404 falla solo ese envio, sin registrarse otra vez', async () => {
    const t = await conectado();
    const c = cliente();
    const muerto = await telefono(disp.buzon);
    const e = await falla(c.mandar(muerto.id, { t: 'estado' }));
    expect([e.estado, e.codigo]).toEqual([404, 'no-existe']);
    await c.mandar(t.id, { t: 'estado' });
    expect(espia.registros()).toHaveLength(1);
  });

  it('sin `lista` no se registra, y un 401 falla sin reintento', async () => {
    const t = await telefonoDePrueba(espia.directo(), await agenteDePrueba(espia.directo()));
    const e = await falla(new ClienteRelevo(espia.base, disp).mandar(t.id, { t: 'estado' }));
    expect(e.estado).toBe(401);
    expect(espia.registros()).toHaveLength(0);
    expect(espia.depositos(t.id)).toHaveLength(1);
  });

  it('403 prueba pide otra llave del relevo y repite, una vez', async () => {
    const ajena = b64u(azar(32));
    espia.enLugar = ({ ruta, n }) => (ruta === '/api/relevo' && n === 1 ? { estado: 200, cuerpo: { v: 2, pk: ajena } } : undefined);
    await cliente().preparar();
    expect(espia.de('POST', '/api/buzon').map((p) => p.estado)).toEqual([403, 201]);
    expect(espia.agente(disp.buzon)!.probado).toBe(true);

    espia.enLugar = ({ ruta }) => (ruta === '/api/relevo' ? { estado: 200, cuerpo: { v: 2, pk: ajena } } : undefined);
    const e = await falla(cliente().preparar());
    expect([e.estado, e.codigo]).toEqual([403, 'prueba']);
    expect(espia.registros()).toHaveLength(4);
  });

  it('409 viejo (reloj atrasado): el agente escribe igual, no insiste, y repite la lista actual con otro ts cuando se la piden', async () => {
    await espia.cerrar();
    espia = new Espia();
    espia.desfase = 60_000;
    await espia.abrir(); // empieza sin lista de agentes: no toma ninguna de antes de esta hora
    const t = await conectado();
    let adelanto = 0;
    const c = cliente(() => Date.now() + adelanto);
    const e = await falla(c.preparar());
    expect(e).toBeInstanceOf(ErrorLista);
    expect([e.estado, e.codigo]).toEqual([409, 'viejo']);
    await falla(c.preparar());
    for (let i = 0; i < 5; i++) await c.mandar(t.id, { t: 'estado' });
    expect(espia.puts(disp.buzon)).toHaveLength(1);
    expect(espia.registros()).toHaveLength(1);
    expect(c.pendiente).toBe(true);

    const otro = await duenoP256();
    lista!.telefonos.push(otro.publica);
    adelanto = 61_000;
    c.pedirRespaldo();
    await c.preparar();
    expect(c.pendiente).toBe(false);
    expect(espia.agente(disp.buzon)!.telefonos).toEqual([t.dueno.publica, otro.publica]);
    const ts = espia.puts(disp.buzon).map((p) => Number(String(p.cabeceras['x-santo-firma']).split('.')[0]));
    expect(ts).toHaveLength(2);
    expect(ts[1]).toBeGreaterThan(ts[0]!);
  });

  it('si la lista no se pudo leer, se registra, no manda ninguna y sigue pendiente', async () => {
    lista = null;
    const c = cliente();
    await c.preparar();
    await c.preparar();
    expect(espia.registros()).toHaveLength(1);
    expect(espia.puts(disp.buzon)).toHaveLength(0);
    expect(c.pendiente).toBe(true);
    lista = { telefonos: [], sesiones: [] };
    await c.preparar();
    expect(espia.puts(disp.buzon)).toHaveLength(1);
    expect(c.pendiente).toBe(false);
  });

  it.each([['ritmo', { codigo: 'ritmo' }], ['sin codigo', undefined]])('429 %s reintenta con firma nueva', async (_n, cuerpo) => {
    const t = await conectado();
    espia.enLugar = ({ ruta, n }) => (ruta === `/api/buzon/${t.id}/mensajes` && n <= 2 ? { estado: 429, cuerpo } : undefined);
    const quieto = Date.now();
    await cliente(() => quieto).mandar(t.id, { t: 'estado' });
    const van = espia.depositos(t.id);
    expect(van.map((p) => p.estado)).toEqual([429, 429, 202]);
    expect(new Set(van.map((p) => p.cuerpo)).size).toBe(1);
    expect(new Set(van.map((p) => p.cabeceras['x-santo-firma'])).size).toBe(3);
  });

  it.each(['lleno', 'cupo'])('429 %s falla enseguida', async (codigo) => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = await conectado();
    espia.enLugar = ({ ruta }) => (ruta === `/api/buzon/${t.id}/mensajes` ? { estado: 429, cuerpo: { codigo } } : undefined);
    const e = await falla(cliente().mandar(t.id, { t: 'estado' }));
    expect([e.estado, e.codigo]).toEqual([429, codigo]);
    expect(espia.depositos(t.id)).toHaveLength(1);
    expect(errores).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['la ruta no existe', '/api/relevo', { estado: 404, cuerpo: { error: 'No encontrado.' } }],
    ['la llave viene con v 1', '/api/relevo', { estado: 200, cuerpo: { v: 1, pk: b64u(azar(32)) } }],
    ['la llave no tiene su largo', '/api/relevo', { estado: 200, cuerpo: { v: 2, pk: 'AA' } }],
    ['el 201 no trae v', '/api/buzon', { estado: 201, cuerpo: { ok: true } }],
  ])('sin v 2 el relevo no esta disponible: %s', async (_n, donde, respuesta) => {
    writeFileSync(rutaAlta(), espia.codigo(), { mode: 0o600 });
    espia.enLugar = ({ ruta }) => (ruta === donde ? respuesta : undefined);
    const c = cliente();
    const e = await falla(c.preparar());
    expect([e.estado, e.message]).toEqual([0, 'No se pudo hablar con el relevo.']);
    expect(c.registrado).toBe(false);
    expect(existsSync(rutaAlta())).toBe(true);
    expect(espia.puts(disp.buzon)).toHaveLength(0);
  });

  it('si el reloj retrocede 10 minutos, sigue entregando', async () => {
    const t = await conectado();
    let adelanto = 0;
    espia.desfase = 600_000;
    const c = cliente(() => Date.now() + 600_000 + adelanto);
    await c.mandar(t.id, { t: 'estado' });
    espia.desfase = 0;
    adelanto = -600_000;
    await c.mandar(t.id, { t: 'estado' });
    expect(espia.depositos(t.id).map((p) => p.estado)).toEqual([202, 202]);
    expect(espia.registros()).toHaveLength(1);
  });

  it('un retroceso corto no repite ni baja la hora de las firmas', async () => {
    const t = await conectado();
    let reloj = Date.now();
    const c = cliente(() => reloj);
    await c.mandar(t.id, { t: 'estado' });
    reloj -= 30_000;
    await c.mandar(t.id, { t: 'estado' });
    const [a, b] = espia.depositos(t.id).map((p) => Number(String(p.cabeceras['x-santo-firma']).split('.')[0]));
    expect(b).toBe(a! + 1);
  });

  it.each([401, 403])('%i al mandar la lista: se registra otra vez y la repite, una sola vez', async (estado) => {
    espia.enLugar = ({ metodo, n }) => (metodo === 'PUT' && n === 1 ? { estado, cuerpo: { codigo: 'firma' } } : undefined);
    const c = cliente();
    await c.preparar();
    expect(espia.registros()).toHaveLength(2);
    expect(espia.puts(disp.buzon).map((p) => p.estado)).toEqual([estado, 204]);

    // siempre (el tope del espia es para que, sin la guarda, la prueba termine)
    espia.enLugar = ({ metodo, n }) => (metodo === 'PUT' && n <= 10 ? { estado, cuerpo: { codigo: 'firma' } } : undefined);
    c.pedirRespaldo();
    const e = await falla(c.preparar());
    expect(e).not.toBeInstanceOf(ErrorLista);
    expect([e.estado, e.codigo]).toEqual([estado, 'firma']);
    expect(espia.registros()).toHaveLength(3);
    expect(espia.puts(disp.buzon)).toHaveLength(4);
  });

  it('un 5xx al mandar la lista no es una lista rechazada: el envio falla y el siguiente la repite', async () => {
    const t = await conectado();
    espia.enLugar = ({ metodo, n }) => (metodo === 'PUT' && n === 1 ? { estado: 503, cuerpo: { codigo: 'lleno-total' } } : undefined);
    const c = cliente();
    const e = await falla(c.mandar(t.id, { t: 'estado' }));
    expect(e).not.toBeInstanceOf(ErrorLista);
    expect([e.estado, e.quizaLlego]).toEqual([503, false]);
    expect(espia.depositos(t.id)).toHaveLength(0);
    await c.mandar(t.id, { t: 'estado' });
    expect(espia.puts(disp.buzon)).toHaveLength(2);
  });

  it('si lo olvidan mientras se registra, se registra otra vez', async () => {
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    espia.enLugar = async ({ metodo, ruta, n }) => {
      if (metodo === 'POST' && ruta === '/api/buzon' && n === 1) await suelto;
      return undefined;
    };
    const c = cliente();
    const p = c.preparar();
    await hasta(() => espia.registros().length === 1);
    c.olvidarRegistro();
    soltar();
    await p;
    expect(espia.registros()).toHaveLength(2);
    expect(c.pendiente).toBe(false);
  });

  it('si la lista cambia mientras el relevo la rechaza, manda la nueva', async () => {
    let soltar!: () => void;
    const suelto = new Promise<void>((res) => (soltar = res));
    espia.enLugar = async ({ metodo, n }) => {
      if (metodo !== 'PUT' || n > 1) return undefined;
      await suelto;
      return { estado: 409, cuerpo: { codigo: 'viejo' } };
    };
    const c = cliente();
    const p = c.preparar();
    await hasta(() => espia.puts(disp.buzon).length === 1);
    const t = await duenoP256();
    lista!.telefonos.push(t.publica);
    c.pedirRespaldo();
    soltar();
    await p;
    expect(espia.agente(disp.buzon)!.telefonos).toEqual([t.publica]);
  });

  it.each(['uno\ndos', 'x'.repeat(33), 'AAA', 7])('un `codigo` que no es una palabra no llega al registro del servicio (%#)', async (codigo) => {
    espia.enLugar = ({ ruta }) => (ruta === '/api/buzon' ? { estado: 403, cuerpo: { codigo } } : undefined);
    const e = await falla(cliente().preparar());
    expect(e.codigo).toBeUndefined();
    expect(e.message).toBe('El relevo respondió 403.');
  });

  it('si se corta el registro, el mensaje no salio: quizaLlego es false', async () => {
    const t = await conectado();
    espia.enLugar = ({ ruta }) => {
      if (ruta === '/api/buzon') throw new Error('corte');
      return undefined;
    };
    const c = cliente();
    expect((await falla(c.preparar())).quizaLlego).toBe(true);
    expect((await falla(c.mandar(t.id, { t: 'solicitud' }))).quizaLlego).toBe(false);
    expect(espia.depositos(t.id)).toHaveLength(0);
  });
});

describe('buzonDe', () => {
  it('sale de la llave y nunca del buzonTel guardado; sin una llave P-256 lanza', async () => {
    const { publica } = await duenoP256();
    const t = { pkLecturaP256: publica, buzonTel: 'deAntes' } as TelefonoGuardado;
    expect(buzonDe(t)).toBe(idBuzonTelefono(deB64u(publica)));
    expect(() => buzonDe({ ...t, pkLecturaP256: 'AA' })).toThrow();
  });
});

describe('leerTelefonos', () => {
  it('solo un archivo que no existe es una lista vacia; uno que no se alcanza lanza', () => {
    expect(leerTelefonos(join(dir, 'telefonos.json'))).toEqual([]);
    writeFileSync(join(dir, 'archivo'), '[]');
    expect(() => leerTelefonos(join(dir, 'archivo', 'telefonos.json'))).toThrow();
    expect(() => leerTelefonos(dir)).toThrow();
  });
});

// ---------- agente ----------

const FRASE = 'frase de prueba larga';
const DIA = 86_400_000;

describe('el agente ante el relevo', () => {
  let r: ConstructorParameters<typeof Agente>[0]['rutas'];
  let agente: Agente | undefined;
  let ahora: number;
  let errores: ReturnType<typeof vi.spyOn>;
  const noUsado = async () => 99;
  const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

  beforeEach(() => {
    opcionesArgon.m = 1024;
    ahora = Date.now();
    errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // la revision de cada 30 s se adelanta a mano
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    r = {
      estado: dir,
      boveda: join(dir, 'boveda.syb'),
      registro: join(dir, 'registro.jsonl'),
      socket: join(dir, 'agente.sock'),
      dispositivo: join(dir, 'dispositivo.json'),
      telefonos: join(dir, 'telefonos.json'),
      relevo: espia.base,
    };
  });

  afterEach(async () => {
    await agente?.cerrar();
    agente = undefined;
    vi.useRealTimers();
  });

  /** Con un codigo de alta si el relevo todavia no lo admitio; `sinCodigo`, tal como este la carpeta. */
  const arrancar = async (o: { sinCodigo?: boolean } = {}) => {
    if (!o.sinCodigo && !espia.agente(await buzon())) writeFileSync(join(dir, 'alta.codigo'), espia.codigo(), { mode: 0o600 });
    agente = new Agente({ rutas: r, reloj: () => ahora, ejecutores });
    await agente.escuchar();
  };
  const revision = () => vi.advanceTimersByTime(30_000);
  const op = (p: Record<string, unknown>) => pedir(r.socket, p as Pedido);
  const buzon = async () => (await cargarDispositivo(r.dispositivo)).buzon;
  const fallosRelevo = () => errores.mock.calls.filter((c: unknown[]) => c[0] === 'agente: relevo:');

  /** Un telefono ya emparejado, de los de antes: su `buzonTel` guardado es un id al azar que el relevo no conoce. */
  async function guardado(id: string) {
    const t = await telefono(await buzon());
    const lectura = await hpkeNuevo();
    const fila: TelefonoGuardado = {
      id, nombre: id, credId: 'AA', spki: 'AA', contador: 0, pkLecturaX25519: b64u(lectura.publica), pkLecturaP256: t.dueno.publica,
      pkEntregaX25519: b64u(lectura.publica), buzonTel: b64u(azar(16)), creado: '2026-12-20T12:00:00.000Z',
    };
    return { ...t, fila };
  }
  const escribir = (...filas: TelefonoGuardado[]) => writeFileSync(r.telefonos, JSON.stringify(filas), { mode: 0o600 });
  const respaldados = async () => espia.agente(await buzon())?.telefonos;
  const alDia = async (telefonos: string[], puts: number) => {
    await hasta(async () => espia.puts(await buzon()).filter((p) => p.estado === 204).length === puts);
    expect(await respaldados()).toEqual(telefonos);
  };

  it('al arrancar con telefonos y la boveda cerrada, registra y respalda', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    await alDia([t.dueno.publica], 1);
    expect(espia.registros()).toHaveLength(1);
    expect(espia.registros()[0]!.prueba).toBeDefined();
    // la boveda sigue cerrada: no escucha su buzon
    expect(espia.de('GET', `/api/buzon/${await buzon()}/mensajes`)).toHaveLength(0);
    // y una revision sin nada pendiente no habla
    const van = espia.pedidos.length;
    revision();
    await dormir(100);
    expect(espia.pedidos).toHaveLength(van);
  });

  it('con un codigo de alta y sin telefonos tambien se registra, y borra el archivo tras el 201', async () => {
    const codigo = espia.codigo();
    writeFileSync(join(dir, 'alta.codigo'), codigo, { mode: 0o600 });
    await arrancar({ sinCodigo: true });
    await alDia([], 1);
    expect(espia.registros()).toMatchObject([{ alta: codigo }]);
    expect(existsSync(join(dir, 'alta.codigo'))).toBe(false);
  });

  it('si el alta falla el archivo queda, se repite en la revision y el registro del servicio lo dice una vez', async () => {
    writeFileSync(join(dir, 'alta.codigo'), b64u(azar(16)), { mode: 0o600 });
    await arrancar({ sinCodigo: true });
    await hasta(() => fallosRelevo().length === 1);
    expect(fallosRelevo()[0]![1]).toBe('Falta dar de alta este servidor. Para arreglarlo, vuelve a correr instalar.sh como administrador de este servidor.');
    await dormir(200);
    expect(espia.registros()).toHaveLength(1);
    revision();
    await hasta(() => espia.registros().length === 2);
    await dormir(50);
    expect(fallosRelevo()).toHaveLength(1);
    expect(existsSync(join(dir, 'alta.codigo'))).toBe(true);
    writeFileSync(join(dir, 'alta.codigo'), espia.codigo(), { mode: 0o600 });
    revision();
    await alDia([], 1);
  });

  it('sin telefonos ni codigo no habla con el relevo al arrancar', async () => {
    await arrancar({ sinCodigo: true });
    revision();
    await dormir(150);
    expect(espia.pedidos).toHaveLength(0);
    expect(existsSync(r.dispositivo)).toBe(false);
  });

  it('una vez al dia se registra con prueba y respalda; tras santo olvidar, respalda', async () => {
    const t = await guardado('uno');
    const u = await guardado('dos');
    escribir(t.fila, u.fila);
    await arrancar();
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    await alDia([t.dueno.publica, u.dueno.publica], 1);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    ahora += DIA - 60_000;
    revision();
    await dormir(100);
    expect(espia.registros()).toHaveLength(1);
    ahora += 60_000;
    revision();
    await alDia([t.dueno.publica, u.dueno.publica], 2);
    expect(espia.registros()).toHaveLength(2);
    expect(espia.registros()[1]!.prueba).toBeDefined();

    expect((await op({ op: 'olvidar', frase: FRASE, id: 'uno' })).ok).toBe(true);
    await alDia([u.dueno.publica], 3);
    expect(espia.registros()).toHaveLength(2);
    // tambien el ultimo, y aunque falle la primera vez
    espia.enLugar = ({ metodo }) => (metodo === 'PUT' ? { estado: 503 } : undefined);
    expect((await op({ op: 'olvidar', frase: FRASE, id: 'dos' })).ok).toBe(true);
    await hasta(async () => espia.puts(await buzon()).length === 4);
    espia.enLugar = undefined;
    await dormir(50);
    revision();
    await alDia([], 4);
  });

  it('si el relevo pierde agentes.json, el registro diario lo deja probado otra vez', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    await alDia([t.dueno.publica], 1);
    await espia.reiniciar('agentes.json');
    expect(espia.agente(await buzon())).toMatchObject({ probado: false, telefonos: [] });
    await dormir(5);
    ahora += DIA;
    revision();
    await alDia([t.dueno.publica], 2);
    expect(espia.agente(await buzon())!.probado).toBe(true);
  });

  it('con telefonos.json ilegible se registra pero no manda lista: el relevo conserva la que tenia', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    await alDia([t.dueno.publica], 1);
    await agente!.cerrar();
    writeFileSync(r.telefonos, '[{', { mode: 0o600 });
    await arrancar();
    await hasta(() => espia.registros().length === 2);
    revision();
    await dormir(150);
    expect(espia.puts(await buzon())).toHaveLength(1);
    expect(await respaldados()).toEqual([t.dueno.publica]);
    // al repararlo, la revision la manda
    escribir(t.fila);
    revision();
    await alDia([t.dueno.publica], 2);
  });

  // root entra en una carpeta sin permisos: ahi no hay nada que probar
  it.skipIf(process.getuid?.() === 0)('con telefonos.json inalcanzable (carpeta sin permisos) tampoco manda lista', async () => {
    const carpeta = join(dir, 'aparte');
    mkdirSync(carpeta);
    r.telefonos = join(carpeta, 'telefonos.json');
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    await alDia([t.dueno.publica], 1);
    chmodSync(carpeta, 0o000);
    try {
      ahora += DIA;
      revision();
      await hasta(() => espia.registros().length === 2);
      revision();
      await dormir(150);
      expect(espia.puts(await buzon())).toHaveLength(1);
      expect(await respaldados()).toEqual([t.dueno.publica]);
    } finally {
      chmodSync(carpeta, 0o700);
    }
    revision();
    await alDia([t.dueno.publica], 2);
  });

  it('una llave fuera de la curva o mas de 7 telefonos no dejan a los demas sin lista', async () => {
    const buenos = await Promise.all(Array.from({ length: 9 }, (_x, i) => guardado(`t${i}`)));
    const malo = { ...buenos[0]!.fila, id: 'malo', pkLecturaP256: b64u(new Uint8Array(65).fill(4)) };
    const llaves = (desde: number) => buenos.slice(desde).map((t) => t.dueno.publica);
    escribir(malo, ...buenos.slice(6).map((t) => t.fila));
    await arrancar();
    await alDia(llaves(6), 1);
    const avisos = () => errores.mock.calls.filter((c: unknown[]) => String(c[0]).includes('no recibirán avisos'));
    expect(avisos()).toHaveLength(1);
    expect(String(avisos()[0]![0])).toContain('avisos: malo.');
    ahora += DIA;
    revision();
    await alDia(llaves(6), 2);
    expect(avisos()).toHaveLength(1);
    // de los que sobran salen los mas viejos
    escribir(...buenos.map((t) => t.fila));
    ahora += DIA;
    revision();
    await alDia(llaves(2), 3);
    expect(avisos()).toHaveLength(2);
    expect(String(avisos()[1]![0])).toContain('avisos: t0, t1.');
    // de una llave repetida vale la ultima fila: el que se acaba de conectar no sale por repetir la de una vieja
    escribir(...buenos.slice(0, 8).map((t) => t.fila), { ...buenos[0]!.fila, id: 'nuevo' });
    ahora += DIA;
    revision();
    await alDia([...llaves(2).slice(0, 6), buenos[0]!.dueno.publica], 4);
    // los de fuera son los mismos de antes: no se repite
    expect(avisos()).toHaveLength(2);
  });

  it('si olvida al ultimo telefono sin relevo y se reinicia, el relevo se entera al arrancar', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    await alDia([t.dueno.publica], 1);
    espia.enLugar = () => ({ estado: 503 });
    expect((await op({ op: 'olvidar', frase: FRASE, id: 'uno' })).ok).toBe(true);
    await hasta(async () => espia.puts(await buzon()).some((p) => p.estado === 503));
    await agente!.cerrar();
    espia.enLugar = undefined;
    expect(await respaldados()).toEqual([t.dueno.publica]);
    await arrancar();
    await hasta(async () => (await respaldados())?.length === 0);
    // y ya no vuelve a hablar: no le quedan telefonos
    await dormir(50);
    const van = espia.pedidos.length;
    ahora += DIA;
    revision();
    await dormir(100);
    expect(espia.pedidos).toHaveLength(van);
  });

  it('con la lista rechazada sigue leyendo su buzon, y el registro del servicio lo dice una vez', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await espia.conocido(await cargarDispositivo(r.dispositivo), [t.dueno.publica]);
    expect(await t.registrar()).toBe(201);
    espia.enLugar = ({ metodo }) => (metodo === 'PUT' ? { estado: 409, cuerpo: { codigo: 'viejo' } } : undefined);
    await arrancar();
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    const id = await buzon();
    await hasta(() => espia.de('GET', `/api/buzon/${id}/mensajes`).length === 1);
    const fallos = () => errores.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('agente: relevo:'));
    for (let i = 2; i <= 3; i++) {
      // entre revision y revision hay una lectura buena: un mensaje cualquiera la termina
      const lecturas = espia.de('GET', `/api/buzon/${id}/mensajes`).length;
      expect(await t.dejar('x')).toBe(202);
      await hasta(() => espia.de('GET', `/api/buzon/${id}/mensajes`).length > lecturas);
      const puts = espia.puts(id).length;
      revision();
      await hasta(() => espia.puts(id).length > puts);
      await dormir(50);
    }
    expect(fallos().map((c: unknown[]) => c.join(' '))).toEqual(['agente: relevo: no tomó la lista de teléfonos: El relevo respondió 409 (viejo).']);
  });

  it('409 viejo queda para la revision, que manda la lista con otro ts', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    espia.enLugar = ({ metodo, n }) => (metodo === 'PUT' && n === 1 ? { estado: 409, cuerpo: { codigo: 'viejo' } } : undefined);
    await arrancar();
    await hasta(async () => espia.puts(await buzon()).length === 1);
    await dormir(200);
    expect(espia.puts(await buzon())).toHaveLength(1);
    revision();
    await alDia([t.dueno.publica], 1);
  });

  it('un telefono muerto no frena al que funciona, y a uno de antes se le escribe al buzon de su llave', async () => {
    const muerto = await guardado('muerto');
    const vivo = await guardado('vivo');
    await espia.conocido(await cargarDispositivo(r.dispositivo), [muerto.dueno.publica, vivo.dueno.publica]);
    expect(await vivo.registrar()).toBe(201);
    escribir(muerto.fila, vivo.fila);
    const antes = readFileSync(r.telefonos, 'utf8');
    await arrancar();
    const tipos = async () => (await vivo.leer()).map((m) => m.t);
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    await hasta(async () => (await tipos()).includes('estado'));
    const s = pedir(r.socket, { op: 'desbloquear' } as Pedido);
    await hasta(async () => (await tipos()).includes('solicitud'));
    // bloquear cancela lo pendiente
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    await hasta(async () => (await tipos()).includes('resuelta'));
    expect((await s).ok).toBe(false);
    expect(espia.depositos(muerto.id).length).toBeGreaterThanOrEqual(3);
    expect(espia.depositos(muerto.id).every((p) => p.estado === 404)).toBe(true);
    for (const f of [muerto.fila, vivo.fila]) expect(espia.depositos(f.buzonTel)).toHaveLength(0);
    expect(espia.registros()).toHaveLength(1);
    expect(readFileSync(r.telefonos, 'utf8')).toBe(antes);
  });

  it('si el relevo pierde buzones.json, el agente se rehace solo', async () => {
    const t = await guardado('uno');
    escribir(t.fila);
    await arrancar();
    expect((await op({ op: 'iniciar', frase: FRASE })).ok).toBe(true);
    expect((await op({ op: 'desbloquear', frase: FRASE })).ok).toBe(true);
    await alDia([t.dueno.publica], 1);
    // sin ningun envio en marcha: el que se rehace es el que lee, no un `estado` que llega tarde
    await hasta(() => espia.depositos(t.id).some((p) => p.estado !== 0));
    await dormir(300);
    const depositos = espia.depositos(t.id).length;
    await espia.reiniciar('buzones.json');
    await hasta(async () => espia.puts(await buzon()).filter((p) => p.estado === 204).length === 2);
    expect(espia.depositos(t.id)).toHaveLength(depositos);
    const mios = espia.de('POST', '/api/buzon');
    expect(mios.at(-1)!.estado).toBe(201);
    // vuelve a leer su buzon y a escribirle al telefono
    expect(await t.registrar()).toBe(201);
    expect((await op({ op: 'bloquear' })).ok).toBe(true);
    await hasta(async () => (await t.leer()).some((m) => m.t === 'estado'));
  });
});
