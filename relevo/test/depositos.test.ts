// Dejar un mensaje con firma: quien puede dejarle a quien, cuanto, y que una firma sirva una sola vez.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { CABECERA_DE, puedeDejar } from '../src/autorizar.js';
import type { Buzon } from '../src/buzones.js';
import { crearRelevo, type TopesRelevo } from '../src/servidor.js';
import { agenteDePrueba, type AgentePrueba, ClienteViejo, duenoEd, duenoP256, escribirV1, type Dueno, type Parte, telefonoDePrueba } from './ayuda.js';

const T0 = 1_800_000_000_000;
const DIA = 86_400_000;

let cierres: Array<() => Promise<void>> = [];
let carpetas: string[] = [];
const carpeta = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-'));
  carpetas.push(dir);
  return dir;
};
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of cierres) await c();
  cierres = [];
  for (const d of carpetas) rmSync(d, { recursive: true, force: true });
  carpetas = [];
  vi.restoreAllMocks();
});

describe('puedeDejar', () => {
  const buzon = (mas: Partial<Buzon>): Buzon => ({ tipo: 'p256', publica: 'T', push: null, siguiente: 1, mensajes: [], leido: 0, epoca: 'e', ...mas });
  const A = buzon({ tipo: 'ed25519', publica: 'A' });
  const B = buzon({ tipo: 'ed25519', publica: 'B' });
  const T = buzon({ agente: 'a' });
  const listas: Record<string, string[]> = { a: ['T', 'T2'], b: ['U'] };
  const puede = (de: [string, Buzon], destino: [string, Buzon], mas: { t?: unknown; bytes?: number; yaDejo?: number } = {}) =>
    puedeDejar({ idDe: de[0], de: de[1], idDestino: destino[0], destino: destino[1], listaDe: (id) => listas[id] ?? [], t: 'x', bytes: 10, yaDejo: 0, ...mas });

  it('un agente y el telefono de su lista se dejan en los dos sentidos, sin tope de veces', () => {
    expect(puede(['a', A], ['t', T])).toBe('ok');
    expect(puede(['t', T], ['a', A])).toBe('ok');
    expect(puede(['t', T], ['a', A], { bytes: 65536, yaDejo: 99 })).toBe('ok');
  });

  it('nadie mas: sin-respaldo', () => {
    const T2 = buzon({ publica: 'T2', agente: 'a' });
    const quitado = buzon({ publica: 'Q', agente: 'a', vence: 5 });
    const deOtro = buzon({ publica: 'U', agente: 'b' });
    const sinAgente = buzon({});
    // lo nombra, pero ese agente no lo tiene en su lista
    const colado = buzon({ publica: 'X', agente: 'a' });
    for (const [de, destino] of [
      [['t', T], ['t2', T2]], [['a', A], ['b', B]], [['a', A], ['a', A]], [['t', T], ['t', T]],
      [['q', quitado], ['a', A]], [['a', A], ['q', quitado]],
      [['u', deOtro], ['a', A]], [['a', A], ['u', deOtro]],
      [['t', sinAgente], ['a', A]], [['a', A], ['t', sinAgente]],
      [['x', colado], ['a', A]], [['a', A], ['x', colado]],
    ] as Array<[[string, Buzon], [string, Buzon]]>) {
      expect(puede(de, destino, { t: 'emparejar' }), `${de[0]} a ${destino[0]}`).toBe('sin-respaldo');
    }
  });

  it('un provisional solo le deja a su agente un emparejar, de hasta 8 KiB y tres veces', () => {
    const P = buzon({ publica: 'P', agente: 'a', sesion: 's', vence: 5 });
    const bien = { t: 'emparejar', bytes: 8192 };
    for (const yaDejo of [0, 1, 2]) expect(puede(['p', P], ['a', A], { ...bien, yaDejo })).toBe('ok');
    expect(puede(['p', P], ['a', A], { ...bien, yaDejo: 3 })).toBe('cupo');
    expect(puede(['p', P], ['a', A], { ...bien, bytes: 8193 })).toBe('sin-respaldo');
    for (const t of ['solicitud', 'Emparejar', undefined, ['emparejar']]) expect(puede(['p', P], ['a', A], { ...bien, t })).toBe('sin-respaldo');
    expect(puede(['p', P], ['b', B], bien)).toBe('sin-respaldo');
    expect(puede(['p', P], ['t', T], bien)).toBe('sin-respaldo');
    // la excepcion es del telefono: su agente no le deja nada hasta tenerlo en la lista
    expect(puede(['a', A], ['p', P], bien)).toBe('sin-respaldo');
  });
});

