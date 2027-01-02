// El agente responde por sus telefonos: la lista que firma, los buzones provisionales mientras empareja y los quitados.
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import type { RegistroAgente } from '../src/agentes.js';
import { decidirAltaTelefono } from '../src/autorizar.js';
import type { Buzon } from '../src/buzones.js';
import { crearRelevo, type TopesRelevo } from '../src/servidor.js';
import {
  agenteDePrueba, type AgentePrueba, codigoDeAlta, cuerpoDeAlta, duenoEd, duenoP256, identidadDeAgente, pedirFirmado, telefonoDePrueba,
  type Dueno, type Parte,
} from './ayuda.js';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const DIA = 86_400_000;

let cierres: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  vi.restoreAllMocks();
});

interface Relevo {
  base: string;
  dir: string;
  reloj: { t: number };
  r: ReturnType<typeof crearRelevo>;
  ts(): number;
  topes: Partial<TopesRelevo>;
}
async function levantar(x: { dir?: string; reloj?: { t: number }; topes?: Partial<TopesRelevo> } = {}): Promise<Relevo> {
  const dir = x.dir ?? mkdtempSync(join(tmpdir(), 'rt-'));
  const reloj = x.reloj ?? { t: T0 };
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dir, 'buzones.json'), puerto, dirPwa: dir, reloj: () => reloj.t, topes: { creacionesPorIpHora: 1000, ...x.topes } });
    try {
      await r.escuchar();
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      continue;
    }
    cierres.push(() => r.cerrar());
    return { base: `http://127.0.0.1:${puerto}`, dir, reloj, r, ts: () => ++reloj.t, topes: x.topes ?? {} };
  }
}
async function reiniciar(s: Relevo): Promise<Relevo> {
  await s.r.cerrar();
  cierres = [];
  return levantar({ dir: s.dir, reloj: s.reloj });
}

const buzonesDe = (s: Relevo) => (JSON.parse(readFileSync(join(s.dir, 'buzones.json'), 'utf8')) as { buzones: Record<string, Buzon> }).buzones;
const agentesDe = (s: Relevo) => (JSON.parse(readFileSync(join(s.dir, 'agentes.json'), 'utf8')) as { agentes: Record<string, RegistroAgente> }).agentes;

/** Una peticion firmada por `d`. Cada firma sirve una vez: el reloj adelanta 1 ms, salvo que se de `ts`. */
async function pedir(s: Relevo, d: Dueno, metodo: string, ruta: string, obj?: unknown, ts?: number, query = ''): Promise<string> {
  const r = await pedirFirmado(ts === undefined ? s : { ...s, ts: () => ts }, d, metodo, ruta, obj, { query });
  const j = r.status === 204 ? {} : ((await r.json()) as { codigo?: string });
  return j.codigo ? `${r.status} ${j.codigo}` : String(r.status);
}

const idAzar = () => b64u(azar(32));
const sesionNueva = () => b64u(azar(16));
const agenteNuevo = (s: Relevo): Promise<AgentePrueba> => agenteDePrueba(s);
async function telefono(): Promise<Parte> {
  const d = await duenoP256();
  return { id: idBuzonTelefono(deB64u(d.publica)), d };
}
const alta = (s: Relevo, p: Parte, mas: object = {}) => pedir(s, p.d, 'POST', '/api/buzon', { id: p.id, tipo: p.d.tipo, publica: p.d.publica, ...mas });
const leer = (s: Relevo, p: Parte) => pedir(s, p.d, 'GET', `/api/buzon/${p.id}/mensajes`, undefined, undefined, '?acuse=1');
const quitar = (s: Relevo, p: Parte) => pedir(s, p.d, 'DELETE', `/api/buzon/${p.id}`);
const respaldar = (s: Relevo, a: Parte, telefonos: Parte[], sesiones: Array<{ id: string; dura: number }> = [], ts?: number) =>
  pedir(s, a.d, 'PUT', `/api/buzon/${a.id}/telefonos`, { telefonos: telefonos.map((t) => t.d.publica), sesiones }, ts);

