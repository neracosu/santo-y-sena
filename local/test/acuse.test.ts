// El agente lee su buzon sin que se borre (acuse=1), no procesa dos veces lo repetido y acusa lo recibido.
// Relevo HTTP de mentira que anota lo que recibe; en las lecturas del agente puede contestar un guion fijo.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';
import { leerEnlace } from '../../pwa/src/logica.js';
import type { Evento, Telefono } from '../../pwa/src/telefono.js';
import { Agente, type Ejecutores } from '../src/agente.js';
import { opcionesArgon } from '../src/boveda.js';
import { enviar, lineas, pedir, type Pedido, type Respuesta } from '../src/protocolo.js';
import { leerRegistro } from '../src/registro.js';
import { telefonoNuevo } from './fijos/telefono.js';

const FRASE = 'frase de prueba larga';
const dormir = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

// ---------- relevo de mentira ----------

type Lote = { epoca?: string; mensajes: Array<{ n: number; cuerpo: unknown }> };
type Anotado = { metodo: string; id: string; sub: string; query: string; cuerpo: string };
type Buzon = { epoca: string; siguiente: number; mensajes: Array<{ n: number; cuerpo: unknown }> };

class RelevoDeMentira {
  base = '';
  readonly pedidos: Anotado[] = [];
  /** lo que contesta cada lectura del agente, en orden; al acabarse, la lectura queda esperando */
  guion: Lote[] | undefined;
  /** repite el ultimo lote del guion sin esperar */
  repetir = false;
  /** si esta puesto, arma el lote de cada lectura del agente */
  lote: ((lectura: number) => object) | undefined;
  private readonly pk = b64u(azar(32));
  estadoAcuse = 204;
  /** si esta puesta, el acuse del agente no se contesta hasta que se cumpla */
  retenerAcuse: Promise<void> | undefined;
  /** acuses contestados con el agente todavia conectado */
  acusesEntregados = 0;
  private readonly buzones = new Map<string, Buzon>();
  private servidor: Server | undefined;
  private cerrado = false;

  async abrir(): Promise<void> {
    const srv = createServer((req, res) => {
      const trozos: Buffer[] = [];
      req.on('data', (t: Buffer) => trozos.push(t));
      req.on('end', () => {
        const [ruta, query = ''] = (req.url ?? '').split('?');
        void this.atender(res, req.method ?? '', ruta!, query, Buffer.concat(trozos).toString('utf8'));
      });
    });
    this.servidor = srv;
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    this.base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  }

  async cerrar(): Promise<void> {
    this.cerrado = true;
    const srv = this.servidor!;
    await new Promise<void>((res) => {
      srv.close(() => res());
      srv.closeAllConnections();
    });
  }

  /** El buzon del agente: el telefono tambien lee con acuse=1 y acusa, en el suyo. */
  private delAgente(id: string): boolean {
    return this.pedidos.some((p) => {
      if (p.metodo !== 'POST' || p.id !== '' || p.cuerpo === '') return false;
      const alta = JSON.parse(p.cuerpo) as { id?: string; tipo?: string };
      return alta.tipo === 'ed25519' && alta.id === id;
    });
  }

  /** Las lecturas del agente con acuse=1. */
  lecturas(): Anotado[] {
    return this.pedidos.filter((p) => this.delAgente(p.id) && p.metodo === 'GET' && p.sub === 'mensajes' && /(^|&)acuse=1(&|$)/.test(p.query));
  }

  /** Los acuses del agente. */
  acuses(): Array<{ epoca: string; hasta: number }> {
    return this.pedidos.filter((p) => this.delAgente(p.id) && p.sub === 'acuse').map((p) => JSON.parse(p.cuerpo) as { epoca: string; hasta: number });
  }

  private buzon(id: string): Buzon {
    let b = this.buzones.get(id);
    if (!b) {
      b = { epoca: b64u(azar(8)), siguiente: 1, mensajes: [] };
      this.buzones.set(id, b);
    }
    return b;
  }

