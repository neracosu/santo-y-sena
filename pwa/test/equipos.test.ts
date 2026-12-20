// La logica de equipos de la app (equipos.ts) y lo que cambia en los enlaces con aprobadores de respaldo.
// El servidor de equipos es de codigo cerrado y no esta en este repositorio: aqui se prueba lo que no lo necesita.
//  - Sin la extension de equipos, contra el relevo real: la app no ofrece equipos y lo demas sigue igual.
//  - La nomina, contra un doble minimo del contrato (doble-equipos.ts): crear, unirse, incorporar, y sobre todo
//    que la app NO le cree a S (cadena manipulada, serie que retrocede, tope del plan con el texto de S).
//  - Quien recibe y quien envia, contra el relevo real con una extension de prueba que solo deja pasar el reto y la
//    aprobacion de un respaldo (las reglas las aplica el almacen de enlaces del relevo, como dice la especificacion).
// El recorrido completo de esta logica contra el servidor de equipos de verdad vive en el repositorio de ese servidor.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u, deB64u, firmaNueva, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import { codificarReto, recibirSolicitud } from '@santo-y-sena/nucleo/enlaces';
import {
  abrirCustodia, aprobarComoRespaldo, cifrarNombre, codificarAprobacionRespaldo, crearCustodia, firmarNomina, leerNomina, verificarAlta,
} from '@santo-y-sena/nucleo/equipos';
import { AlmacenMemoria } from '../src/almacen.js';
import { Emisor, TEXTO_APROBADA_RESPALDO, TEXTO_USADA_RESPALDO } from '../src/enlaces.js';
import { Equipos, ErrorEquipos, TEXTO_CADENA, TEXTO_RETROCESO, TEXTO_SIN_EQUIPOS } from '../src/equipos.js';
import { Receptor, type PasoR } from '../src/recibir-logica.js';
import { Respaldos } from '../src/respaldos.js';
import type { Extension } from '../../relevo/src/extensiones.js';
import { levantarS, ORIGEN, T0, type S } from './ayuda-enlaces.js';
import { DobleEquipos } from './doble-equipos.js';

let cierres: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cierres.reverse()) await c();
  cierres = [];
});

const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function hasta(f: () => boolean, ms = 15_000): Promise<void> {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (f()) return;
    await dormir(10);
  }
  throw new Error('no se cumplio a tiempo');
}

const motivo = async (p: Promise<unknown>): Promise<{ codigo: string; mensaje: string }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ErrorEquipos) return { codigo: e.codigo, mensaje: e.message };
    throw e;
  }
  throw new Error('se esperaba un ErrorEquipos');
};

/** Un telefono contra el doble: el reloj avanza con cada lectura, como uno de verdad. */
async function contraDoble(d: DobleEquipos, o: { almacen?: AlmacenMemoria } = {}) {
  const almacen = o.almacen ?? new AlmacenMemoria();
  let t = T0;
  const comun = { almacen, base: 'http://doble.invalid', reloj: () => (t += 7), fetch: d.fetch, candado: null };
  const emisor = new Emisor({ ...comun, origen: ORIGEN });
  const equipos = new Equipos({ ...comun, emisor });
  return { almacen, emisor, equipos, ik: b64u((await emisor.identidad()).publica) };
}

async function equipoDeDos() {
  const d = new DobleEquipos();
  const ana = await contraDoble(d);
  const beto = await contraDoble(d);
  await ana.equipos.crear('Ana');
  await beto.equipos.unirse(await ana.equipos.invitacion(), 'Beto');
  await ana.equipos.aprobarAlta(beto.ik);
  await beto.equipos.actualizar();
  return { d, ana, beto };
}

