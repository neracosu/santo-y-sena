// Lo que se les sigue aceptando a los clientes de antes en los buzones que ya existian al actualizar, y cuando se acaba.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { CABECERA_DE } from '../src/autorizar.js';
import { Buzones, type Buzon } from '../src/buzones.js';
import type { TopesRelevo } from '../src/servidor.js';
import {
  agenteCon, agenteDePrueba, ClienteViejo, codigoDeAlta, cuerpoDeAlta, duenoEd, duenoP256, escribirV1, identidadDeAgente, pedirFirmado, relevoEn,
  telefonoCon, telefonoDePrueba, type AgentePrueba, type Parte, type TelefonoPrueba,
} from './ayuda.js';

const T0 = 1_800_000_000_000;
const DIA = 86_400_000;

let cierres: Array<() => unknown> = [];
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const c of cierres.reverse()) await c();
  cierres = [];
  vi.restoreAllMocks();
});

type Relevo = Awaited<ReturnType<typeof relevoEn>>;
/** Un telefono que ya estaba: el nuevo y el de antes son el mismo, con la misma llave. */
type Migrado = TelefonoPrueba & { viejo: ClienteViejo };

/** El relevo nuevo que acaba de migrar el archivo del viejo, con un agente y dos telefonos conectados. Nadie ha hablado todavia. `ajenos`: buzones que un extraño creo en el viejo. */
async function actualizado(topes: Partial<TopesRelevo> = {}, ajenos: Parte[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'gr-'));
  cierres.push(() => rmSync(dir, { recursive: true, force: true }));
  const x = await identidadDeAgente();
  const duenos = [await duenoP256(), await duenoP256()];
  const viejos = duenos.map((d) => ({ id: b64u(azar(16)), d }));
  escribirV1(join(dir, 'buzones.json'), [x, ...viejos, ...ajenos], T0);
  const reloj = { t: T0 };
  // `s` es siempre el relevo que corre: los clientes lo miran en cada peticion
  const s: Relevo = { ...(await relevoEn(dir, reloj, topes)) };
  cierres.push(() => s.cerrar());
  const [t1, t2] = viejos.map(({ id, d }, i) => ({ ...telefonoCon(s, duenos[i]!), viejo: nuevoViejo(s, id, d) })) as [Migrado, Migrado];
  const reiniciar = async (enMedio: () => void = () => undefined) => {
    await s.cerrar();
    enMedio();
    Object.assign(s, await relevoEn(dir, reloj, topes));
  };
  return { s, a: agenteCon(s, x), aViejo: nuevoViejo(s, x.id, x.d), t1, t2, reiniciar };
}
/** `base` se lee en cada peticion, para que sobreviva a un reinicio. */
const nuevoViejo = (s: Relevo, id: string, dueno: Parte['d']) =>
  new ClienteViejo({ get base() { return s.base; }, ts: s.ts, id, dueno });

async function dicho(r: Response | Promise<Response>): Promise<string> {
  const x = await r;
  const { codigo } = x.status === 204 ? {} : ((await x.json()) as { codigo?: string });
  return codigo ? `${x.status} ${codigo}` : String(x.status);
}
const alta = (s: Relevo, p: Parte, mas: object = {}) =>
  dicho(pedirFirmado(s, p.d, 'POST', '/api/buzon', { id: p.id, tipo: p.d.tipo, publica: p.d.publica, ...mas }));
/** El agente nuevo se presenta: su prueba, sin codigo. */
const probarse = async (s: Relevo, a: AgentePrueba) => expect(await alta(s, a, await cuerpoDeAlta(s, a))).toBe('201');
const listar = async (a: AgentePrueba, ...tels: TelefonoPrueba[]) => expect((await a.respaldar(tels.map((t) => t.d.publica))).status).toBe(204);
const tipos = async (r: Response) => ((await r.json()) as { mensajes: Array<{ cuerpo: { t: string } }> }).mensajes.map((m) => m.cuerpo.t);
const buzonesDe = (s: Relevo) => (JSON.parse(readFileSync(join(s.dir, 'buzones.json'), 'utf8')) as { buzones: Record<string, Buzon> }).buzones;
const agentesDe = (s: Relevo) =>
  JSON.parse(readFileSync(join(s.dir, 'agentes.json'), 'utf8')) as { agentes: Record<string, { probado: boolean }>; gastadas: Record<string, number> };