/** Registra telefonos que su agente tiene en la lista. */
async function altas(s: Relevo, a: Parte, ...tels: Parte[]): Promise<void> {
  for (const t of tels) expect(await alta(s, t, { agente: a.id })).toBe('201');
}
/**
 * Telefonos como los que quedan de antes de que los agentes mandaran su lista: con buzon firme, sin plazo, y con `agente` o sin
 * ninguno. Ya no se pueden registrar asi: entran con otro agente y se escriben en el archivo, con el relevo parado.
 */
async function deAntes(s: Relevo, tels: Parte[], agente?: string): Promise<Relevo> {
  const b = await agenteNuevo(s);
  expect(await respaldar(s, b, tels)).toBe('204');
  await altas(s, b, ...tels);
  expect(await respaldar(s, b, [])).toBe('204');
  await s.r.cerrar();
  cierres = [];
  const ruta = join(s.dir, 'buzones.json');
  const j = JSON.parse(readFileSync(ruta, 'utf8')) as { buzones: Record<string, Buzon> };
  for (const t of tels) {
    const x = j.buzones[t.id]!;
    delete x.vence;
    delete x.agente;
    if (agente !== undefined) x.agente = agente;
  }
  writeFileSync(ruta, JSON.stringify(j));
  return levantar({ dir: s.dir, reloj: s.reloj, topes: s.topes });
}

describe('decidirAltaTelefono', () => {
  const nada = { existeConEsaLlave: false, idDerivado: true, enLista: false, sesionViva: false, provisionalesVivos: 0 };
  it('el suyo de siempre entra, tenga lo que tenga', () => {
    expect(decidirAltaTelefono({ ...nada, existeConEsaLlave: true })).toBe('ok');
    expect(decidirAltaTelefono({ ...nada, existeConEsaLlave: true, idDerivado: false })).toBe('ok');
  });
  it('un id que no sale de su llave, sin buzon, es actualizar', () => {
    expect(decidirAltaTelefono({ ...nada, idDerivado: false })).toBe('actualizar');
    expect(decidirAltaTelefono({ ...nada, idDerivado: false, enLista: true, sesionViva: true })).toBe('actualizar');
  });
  it('en la lista entra, aunque la sesion este llena', () => {
    expect(decidirAltaTelefono({ ...nada, enLista: true })).toBe('ok');
    expect(decidirAltaTelefono({ ...nada, enLista: true, sesionViva: true, provisionalesVivos: 3 })).toBe('ok');
  });
  it('con la sesion viva es provisional hasta tres, y despues cupo', () => {
    for (const n of [0, 1, 2]) expect(decidirAltaTelefono({ ...nada, sesionViva: true, provisionalesVivos: n })).toBe('provisional');
    expect(decidirAltaTelefono({ ...nada, sesionViva: true, provisionalesVivos: 3 })).toBe('cupo');
  });
  it('sin nada de eso, sin-respaldo', () => {
    expect(decidirAltaTelefono(nada)).toBe('sin-respaldo');
  });
});

