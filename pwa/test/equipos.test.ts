// La logica de equipos de la app (equipos.ts) y lo que cambia en los enlaces con aprobadores de respaldo.
// El servidor de equipos es de codigo cerrado y no esta en este repositorio: aqui se prueba lo que no lo necesita.
//  - Sin la extension de equipos, contra el relevo real: la app no ofrece equipos y lo demas sigue igual.
//  - La nomina, contra un doble minimo del contrato (doble-equipos.ts): crear, unirse, incorporar, y sobre todo
//    que la app NO le cree a S (cadena manipulada, serie que retrocede, tope del plan con el texto de S).
//  - Quien respalda (respaldos.ts), contra el relevo real con lo minimo de las rutas de un respaldo: que S no pueda
//    reiniciarle el contador de fallos escondiendo la custodia, y que un «ahora no» no le tire una aprobacion ya hecha.
//  - Quien recibe y quien envia, contra el relevo real con una extension de prueba que solo deja pasar el reto y la
//    aprobacion de un respaldo (las reglas las aplica el almacen de enlaces del relevo, como dice la especificacion).
// El recorrido completo de esta logica contra el servidor de equipos de verdad vive en el repositorio de ese servidor.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u, deB64u, firmaNueva, hpkeNuevo } from '@santo-y-sena/nucleo/primitivas';
import { codificarReto, recibirSolicitud } from '@santo-y-sena/nucleo/enlaces';
import {
  abrirCustodia, aprobarComoRespaldo, cifrarNombre, codificarAprobacionRespaldo, crearCustodia, eslabonNomina, firmarBaja, firmarEntrada, firmarNomina,
  leerNomina, sellarEntrada, verificarAlta, verificarBaja, type RegistroBitacora, type TipoBitacora,
} from '@santo-y-sena/nucleo/equipos';
import { AlmacenMemoria } from '../src/almacen.js';
import { Emisor, TEXTO_APROBADA_RESPALDO, TEXTO_USADA_RESPALDO } from '../src/enlaces.js';
import {
  Equipos, ErrorEquipos, huellaCorta, nombreNormalizado, TEXTO_AUDITORIA_AJENA, TEXTO_AUDITORIA_CABEZA, TEXTO_CADENA, TEXTO_RETROCESO, TEXTO_SIN_EQUIPOS,
} from '../src/equipos.js';
import { Receptor, type PasoR } from '../src/recibir-logica.js';
import { Respaldos, TEXTO_APROBACION_PENDIENTE, TEXTO_POR_ENTREGAR } from '../src/respaldos.js';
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
  return { almacen, emisor, equipos, ik: b64u((await emisor.identidad()).publica), adelantar: (ms: number) => void (t += ms) };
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
    expect((await ana.equipos.actualizar())!.plan).toEqual({ plan: 'gratis', miembros: 2, diasAuditoria: 5, respaldosPorEnlace: 1, hasta: null, siguienteDesde: null });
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
// ---------- revision de seguridad de la fase 3: lo que S dice y la app ya no le cree ----------

const DIA = 86_400_000;
const ID_ENLACE = 'AAAAAAAAAAAAAAAAAAAAAQ';

