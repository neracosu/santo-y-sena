// Quien entra al relevo y cuanto puede ocupar: un agente con codigo, un telefono que su agente respalda y depositos firmados.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { huellaAlta, idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { ejecutarAltas } from '../src/altas.js';
import { Buzones, type Buzon } from '../src/buzones.js';
import type { TopesRelevo } from '../src/servidor.js';
import {
  agenteDePrueba, ClienteViejo, codigoDeAlta, cuerpoDeAlta, duenoP256, identidadDeAgente, pedirFirmado, relevoEn, telefonoDePrueba,
  type Parte,
} from './ayuda.js';

const T0 = 1_800_000_000_000;
const DIA = 86_400_000;
const SUSCRIPCION = { suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } };

let cierres: Array<() => unknown> = [];
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of cierres.reverse()) await c();
  cierres = [];
  vi.restoreAllMocks();
});
function carpeta(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ex-'));
  cierres.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
type Relevo = Awaited<ReturnType<typeof relevoEn>>;
async function levantar(topes: Partial<TopesRelevo> = {}): Promise<Relevo> {
  const s = await relevoEn(carpeta(), { t: T0 }, topes);
  cierres.push(s.cerrar);
  return s;
}

/** El estado, con el codigo si es un error. */
async function dicho(r: Response | Promise<Response>): Promise<string> {
  const x = await r;
  const { codigo } = x.status === 204 ? {} : ((await x.json()) as { codigo?: string });
  return codigo ? `${x.status} ${codigo}` : String(x.status);
}
const alta = (s: Relevo, p: Parte, mas: object = {}) =>
  dicho(pedirFirmado(s, p.d, 'POST', '/api/buzon', { id: p.id, tipo: p.d.tipo, publica: p.d.publica, ...mas }));
const leerJson = (s: Relevo, archivo: string) => JSON.parse(readFileSync(join(s.dir, archivo), 'utf8')) as Record<string, Record<string, unknown>>;
const buzonesDe = (s: Relevo) => leerJson(s, 'buzones.json').buzones as Record<string, Buzon>;
/** Nada guardado aun es ningun buzon. */
const ids = (s: Relevo) => (readdirSync(s.dir).includes('buzones.json') ? Object.keys(buzonesDe(s)) : []);
async function telefono(): Promise<Parte> {
  const d = await duenoP256();
  return { id: idBuzonTelefono(deB64u(d.publica)), d };
}
const reposo = () => new Promise((r) => setTimeout(r, 30));

describe('la exigencia', () => {
  it('no queda forma de apagarla', () => {
    // partido, para que esta prueba no sea el unico lugar donde aparece
    const prohibido = new RegExp(`${['SIN', 'EXIGIR'].join('_')}|exigir\\??:`);
    let vistos = 0;
    for (const carpeta of ['src', 'bin']) {
      const raiz = new URL(`../${carpeta}/`, import.meta.url);
      for (const n of readdirSync(raiz, { recursive: true }) as string[]) {
        if (!/\.(ts|mjs|js)$/.test(n)) continue;
        vistos++;
        expect(readFileSync(new URL(n, raiz), 'utf8'), n).not.toMatch(prohibido);
      }
    }
    expect(vistos).toBeGreaterThan(10);
  });

  it('agente sin codigo: 403 alta-cerrada; sin prueba: 403 prueba; codigo vencido, anulado o gastado: 403 alta-cerrada; y no queda anotado', async () => {
    const s = await levantar();
    const gastado = codigoDeAlta(s.dir, s.ts());
    const a = await identidadDeAgente();
    expect(await alta(s, a, await cuerpoDeAlta(s, a, gastado))).toBe('201');

    const x = await identidadDeAgente();
    const conPrueba = (codigo?: string) => cuerpoDeAlta(s, x, codigo).then((c) => alta(s, x, c));
    expect(await conPrueba()).toBe('403 alta-cerrada');
    const bueno = codigoDeAlta(s.dir, s.ts());
    expect(await alta(s, x, { alta: bueno })).toBe('403 prueba');
    expect(await alta(s, x)).toBe('403 prueba');
    const vencido = codigoDeAlta(s.dir, s.reloj.t - DIA);
    const anulado = codigoDeAlta(s.dir, s.ts());
    const orden = ['anular', huellaAlta(anulado).slice(0, 8)];
    expect(ejecutarAltas(orden, { dir: s.dir, ahora: () => s.reloj.t, decir: () => undefined, error: () => undefined })).toBe(0);
    for (const c of [vencido, anulado, gastado]) expect(await conPrueba(c)).toBe('403 alta-cerrada');

    expect(Object.keys(leerJson(s, 'agentes.json').agentes!)).toEqual([a.id]);
    expect(ids(s)).toEqual([a.id]);
    expect(await conPrueba(bueno)).toBe('201');
  });

  it('telefono sin respaldo: 403; con un id que no sale de su llave: 426, aunque su agente lo tenga en la lista o la sesion este viva', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefono();
    expect(await alta(s, t)).toBe('403 sin-respaldo');
    expect(await alta(s, t, { agente: a.id })).toBe('403 sin-respaldo');
    const sesion = b64u(azar(16));
    await a.respaldar([t.d.publica], [{ id: sesion, dura: 600 }]);
    for (const mas of [{}, { agente: a.id }, { agente: a.id, sesion }]) expect(await alta(s, { ...t, id: b64u(azar(16)) }, mas)).toBe('426 actualizar');
    expect(ids(s)).toEqual([a.id]);
    expect(await alta(s, t, { agente: a.id })).toBe('201');
  });

  it('una llave de la lista no crea otros buzones ni echa a los que se estan conectando', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    const sesion = b64u(azar(16));
    await a.respaldar([t.d.publica], [{ id: sesion, dura: 600 }]);
    const provisionales = [await telefono(), await telefono(), await telefono()];
    for (const p of provisionales) expect(await alta(s, p, { agente: a.id, sesion })).toBe('201');
    const antes = ids(s);
    for (let i = 0; i < 10; i++) expect(await alta(s, { ...t, id: b64u(azar(32)) }, { agente: a.id })).toBe('426 actualizar');
    expect(ids(s)).toEqual(antes);
  });

  it('un telefono no puede ocupar el id de un agente admitido que se quedo sin buzon', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const otro = await agenteDePrueba(s);
    const t = await telefono();
    await otro.respaldar([t.d.publica]);
    expect((await a.pedir('DELETE', `/api/buzon/${a.id}`)).status).toBe(204);
    expect(await alta(s, { id: a.id, d: t.d }, { agente: otro.id })).toBe('426 actualizar');
    expect(await alta(s, a, await cuerpoDeAlta(s, a))).toBe('201');
  });

  it('un buzon vencido no lo toma otra llave, y su dueño lo recupera', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    s.reloj.t += 31 * DIA;
    expect((await fetch(`${s.base}/api/buzon/nada/mensajes`, { method: 'POST', body: '{}' })).status).toBe(404); // purga
    expect(ids(s)).toEqual([]);

    const ladron = { ...(await identidadDeAgente()), id: a.id };
    expect(await alta(s, ladron, await cuerpoDeAlta(s, ladron, codigoDeAlta(s.dir, s.ts())))).toBe('409 otra-llave');
    expect(await alta(s, { id: t.id, d: await duenoP256() }, { agente: a.id })).toBe('426 actualizar');

    expect(await alta(s, t, { agente: a.id })).toBe('201');
    expect(await alta(s, a, await cuerpoDeAlta(s, a))).toBe('201');
    expect((await a.dejar(t.id, { t: 'x' })).status).toBe(202);
  });

  it('deposito sin firma a un buzon nuevo: 426 y sin aviso push', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    expect((await t.pedir('PUT', `/api/buzon/${t.id}/push`, SUSCRIPCION)).status).toBe(204);
    const viejo = new ClienteViejo(s);
    for (const id of [t.id, a.id]) for (const tipo of ['solicitud', 'generada', 'aviso']) expect(await dicho(viejo.dejar(id, { t: tipo }))).toBe('426 actualizar');
    const r = (await (await viejo.dejar(t.id, { t: 'solicitud' })).json()) as { error: string };
    expect(r.error).toBe('Cierra la app y vuelve a abrirla.');
    await reposo();
    expect(s.pushes).toEqual([]);
    expect([...(await t.leer()).mensajes, ...(await a.leer()).mensajes]).toEqual([]);
  });

  it('GET sin acuse en un buzon nuevo: 426, y no borra', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    await a.dejar(t.id, { t: 'x' });
    await t.dejar(a.id, { t: 'y' });
    for (const [x, t1] of [[t, 'x'], [a, 'y']] as const) {
      expect(await dicho(new ClienteViejo({ ...s, id: x.id, dueno: x.d }).leer())).toBe('426 actualizar');
      expect((await x.leer()).mensajes.map((m) => m.cuerpo)).toEqual([{ t: t1 }]);
      // leer con acuse no le abre la puerta a la de antes
      expect(await dicho(new ClienteViejo({ ...s, id: x.id, dueno: x.d }).leer())).toBe('426 actualizar');
    }
    // sin la llave sigue siendo 401: no se averigua nada
    expect(await dicho(fetch(`${s.base}/api/buzon/${t.id}/mensajes`))).toBe('401 firma');
  });
});