const reposo = () => new Promise((r) => setTimeout(r, 30));

describe('los clientes de antes', () => {
  it('la app vieja se registra, lee y aprueba durante la gracia', async () => {
    const { s, a, t1, t2 } = await actualizado();
    await probarse(s, a);
    await listar(a, t1, t2);
    expect((await a.dejar(t1.id, { t: 'solicitud' })).status).toBe(202);
    // con su id viejo en el cuerpo: es el buzon que ya tenia, no otro
    expect((await t1.viejo.registrar()).status).toBe(201);
    expect(Object.keys(buzonesDe(s)).length).toBe(3);
    expect(await tipos(await t1.viejo.leer())).toEqual(['solicitud']);
    expect(await tipos(await t1.viejo.leer())).toEqual([]);
    expect((await t1.viejo.dejar(a.id, { t: 'respuesta' })).status).toBe(202);
    expect((await a.leer()).mensajes.map((m) => m.cuerpo)).toEqual([{ t: 'respuesta' }]);
    await reposo();
    expect(s.pushes).toEqual(['{"t":"hay-algo"}']);
  });

  it('un agente viejo sigue funcionando, y avisando, hasta que presenta su prueba', async () => {
    const { s, a, aViejo, t1 } = await actualizado();
    expect((await aViejo.registrar()).status).toBe(201);
    // manda al id viejo, que es el que tiene guardado
    expect((await aViejo.dejar(t1.viejo.id, { t: 'solicitud' })).status).toBe(202);
    await reposo();
    expect(s.pushes).toEqual(['{"t":"hay-algo"}']);
    expect(await tipos(await t1.viejo.leer())).toEqual(['solicitud']);
    await t1.viejo.dejar(a.id, { t: 'respuesta' });
    expect(await tipos(await aViejo.leer())).toEqual(['respuesta']);
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(false);

    await probarse(s, a);
    expect(agentesDe(s)).toMatchObject({ agentes: { [a.id]: { probado: true } }, gastadas: {} });
    await t1.viejo.dejar(a.id, { t: 'otra' });
    expect(await dicho(aViejo.leer())).toBe('426 actualizar');
    expect((await a.leer()).mensajes.map((m) => m.cuerpo)).toEqual([{ t: 'otra' }]);
  });

  it('sin firma, a un telefono en gracia: la solicitud avisa, el 61 del minuto da 429 y un cuerpo null da 400', async () => {
    const { s, aViejo, t1, t2 } = await actualizado({ mensajes: 1000, depositosPorIpMin: 1000 });
    expect(await dicho(aViejo.dejar(t1.id, { t: 'solicitud' }))).toBe('202');
    await reposo();
    expect(s.pushes).toEqual(['{"t":"hay-algo"}']);
    for (const body of ['null', '{"cuerpo":null}', '7', '[]', '{roto']) {
      expect(await dicho(fetch(`${s.base}/api/buzon/${t1.id}/mensajes`, { method: 'POST', body })), body).toBe('400 invalido');
    }
    for (let i = 1; i < 60; i++) expect((await aViejo.dejar(t1.id, { t: 'x' })).status).toBe(202);
    expect(await dicho(aViejo.dejar(t1.id, { t: 'x' }))).toBe('429 ritmo');
    // es por buzon
    expect(await dicho(aViejo.dejar(t2.id, { t: 'x' }))).toBe('202');
    s.reloj.t += 60_001;
    expect(await dicho(aViejo.dejar(t1.id, { t: 'x' }))).toBe('202');
  });

  it('el telefono deja de aceptar depositos sin firma cuando su agente lo respalda', async () => {
    const { s, a, aViejo, t1, t2, reiniciar } = await actualizado();
    await probarse(s, a);
    // firmado, el agente no le deja nada a uno que todavia no puso en su lista
    expect(await dicho(a.dejar(t1.id, { t: 'x' }))).toBe('403 sin-respaldo');
    expect(await dicho(aViejo.dejar(t1.viejo.id, { t: 'x' }))).toBe('202');
    await listar(a, t1);
    expect(await dicho(a.dejar(t1.id, { t: 'x' }))).toBe('202');
    for (const id of [t1.id, t1.viejo.id]) expect(await dicho(aViejo.dejar(id, { t: 'solicitud' }))).toBe('426 actualizar');
    await reposo();
    expect(s.pushes).toEqual([]);
    // al que no esta en la lista, todavia
    expect(await dicho(aViejo.dejar(t2.viejo.id, { t: 'x' }))).toBe('202');
    await reiniciar();
    expect(await dicho(aViejo.dejar(t1.id, { t: 'x' }))).toBe('426 actualizar');
    // leer es otra cosa: la app vieja de ese telefono sigue leyendo
    expect(await tipos(await t1.viejo.leer())).toEqual(['x', 'x']);
  });

  it('la lectura vieja termina 24 h despues de la primera lectura con acuse', async () => {
    const { s, t1, t2 } = await actualizado();
    s.reloj.t += 2 * DIA;
    await t1.leer();
    const fin = s.reloj.t + DIA;
    expect((await t1.viejo.leer()).status).toBe(200);
    s.reloj.t = fin - 1000;
    // leer otra vez con acuse no la alarga
    await t1.leer();
    expect((await t1.viejo.leer()).status).toBe(200);
    s.reloj.t = fin;
    await t1.viejo.dejar(t1.id, { t: 'x' });
    expect(await dicho(t1.viejo.leer())).toBe('426 actualizar');
    expect((await t1.leer()).mensajes.length).toBe(1);
    // cada telefono tiene la suya
    expect((await t2.viejo.leer()).status).toBe(200);
  });

  it('leer con acuse el ultimo dia no alarga los 14', async () => {
    const { s, t1 } = await actualizado();
    s.reloj.t = T0 + 14 * DIA - 1000;
    await t1.leer();
    expect((await t1.viejo.leer()).status).toBe(200);
    s.reloj.t = T0 + 14 * DIA;
    expect(await dicho(t1.viejo.leer())).toBe('426 actualizar');
  });

  it('el agente deja de aceptar depositos sin firma 24 h despues de que todos sus telefonos con buzon lean con acuse', async () => {
    const { s, a, t1, t2, reiniciar } = await actualizado();
    await probarse(s, a);
    // uno creado despues de migrar cuenta como que si, y uno de la lista sin buzon no cuenta
    await listar(a, t1, t2);
    const nuevo = await telefonoDePrueba(s, a);
    await listar(a, t1, t2, nuevo, telefonoCon(s, await duenoP256()));
    await t1.leer();
    s.reloj.t += 2 * DIA;
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('202');
    await t2.leer();
    const fin = s.reloj.t + DIA;
    await reiniciar();
    s.reloj.t = fin - 1000;
    await listar(a, t1, t2, nuevo);
    await t2.leer();
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('202');
    s.reloj.t = fin;
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('426 actualizar');
    expect(await dicho(t1.dejar(a.id, { t: 'x' }))).toBe('202');
  });

  it('un telefono muerto retiene esos depositos, pero no mas de 14 dias; sacarlo de la lista los cierra en 24 h', async () => {
    for (const loQuita of [false, true]) {
      const { s, a, t1, t2 } = await actualizado();
      // leyo antes de que llegara la lista: al respaldar se vuelve a mirar
      await t1.leer();
      await probarse(s, a);
      await listar(a, t1, t2);
      if (loQuita) await listar(a, t1);
      const fin = loQuita ? s.reloj.t + DIA : T0 + 14 * DIA;
      s.reloj.t = fin - 1000;
      expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('202');
      s.reloj.t = fin;
      expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('426 actualizar');
    }
  });

  it('sin la lista del agente no se sabe cuales son sus telefonos: que todos lean con acuse no le cierra nada', async () => {
    const { s, a, t1, t2 } = await actualizado();
    await t1.leer();
    await t2.leer();
    s.reloj.t += 3 * DIA;
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('202');
  });

  it('a los 14 dias todo da 426, y lo nuevo sigue igual', async () => {
    const { s, a, aViejo, t1, t2 } = await actualizado();
    await probarse(s, a);
    s.reloj.t = T0 + 14 * DIA - 1000;
    for (const t of [t1, t2]) expect((await t.viejo.leer()).status).toBe(200);
    for (const id of [a.id, t1.viejo.id]) expect(await dicho(aViejo.dejar(id, { t: 'x' }))).toBe('202');
    s.reloj.t = T0 + 14 * DIA;
    for (const t of [t1, t2]) expect(await dicho(t.viejo.leer())).toBe('426 actualizar');
    expect(await dicho(aViejo.leer())).toBe('426 actualizar');
    for (const id of [a.id, t1.viejo.id, t2.id]) expect(await dicho(aViejo.dejar(id, { t: 'solicitud' }))).toBe('426 actualizar');
    await reposo();
    expect(s.pushes).toEqual([]);
    // el telefono que nunca actualizo la app solo tiene que volver a abrirla
    await listar(a, t1, t2);
    expect(await alta(s, t2, { agente: a.id })).toBe('201');
    expect(await dicho(a.dejar(t2.id, { t: 'solicitud' }))).toBe('202');
    expect((await t2.leer()).mensajes.length).toBe(1);
    expect(await dicho(t2.dejar(a.id, { t: 'respuesta' }))).toBe('202');
  });

  it('a los 14 dias, el agente que no presento su prueba pierde el buzon, y para volver le hace falta un codigo', async () => {
    const { s, a, aViejo } = await actualizado();
    s.reloj.t = T0 + 14 * DIA;
    expect(await dicho(aViejo.leer())).toBe('401 firma');
    expect(await dicho(aViejo.registrar())).toBe('403 prueba');
    expect(await alta(s, a, await cuerpoDeAlta(s, a))).toBe('403 alta-cerrada');
    expect(await alta(s, a, await cuerpoDeAlta(s, a, codigoDeAlta(s.dir, s.ts())))).toBe('201');
  });

  it('un buzon que no existe da 401 al leer, no 404', async () => {
    const { s } = await actualizado();
    for (const id of ['nada', b64u(azar(16))]) expect(await dicho(nuevoViejo(s, id, await duenoP256()).leer())).toBe('401 firma');
  });

  it('una app vieja que empareja de cero recibe 426', async () => {
    const { s, a } = await actualizado();
    await probarse(s, a);
    await a.respaldar([], [{ id: b64u(azar(16)), dura: 600 }]);
    expect(await dicho(new ClienteViejo(s).registrar())).toBe('426 actualizar');
  });

  it('una lectura de antes que espera cuando se acaba la gracia recibe 426 y no se lleva el mensaje', async () => {
    const { s, a, aViejo, t1 } = await actualizado();
    const suya = aViejo.leer(10);
    suya.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    await probarse(s, a);
    await t1.viejo.dejar(a.id, { t: 'x' });
    expect(await dicho(suya)).toBe('426 actualizar');
    expect((await a.leer()).mensajes.length).toBe(1);
  });
});