describe('la lista de un agente', () => {
  it('la lista completa reemplaza a la anterior y repetirla no cambia nada', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const [t1, t2, t3] = [await telefono(), await telefono(), await telefono()];
    expect(await respaldar(s, a, [t1, t2, t3])).toBe('204');
    await altas(s, a, t1, t2, t3);
    expect(await respaldar(s, a, [t1, t2])).toBe('204');
    expect(await respaldar(s, a, [t2, t3])).toBe('204');
    expect(agentesDe(s)[a.id]!.telefonos).toEqual([t2.d.publica, t3.d.publica]);
    const antes = buzonesDe(s);
    expect(antes[t1.id]!.vence).toBeDefined();
    expect(antes[t2.id]!.vence).toBeUndefined();
    s.reloj.t += MIN / 2;
    expect(await respaldar(s, a, [t2, t3])).toBe('204');
    expect(buzonesDe(s)).toEqual(antes);
  });

  it('un ts igual o menor da 409 viejo; uno guardado mas de 120 s por delante del reloj se ignora', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    const ts = s.reloj.t + 10;
    expect(await respaldar(s, a, [], [], ts)).toBe('204');
    // mismo ts con otra lista: no es la misma firma, pero tampoco es mas nueva
    expect(await respaldar(s, a, [t], [], ts)).toBe('409 viejo');
    expect(await respaldar(s, a, [t], [], ts - 1)).toBe('409 viejo');
    expect(agentesDe(s)[a.id]!.telefonos).toEqual([]);
    s.reloj.t = ts - 120_000;
    expect(await respaldar(s, a, [t], [], s.reloj.t)).toBe('409 viejo');
    s.reloj.t -= 1;
    expect(await respaldar(s, a, [t], [], s.reloj.t)).toBe('204');
  });

  it('una lista vieja repetida tras reiniciar el relevo no trae de vuelta un telefono quitado', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    const ts = ++s.reloj.t;
    expect(await respaldar(s, a, [t], [], ts)).toBe('204');
    expect(await respaldar(s, a, [], [])).toBe('204');
    s = await reiniciar(s);
    expect(await respaldar(s, a, [t], [], ts)).toBe('409 viejo');
    expect(agentesDe(s)[a.id]!.telefonos).toEqual([]);
  });

  it('8 telefonos, 4 sesiones, dura 0 o 901, una llave repetida o que no es P-256: 400', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const llaves = await Promise.all(Array.from({ length: 8 }, async () => (await duenoP256()).publica));
    const ses = (dura: unknown = 900) => ({ id: sesionNueva(), dura });
    const fuera = new Uint8Array(65).fill(1);
    fuera[0] = 4;
    const una = ses();
    const ruta = `/api/buzon/${a.id}/telefonos`;
    for (const malo of [
      { telefonos: llaves, sesiones: [] },
      { telefonos: [], sesiones: [ses(), ses(), ses(), ses()] },
      ...[0, 901, 1.5, -1, '60', null].map((d) => ({ telefonos: [], sesiones: [ses(d)] })),
      { telefonos: [], sesiones: [una, una] },
      { telefonos: [], sesiones: [{ id: 'corta', dura: 60 }] },
      { telefonos: [], sesiones: [null] },
      { telefonos: [llaves[0], llaves[0]], sesiones: [] },
      { telefonos: [duenoEd().publica], sesiones: [] },
      { telefonos: [b64u(fuera)], sesiones: [] },
      { telefonos: [7], sesiones: [] },
      { telefonos: [] },
      { sesiones: [] },
      { telefonos: {}, sesiones: [] },
      { telefonos: [], sesiones: [], otra: 1 },
      'no es json',
    ]) expect(await pedir(s, a.d, 'PUT', ruta, malo), JSON.stringify(malo)).toBe('400 invalido');
    expect(agentesDe(s)[a.id]).toMatchObject({ telefonos: [], sesiones: [], respaldoTs: 0 });
    expect(await pedir(s, a.d, 'PUT', ruta, { telefonos: llaves.slice(1), sesiones: [ses(1), ses(), ses()] })).toBe('204');
  });

  it('mas de 4096 bytes es 413 grande', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const base = JSON.stringify({ telefonos: [], sesiones: [] });
    const ruta = `/api/buzon/${a.id}/telefonos`;
    expect(await pedir(s, a.d, 'PUT', ruta, base.padEnd(4097))).toBe('413 grande');
    expect(await pedir(s, a.d, 'PUT', ruta, base.padEnd(4096))).toBe('204');
  });

  it('solo la firma el agente: con otra llave, o desde un telefono, 401', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    await respaldar(s, a, [t]);
    await altas(s, a, t);
    expect(await respaldar(s, { id: a.id, d: duenoEd() }, [t])).toBe('401 firma');
    expect(await respaldar(s, t, [t])).toBe('401 firma');
    expect(await respaldar(s, { id: idAzar(), d: duenoEd() }, [t])).toBe('401 firma');
  });

  it('una sesion conocida conserva su vencimiento aunque se mande otra dura', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const id = sesionNueva();
    await respaldar(s, a, [], [{ id, dura: 60 }]);
    const vence = s.reloj.t + 60_000;
    await respaldar(s, a, [], [{ id, dura: 900 }]);
    expect(agentesDe(s)[a.id]!.sesiones).toEqual([{ id, vence }]);
    // tampoco revive despues de vencer
    s.reloj.t = vence;
    await respaldar(s, a, [], [{ id, dura: 900 }]);
    expect(agentesDe(s)[a.id]!.sesiones).toEqual([{ id, vence }]);
  });

  it('respaldar no crea buzones', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    expect(await respaldar(s, a, [t])).toBe('204');
    expect(Object.keys(buzonesDe(s))).toEqual([a.id]);
    expect(await leer(s, t)).toBe('401 firma');
  });

  it('el que sale de la lista vence a las 24 h aunque lea; si vuelve, se queda', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const [sale, vuelve] = [await telefono(), await telefono()];
    await respaldar(s, a, [sale, vuelve]);
    for (const t of [sale, vuelve]) await alta(s, t, { agente: a.id });
    await respaldar(s, a, []);
    const fin = s.reloj.t + DIA;
    s.reloj.t = fin - 1000;
    for (const t of [sale, vuelve]) {
      expect(await leer(s, t)).toBe('200');
      expect(await alta(s, t, { agente: a.id })).toBe('201');
      expect(buzonesDe(s)[t.id]!.vence).toBe(fin);
    }
    await respaldar(s, a, [vuelve]);
    s.reloj.t = fin + MIN;
    expect(await leer(s, sale)).toBe('401 firma');
    expect(await leer(s, vuelve)).toBe('200');
  });

  it('un PUT no le quita a otro agente un telefono que lo nombro; uno migrado sin agente toma al primero que lo liste, y su alta lo corrige', async () => {
    let s = await levantar();
    const [a, b] = [await agenteNuevo(s), await agenteNuevo(s)];
    const [suyo, migrado] = [await telefono(), await telefono()];
    await respaldar(s, a, [suyo]);
    await altas(s, a, suyo);
    s = await deAntes(s, [migrado]);
    await respaldar(s, b, [suyo, migrado]);
    await respaldar(s, a, [suyo, migrado]);
    expect(buzonesDe(s)[suyo.id]!.agente).toBe(a.id);
    expect(buzonesDe(s)[migrado.id]!.agente).toBe(b.id);
    // el que lo tomo lo quita: el alta que nombra al suyo lo salva
    await respaldar(s, b, []);
    expect(buzonesDe(s)[suyo.id]!.vence).toBeUndefined();
    expect(buzonesDe(s)[migrado.id]!.vence).toBeDefined();
    // sin nombrar a nadie conserva el que tenia
    await alta(s, migrado);
    expect(buzonesDe(s)[migrado.id]!.agente).toBe(b.id);
    await alta(s, migrado, { agente: a.id });
    expect(buzonesDe(s)[migrado.id]).toMatchObject({ agente: a.id });
    expect(buzonesDe(s)[migrado.id]!.vence).toBeUndefined();
    // a uno que no existe no se cambia
    await alta(s, migrado, { agente: idAzar() });
    expect(buzonesDe(s)[migrado.id]!.agente).toBe(a.id);
  });

  it('al pasar de 12 buzones se borra el quitado mas antiguo', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const tels = await Promise.all(Array.from({ length: 14 }, telefono));
    const [q1, q2, ...resto] = tels as [Parte, Parte, ...Parte[]];
    const lista = resto.slice(0, 7);
    const prov = resto.slice(7);
    await respaldar(s, a, [q1, q2]);
    await altas(s, a, q1, q2);
    await respaldar(s, a, [q1]);
    await respaldar(s, a, []);
    const [s1, s2] = [sesionNueva(), sesionNueva()];
    await respaldar(s, a, lista, [{ id: s1, dura: 900 }, { id: s2, dura: 900 }]);
    const entra = (i: number) => alta(s, prov[i]!, { agente: a.id, sesion: i < 3 ? s1 : s2 });
    // q2 salio antes que q1. Con el del agente van 3; siete de la lista y dos conectandose son 12
    await altas(s, a, ...lista);
    for (const i of [0, 1]) expect(await entra(i)).toBe('201');
    expect(Object.keys(buzonesDe(s))).toHaveLength(12);
    expect(await entra(2)).toBe('201');
    expect(Object.keys(buzonesDe(s))).toHaveLength(12);
    expect(buzonesDe(s)[q2.id]).toBeUndefined();
    expect(buzonesDe(s)[q1.id]).toBeDefined();
    expect(await entra(3)).toBe('201');
    expect(buzonesDe(s)[q1.id]).toBeUndefined();
    // ya no queda ninguno quitado: no cabe otro, y no se crea ni se borra nada
    const antes = buzonesDe(s);
    expect(await entra(4)).toBe('429 cupo');
    expect(buzonesDe(s)).toEqual(antes);
    // a los demas no les afecta, y el suyo se confirma igual
    await altas(s, a, lista[0]!);
    await telefonoDePrueba(s, await agenteNuevo(s));
  });

  it('un telefono firme de un agente no pasa a otro que no lo tiene en su lista; cuando lo tiene, si', async () => {
    const s = await levantar();
    const [a, m] = [await agenteNuevo(s), await agenteNuevo(s)];
    const quitado = await telefono();
    await respaldar(s, a, [quitado]);
    await alta(s, quitado, { agente: a.id });
    await respaldar(s, a, []);
    // m intenta meter los suyos, con mensajes, en la cuenta de a: 14, en dos tandas
    const suyos = await Promise.all(Array.from({ length: 14 }, telefono));
    for (const tanda of [suyos.slice(0, 7), suyos.slice(7)]) {
      await respaldar(s, m, tanda);
      for (const t of tanda) {
        expect(await alta(s, t, { agente: m.id })).toBe('201');
        expect((await m.dejar(t.id, { x: 'y'.repeat(1000) })).status).toBe(202);
        expect(await alta(s, t, { agente: a.id })).toBe('201');
      }
    }
    const deA = () => Object.entries(buzonesDe(s)).filter(([, b]) => b.agente === a.id).map(([id]) => id);
    expect(deA()).toEqual([quitado.id]);
    const pasa = suyos[13]!;
    await respaldar(s, a, [pasa]);
    expect(buzonesDe(s)[pasa.id]!.agente).toBe(m.id);
    expect(await alta(s, pasa, { agente: a.id })).toBe('201');
    expect(deA().sort()).toEqual([quitado.id, pasa.id].sort());
  });

  it('con el agente lleno, el buzon que ya existe no se pierde: 201 si se queda donde estaba, 429 si no cabe', async () => {
    // lleno con siete, el suyo y seis de su lista: con el tope de siempre no se llena de los que no se pueden desalojar
    let s = await levantar({ topes: { buzonesPorAgente: 7 } });
    const [a, m] = [await agenteNuevo(s), await agenteNuevo(s)];
    const [deM, suelto, listado] = [await telefono(), await telefono(), await telefono()];
    s = await deAntes(s, [suelto]);
    await respaldar(s, m, [deM, listado]);
    await altas(s, m, deM, listado);
    const suyos = await Promise.all(Array.from({ length: 6 }, telefono));
    await respaldar(s, a, [...suyos, listado]);
    await altas(s, a, ...suyos);
    const antes = buzonesDe(s);
    expect(await alta(s, deM, { agente: a.id })).toBe('201');
    expect(await alta(s, suelto, { agente: a.id })).toBe('201');
    expect(await alta(s, listado, { agente: a.id })).toBe('429 cupo');
    expect(buzonesDe(s)).toEqual(antes);
    for (const t of [deM, suelto, listado]) expect(await leer(s, t)).toBe('200');
  });

  it('uno sin agente que nadie lista sigue sin agente y no desaloja al quitado de otro; uno de la lista, si', async () => {
    let s = await levantar({ topes: { buzonesPorAgente: 8 } });
    const a = await agenteNuevo(s);
    const [suelto, listado] = [await telefono(), await telefono()];
    s = await deAntes(s, [suelto]);
    const tels = await Promise.all(Array.from({ length: 7 }, telefono));
    await respaldar(s, a, tels);
    await altas(s, a, ...tels);
    await respaldar(s, a, tels.slice(0, 6));
    const antes = buzonesDe(s);
    expect(await alta(s, suelto, { agente: a.id })).toBe('201');
    expect(buzonesDe(s)).toEqual(antes);
    expect(antes[suelto.id]!.agente).toBeUndefined();
    await respaldar(s, a, [...tels.slice(0, 6), listado]);
    expect(await alta(s, listado, { agente: a.id })).toBe('201');
    expect(buzonesDe(s)[tels[6]!.id]).toBeUndefined();
    expect(buzonesDe(s)[listado.id]).toMatchObject({ agente: a.id });
  });

  it('registrarse otra vez nombrando a su agente, que nunca mando lista, no le pone plazo; si la mando sin el, si. Uno sin agente no toma a quien no lo lista', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const [t, suelto] = [await telefono(), await telefono()];
    s = await deAntes(s, [t], a.id);
    s = await deAntes(s, [suelto]);
    const sigueSuelto = async () => {
      expect(await alta(s, suelto, { agente: a.id })).toBe('201');
      expect(buzonesDe(s)[suelto.id]!.agente).toBeUndefined();
      expect(buzonesDe(s)[suelto.id]!.vence).toBeUndefined();
    };
    expect(await alta(s, t, { agente: a.id })).toBe('201');
    expect(buzonesDe(s)[t.id]).toMatchObject({ agente: a.id });
    expect(buzonesDe(s)[t.id]!.vence).toBeUndefined();
    await sigueSuelto();
    await respaldar(s, a, []);
    const vence = s.reloj.t + DIA;
    expect(await alta(s, t, { agente: a.id })).toBe('201');
    expect(buzonesDe(s)[t.id]!.vence).toBe(vence);
    await sigueSuelto();
  });

  it('si se pierde agentes.json, una lista firmada justo antes se rechaza y una nueva entra', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    const ts = ++s.reloj.t;
    expect(await respaldar(s, a, [t], [], ts)).toBe('204');
    await respaldar(s, a, []);
    await s.r.cerrar();
    cierres = [];
    rmSync(join(s.dir, 'agentes.json'));
    s = await levantar({ dir: s.dir, reloj: s.reloj });
    const corte = s.reloj.t;
    expect(await respaldar(s, a, [t], [], ts)).toBe('409 viejo');
    expect(await respaldar(s, a, [t], [], corte)).toBe('409 viejo');
    expect(agentesDe(s)[a.id]).toMatchObject({ telefonos: [], respaldoTs: 0 });
    expect(await respaldar(s, a, [t], [], corte + 1)).toBe('204');
  });

  it('la lista sobrevive a que el buzon del agente venza por inactividad', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    await respaldar(s, a, [t]);
    const s2 = await reiniciar(s);
    s2.reloj.t += 31 * DIA;
    expect(await leer(s2, a)).toBe('401 firma');
    expect(buzonesDe(s2)[a.id]).toBeUndefined();
    expect(await alta(s2, t, { agente: a.id, sesion: sesionNueva() })).toBe('201');
    expect(buzonesDe(s2)[t.id]).toMatchObject({ agente: a.id });
    expect(buzonesDe(s2)[t.id]!.vence).toBeUndefined();
    expect(agentesDe(s2)[a.id]!.telefonos).toEqual([t.d.publica]);
  });

  it('si no se pueden guardar los buzones da 500, y al arrancar se ponen de acuerdo con la lista', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    await respaldar(s, a, [t]);
    await alta(s, t, { agente: a.id });
    const tmp = join(s.dir, '.buzones.json.tmp');
    mkdirSync(tmp);
    expect(await respaldar(s, a, [])).toBe('500');
    rmdirSync(tmp);
    expect(agentesDe(s)[a.id]!.telefonos).toEqual([]);
    expect(buzonesDe(s)[t.id]!.vence).toBeUndefined();
    s = await reiniciar(s);
    const vence = s.reloj.t + DIA;
    expect(buzonesDe(s)[t.id]!.vence).toBe(vence);
    // y otro reinicio no le da mas plazo
    s.reloj.t += MIN;
    s = await reiniciar(s);
    expect(buzonesDe(s)[t.id]!.vence).toBe(vence);
  });

  it('tras otra migracion (corrio el relevo viejo) el quitado vuelve a tener 24 h y el de la lista sigue firme', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const [queda, sale] = [await telefono(), await telefono()];
    await respaldar(s, a, [queda, sale]);
    await altas(s, a, queda, sale);
    await respaldar(s, a, [queda]);
    await s.r.cerrar();
    cierres = [];
    writeFileSync(join(s.dir, 'buzones.json'), JSON.stringify({ version: 1, buzones: buzonesDe(s) }));
    s.reloj.t += MIN;
    s = await levantar({ dir: s.dir, reloj: s.reloj });
    expect(buzonesDe(s)[sale.id]).toMatchObject({ agente: a.id, vence: s.reloj.t + DIA });
    expect(buzonesDe(s)[queda.id]!.agente).toBe(a.id);
    expect(buzonesDe(s)[queda.id]!.vence).toBeUndefined();
  });

  it('al arrancar no da por quitados los telefonos de un agente que nunca mando una lista', async () => {
    let s = await levantar();
    const a = await agenteNuevo(s);
    const t = await telefono();
    s = await reiniciar(await deAntes(s, [t], a.id));
    expect(buzonesDe(s)[t.id]).toMatchObject({ agente: a.id });
    expect(buzonesDe(s)[t.id]!.vence).toBeUndefined();
  });
});