/** En JSON ocupa 65 536 bytes justos: 4 llenan un buzon y 8 un agente. */
const GRANDE = 'x'.repeat(65_534);

describe('lo que ocupa cada agente', () => {
  it('un agente lleno a 524 288 bytes da cupo y otro agente sigue recibiendo; al acusar vuelve a haber sitio', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const [t1, t2] = [await telefonoDePrueba(s, a), await telefonoDePrueba(s, a)];
    for (let i = 0; i < 4; i++) {
      expect(await dicho(t1.dejar(a.id, GRANDE))).toBe('202');
      expect(await dicho(a.dejar(t1.id, GRANDE))).toBe('202');
    }
    // 524 288 justos: no cabe ni uno chico, en ningun buzon suyo que tenga lugar
    expect(await dicho(a.dejar(t2.id, 'x'))).toBe('429 cupo');
    expect(await dicho(a.dejar(t1.id, 'x'))).toBe('429 lleno');
    const b = await agenteDePrueba(s);
    const u = await telefonoDePrueba(s, b);
    expect(await dicho(b.dejar(u.id, GRANDE))).toBe('202');
    const { epoca, mensajes } = await t1.leer();
    expect((await t1.acusar(epoca, mensajes[0]!.n)).status).toBe(204);
    expect(await dicho(a.dejar(t2.id, GRANDE))).toBe('202');
    expect(await dicho(a.dejar(t2.id, 'x'))).toBe('429 cupo');
  });

  it('un agente no puede llenar el cupo de otro pasandole sus telefonos llenos, ni dejandole mensajes', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    const m = await agenteDePrueba(s);
    const suyos = [await telefonoDePrueba(s, m), await telefonoDePrueba(s, m)];
    for (const x of suyos) for (let i = 0; i < 4; i++) expect(await dicho(m.dejar(x.id, GRANDE))).toBe('202');
    for (const x of suyos) {
      expect(await alta(s, x, { agente: a.id })).toBe('201');
      expect(buzonesDe(s)[x.id]!.agente).toBe(m.id);
      for (const destino of [a, t]) for (const de of [m, x]) expect(await dicho(de.dejar(destino.id, 'x'))).toBe('403 sin-respaldo');
    }
    expect(await dicho(m.dejar(m.id, 'x'))).toBe('403 sin-respaldo');
    for (let i = 0; i < 4; i++) {
      expect(await dicho(a.dejar(t.id, GRANDE))).toBe('202');
      expect(await dicho(t.dejar(a.id, GRANDE))).toBe('202');
    }
  });

  /** Un almacen que no escribe: aqui solo importan las cuentas. */
  function almacen(topes = {}) {
    const reloj = { t: T0 };
    vi.spyOn(Buzones.prototype, 'guardar').mockImplementation(() => undefined);
    const b = new Buzones(join(carpeta(), 'b.json'), () => reloj.t, topes);
    const llenar = (...buzones: string[]) => {
      for (const id of buzones) for (let i = 0; i < 4; i++) expect(b.dejar(id, GRANDE), id).toBe('ok');
    };
    /** El agente `a<i>` con dos telefonos. */
    const agente = (i: number) => {
      b.crear(`a${i}`, 'ed25519', 'K');
      for (const t of ['t', 'u']) expect(b.crear(`${t}${i}`, 'p256', `${t}${i}`, false, { agente: `a${i}` })).toBe('creado');
      return [`a${i}`, `t${i}`] as const;
    };
    return { b, reloj, llenar, agente };
  }

  it('32 agentes llenos caben en el total', () => {
    const { b, llenar, agente } = almacen();
    for (let i = 0; i < 31; i++) llenar(...agente(i));
    // con los demas llenos, al ultimo no le falta nada de lo suyo
    const ultimo = agente(31);
    llenar(...ultimo);
    for (let i = 0; i < 32; i++) expect(b.dejar(`u${i}`, 'x')).toBe('cupo');
  });

  it('con mas de 32 agentes adoptados, cada uno conserva su tope y el total no se pasa', () => {
    const { b, llenar, agente } = almacen();
    for (let i = 0; i < 32; i++) llenar(...agente(i));
    agente(32);
    expect(b.dejar('a32', 'x')).toBe('lleno-total');
    expect(b.acusar('a0', b.pendientes('a0').epoca, 1)).toBe('ok');
    expect(b.dejar('a32', GRANDE)).toBe('ok');
  });

  it('los telefonos migrados que todavia no tienen agente cuentan juntos, como uno; al tomarlos su agente pasan a su cuenta', () => {
    const { b, llenar, agente } = almacen();
    const [a] = agente(0);
    for (const id of ['m1', 'm2', 'm3']) b.crear(id, 'p256', id);
    llenar('m1', 'm2');
    expect(b.dejar('m3', 'x')).toBe('cupo');
    // lo de uno con agente no cuenta ahi, ni al reves
    llenar(a);
    b.aplicarRespaldo(a, { ed25519: 'K', desde: T0, probado: true, telefonos: ['m1'], sesiones: [], respaldoTs: T0 });
    expect(b.dejar('m3', GRANDE)).toBe('ok');
    expect(b.dejar('t0', 'x')).toBe('cupo');
  });

  it('un buzon con el plazo cumplido ocupa hasta que se purga; los mensajes vencidos no', () => {
    const { b, reloj, llenar } = almacen();
    b.crear('a', 'ed25519', 'K');
    b.crear('q', 'p256', 'q', false, { agente: 'a', vence: T0 + 1000 });
    b.crear('t', 'p256', 't', false, { agente: 'a' });
    llenar('q', 't');
    reloj.t += 1000;
    expect(b.vencido('q')).toBe(true);
    expect(b.dejar('a', 'x')).toBe('cupo');
    expect(b.purgar()).toEqual(['q']);
    llenar('a');
    b.crear('u', 'p256', 'u', false, { agente: 'a' });
    expect(b.dejar('u', 'x')).toBe('cupo');
    reloj.t += DIA + 1;
    expect(b.dejar('u', 'x')).toBe('ok');
  });
});