describe('equipos: sin la extension en el servidor', () => {
  it('el relevo publico a secas: la app no ofrece equipos, no guarda nada y no rompe', async () => {
    const s = await levantarS();
    cierres.push(s.cerrar);
    const almacen = new AlmacenMemoria();
    const emisor = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    const equipos = new Equipos({ almacen, emisor, base: s.base, reloj: () => s.reloj.t, candado: null });
    const respaldos = new Respaldos({ almacen, equipos, candado: null });
    expect(await equipos.disponible()).toBe(false);
    expect(await equipos.ver()).toBeNull();
    expect(await equipos.actualizar()).toBeNull();
    expect(await equipos.candidatos()).toEqual({ candidatos: [], tope: null });
    expect(await respaldos.lista()).toEqual([]);
    expect(await motivo(equipos.crear('Ana'))).toEqual({ codigo: 'sin-equipos', mensaje: TEXTO_SIN_EQUIPOS });
    expect(await almacen.leer('equipos:estado')).toBeUndefined();
    // los enlaces de siempre: crear y ver la lista, con los campos de respaldo en su valor de «no hay»
    const { id } = await emisor.crear('un secreto', { nota: 'sin equipo' });
    await emisor.sincronizar();
    expect(await emisor.enlace(id)).toMatchObject({ estado: 'abierta', respaldos: 0, porRespaldo: false });
  });

  it('la pregunta se hace a /api/salud, sin firma y una sola vez; con `equipos: true` la respuesta es si', async () => {
    const d = new DobleEquipos();
    const ana = await contraDoble(d);
    expect(await ana.equipos.disponible()).toBe(true);
    expect(await ana.equipos.disponible()).toBe(true);
    expect(d.pedidos).toEqual(['GET /api/salud']);
    // el relevo real con una extension cualquiera cargada tambien lo dice
    const s = await levantarS({ extensiones: [{ manejar: async () => false }] });
    cierres.push(s.cerrar);
    const almacen = new AlmacenMemoria();
    const emisor = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
    expect(await new Equipos({ almacen, emisor, base: s.base, candado: null }).disponible()).toBe(true);
  });
});

describe('equipos: crear, invitar y entrar (contra el doble del contrato)', () => {
  it('quien crea firma la serie 1 con su IK_E; la invitacion lleva el equipo, esa llave y la llave de los nombres', async () => {
    const d = new DobleEquipos();
    const ana = await contraDoble(d);
    const v = await ana.equipos.crear('Ana');
    expect(v).toMatchObject({ fase: 'miembro', serie: 1, rol: 'admin', miembros: [{ nombre: 'Ana', yo: true, ik: ana.ik }] });
    const n = leerNomina(d.docs[0]!);
    expect(b64u(n.firmante)).toBe(ana.ik);
    expect(b64u(n.miembros[0]!.hpke)).toBe(b64u((await ana.equipos.hpke()).publica));
    const partes = (await ana.equipos.invitacion()).split('.');
    expect(partes.slice(0, 4)).toEqual(['sys-equipo', '1', b64u(n.equipo), ana.ik]);
    // S no ve ningun nombre
    expect(JSON.stringify(d.docs.map(b64u))).not.toContain('Ana');
    // el plan se muestra como lo dice S
    expect((await ana.equipos.actualizar())!.plan).toEqual({ plan: 'gratis', miembros: 2, diasAuditoria: 5, respaldosPorEnlace: 1, hasta: null });
    for (const malo of ['', '   ', 'x'.repeat(65)]) expect((await motivo((await contraDoble(d)).equipos.crear(malo))).codigo).toBe('');
  });

  it('quien entra manda su alta firmada y queda pendiente; al incorporarlo ve la nomina verificada con los nombres', async () => {
    const d = new DobleEquipos();
    const ana = await contraDoble(d);
    const beto = await contraDoble(d);
    await ana.equipos.crear('Ana');
    expect(await motivo(beto.equipos.unirse('cualquier cosa', 'Beto'))).toMatchObject({ codigo: 'invitacion' });
    expect(await beto.equipos.unirse(await ana.equipos.invitacion(), 'Beto')).toMatchObject({ fase: 'pendiente', miembros: [], rol: null });
    const alta = verificarAlta(d.altas[0]!, leerNomina(d.docs[0]!).equipo);
    expect(b64u(alta.ik)).toBe(beto.ik);
    expect(await beto.equipos.actualizar()).toMatchObject({ fase: 'pendiente' });
    expect(await ana.equipos.altas()).toMatchObject([{ ik: beto.ik, nombre: 'Beto' }]);
    await ana.equipos.aprobarAlta(beto.ik);
    const v = (await beto.equipos.actualizar())!;
    expect(v).toMatchObject({ fase: 'miembro', serie: 2, rol: 'miembro' });
    expect(v.miembros.map((m) => m.nombre)).toEqual(['Beto', 'Ana']);
    expect((await beto.equipos.candidatos()).candidatos.map((m) => m.nombre)).toEqual(['Ana']);
    expect(await beto.equipos.nombreDe(deB64u(ana.ik))).toBe('Ana');
  });

  it('el tope del plan se explica con el texto de S y su numero; nada cambia', async () => {
    const { d, ana } = await equipoDeDos();
    const caro = await contraDoble(d);
    await caro.equipos.unirse(await ana.equipos.invitacion(), 'Caro');
    d.frenar = { error: 'Texto del servidor sobre el plan.', tope: 'miembros', limite: 2 };
    expect(await motivo(ana.equipos.aprobarAlta(caro.ik))).toEqual({ codigo: 'plan', mensaje: 'Texto del servidor sobre el plan. (Tope del plan: 2 miembros.)' });
    expect((await ana.equipos.ver())!.miembros.length).toBe(2);
    expect(d.docs.length).toBe(2);
  });
});