describe('buzones provisionales', () => {
  async function conSesion(dura = 600) {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const sesion = sesionNueva();
    expect(await respaldar(s, a, [], [{ id: sesion, dura }])).toBe('204');
    return { s, a, sesion, venceSesion: s.reloj.t + dura * 1000, mas: { agente: a.id, sesion } };
  }

  it('vence 5 minutos despues de la sesion, aunque lea o se registre otra vez', async () => {
    const { s, a, sesion, venceSesion, mas } = await conSesion();
    const t = await telefono();
    expect(await alta(s, t, mas)).toBe('201');
    const fin = venceSesion + 5 * MIN;
    expect(buzonesDe(s)[t.id]).toMatchObject({ agente: a.id, sesion, vence: fin });
    s.reloj.t = fin - 1000;
    expect(await leer(s, t)).toBe('200');
    expect(await alta(s, t, mas)).toBe('201');
    // ni otra sesion se lo alarga
    const otra = sesionNueva();
    await respaldar(s, a, [], [{ id: otra, dura: 900 }]);
    expect(await alta(s, t, { agente: a.id, sesion: otra })).toBe('201');
    expect(buzonesDe(s)[t.id]!.vence).toBe(fin);
    s.reloj.t = fin + MIN;
    expect(await leer(s, t)).toBe('401 firma');
    expect(buzonesDe(s)[t.id]).toBeUndefined();
  });

  it('con el plazo cumplido, registrarse es un alta nueva aunque falte la purga del minuto', async () => {
    const { s, a, venceSesion, mas } = await conSesion();
    const t = await telefono();
    await alta(s, t, mas);
    const { epoca } = buzonesDe(s)[t.id]!;
    s.reloj.t = venceSesion + 5 * MIN - 10;
    await leer(s, t);
    // la sesion de antes ya vencio: entra con otra
    const otra = sesionNueva();
    await respaldar(s, a, [], [{ id: otra, dura: 900 }]);
    s.reloj.t += 10;
    expect(await alta(s, t, { agente: a.id, sesion: otra })).toBe('201');
    expect(buzonesDe(s)[t.id]!.epoca).not.toBe(epoca);
  });

  it('tres vivos a la vez; borrar uno deja lugar', async () => {
    const { s, mas } = await conSesion();
    const [t1, t2, t3, t4] = [await telefono(), await telefono(), await telefono(), await telefono()];
    for (const t of [t1, t2, t3]) expect(await alta(s, t, mas)).toBe('201');
    expect(await alta(s, t4, mas)).toBe('429 cupo');
    expect(buzonesDe(s)[t4.id]).toBeUndefined();
    expect(await quitar(s, t2)).toBe('204');
    expect(await alta(s, t4, mas)).toBe('201');
  });

  it('uno de la lista que tiene que recrear su buzon desaloja al provisional mas antiguo; otro provisional, no', async () => {
    const s = await levantar();
    const a = await agenteNuevo(s);
    const tels = await Promise.all(Array.from({ length: 7 }, telefono));
    const [s1, s2] = [sesionNueva(), sesionNueva()];
    const sesiones = [{ id: s1, dura: 300 }, { id: s2, dura: 600 }];
    await respaldar(s, a, tels, sesiones);
    for (const t of tels) await alta(s, t, { agente: a.id });
    const pierde = tels[6]!;
    await quitar(s, pierde);
    const prov = await Promise.all(Array.from({ length: 5 }, telefono));
    // el de s1 vence antes, aunque entre despues
    for (const t of prov.slice(0, 3)) expect(await alta(s, t, { agente: a.id, sesion: s2 })).toBe('201');
    for (const t of prov.slice(3)) expect(await alta(s, t, { agente: a.id, sesion: s1 })).toBe('201');
    expect(Object.keys(buzonesDe(s))).toHaveLength(12);
    expect(await alta(s, await telefono(), { agente: a.id, sesion: s1 })).toBe('429 cupo');
    expect(await alta(s, pierde, { agente: a.id })).toBe('201');
    const quedan = buzonesDe(s);
    expect(Object.keys(quedan)).toHaveLength(12);
    expect(quedan[pierde.id]!.vence).toBeUndefined();
    expect(prov.filter((t) => !quedan[t.id])).toEqual([prov[3]]);
  });

  it('un provisional no deja libre su lugar nombrando a otro agente', async () => {
    const { s, a, mas } = await conSesion();
    const otro = await agenteNuevo(s);
    const t = await telefono();
    await alta(s, t, mas);
    expect(await alta(s, t, { agente: otro.id })).toBe('201');
    expect(buzonesDe(s)[t.id]!.agente).toBe(a.id);
  });

  it('al entrar en la lista deja de ser provisional', async () => {
    const { s, a, venceSesion, mas } = await conSesion();
    const t = await telefono();
    await alta(s, t, mas);
    expect(await respaldar(s, a, [t])).toBe('204');
    const b = buzonesDe(s)[t.id]!;
    expect(b.agente).toBe(a.id);
    expect(b.sesion).toBeUndefined();
    expect(b.vence).toBeUndefined();
    s.reloj.t = venceSesion + 6 * MIN;
    expect(await leer(s, t)).toBe('200');
  });

  it('sesion y provisional sobreviven a un reinicio del relevo', async () => {
    const { s, venceSesion, mas } = await conSesion();
    const [t1, t2] = [await telefono(), await telefono()];
    await alta(s, t1, mas);
    const antes = buzonesDe(s)[t1.id]!;
    const s2 = await reiniciar(s);
    expect(buzonesDe(s2)[t1.id]).toEqual(antes);
    expect(await leer(s2, t1)).toBe('200');
    expect(await alta(s2, t2, mas)).toBe('201');
    expect(buzonesDe(s2)[t2.id]!.vence).toBe(venceSesion + 5 * MIN);
  });

  it('con la sesion vencida o retirada, inventada o de otro agente: 403, y no se crea nada', async () => {
    const { s, a, sesion, venceSesion, mas } = await conSesion();
    const otro = await agenteNuevo(s);
    const t = await telefono();
    for (const malo of [{}, { agente: a.id }, { sesion }, { agente: a.id, sesion: sesionNueva() }, { agente: otro.id, sesion }, { agente: idAzar(), sesion }]) {
      expect(await alta(s, t, malo), JSON.stringify(malo)).toBe('403 sin-respaldo');
    }
    await respaldar(s, a, []);
    expect(await alta(s, t, mas)).toBe('403 sin-respaldo');
    const otra = sesionNueva();
    await respaldar(s, a, [], [{ id: otra, dura: 60 }]);
    s.reloj.t = Math.max(venceSesion, s.reloj.t + 60_000);
    expect(await alta(s, t, { agente: a.id, sesion: otra })).toBe('403 sin-respaldo');
    expect(buzonesDe(s)[t.id]).toBeUndefined();
  });

  it('agente o sesion sin su forma: 400; en el alta de un agente no se miran', async () => {
    const s = await levantar();
    const t = await telefono();
    for (const mas of [{ agente: 7 }, { agente: 'corto' }, { agente: idAzar(), sesion: 'corta' }, { sesion: null }]) {
      expect(await alta(s, t, mas)).toBe('400 invalido');
    }
    const x = await identidadDeAgente();
    expect(await alta(s, x, { ...(await cuerpoDeAlta(s, x, codigoDeAlta(s.dir, s.ts()))), agente: 7, sesion: 7 })).toBe('201');
  });
});