  private async atender(res: ServerResponse, metodo: string, ruta: string, query: string, cuerpo: string): Promise<void> {
    const json = (estado: number, obj?: unknown) => {
      if (res.destroyed) return;
      res.writeHead(estado, obj === undefined ? {} : { 'content-type': 'application/json' });
      res.end(obj === undefined ? undefined : JSON.stringify(obj));
    };
    const m = /^\/api\/buzon\/([A-Za-z0-9_-]+)(?:\/(mensajes|acuse|push|telefonos))?$/.exec(ruta);
    const id = m?.[1] ?? '';
    const sub = m?.[2] ?? '';
    this.pedidos.push({ metodo, id, sub, query, cuerpo });

    if (ruta === '/api/relevo') return json(200, { v: 2, pk: this.pk });
    if (ruta === '/api/buzon' && metodo === 'POST') return json(201, { ok: true, v: 2 });
    if (!m) return json(404, { error: 'No encontrado.' });
    if (sub === 'telefonos' || sub === 'push' || sub === '') return json(204);
    if (sub === 'mensajes' && metodo === 'POST') {
      const b = this.buzon(id);
      b.mensajes.push({ n: b.siguiente++, cuerpo: (JSON.parse(cuerpo) as { cuerpo: unknown }).cuerpo });
      return json(202, { ok: true });
    }
    if (sub === 'acuse') {
      const delAgente = this.delAgente(id);
      if (delAgente) await this.retenerAcuse;
      if (res.destroyed) return;
      if (delAgente) this.acusesEntregados++;
      if (this.estadoAcuse !== 204) return json(this.estadoAcuse, { error: 'Error interno.' });
      const { epoca, hasta } = JSON.parse(cuerpo) as { epoca: string; hasta: number };
      const b = this.buzon(id);
      if (b.epoca === epoca) b.mensajes = b.mensajes.filter((x) => x.n > hasta);
      return json(204);
    }

    const conAcuse = /(^|&)acuse=1(&|$)/.test(query);
    if (conAcuse && this.lote && this.delAgente(id)) return json(200, this.lote(this.lecturas().length));
    if (conAcuse && this.guion) {
      const lote = this.repetir && this.guion.length === 1 ? this.guion[0] : this.guion.shift();
      if (lote) return json(200, lote);
      return; // sin mas guion: la lectura queda abierta hasta que el agente la suelte
    }
    const b = this.buzon(id);
    const fin = Date.now() + Math.min(Number(/(?:^|&)espera=(\d+)/.exec(query)?.[1] ?? 0) * 1000, 2000);
    while (b.mensajes.length === 0 && Date.now() < fin && !res.destroyed && !this.cerrado) await dormir(20);
    if (res.destroyed) return;
    json(200, { epoca: b.epoca, mensajes: b.mensajes });
    if (!conAcuse) b.mensajes = [];
  }
}

// ---------- agente ----------

type Rutas = ConstructorParameters<typeof Agente>[0]['rutas'];
let relevo: RelevoDeMentira;
let dir: string;
let r: Rutas;
let agente: Agente | undefined;
const abiertas: Socket[] = [];
const noUsado = async () => 99;
const ejecutores: Ejecutores = { ssh: noUsado, 'ssh-envoltura': noUsado, mysql: noUsado, mysqldump: noUsado, http: noUsado };

beforeEach(async () => {
  opcionesArgon.m = 1024;
  relevo = new RelevoDeMentira();
  await relevo.abrir();
  dir = mkdtempSync(join(tmpdir(), 'santo-acuse-'));
  r = {
    estado: dir,
    boveda: join(dir, 'boveda.syb'),
    registro: join(dir, 'registro.jsonl'),
    socket: join(dir, 'agente.sock'),
    dispositivo: join(dir, 'dispositivo.json'),
    telefonos: join(dir, 'telefonos.json'),
    relevo: relevo.base,
  };
  agente = new Agente({ rutas: r, ejecutores });
  await agente.escuchar();
  expect((await pedir(r.socket, { op: 'iniciar', frase: FRASE })).ok).toBe(true);
});

afterEach(async () => {
  for (const s of abiertas.splice(0)) s.destroy();
  await agente?.cerrar();
  agente = undefined;
  await relevo.cerrar();
  rmSync(dir, { recursive: true, force: true });
});

async function dialogo(p: Record<string, unknown>) {
  const s = await new Promise<Socket>((res, rej) => {
    const c = connect(r.socket);
    c.once('connect', () => res(c));
    c.once('error', rej);
  });
  s.on('error', () => {});
  abiertas.push(s);
  enviar(s, p);
  const it = lineas(s)[Symbol.asyncIterator]();
  return {
    s,
    async siguiente(): Promise<{ t: string; [k: string]: unknown }> {
      const n = await it.next();
      if (n.done) throw new Error('el agente cerro la conexion');
      return n.value as { t: string; [k: string]: unknown };
    },
  };
}