describe('equipos: la app no le cree a S', () => {
  it('cadena manipulada: una nomina bien encadenada pero firmada por quien no administra se rechaza', async () => {
    const { d, ana, beto } = await equipoDeDos();
    const antes = await beto.equipos.ver();
    const intruso = firmaNueva();
    const ultima = leerNomina(d.docs.at(-1)!);
    const equipo = ultima.equipo;
    const falsa = firmarNomina({
      equipo, serie: 3, anterior: ultima.eslabon,
      miembros: [...ultima.miembros, { ik: intruso.publica, hpke: (await hpkeNuevo()).publica, rol: 'admin', nombreCifrado: cifrarNombre(new Uint8Array(32), equipo, intruso.publica, 'Mallory') }],
    }, intruso);
    d.docs.push(falsa);
    expect(await motivo(beto.equipos.actualizar())).toEqual({ codigo: 'cadena', mensaje: TEXTO_CADENA });
    expect(await motivo(beto.equipos.nomina())).toMatchObject({ codigo: 'cadena' });
    expect(await beto.equipos.ver()).toEqual(antes);
    expect((await beto.equipos.candidatos()).candidatos.map((m) => m.nombre)).toEqual(['Ana']);
    d.docs.pop();
    // un byte cambiado en una nomina verdadera, y otra rama para la serie que el telefono ya tiene
    await ana.equipos.cambiarRol(beto.ik, 'admin');
    const buena = d.docs[2]!;
    d.docs[2] = buena.map((b, i) => (i === buena.length - 1 ? b ^ 1 : b)); // el ultimo byte: la firma
    expect(await motivo(beto.equipos.actualizar())).toMatchObject({ codigo: 'cadena' });
    d.docs[2] = buena;
    expect((await beto.equipos.actualizar())!.serie).toBe(3);
    d.torcer = (ruta, j) => (ruta.endsWith('/nominas') ? { ...j, nominas: [b64u(d.docs[1]!), ...(j.nominas as string[]).slice(1)] } : j);
    expect(await motivo(beto.equipos.actualizar())).toMatchObject({ codigo: 'cadena' });
    // S dice que hay mas series y no las entrega
    d.torcer = (ruta, j) => (ruta.endsWith('/nominas') ? { ...j, serie: 9 } : j);
    expect(await motivo(beto.equipos.actualizar())).toMatchObject({ codigo: 'cadena' });
    d.torcer = null;
    expect((await beto.equipos.actualizar())!).toMatchObject({ serie: 3, rol: 'admin' });
  });

  it('serie que retrocede: S vuelve a mostrar una lista mas vieja y la app no la acepta', async () => {
    const { d, ana, beto } = await equipoDeDos();
    const caro = await contraDoble(d);
    await caro.equipos.unirse(await ana.equipos.invitacion(), 'Caro');
    d.plan = { ...d.plan, miembros: 3 };
    await ana.equipos.aprobarAlta(caro.ik);
    await ana.equipos.quitar(caro.ik); // serie 4: Caro ya no esta
    const antes = (await beto.equipos.actualizar())!;
    expect(antes).toMatchObject({ serie: 4, miembros: { length: 2 } });
    const completa = d.docs.slice();
    d.docs = completa.slice(0, 3); // S «olvida» la serie 4: Caro volveria a estar dentro
    expect(await motivo(beto.equipos.actualizar())).toEqual({ codigo: 'retroceso', mensaje: TEXTO_RETROCESO });
    expect(await motivo(beto.equipos.nomina())).toMatchObject({ codigo: 'retroceso' });
    expect(await beto.equipos.ver()).toEqual(antes);
    d.docs = completa;
    // el resumen tampoco puede decir una serie menor, ni otro eslabon para la misma
    d.torcer = (ruta, j) => (/^\/api\/equipos\/[A-Za-z0-9_-]{22}$/.test(ruta) ? { ...j, serie: 2 } : j);
    expect(await motivo(beto.equipos.actualizar())).toMatchObject({ codigo: 'retroceso' });
    d.torcer = (ruta, j) => (/^\/api\/equipos\/[A-Za-z0-9_-]{22}$/.test(ruta) ? { ...j, eslabon: b64u(new Uint8Array(32)) } : j);
    expect(await motivo(beto.equipos.actualizar())).toMatchObject({ codigo: 'cadena' });
    d.torcer = null;
    expect(await beto.equipos.actualizar()).toEqual(antes);
  });

  it('el rol sale de la nomina verificada, no de lo que diga S', async () => {
    const { d, beto } = await equipoDeDos();
    d.torcer = (_ruta, j) => ({ ...j, rol: 'admin', altas: 7 });
    expect(await beto.equipos.actualizar()).toMatchObject({ rol: 'miembro', altas: 0 });
  });
});