describe('los clientes nuevos durante la gracia', () => {
  it('con la primera lista de su agente, un telefono migrado queda unido a el sin tener que pedir nada', async () => {
    const { s, a, t1, t2 } = await actualizado();
    await probarse(s, a);
    for (const t of [t1, t2]) expect(buzonesDe(s)[t.id]!.agente).toBeUndefined();
    await listar(a, t1, t2);
    for (const t of [t1, t2]) {
      expect(buzonesDe(s)[t.id]!.agente).toBe(a.id);
      expect(await dicho(a.dejar(t.id, { t: 'solicitud' }))).toBe('202');
    }
  });

  const deUnExtrano = (length: number) => Promise.all(Array.from({ length }, async (): Promise<Parte> => ({ id: b64u(azar(16)), d: await duenoP256() })));

  it('antes de la lista, un extraño con once buzones de antes no le ocupa los lugares a un agente nombrandolo', async () => {
    const ajenos = await deUnExtrano(11);
    const { s, a, t1 } = await actualizado({}, ajenos);
    for (const x of ajenos) expect(await alta(s, x, { agente: a.id })).toBe('201');
    expect(await alta(s, t1, { agente: a.id })).toBe('201');
    await probarse(s, a);
    await listar(a, t1, await telefonoDePrueba(s, a));
    expect(await dicho(a.dejar(t1.id, { t: 'solicitud' }))).toBe('202');
    for (const x of ajenos) expect(buzonesDe(s)[idBuzonTelefono(deB64u(x.d.publica))]!.agente).toBeUndefined();
  });

  it('un extraño con buzones de antes, llenos, no le gasta el cupo a un agente nombrandolo, ni con otros dos cada dia', async () => {
    const ajenos = await deUnExtrano(6);
    const { s, a, t1, t2 } = await actualizado({ depositosPorIpMin: 1000 }, ajenos);
    const extrano = new ClienteViejo(s);
    await probarse(s, a);
    await listar(a, t1, t2);
    for (let dia = 0; dia < 3; dia++) {
      // dos de 256 KiB: lo que le cabe a un agente entero
      for (const x of ajenos.slice(2 * dia, 2 * dia + 2)) {
        for (let i = 0; i < 4; i++) expect(await dicho(extrano.dejar(x.id, 'x'.repeat(65_534)))).toBe('202');
        expect(await alta(s, x, { agente: a.id })).toBe('201');
      }
      for (const t of [t1, t2]) {
        expect(await alta(s, t, { agente: a.id })).toBe('201');
        await t.leer();
        expect(await dicho(a.dejar(t.id, { t: 'solicitud' }))).toBe('202');
        expect(await dicho(t.dejar(a.id, { t: 'respuesta' }))).toBe('202');
      }
      s.reloj.t += DIA + 1;
    }
    const suyos = Object.entries(buzonesDe(s)).filter(([, b]) => b.agente === a.id).map(([id]) => id);
    expect(suyos.sort()).toEqual([t1.id, t2.id].sort());
  });

  it('solo la primera lectura con acuse escribe a disco', async () => {
    const { t1 } = await actualizado();
    const guardar = vi.spyOn(Buzones.prototype, 'guardar');
    await t1.leer();
    expect(guardar).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 20; i++) await t1.leer();
    expect(guardar).toHaveBeenCalledTimes(1);
  });

  it('antes de la primera lista de su agente, lo que deja el telefono entra igual, sin aviso; despues de la gracia, no', async () => {
    const { s, a, t1, t2 } = await actualizado();
    // el agente sigue siendo el de antes, o no ha podido leer sus telefonos: la app nueva no puede quedar peor que la vieja
    expect(await alta(s, t1, { agente: a.id })).toBe('201');
    await t1.leer();
    for (let i = 0; i < 3; i++) {
      expect(await dicho(t1.dejar(a.id, { t: 'respuesta' }))).toBe('202');
      s.reloj.t += 121_000;
    }
    expect((await a.leer()).mensajes.length).toBe(3);
    // a otro telefono, no
    expect(await dicho(t1.dejar(t2.id, { t: 'solicitud' }))).toBe('403 sin-respaldo');
    await reposo();
    expect(s.pushes).toEqual([]);
    await probarse(s, a);
    s.reloj.t = T0 + 14 * DIA;
    expect(await dicho(t1.dejar(a.id, { t: 'respuesta' }))).toBe('403 sin-respaldo');
    await listar(a, t1);
    expect(await dicho(t1.dejar(a.id, { t: 'respuesta' }))).toBe('202');
  });

  it('lo que entra asi no avisa aunque el buzon del agente tenga avisos, y gasta los limites de lo que va sin firma', async () => {
    const { s, a, t1 } = await actualizado({ depositosPorIpMin: 2 });
    const extrano = await agenteDePrueba(s);
    const push = { suscripcion: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } } };
    expect((await a.pedir('PUT', `/api/buzon/${a.id}/push`, push)).status).toBe(204);
    for (let i = 0; i < 2; i++) expect(await dicho(extrano.dejar(a.id, { t: 'solicitud' }))).toBe('202');
    expect(await dicho(extrano.dejar(a.id, { t: 'solicitud' }))).toBe('429 ritmo');
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }))).toBe('429 ritmo');
    await reposo();
    expect(s.pushes).toEqual([]);
  });

  it('lo que llega sin firma no le gasta el minuto a los telefonos que firman, ni al reves', async () => {
    const { s, a, t1, t2 } = await actualizado({ mensajes: 1000 });
    await probarse(s, a);
    await listar(a, t1, t2);
    const desde = (ip: string) => ({ 'x-forwarded-for': ip });
    for (const ip of ['203.0.113.1', '203.0.113.2']) {
      for (let i = 0; i < 30; i++) expect((await t1.viejo.dejar(a.id, { t: 'x' }, desde(ip))).status).toBe(202);
    }
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.3')))).toBe('429 ritmo');
    for (let i = 0; i < 60; i++) expect((await t1.dejar(a.id, { t: 'x' })).status).toBe(202);
    expect(await dicho(t2.dejar(a.id, { t: 'x' }))).toBe('429 ritmo');
    s.reloj.t += 60_001;
    for (let i = 0; i < 60; i++) expect((await t1.dejar(a.id, { t: 'x' })).status).toBe(202);
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }, desde('203.0.113.4')))).toBe('202');
  });

  it('con una firma mala, o una sola de las dos cabeceras, es 401: no pasa por uno sin firma', async () => {
    const { s, a, t1 } = await actualizado();
    const ruta = `/api/buzon/${a.id}/mensajes`;
    const cuerpo = { cuerpo: { t: 'x' } };
    expect(await dicho(pedirFirmado(s, duenoEd(), 'POST', ruta, cuerpo, { cabeceras: { [CABECERA_DE]: t1.id } }))).toBe('401 firma');
    expect(await dicho(pedirFirmado(s, t1.d, 'POST', ruta, cuerpo))).toBe('401 firma');
    expect(await dicho(t1.viejo.dejar(a.id, { t: 'x' }, { [CABECERA_DE]: t1.id }))).toBe('401 firma');
    expect((await a.leer()).mensajes).toEqual([]);
  });

  it('un agente adoptado reconfirma su buzon sin prueba, pero no lo crea: hacen falta la prueba y un codigo, aunque la lista este llena', async () => {
    const { s, a, aViejo } = await actualizado({ agentes: 1 });
    expect((await aViejo.registrar()).status).toBe(201);
    expect((await a.pedir('DELETE', `/api/buzon/${a.id}`)).status).toBe(204);
    expect(await dicho(aViejo.registrar())).toBe('403 prueba');
    expect(await alta(s, a, { alta: codigoDeAlta(s.dir, s.ts()) })).toBe('403 prueba');
    expect(await alta(s, a, await cuerpoDeAlta(s, a))).toBe('403 alta-cerrada');
    expect(agentesDe(s)).toMatchObject({ agentes: { [a.id]: { probado: false } }, gastadas: {} });
    expect(buzonesDe(s)[a.id]).toBeUndefined();
    // ya ocupaba su lugar entre los agentes
    expect(await alta(s, a, await cuerpoDeAlta(s, a, codigoDeAlta(s.dir, s.ts())))).toBe('201');
    expect(agentesDe(s).agentes[a.id]!.probado).toBe(true);
    expect(Object.keys(agentesDe(s).gastadas).length).toBe(1);
    // el buzon es nuevo: no tiene gracia
    expect(await dicho(aViejo.leer())).toBe('426 actualizar');
  });

  it('tras volver al relevo viejo y actualizar otra vez, la lista guardada no le cierra el paso al agente viejo', async () => {
    const { s, a, aViejo, t1, t2, reiniciar } = await actualizado();
    await probarse(s, a);
    await listar(a, t1, t2);
    await t1.leer();
    await t2.leer();
    s.reloj.t += 5 * DIA;
    const ruta = join(s.dir, 'buzones.json');
    await reiniciar(() => writeFileSync(ruta, JSON.stringify({ version: 1, buzones: buzonesDe(s) })));
    for (let i = 0; i < 2; i++) {
      expect(await dicho(aViejo.dejar(t1.id, { t: 'solicitud' }))).toBe('202');
      expect((await aViejo.leer()).status).toBe(200);
      await reiniciar();
    }
    await listar(a, t1, t2);
    expect(await dicho(aViejo.dejar(t1.id, { t: 'solicitud' }))).toBe('426 actualizar');
    expect(idBuzonTelefono(deB64u(t1.d.publica))).toBe(t1.id);
  });
});