async function hasta(f: () => boolean, ms = 8000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (f()) return;
    await dormir(20);
  }
  throw new Error('no se cumplio a tiempo');
}

/** Con una sesion de emparejar abierta el agente escucha su buzon. */
async function escuchar(): Promise<void> {
  const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
  expect((await d.siguiente()).t).toBe('enlace');
}

// mensajes que no abren: cada vez que se procesan dejan una fila `<t>-descartado` en el registro
const basura = (t: 'bloquear' | 'revocar') => ({ t, enc: 'AA', ct: 'AA' });

const filas = (uso: string): number => {
  try {
    return readFileSync(r.registro, 'utf8').split('\n').filter((l) => l.includes(`"${uso}"`)).length;
  } catch {
    return 0;
  }
};

describe('el agente acusa lo recibido', () => {
  it('un mensaje repetido en la misma epoca se procesa una vez', async () => {
    const uno = { n: 1, cuerpo: basura('bloquear') };
    relevo.guion = [
      { epoca: 'AAAAAAAAAAA', mensajes: [uno] },
      { epoca: 'AAAAAAAAAAA', mensajes: [uno] },
      // la marca del final: se procesa en orden, despues de lo anterior
      { epoca: 'AAAAAAAAAAA', mensajes: [uno, { n: 2, cuerpo: basura('revocar') }] },
    ];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1);
    expect(filas('bloquear-descartado')).toBe(1);
    await hasta(() => relevo.acuses().length === 3);
    expect(relevo.acuses()).toEqual([
      { epoca: 'AAAAAAAAAAA', hasta: 1 },
      { epoca: 'AAAAAAAAAAA', hasta: 1 },
      { epoca: 'AAAAAAAAAAA', hasta: 2 },
    ]);
    expect((await leerRegistro(r.registro, 20)).filter((f) => f.uso === 'bloquear-descartado')).toHaveLength(1);
  });

  it('con otra epoca, n = 1 vuelve a valer', async () => {
    const uno = { n: 1, cuerpo: basura('bloquear') };
    relevo.guion = [
      { epoca: 'AAAAAAAAAAA', mensajes: [uno] },
      { epoca: 'BBBBBBBBBBB', mensajes: [uno] },
      { epoca: 'BBBBBBBBBBB', mensajes: [uno, { n: 2, cuerpo: basura('revocar') }] },
    ];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1);
    expect(filas('bloquear-descartado')).toBe(2);
  });

  it('un mensaje que no es un objeto se acusa igual', async () => {
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: 'texto suelto' }] }];
    await escuchar();
    await hasta(() => relevo.acuses().length === 1);
    expect(relevo.acuses()).toEqual([{ epoca: 'AAAAAAAAAAA', hasta: 1 }]);
  });

  it('si el acuse falla hay pausa', async () => {
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: basura('bloquear') }] }];
    relevo.repetir = true;
    relevo.estadoAcuse = 500;
    await escuchar();
    await hasta(() => relevo.acuses().length === 1);
    await dormir(900);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(2);
    expect(filas('bloquear-descartado')).toBe(1);
  });

  it('sin epoca se procesa y no se acusa', async () => {
    relevo.guion = [
      { mensajes: [{ n: 1, cuerpo: basura('bloquear') }] },
      { mensajes: [{ n: 1, cuerpo: basura('revocar') }] },
    ];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1);
    expect(filas('bloquear-descartado')).toBe(1);
    await hasta(() => relevo.lecturas().length === 3);
    expect(relevo.acuses()).toEqual([]);
  });

  it('el acuse sale aunque la escucha se suelte', async () => {
    const esperar = async (tel: Telefono, t: Evento['t']): Promise<Evento> => {
      for (let i = 0; i < 20; i++) {
        const e = (await tel.recibir(1)).find((x) => x.t === t);
        if (e) return e;
      }
      throw new Error('no llego el evento esperado');
    };
    const { tel } = telefonoNuevo(relevo.base);
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
    const enlace = (await d.siguiente()).enlace as string;
    const { codigo } = await tel.emparejar(leerEnlace(enlace), 'x');
    expect((await d.siguiente()).t).toBe('codigo-pedido');
    enviar(d.s, { t: 'codigo', codigo });
    expect(((await d.siguiente()) as unknown as Respuesta).ok).toBe(true);
    await esperar(tel, 'emparejado');

    // boveda bloqueada: la unica razon para escuchar es la solicitud de abrirla
    const abrir = pedir(r.socket, { op: 'desbloquear' } as Pedido);
    const { id } = (await esperar(tel, 'solicitud')) as { t: 'solicitud'; id: string };

    let soltarAcuse!: () => void;
    relevo.retenerAcuse = new Promise<void>((res) => (soltarAcuse = res));
    const antes = relevo.acuses().length;
    const entregados = relevo.acusesEntregados;
    expect(await tel.rechazar(id)).toBe('ok');
    // la respuesta ya se proceso: no queda solicitud y el agente solto la escucha, con el acuse aun sin contestar
    expect((await abrir).ok).toBe(false);
    await hasta(() => relevo.acuses().length === antes + 1);
    await dormir(100);
    const lecturas = relevo.lecturas().length;
    soltarAcuse();
    await hasta(() => relevo.acusesEntregados === entregados + 1, 2000);
    const agenteBuzon = relevo.lecturas()[0]!.id;
    const respuesta = relevo.pedidos.filter((p) => p.metodo === 'POST' && p.sub === 'mensajes' && p.id === agenteBuzon);
    expect(relevo.acuses().at(-1)!.hasta).toBe(respuesta.length);
    await dormir(200);
    expect(relevo.lecturas().length).toBe(lecturas);
  });

  it('si la numeracion del relevo retrocede, procesa el lote y acusa lo recibido, sin dar vueltas', async () => {
    relevo.guion = [
      { epoca: 'AAAAAAAAAAA', mensajes: [{ n: 40, cuerpo: basura('bloquear') }] },
      // el archivo del relevo volvio atras: misma epoca, numeros menores
      { epoca: 'AAAAAAAAAAA', mensajes: [{ n: 5, cuerpo: basura('revocar') }] },
    ];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1, 3000);
    await dormir(500);
    expect(relevo.acuses().map((a) => a.hasta)).toEqual([40, 5]);
    expect(relevo.lecturas()).toHaveLength(3);
    expect(filas('revocar-descartado')).toBe(1);
  });

  it('la marca es del agente: sigue valiendo cuando la escucha se abre de nuevo', async () => {
    const uno = { n: 1, cuerpo: basura('bloquear') };
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [uno] }];
    relevo.estadoAcuse = 500;
    const d = await dialogo({ op: 'emparejar', frase: FRASE, nombre: 'Teléfono de prueba' });
    expect((await d.siguiente()).t).toBe('enlace');
    await hasta(() => filas('bloquear-descartado') === 1 && relevo.acuses().length === 1);
    d.s.destroy(); // sin sesion no queda razon para escuchar
    await dormir(200);
    const lecturas = relevo.lecturas().length;

    relevo.estadoAcuse = 204;
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [uno, { n: 2, cuerpo: basura('revocar') }] }];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1);
    expect(relevo.lecturas().length).toBeGreaterThan(lecturas);
    expect(filas('bloquear-descartado')).toBe(1);
  });

  it.each([409, 400])('un acuse con %i se da por cerrado: se vuelve a leer sin pausa', async (estado) => {
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: basura('bloquear') }] }];
    relevo.estadoAcuse = estado;
    await escuchar();
    await hasta(() => relevo.acuses().length === 1);
    await hasta(() => relevo.lecturas().length === 2, 500);
  });

  it.each([409, 400, 403])('si el relevo rechaza una y otra vez el mismo acuse (%i) no hay vueltas sin pausa', async (estado) => {
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: basura('bloquear') }] }];
    relevo.repetir = true;
    relevo.estadoAcuse = estado;
    await escuchar();
    // sin pausa tras el primer rechazo, el segundo acuse puede llegar antes de mirar
    await hasta(() => relevo.acuses().length >= 1);
    await dormir(900);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(2);
  });

  it('la pausa crece mientras el acuse siga fallando', async () => {
    relevo.guion = [{ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: basura('bloquear') }] }];
    relevo.repetir = true;
    relevo.estadoAcuse = 500;
    await escuchar();
    await hasta(() => relevo.acuses().length === 1);
    // con pausas de 1 s y 2 s van 3 lecturas; sin crecer serian 4
    await dormir(3500);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(3);
  }, 15_000);

  it.each(['corta', '', 'AAAAAAAAAA+', 'A'.repeat(5000)])('una epoca mal formada (%#) es una lectura fallida: ni se procesa ni se acusa', async (epoca) => {
    relevo.guion = [
      { epoca, mensajes: [{ n: 1, cuerpo: basura('bloquear') }] },
      { epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1, cuerpo: basura('revocar') }] },
    ];
    await escuchar();
    await hasta(() => filas('revocar-descartado') === 1);
    expect(filas('bloquear-descartado')).toBe(0);
    await hasta(() => relevo.acuses().length === 1);
    expect(relevo.acuses()).toEqual([{ epoca: 'AAAAAAAAAAA', hasta: 1 }]);
  });

  it('una lista vacia sin epoca es una lectura buena', async () => {
    relevo.guion = [{ epoca: '', mensajes: [] }];
    await escuchar();
    await hasta(() => relevo.lecturas().length === 2, 500);
    expect(relevo.acuses()).toEqual([]);
  });

  it.each([409, 400])('dos acuses rechazados seguidos hacen pausa aunque el numero cambie (%i)', async (estado) => {
    relevo.lote = (i) => ({ epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1 + (i % 2), cuerpo: 'x' }] });
    relevo.estadoAcuse = estado;
    await escuchar();
    await hasta(() => relevo.acuses().length >= 1);
    await dormir(900);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(2);
  });

  it('tambien si lo que cambia es la epoca', async () => {
    relevo.lote = (i) => ({ epoca: i % 2 ? 'AAAAAAAAAAA' : 'BBBBBBBBBBB', mensajes: [{ n: 1, cuerpo: 'x' }] });
    relevo.estadoAcuse = 409;
    await escuchar();
    await hasta(() => relevo.acuses().length >= 1);
    await dormir(900);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(2);
  });

  it.each([
    ['la lista vacia', { epoca: 'AAAAAAAAAAA', mensajes: [] }],
    ['entradas sin n entero', { epoca: 'AAAAAAAAAAA', mensajes: [{ n: 1.5, cuerpo: 'x' }, { cuerpo: 'x' }, null] }],
  ])('un relevo que contesta al instante con %s no hace girar la lectura', async (_n, lote) => {
    relevo.lote = () => lote;
    await escuchar();
    await hasta(() => relevo.lecturas().length >= 1);
    // con pausas de 0,25 s, 0,5 s y 1 s van 3 lecturas
    await dormir(1200);
    expect(relevo.lecturas().length).toBeGreaterThanOrEqual(2);
    expect(relevo.lecturas().length).toBeLessThanOrEqual(3);
    expect(relevo.acuses()).toEqual([]);
  });

  const mismo = { mensajes: [{ n: 1, cuerpo: 'x' }] };
  it.each<[string, (i: number) => object, (acuse: number) => number]>([
    ['el mismo mensaje, con el acuse aceptado', () => ({ epoca: 'AAAAAAAAAAA', ...mismo }), () => 204],
    ['mensajes sin epoca', () => mismo, () => 204],
    ['acuses aceptados y rechazados, uno y uno', () => ({ epoca: 'AAAAAAAAAAA', ...mismo }), (n) => (n % 2 ? 204 : 409)],
  ])('un relevo que contesta siempre al instante no hace girar la lectura: %s', async (_n, lote, acuse) => {
    await agente!.cerrar();
    // el reloj solo avanza con las pausas; a la quinta, la lectura se queda en ella
    let t = 0;
    const pausas: number[] = [];
    const sondeo = {
      reloj: () => t,
      dormir: (ms: number, senal: AbortSignal) => {
        pausas.push(ms);
        t += ms;
        return pausas.length < 5 ? Promise.resolve() : new Promise<void>((_res, rej) => senal.addEventListener('abort', () => rej(senal.reason), { once: true }));
      },
    };
    agente = new Agente({ rutas: r, ejecutores, sondeo });
    await agente.escuchar();
    relevo.lote = (i) => {
      relevo.estadoAcuse = acuse(i);
      return lote(i);
    };
    await escuchar();
    await hasta(() => pausas.length === 5, 20_000);
    expect(pausas).toEqual([1000, 1000, 1000, 1000, 1000]);
    expect(relevo.lecturas()).toHaveLength(64);
  }, 30_000);
});