// ---------- aprobadores de respaldo: quien envia y quien recibe, contra el relevo real ----------

/**
 * Extension de prueba: deja pasar al almacen de enlaces del relevo el reto y la aprobacion de un respaldo, sin
 * equipos ni custodias (eso es del servidor cerrado). El IK_B va en la cabecera `x-ik-b`.
 */
function pasoDeRespaldo(): Extension {
  let enlaces: NonNullable<Parameters<NonNullable<Extension['iniciar']>>[0]['enlaces']>;
  return {
    iniciar(sv) {
      enlaces = sv.enlaces!;
    },
    async manejar(req, res, c) {
      const m = /^\/api\/equipos\/x\/respaldo\/([A-Za-z0-9_-]{22})\/(reto|aprobacion)$/.exec(c.ruta);
      if (!m || c.metodo !== 'POST') return false;
      const j = c.objetoJson(await c.leerCuerpo(req, 4096));
      const ikB = req.headers['x-ik-b'] as string;
      if (m[2] === 'reto') enlaces.reto(m[1]!, ikB, j);
      else enlaces.aprobacion(m[1]!, ikB, j);
      c.json(res, 204);
      return true;
    },
  };
}

async function conRespaldo() {
  const s = await levantarS({ extensiones: [pasoDeRespaldo()] });
  cierres.push(s.cerrar);
  const almacen = new AlmacenMemoria();
  const e = new Emisor({ almacen, base: s.base, origen: ORIGEN, reloj: () => s.reloj.t });
  const avisos: string[] = [];
  e.alActuar = (accion, id) => void avisos.push(`${accion}:${id}`);
  const beto = { firma: firmaNueva(), hpke: await hpkeNuevo() };
  const ikB = b64u(beto.firma.publica);
  const { id, enlace } = await e.crear('el secreto con respaldo', { nota: 'con respaldo' });
  // E delega: la custodia se arma con lo que el emisor guardo y el registro que sirve S (que el nucleo coteja)
  const custodia = await crearCustodia({ ...(await e.paraCustodia(id)), respaldo: { ik: beto.firma.publica, hpke: beto.hpke.publica }, ahora: s.reloj.t });
  await e.marcarRespaldo(id, ikB);
  const abierta = await abrirCustodia({ custodia, respaldo: { publica: beto.firma.publica, par: beto.hpke.par }, emisorPublica: (await e.identidad()).publica, ahora: s.reloj.t });
  const postB = (accion: string, cuerpo: unknown) =>
    fetch(`${s.base}/api/equipos/x/respaldo/${id}/${accion}`, { method: 'POST', body: JSON.stringify(cuerpo), headers: { 'x-ik-b': ikB } });
  return { s, e, almacen, avisos, beto, ikB, id, enlace, abierta, postB };
}