describe('auditoria: la cadena la calcula S, asi que la app guarda la cabeza que ya vio y exige firmas de gente del equipo', () => {
  async function conAuditoria() {
    const { d, ana, beto } = await equipoDeDos();
    const equipo = deB64u((await ana.equipos.ver())!.id);
    const A = await ana.emisor.identidad();
    const B = await beto.emisor.identidad();
    const e = (tipo: TipoBitacora, quien: { publica: Uint8Array; privada: Uint8Array }, k: number, o: { id?: string; sujeto?: Uint8Array } = {}) =>
      firmarEntrada({ equipo, tipo, ts: T0 + k * 1000, ...o }, quien);
    const es = [
      e('alta', A, 0, { sujeto: B.publica }), e('aprobar', B, 1, { id: ID_ENLACE }), e('plan', A, 2, { sujeto: new Uint8Array(32).fill(1) }),
      e('cancelar', A, 3, { id: ID_ENLACE }),
    ];
    // S sella y encadena: no le hace falta ningun secreto, asi que puede recalcular la cadena que quiera
    const sellar = (entradas: Uint8Array[]): RegistroBitacora[] => {
      const rs: RegistroBitacora[] = [];
      let h: Uint8Array = new Uint8Array(32);
      entradas.forEach((x, i) => {
        const r = sellarEntrada(i + 1, h, x, T0 + i);
        rs.push(r);
        h = deB64u(r.hash);
      });
      return rs;
    };
    return { d, ana, beto, equipo, A, B, e, es, sellar };
  }

  it('S quita una entrada ya vista y RECALCULA la cadena: «no coincide con el que ya habías visto»; anadir al final si se acepta', async () => {
    const { d, ana, es, sellar } = await conAuditoria();
    d.registros = sellar(es.slice(0, 3));
    expect((await ana.equipos.auditoria()).filas.map((f) => f.tipo)).toEqual(['plan', 'aprobar', 'alta']);
    // S quita la aprobacion del respaldo y recalcula todo: la cadena cuadra, pero ya no es la que este telefono vio
    d.registros = sellar([es[0]!, es[2]!, es[3]!]);
    expect(await motivo(ana.equipos.auditoria())).toEqual({ codigo: 'auditoria-cabeza', mensaje: TEXTO_AUDITORIA_CABEZA });
    expect(TEXTO_AUDITORIA_CABEZA).toBe('El registro que da el servidor no coincide con el que ya habías visto.');
    // S reordena lo ya visto
    d.registros = sellar([es[1]!, es[0]!, es[2]!, es[3]!]);
    expect((await motivo(ana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
    // lo honesto: lo mismo con una entrada mas al final
    d.registros = sellar(es);
    expect((await ana.equipos.auditoria()).filas.length).toBe(4);
    // S retrocede a lo de antes, o lo esconde todo, cuando el plan todavia lo guarda
    d.registros = sellar(es.slice(0, 3));
    expect((await motivo(ana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
    d.registros = [];
    expect((await motivo(ana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
    // en otra instancia de la app con el mismo almacen la cabeza sigue ahi: no vive en memoria
    const otraVentana = await contraDoble(d, { almacen: ana.almacen });
    expect((await motivo(otraVentana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
  });

  it('lo ya visto puede faltar solo cuando paso de los dias que guarda el plan; y la persona puede aceptar a sabiendas un registro nuevo', async () => {
    const { d, ana, es, sellar } = await conAuditoria();
    d.registros = sellar(es);
    await ana.equipos.auditoria();
    // el plan (lo dice S) guarda 5 dias: pasados, que no venga lo viejo es lo normal
    ana.adelantar(5 * DIA + 3_600_000);
    d.registros = [];
    expect((await ana.equipos.auditoria()).filas).toEqual([]);
    // pero la cabeza no se olvida: si S vuelve a mostrar esos numeros con otra cosa, no cuadra
    d.registros = sellar([es[0]!, es[2]!, es[1]!, es[3]!]);
    expect((await motivo(ana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
    // el servidor perdio el registro y lo avisaron: la persona lo acepta como viene, y ese pasa a ser lo visto
    expect((await ana.equipos.auditoria({ aceptar: true })).filas.length).toBe(4);
    expect((await ana.equipos.auditoria()).filas.length).toBe(4);
    d.registros = sellar(es);
    expect((await motivo(ana.equipos.auditoria())).codigo).toBe('auditoria-cabeza');
  });

  it('una entrada con firma valida de una llave que nunca fue del equipo: «firma de alguien que nunca fue del equipo», y no se muestra nada', async () => {
    const { d, ana, beto, equipo, A, es, sellar } = await conAuditoria();
    const ajeno = firmaNueva();
    const falsa = firmarEntrada({ equipo, tipo: 'baja', sujeto: A.publica, ts: T0 }, ajeno);
    d.registros = sellar([es[0]!, falsa]);
    const m = await motivo(ana.equipos.auditoria());
    expect(m).toEqual({ codigo: 'auditoria', mensaje: TEXTO_AUDITORIA_AJENA });
    expect(m.mensaje).toContain('la firma de alguien que nunca fue del equipo');
    // quien fue del equipo y ya no esta SI cuenta: figuro en una nomina verificada
    d.registros = sellar(es);
    await ana.equipos.quitar(beto.ik);
    const filas = (await ana.equipos.auditoria()).filas;
    expect(filas.length).toBe(4);
    expect(filas.find((f) => f.tipo === 'aprobar')!.quien).toBe(`Alguien que ya no está (llave ${huellaCorta(deB64u(beto.ik))})`);
  });

  it('un guardado de antes de llevar la cuenta de quien fue del equipo recorre la cadena otra vez desde la serie 1', async () => {
    const { d, ana, beto, es, sellar } = await conAuditoria();
    await ana.equipos.quitar(beto.ik);
    const g = (await ana.almacen.leer<Record<string, unknown>>('equipos:estado'))!;
    delete g.conocidos;
    await ana.almacen.guardar('equipos:estado', g);
    d.registros = sellar(es);
    expect((await ana.equipos.auditoria()).filas.length).toBe(4);
    expect(((await ana.almacen.leer<{ conocidos: string[] }>('equipos:estado'))!.conocidos).sort()).toEqual([ana.ik, beto.ik].sort());
  });
});

describe('salidas y altas: lo que S dice que esta pendiente', () => {
  it('H4: una «salida» sin la baja firmada por esa persona, o firmada para otra nomina, no se propone ni se firma', async () => {
    const { d, ana, beto } = await equipoDeDos();
    const B = await beto.emisor.identidad();
    const equipo = deB64u((await ana.equipos.ver())!.id);
    const viejaNomina = d.docs[0]!;
    const mentiras: unknown[][] = [
      [beto.ik],
      [{ ik: beto.ik }],
      [{ ik: beto.ik, baja: b64u(new Uint8Array(145)) }],
      // firmada por otro para el ik de Beto: la firma no verifica
      [{ ik: beto.ik, baja: b64u(firmarBaja({ equipo, eslabon: eslabonNomina(d.docs.at(-1)!) }, firmaNueva())) }],
      // de verdad de Beto, pero para una nomina que ya no es la vigente (S repite una baja vieja)
      [{ ik: beto.ik, baja: b64u(firmarBaja({ equipo, eslabon: eslabonNomina(viejaNomina) }, B)) }],
      // de verdad de Beto, para otro equipo
      [{ ik: beto.ik, baja: b64u(firmarBaja({ equipo: new Uint8Array(16).fill(9), eslabon: eslabonNomina(d.docs.at(-1)!) }, B)) }],
    ];
    let rol: 'admin' | 'miembro' = 'admin';
    for (const salidas of mentiras) {
      d.torcer = (ruta, c) => (ruta.endsWith('/altas') ? { ...c, salidas } : c);
      const v = await ana.equipos.cambiarRol(beto.ik, rol);
      expect(v.miembros.map((m) => m.ik).sort(), JSON.stringify(salidas).slice(0, 60)).toEqual([ana.ik, beto.ik].sort());
      expect(leerNomina(d.docs.at(-1)!).miembros.length).toBe(2);
      const series = d.docs.length;
      expect((await motivo(ana.equipos.aplicarSalidas())).codigo).toBe('salida');
      expect(d.docs.length).toBe(series);
      rol = rol === 'admin' ? 'miembro' : 'admin';
    }
  });

  it('H4: quien sale firma su baja para la nomina vigente; con ella a la vista el administrador si lo quita', async () => {
    const { d, ana, beto } = await equipoDeDos();
    await beto.equipos.salir();
    expect(await beto.equipos.ver()).toBeNull();
    expect(d.salidas.length).toBe(1);
    const baja = verificarBaja(deB64u(d.salidas[0]!.baja), leerNomina(d.docs[0]!).equipo);
    expect(b64u(baja.ik)).toBe(beto.ik);
    expect(baja.eslabon).toEqual(eslabonNomina(d.docs.at(-1)!));
    expect((await ana.equipos.actualizar())!.salidas).toBe(1);
    const v = await ana.equipos.aplicarSalidas();
    expect(v.miembros.map((m) => m.ik)).toEqual([ana.ik]);
  });

  it('H5: S repite el alta vieja de quien ya es miembro: no se lista y no pisa al miembro (ni su rol ni su llave)', async () => {
    const d = new DobleEquipos();
    const ana = await contraDoble(d);
    const beto = await contraDoble(d);
    await ana.equipos.crear('Ana');
    await beto.equipos.unirse(await ana.equipos.invitacion(), 'Beto');
    const vieja = d.altas[0]!;
    await ana.equipos.aprobarAlta(beto.ik);
    await ana.equipos.cambiarRol(beto.ik, 'admin');
    d.altas.push(vieja);
    expect(await ana.equipos.altas()).toEqual([]);
    const series = d.docs.length;
    expect((await motivo(ana.equipos.aprobarAlta(beto.ik))).codigo).toBe('alta');
    expect(d.docs.length).toBe(series);
    expect((await ana.equipos.ver())!.miembros.find((m) => m.ik === beto.ik)!.rol).toBe('admin');
  });

  it('H6: cada persona lleva la huella de su llave, y dos nombres que se leen igual se marcan (mayusculas, espacios, NFKC)', async () => {
    expect(nombreNormalizado('  Ana  Pérez ')).toBe(nombreNormalizado('ANA PÉREZ'));
    expect(nombreNormalizado('ＡＮＡ')).toBe('ana');
    expect(nombreNormalizado('Ana')).not.toBe(nombreNormalizado('Anna'));
    expect(huellaCorta(Uint8Array.of(0xa1, 0xb2, 0xc3, 0x04, 9, 9))).toBe('A1B2 C304');
    const d = new DobleEquipos();
    const ana = await contraDoble(d);
    const otra = await contraDoble(d);
    const caro = await contraDoble(d);
    await ana.equipos.crear('Ana');
    expect((await ana.equipos.ver())!.miembros).toMatchObject([{ nombre: 'Ana', huella: huellaCorta(deB64u(ana.ik)), repetido: false }]);
    await otra.equipos.unirse(await ana.equipos.invitacion(), 'ＡＮＡ');
    await caro.equipos.unirse(await ana.equipos.invitacion(), 'Caro');
    await ana.equipos.actualizar();
    const altas = await ana.equipos.altas();
    expect(altas.find((a) => a.ik === otra.ik)).toMatchObject({ nombre: 'ＡＮＡ', huella: huellaCorta(deB64u(otra.ik)), repetido: true });
    expect(altas.find((a) => a.ik === caro.ik)).toMatchObject({ nombre: 'Caro', repetido: false });
    d.plan = { ...d.plan, miembros: 3 };
    await ana.equipos.aprobarAlta(otra.ik);
    const v = await ana.equipos.aprobarAlta(caro.ik);
    expect(v.miembros.map((m) => [m.nombre, m.repetido])).toEqual(expect.arrayContaining([['Ana', true], ['ＡＮＡ', true], ['Caro', false]]));
    expect(new Set(v.miembros.map((m) => m.huella)).size).toBe(3);
    // al elegir respaldos tambien
    expect((await ana.equipos.candidatos()).candidatos.map((m) => [m.huella, m.repetido]).sort()).toEqual(
      [[huellaCorta(deB64u(otra.ik)), true], [huellaCorta(deB64u(caro.ik)), false]].sort(),
    );
  });
});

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

// ---------- quien respalda, con la logica de la app (respaldos.ts) ----------

interface SdeRespaldo { esconder: boolean; noAhora: number; descargas: number; custodias: Map<string, { ikE: string; ikB: string; custodia: unknown }> }

/**
 * Lo minimo de las rutas de un respaldo sobre el relevo de verdad (las reglas de la solicitud las aplica su almacen
 * de enlaces). No comprueba firmas ni planes. `esconder` deja de listar las custodias; `noAhora` contesta 429 a esa
 * cantidad de aprobaciones.
 */
function respaldoMinimo(e: SdeRespaldo): Extension {
  let enlaces: NonNullable<Parameters<NonNullable<Extension['iniciar']>>[0]['enlaces']>;
  let v = 1;
  return {
    iniciar(sv) {
      enlaces = sv.enlaces!;
    },
    async manejar(req, res, c) {
      const m = /^\/api\/equipos\/[A-Za-z0-9_-]{22}\/(respaldo|custodias)(?:\/([A-Za-z0-9_-]{22}))?(?:\/([A-Za-z0-9_-]+))?$/.exec(c.ruta);
      if (!m) return false;
      const ik = req.headers['x-santo-ik'] as string;
      const [, que, id, resto] = m;
      if (que === 'custodias' && id && resto) {
        if (c.metodo === 'PUT') {
          e.custodias.set(id, { ikE: ik, ikB: resto, custodia: c.objetoJson(await c.leerCuerpo(req, 4096)).custodia });
          c.json(res, 201, {});
          return true;
        }
        e.descargas += 1;
        const cu = e.custodias.get(id);
        if (!cu || cu.ikB !== ik) c.json(res, 404, { codigo: 'desconocido' });
        else c.json(res, 200, { version: 1, ik_e: cu.ikE, custodia: cu.custodia });
        return true;
      }
      if (que === 'respaldo' && !id) {
        const invitaciones = e.esconder
          ? []
          : [...e.custodias].filter(([, cu]) => cu.ikB === ik).flatMap(([i, cu]) => {
              const item = enlaces.item(i);
              return item ? [{ ...item, ik_e: cu.ikE }] : [];
            });
        c.json(res, 200, { version: 1, v: ++v, invitaciones });
        return true;
      }
      if (que !== 'respaldo' || !id || c.metodo !== 'POST') return false;
      const j = c.objetoJson(await c.leerCuerpo(req, 4096));
      if (resto === 'reto') {
        enlaces.reto(id, ik, j);
        c.json(res, 204);
      } else if (resto === 'aprobacion') {
        if (e.noAhora > 0) {
          e.noAhora -= 1;
          c.json(res, 429, { error: 'Se alcanzó un límite; vuelve a intentar más tarde.', codigo: 'limite' });
        } else {
          enlaces.aprobacion(id, ik, j);
          c.json(res, 204);
        }
      } else c.json(res, 200, { version: 1, id, fallos: enlaces.rechazo(id, ik, j) });
      return true;
    },
  };
}

/** Ana y Beto en un equipo (la nomina, contra el doble) y un enlace de Ana con Beto de respaldo (contra el relevo). */
async function respaldoConLaApp() {
  const d = new DobleEquipos();
  const sd: SdeRespaldo = { esconder: false, noAhora: 0, descargas: 0, custodias: new Map() };
  const s = await levantarS({ extensiones: [respaldoMinimo(sd)] });
  cierres.push(s.cerrar);
  const mixto: typeof fetch = (u, init) => {
    const ruta = new URL(String(u)).pathname;
    const alRelevo = !ruta.startsWith('/api/equipos') || /^\/api\/equipos\/[^/]+\/(respaldo|custodias)(\/|$)/.test(ruta);
    return alRelevo && ruta !== '/api/salud' ? fetch(u, init) : d.fetch(u, init);
  };
  const aparato = async () => {
    const almacen = new AlmacenMemoria();
    const comun = { almacen, base: s.base, reloj: () => s.reloj.t, fetch: mixto, candado: null };
    const emisor = new Emisor({ ...comun, origen: ORIGEN });
    const equipos = new Equipos({ ...comun, emisor });
    return { almacen, emisor, equipos, respaldos: new Respaldos({ almacen, equipos, candado: null }), ik: b64u((await emisor.identidad()).publica) };
  };
  const ana = await aparato();
  const beto = await aparato();
  await ana.equipos.crear('Ana');
  await beto.equipos.unirse(await ana.equipos.invitacion(), 'Beto');
  await ana.equipos.aprobarAlta(beto.ik);
  await beto.equipos.actualizar();
  const { id, enlace } = await ana.emisor.crear('el secreto que respalda Beto', { nota: 'con respaldo' });
  await ana.equipos.delegar(id, [beto.ik]);
  /** Alguien abre el enlace, Beto lo atiende y llega el codigo que dicta quien recibe. */
  const abrirYAtender = async () => {
    const x = receptor(s, enlace);
    await hasta(() => x.ultimo()?.t === 'esperando');
    await beto.respaldos.sincronizar();
    await beto.respaldos.atender(id);
    await hasta(() => x.ultimo()?.t === 'codigo');
    await beto.respaldos.sincronizar();
    return { x, codigo: (x.ultimo() as { codigo: string }).codigo };
  };
  return { s, sd, d, ana, beto, id, enlace, abrirYAtender };
}

const otroCodigo = (c: string): string => String((Number(c) + 1) % 10000).padStart(4, '0');
type GuardadoB = { v: number; lista: Array<{ gr: { guardado: { kAprob: Uint8Array } } }>; lapidas: Array<{ id: string; fallos: number; agotada: boolean; aprobada: boolean; vence: number }> };

describe('quien respalda: lo que S no puede hacerle a su contador ni a su aprobacion', () => {
  it('H2: S esconde la custodia y la vuelve a listar: el contador de fallos de este telefono NO vuelve a cero', async () => {
    const { s, sd, beto, id, abrirYAtender } = await respaldoConLaApp();
    const uno = await abrirYAtender();
    expect((await motivo(beto.respaldos.aprobar(id, otroCodigo(uno.codigo)))).codigo).toBe('codigo');
    await beto.respaldos.sincronizar();
    expect((await beto.respaldos.lista())[0]!.fallos).toBe(1);
    // S deja de listarla: k_aprob se borra de este telefono, pero queda la lapida con la cuenta
    sd.esconder = true;
    await beto.respaldos.sincronizar();
    expect(await beto.respaldos.lista()).toEqual([]);
    const guardado = (await beto.almacen.leer<GuardadoB>('equipos:custodias'))!;
    expect(guardado.lista).toEqual([]);
    expect(guardado.lapidas).toMatchObject([{ id, fallos: 1, agotada: false, aprobada: false }]);
    // S la vuelve a listar: se retoma con el fallo que llevaba
    sd.esconder = false;
    await beto.respaldos.sincronizar();
    expect((await beto.respaldos.lista())[0]!.fallos).toBe(1);
    // otro fallo, otra vez esconder y mostrar, tambien en una app recien abierta: sigue la cuenta
    const dos = await abrirYAtender();
    expect((await motivo(beto.respaldos.aprobar(id, otroCodigo(dos.codigo)))).mensaje).toContain('Te quedan 3 intentos');
    sd.esconder = true;
    await beto.respaldos.sincronizar();
    sd.esconder = false;
    s.reloj.t += 5_000;
    const reabierta = new Respaldos({ almacen: beto.almacen, equipos: beto.equipos, candado: null });
    await reabierta.sincronizar();
    expect((await reabierta.lista())[0]!.fallos).toBe(2);
  });

  it('H2: una custodia que este telefono ya agoto (o ya aprobo) no se vuelve a descargar aunque S la liste; la lapida dura hasta el vencimiento', async () => {
    const { s, sd, beto, id } = await respaldoConLaApp();
    await beto.respaldos.sincronizar();
    sd.esconder = true;
    await beto.respaldos.sincronizar();
    const g = (await beto.almacen.leer<GuardadoB>('equipos:custodias'))!;
    expect(g.lapidas.length).toBe(1);
    const vence = g.lapidas[0]!.vence;
    for (const marca of [{ fallos: 5, agotada: true, aprobada: false }, { fallos: 0, agotada: false, aprobada: true }]) {
      await beto.almacen.guardar('equipos:custodias', { v: 2, lista: [], lapidas: [{ id, vence, ...marca }] });
      sd.esconder = false;
      const antes = sd.descargas;
      s.reloj.t += 5_000;
      const app = new Respaldos({ almacen: beto.almacen, equipos: beto.equipos, candado: null });
      await app.sincronizar();
      expect(await app.lista()).toEqual([]);
      expect(sd.descargas).toBe(antes);
      expect((await beto.almacen.leer<GuardadoB>('equipos:custodias'))!.lapidas.length).toBe(1);
    }
    // pasado el vencimiento que firmo quien envia, la lapida se va (el enlace ya no sirve para nada)
    s.reloj.t = vence * 1000 + 1000;
    sd.esconder = true;
    await beto.respaldos.sincronizar();
    expect((await beto.almacen.leer<GuardadoB>('equipos:custodias'))!.lapidas).toEqual([]);
  });

  it('H3c: si S contesta 429 a la aprobacion, no se pierde: queda guardada, se reintenta sola y quien recibe abre', async () => {
    const { sd, beto, id, abrirYAtender } = await respaldoConLaApp();
    const { x, codigo } = await abrirYAtender();
    sd.noAhora = 2;
    expect(await motivo(beto.respaldos.aprobar(id, codigo))).toEqual({ codigo: 'pendiente', mensaje: TEXTO_APROBACION_PENDIENTE });
    expect((await beto.respaldos.lista())[0]).toMatchObject({ estado: 'aprobada', porEntregar: true, texto: TEXTO_POR_ENTREGAR });
    // el codigo no se vuelve a pedir: el nucleo ya gasto su unica aprobacion
    expect((await motivo(beto.respaldos.aprobar(id, codigo))).mensaje).toBe('Este enlace ya fue aprobado.');
    expect(sd.noAhora).toBe(0);
    expect(x.ultimo()?.t).not.toBe('abierto');
    // el siguiente repaso la entrega
    await beto.respaldos.sincronizar();
    expect(await x.fin).toEqual({ t: 'abierto', secreto: 'el secreto que respalda Beto', borrado: true, porRespaldo: true });
  });
});