interface Relevo {
  base: string;
  dir: string;
  reloj: { t: number };
  pushes: string[];
  ts(): number;
}
async function levantar(x: { dir?: string; topes?: Partial<TopesRelevo> } = {}): Promise<Relevo> {
  const dir = x.dir ?? carpeta();
  const reloj = { t: T0 };
  const pushes: string[] = [];
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({
      datos: join(dir, 'buzones.json'),
      puerto,
      dirPwa: dir,
      reloj: () => reloj.t,
      topes: { creacionesPorIpHora: 1000, ...x.topes },
      push: async (_sub, carga) => void pushes.push(carga),
    });
    try {
      await r.escuchar();
    } catch (e) {
      if (intento >= 5 || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      continue;
    }
    cierres.push(() => r.cerrar());
    return { base: `http://127.0.0.1:${puerto}`, dir, reloj, pushes, ts: () => ++reloj.t };
  }
}

interface Peticion { ruta: string; method: string; body?: string; headers: Record<string, string> }

/** `202`, o el estado con su codigo. */
async function enviar(s: Relevo, p: Peticion): Promise<string> {
  const { ruta, ...resto } = p;
  const r = await fetch(s.base + ruta, resto);
  const j = r.status === 204 ? {} : ((await r.json()) as { codigo?: string; error?: string });
  if (r.status >= 400) expect(j.error).toBeTruthy();
  return j.codigo ? `${r.status} ${j.codigo}` : String(r.status);
}
async function firmada(s: Relevo, d: Dueno, method: string, ruta: string, obj?: unknown, ts = ++s.reloj.t): Promise<Peticion> {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  return { ruta, method, headers: { 'x-santo-firma': await d.firmar(method, ruta, ts, body) }, ...(body ? { body } : {}) };
}
/** Un deposito firmado por `de`, listo para mandar (o para mandarlo dos veces). */
async function deposito(s: Relevo, de: Parte, destino: string, cuerpo: unknown = { t: 'x' }, mas: Record<string, string> = {}): Promise<Peticion> {
  const p = await firmada(s, de.d, 'POST', `/api/buzon/${destino}/mensajes`, { cuerpo });
  return { ...p, headers: { ...p.headers, [CABECERA_DE]: de.id, ...mas } };
}
const dejar = async (s: Relevo, de: Parte, a: Parte, cuerpo?: unknown) => enviar(s, await deposito(s, de, a.id, cuerpo));
/** Como lo deja un cliente de antes. */
const sinFirma = async (s: Relevo, id: string, cuerpo: unknown = { t: 'x' }) => {
  const r = await new ClienteViejo(s).dejar(id, cuerpo);
  const { codigo } = (await r.json()) as { codigo?: string };
  return codigo ? `${r.status} ${codigo}` : String(r.status);
};
/** El dueno lee y acusa todo. */
async function vaciar(a: Pick<AgentePrueba, 'leer' | 'acusar'>): Promise<void> {
  const { epoca, mensajes } = await a.leer();
  expect((await a.acusar(epoca, mensajes.at(-1)!.n)).status).toBe(204);
}

const alta = async (s: Relevo, p: Parte, mas: object = {}) =>
  enviar(s, await firmada(s, p.d, 'POST', '/api/buzon', { id: p.id, tipo: p.d.tipo, publica: p.d.publica, ...mas }));
const respaldar = async (s: Relevo, a: Parte, telefonos: Parte[], sesiones: Array<{ id: string; dura: number }> = []) =>
  enviar(s, await firmada(s, a.d, 'PUT', `/api/buzon/${a.id}/telefonos`, { telefonos: telefonos.map((t) => t.d.publica), sesiones }));
const conPush = async (s: Relevo, p: Parte) =>
  enviar(s, await firmada(s, p.d, 'PUT', `/api/buzon/${p.id}/push`, { suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } }));
const quedan = (s: Relevo, id: string) =>
  (JSON.parse(readFileSync(join(s.dir, 'buzones.json'), 'utf8')) as { buzones: Record<string, Buzon> }).buzones[id]!.mensajes.map((m) => (m.cuerpo as { t: string }).t);
/** El aviso sale despues de contestar. */
const reposo = () => new Promise((r) => setTimeout(r, 30));