function receptor(s: S, enlace: string) {
  const pasos: PasoR[] = [];
  const r = new Receptor({ enlace, base: s.base, reloj: () => s.reloj.t, esperaS: 1, pausaMs: 20, pausaSondeoMs: 30, alCambiar: (p) => pasos.push(p) });
  cierres.push(() => r.detener());
  const ultimo = () => pasos[pasos.length - 1];
  return { r, pasos, ultimo, fin: r.abrir() };
}

/** Lo que S le muestra a E de ese enlace. */
async function solicitudEnS(s: S, e: Emisor, id: string): Promise<{ compromiso: string; pk_r?: string; n_r?: string; respaldo?: string }> {
  const { firmada } = await import('./ayuda-enlaces.js');
  const ik = await e.identidad();
  const r = await firmada(s, ik, 'GET', `/api/enlaces/emisor/${b64u(ik.publica)}`);
  const j = (await r.json()) as { invitaciones: Array<{ id: string; solicitud?: { compromiso: string; pk_r?: string; n_r?: string; respaldo?: string } }> };
  return j.invitaciones.find((i) => i.id === id)!.solicitud!;
}

describe('aprobadores de respaldo: quien recibe y quien envia', () => {
  it('el respaldo manda el reto y aprueba; quien recibe abre y sabe que fue un respaldo; quien envio lo ve en su lista', async () => {
    const { s, e, avisos, beto, ikB, id, enlace, abierta, postB } = await conRespaldo();
    expect(await e.enlace(id)).toMatchObject({ respaldos: 1, estado: 'abierta', porRespaldo: false });
    const x = receptor(s, enlace);
    await hasta(() => x.ultimo()?.t === 'esperando');
    // el respaldo llega primero con su reto: el primer reto gana
    const sol = await solicitudEnS(s, e, id);
    const nB = recibirSolicitud(abierta.guardado, deB64u(sol.compromiso), s.reloj.t);
    expect((await postB('reto', { ...codificarReto(id, nB), compromiso: sol.compromiso })).status).toBe(204);
    // quien envio ve que lo atiende un respaldo y NO genera un reto propio para esa solicitud
    expect((await e.sincronizar()).nuevas).toEqual([]);
    expect(await e.enlace(id)).toMatchObject({ estado: 'respaldo', texto: 'Alguien lo abrió: lo está atendiendo un respaldo' });
    expect((await almacenDe(e)).guardado.solicitudActiva).toBeNull();
    await hasta(() => x.ultimo()?.t === 'codigo');
    const codigo = (x.ultimo() as { codigo: string }).codigo;
    const revelada = await solicitudEnS(s, e, id);
    expect(revelada.respaldo).toBe(ikB);
    const registro = (await e.paraCustodia(id)).registro;
    const entrega = await aprobarComoRespaldo({
      respaldo: beto.firma, custodia: abierta, registro, publicaR: deB64u(revelada.pk_r!), nR: deB64u(revelada.n_r!), codigoEscrito: codigo, ahora: s.reloj.t,
    });
    // antes del acuse: «lo aprobo un respaldo»
    const lento = new Promise<void>((ok) => setTimeout(ok, 0));
    await lento;
    expect((await postB('aprobacion', codificarAprobacionRespaldo(id, entrega))).status).toBe(204);
    expect(await x.fin).toEqual({ t: 'abierto', secreto: 'el secreto con respaldo', borrado: true, porRespaldo: true });
    await e.sincronizar();
    expect(await e.enlace(id)).toMatchObject({ estado: 'usada', porRespaldo: true, texto: TEXTO_USADA_RESPALDO });
    // E no hizo nada con ese enlace: no hay nada suyo que anotar
    expect(avisos).toEqual([]);
  });

  it('mientras falta el acuse, quien envio ve «lo aprobo un respaldo»', async () => {
    const { s, e, beto, id, enlace, abierta, postB } = await conRespaldo();
    // un R hecho a mano que no manda el acuse
    const { ReceptorDePrueba } = await import('./ayuda-enlaces.js');
    const r = new ReceptorDePrueba(s, enlace);
    expect(await r.solicitar()).toBe(201);
    const nB = recibirSolicitud(abierta.guardado, r.compromiso, s.reloj.t);
    await postB('reto', { ...codificarReto(id, nB), compromiso: b64u(r.compromiso) });
    const codigo = await r.revelar();
    const entrega = await aprobarComoRespaldo({
      respaldo: beto.firma, custodia: abierta, registro: r.registro, publicaR: r.estado.publica, nR: r.estado.nR, codigoEscrito: codigo, ahora: s.reloj.t,
    });
    expect((await postB('aprobacion', codificarAprobacionRespaldo(id, entrega))).status).toBe(204);
    await e.sincronizar();
    expect(await e.enlace(id)).toMatchObject({ estado: 'aprobada', porRespaldo: true, texto: TEXTO_APROBADA_RESPALDO });
  });

  it('si quien envio llega tarde con su reto, suelta lo suyo sin contar fallo; si aprueba el, se avisa para la auditoria', async () => {
    const { s, e, avisos, id, enlace, abierta, postB } = await conRespaldo();
    const x = receptor(s, enlace);
    await hasta(() => x.ultimo()?.t === 'esperando');
    const sol = await solicitudEnS(s, e, id);
    // E ve la solicitud y prepara su reto, pero el del respaldo entra antes en S
    const original = fetch;
    let cortar = true;
    const eLento = new Emisor({
      almacen: await almacenCrudo(e), base: s.base, origen: ORIGEN, reloj: () => s.reloj.t + 9,
      fetch: async (u, init) => {
        if (cortar && String(u).endsWith('/reto')) {
          cortar = false;
          const nB = recibirSolicitud(abierta.guardado, deB64u(sol.compromiso), s.reloj.t);
          await postB('reto', { ...codificarReto(id, nB), compromiso: sol.compromiso });
        }
        return original(u, init);
      },
    });
    await eLento.sincronizar();
    await eLento.sincronizar();
    expect(await eLento.enlace(id)).toMatchObject({ estado: 'respaldo', fallos: 0 });
    expect((await almacenDe(eLento)).guardado).toMatchObject({ solicitudActiva: null, fallos: 0 });
    expect(avisos).toEqual([]);
    // cancelar un enlace con respaldos si se avisa
    eLento.alActuar = (accion, i) => void avisos.push(`${accion}:${i}`);
    await eLento.cancelar(id);
    expect(avisos).toEqual([`cancelar:${id}`]);
  });

  it('quien recibe no acepta una aprobacion de respaldo con la delegacion de otro enlace o alterada', async () => {
    for (const torcer of ['otra-delegacion', 'firma'] as const) {
      const { s, e, beto, id, enlace, abierta } = await conRespaldo();
      // otro enlace del mismo emisor, delegado en el mismo respaldo
      const otro = await e.crear('otro secreto', {});
      const custodiaOtra = await crearCustodia({ ...(await e.paraCustodia(otro.id)), respaldo: { ik: beto.firma.publica, hpke: beto.hpke.publica }, ahora: s.reloj.t });
      // S (malicioso) le entrega a R una aprobacion torcida: se sirve desde un fetch propio de R
      let entregaTorcida: Record<string, unknown> | null = null;
      const f: typeof fetch = async (u, init) => {
        const r = await fetch(u, init);
        if (entregaTorcida === null || !/\/solicitud\/[^/?]+\?/.test(String(u)) || r.status !== 200) return r;
        const j = (await r.json()) as Record<string, unknown>;
        return new Response(JSON.stringify(j.paso === 2 ? { ...j, paso: 3, ...entregaTorcida } : j), { status: 200 });
      };
      const pasos: PasoR[] = [];
      const r = new Receptor({ enlace, base: s.base, fetch: f, reloj: () => s.reloj.t, esperaS: 0, pausaMs: 20, alCambiar: (p) => pasos.push(p) });
      cierres.push(() => r.detener());
      const fin = r.abrir();
      await hasta(() => pasos.at(-1)?.t === 'esperando');
      const sol = await solicitudEnS(s, e, id);
      const copia = abierta;
      const nB = recibirSolicitud(copia.guardado, deB64u(sol.compromiso), s.reloj.t);
      await fetch(`${s.base}/api/equipos/x/respaldo/${id}/reto`, { method: 'POST', body: JSON.stringify({ ...codificarReto(id, nB), compromiso: sol.compromiso }), headers: { 'x-ik-b': b64u(beto.firma.publica) } });
      await hasta(() => pasos.at(-1)?.t === 'codigo');
      const codigo = (pasos.at(-1) as { codigo: string }).codigo;
      const rev = await solicitudEnS(s, e, id);
      const entrega = await aprobarComoRespaldo({
        respaldo: beto.firma, custodia: copia, registro: (await e.paraCustodia(id)).registro, publicaR: deB64u(rev.pk_r!), nR: deB64u(rev.n_r!), codigoEscrito: codigo, ahora: s.reloj.t,
      });
      const cable = codificarAprobacionRespaldo(id, entrega) as unknown as Record<string, unknown>;
      if (torcer === 'otra-delegacion') entregaTorcida = { ...cable, delegacion: b64u(custodiaOtra.delegacion), firma_delegacion: b64u(custodiaOtra.firmaDelegacion) };
      else entregaTorcida = { ...cable, firma: b64u(firmaNueva().publica) + b64u(firmaNueva().publica).slice(0, 43) };
      expect(await fin, torcer).toEqual({ t: 'fallo', motivo: 'aprobacion' });
      expect(pasos.some((p) => p.t === 'abierto')).toBe(false);
    }
  });
});

type GuardadaCruda = { guardado: { id: string; solicitudActiva: unknown; fallos: number } };
async function almacenCrudo(e: Emisor): Promise<AlmacenMemoria> {
  return (e as unknown as { o: { almacen: AlmacenMemoria } }).o.almacen;
}
async function almacenDe(e: Emisor): Promise<GuardadaCruda> {
  return ((await (await almacenCrudo(e)).leer<GuardadaCruda[]>('enlaces:lista')) ?? [])[0]!;
}