async function telefono(): Promise<Parte> {
  const d = await duenoP256();
  return { id: idBuzonTelefono(deB64u(d.publica)), d };
}
/** Un agente con un telefono en su lista, y ese telefono con push. */
async function pareja(s: Relevo) {
  const a = await agenteDePrueba(s);
  const t = await telefonoDePrueba(s, a);
  expect(await conPush(s, t)).toBe('204');
  return { a, t };
}

describe('depositos firmados', () => {
  it('deposito firmado: 202 y avisa', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    expect(await dejar(s, a, t, { t: 'solicitud' })).toBe('202');
    expect(await dejar(s, t, a, { t: 'respuesta' })).toBe('202');
    await reposo();
    expect(quedan(s, t.id)).toEqual(['solicitud']);
    expect(quedan(s, a.id)).toEqual(['respuesta']);
    expect(s.pushes).toEqual(['{"t":"hay-algo"}']);
  });

  it('con la firma de otro, con x-santo-de cambiado o repetida: 401 y sin aviso push', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    const otro = await agenteDePrueba(s);
    const solicitud = { t: 'solicitud' };
    // otro firma y dice ser el agente
    expect(await enviar(s, await deposito(s, { id: a.id, d: otro.d }, t.id, solicitud))).toBe('401 firma');
    // firma el agente y la cabecera nombra a otro
    for (const de of [otro.id, t.id, '', 'con espacio', `${a.id}, ${a.id}`, 'x'.repeat(65)]) {
      expect(await enviar(s, await deposito(s, a, t.id, solicitud, { [CABECERA_DE]: de })), de).toBe('401 firma');
    }
    // una sola de las dos cabeceras, o una firma sin forma: no pasa por deposito de los de antes
    for (const quitar of [CABECERA_DE, 'x-santo-firma']) {
      const p = await deposito(s, a, t.id, solicitud);
      delete p.headers[quitar];
      expect(await enviar(s, p), quitar).toBe('401 firma');
    }
    expect(await enviar(s, await deposito(s, a, t.id, solicitud, { 'x-santo-firma': '' }))).toBe('401 firma');
    // otro cuerpo, otro buzon, o fuera de hora
    const p = await deposito(s, a, t.id, solicitud);
    expect(await enviar(s, { ...p, body: JSON.stringify({ cuerpo: { t: 'generada' } }) })).toBe('401 firma');
    expect(await enviar(s, { ...p, ruta: `/api/buzon/${otro.id}/mensajes` })).toBe('401 firma');
    s.reloj.t += 120_001;
    expect(await enviar(s, p)).toBe('401 firma');
    await reposo();
    expect(s.pushes).toEqual([]);

    const bueno = await deposito(s, a, t.id, solicitud);
    expect(await enviar(s, bueno)).toBe('202');
    expect(await enviar(s, bueno)).toBe('401 firma');
    await reposo();
    expect(s.pushes.length).toBe(1);
    expect(quedan(s, t.id)).toEqual(['solicitud']);
  });

  it('un deposito rechazado por ritmo no gasta la firma', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    for (let i = 0; i < 60; i++) expect(await dejar(s, t, a)).toBe(i < 50 ? '202' : '429 lleno');
    // los rechazados por lleno tampoco cuentan para el ritmo: faltan 10
    await vaciar(a);
    for (let i = 0; i < 10; i++) expect(await dejar(s, t, a)).toBe('202');
    const p = await deposito(s, t, a.id);
    expect(await enviar(s, p)).toBe('429 ritmo');
    s.reloj.t += 60_001;
    expect(await enviar(s, p)).toBe('202');
    expect(await enviar(s, p)).toBe('401 firma');
  });

  it('un deposito rechazado por falta de sitio no gasta la firma', async () => {
    const s = await levantar({ topes: { mensajes: 1 } });
    const { a, t } = await pareja(s);
    expect(await dejar(s, t, a)).toBe('202');
    const p = await deposito(s, t, a.id);
    expect(await enviar(s, p)).toBe('429 lleno');
    await vaciar(a);
    expect(await enviar(s, p)).toBe('202');
    await vaciar(a);
    expect(await enviar(s, p)).toBe('401 firma');
  });

  it('60 por minuto por quien deja y 60 por destino; la IP no cuenta', async () => {
    const s = await levantar({ topes: { mensajes: 1000, depositosPorIpMin: 1 } });
    const { a, t } = await pareja(s);
    const t2 = await telefonoDePrueba(s, a);
    // por destino: entre los dos llenan el minuto del agente, y a cada uno le sobra del suyo
    for (let i = 0; i < 60; i++) expect(await dejar(s, i % 2 ? t : t2, a)).toBe('202');
    expect(await dejar(s, t, a)).toBe('429 ritmo');
    // por quien deja: el agente reparte 60 entre dos buzones
    for (let i = 0; i < 60; i++) expect(await dejar(s, a, i % 2 ? t : t2)).toBe('202');
    expect(await dejar(s, a, t)).toBe('429 ritmo');
    s.reloj.t += 60_001;
    expect(await dejar(s, a, t)).toBe('202');
  });

  it('x-santo-de de un buzon que no existe: 401; destino que no existe: 404 no-existe', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    expect(await dejar(s, await telefono(), a)).toBe('401 firma');
    expect(await dejar(s, a, await telefono())).toBe('404 no-existe');
    // sin firma buena no se averigua que buzones hay
    expect(await enviar(s, await deposito(s, { id: a.id, d: t.d }, 'nada'))).toBe('401 firma');
  });

  it('lleno, lleno-total y grande llevan su codigo', async () => {
    const s = await levantar({ topes: { mensajes: 2, bytesTotal: 100 } });
    const { a, t } = await pareja(s);
    const grande = { t: 'x', r: 'y'.repeat(65536) };
    expect(await dejar(s, a, t, grande)).toBe('413 grande');
    expect(await dejar(s, a, t, 'y'.repeat(70_000))).toBe('413 grande');
    expect(await dejar(s, a, t, { t: 'x', r: 'y'.repeat(100) })).toBe('503 lleno-total');
    for (let i = 0; i < 2; i++) expect(await dejar(s, a, t)).toBe('202');
    expect(await dejar(s, a, t)).toBe('429 lleno');
    for (const malo of [7, null, false]) expect(await dejar(s, a, t, malo)).toBe('400 invalido');
  });

  it('los de un cliente de antes, sin firma: los mismos codigos, y solo ellos gastan el minuto de la IP', async () => {
    const dir = carpeta();
    const [a, t]: [Parte, Parte] = [{ id: b64u(azar(32)), d: duenoEd() }, await telefono()];
    escribirV1(join(dir, 'buzones.json'), [a, t], T0);
    const s = await levantar({ dir, topes: { mensajes: 3, bytesTotal: 100, depositosPorIpMin: 4 } });
    // un deposito firmado no es de los suyos: no gasta
    const otros = await pareja(s);
    expect(await dejar(s, otros.a, otros.t)).toBe('202');
    await vaciar(otros.t);
    expect(await sinFirma(s, t.id)).toBe('202');
    expect(await sinFirma(s, 'nada')).toBe('404 no-existe');
    expect(await sinFirma(s, t.id, { t: 'x', r: 'y'.repeat(65536) })).toBe('413 grande');
    expect(await sinFirma(s, t.id, { t: 'x', r: 'y'.repeat(100) })).toBe('503 lleno-total');
    for (const malo of [7, null, false]) expect(await sinFirma(s, t.id, malo)).toBe('400 invalido');
    for (let i = 0; i < 2; i++) expect(await sinFirma(s, t.id)).toBe('202');
    expect(await sinFirma(s, t.id)).toBe('429 lleno');
    expect(await sinFirma(s, a.id)).toBe('202');
    expect(await sinFirma(s, a.id)).toBe('429 ritmo');
    expect(await dejar(s, otros.a, otros.t)).toBe('202');
  });

  it('el id de antes de un telefono vale en la ruta y en x-santo-de, y no da un segundo uso a la firma', async () => {
    const dir = carpeta();
    const a: Parte = { id: b64u(azar(32)), d: duenoEd() };
    const t = await telefono();
    const viejo: Parte = { id: 'telefonoUnoDe22caracte', d: t.d };
    const v1 = ({ d }: Parte) => ({ tipo: d.tipo, publica: d.publica, push: null, siguiente: 1, mensajes: [], leido: T0 - DIA });
    writeFileSync(join(dir, 'buzones.json'), JSON.stringify({ version: 1, buzones: { [a.id]: v1(a), [viejo.id]: v1(viejo) } }));
    const s = await levantar({ dir });
    expect(await respaldar(s, a, [t])).toBe('204');
    expect(await dejar(s, a, viejo)).toBe('202');
    expect(await dejar(s, a, t)).toBe('202');
    // la cabecera no va firmada: cualquiera de los dos ids lleva a la misma llave
    for (const [con, otro] of [[viejo.id, t.id], [t.id, viejo.id]] as const) {
      const p = await deposito(s, t, a.id, { t: 'x' }, { [CABECERA_DE]: con });
      expect(await enviar(s, p)).toBe('202');
      expect(await enviar(s, { ...p, headers: { ...p.headers, [CABECERA_DE]: otro } })).toBe('401 firma');
    }
    expect(quedan(s, a.id).length).toBe(2);
  });

  it('un provisional: tres emparejar a su agente, y borrar su buzon no le da otros tres', async () => {
    const s = await levantar();
    const a = await agenteDePrueba(s);
    const t = await telefono();
    const sesion = b64u(azar(16));
    expect(await respaldar(s, a, [], [{ id: sesion, dura: 300 }])).toBe('204');
    expect(await alta(s, t, { agente: a.id, sesion })).toBe('201');
    expect(await dejar(s, t, a, { t: 'solicitud' })).toBe('403 sin-respaldo');
    expect(await dejar(s, t, a, { t: 'emparejar', ct: 'y'.repeat(8192) })).toBe('403 sin-respaldo');
    expect(await dejar(s, a, t, { t: 'ktel' })).toBe('403 sin-respaldo');
    // lo rechazado no cuenta
    for (let i = 0; i < 2; i++) expect(await dejar(s, t, a, { t: 'emparejar' })).toBe('202');
    expect(await enviar(s, await firmada(s, t.d, 'DELETE', `/api/buzon/${t.id}`))).toBe('204');
    expect(await alta(s, t, { agente: a.id, sesion })).toBe('201');
    expect(await dejar(s, t, a, { t: 'emparejar' })).toBe('202');
    expect(await dejar(s, t, a, { t: 'emparejar' })).toBe('429 cupo');
    // en la lista ya no es provisional
    expect(await respaldar(s, a, [t])).toBe('204');
    expect(await dejar(s, t, a, { t: 'r-panel' })).toBe('202');
    expect(await dejar(s, a, t, { t: 'ktel' })).toBe('202');
  });

  it('un buzon con el plazo cumplido no deja ni recibe, aunque falte la purga', async () => {
    const s = await levantar();
    for (const [deja, codigo] of [['telefono', '401 firma'], ['agente', '404 no-existe']]) {
      const { a, t } = await pareja(s);
      expect(await respaldar(s, a, [])).toBe('204');
      s.reloj.t += DIA - 100;
      await t.leer();
      s.reloj.t += 200;
      expect(await (deja === 'telefono' ? dejar(s, t, a) : dejar(s, a, t))).toBe(codigo);
    }
  });

  it('un agente y un telefono admitidos no le dejan nada a los de otro: 403, sin aviso y sin gastarle el minuto', async () => {
    const s = await levantar();
    const { a, t } = await pareja(s);
    const ajenos = await pareja(s);
    for (const de of [ajenos.a, ajenos.t]) {
      for (const para of [a, t]) for (let i = 0; i < 31; i++) expect(await dejar(s, de, para, { t: 'solicitud' })).toBe('403 sin-respaldo');
    }
    await reposo();
    expect(s.pushes).toEqual([]);
    expect([...quedan(s, t.id), ...quedan(s, a.id)]).toEqual([]);
    expect(await dejar(s, a, t)).toBe('202');
    expect(await dejar(s, t, a)).toBe('202');
  });

  it('un agente cuyo buzon quedo con otra llave que la de su registro no les deja nada a los telefonos de esa lista', async () => {
    const dir = carpeta();
    let s = await levantar({ dir });
    const { a, t } = await pareja(s);
    await cierres.pop()!();
    // sin probar, al arrancar no se sabe cual de las dos llaves es la buena y las dos se quedan
    const ruta = join(dir, 'agentes.json');
    const j = JSON.parse(readFileSync(ruta, 'utf8')) as { agentes: Record<string, { ed25519: string; probado: boolean }> };
    Object.assign(j.agentes[a.id]!, { ed25519: duenoEd().publica, probado: false });
    writeFileSync(ruta, JSON.stringify(j));
    s = await levantar({ dir });
    expect(await dejar(s, a, t, { t: 'solicitud' })).toBe('403 sin-respaldo');
    await reposo();
    expect(s.pushes).toEqual([]);
  });
});
