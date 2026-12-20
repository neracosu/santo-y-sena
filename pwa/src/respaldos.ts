// Quien respalda (B): ve las solicitudes de los enlaces que custodia, manda el reto y aprueba con el codigo o
// rechaza (protocolo/ESPECIFICACION.md, «Aprobadores de respaldo»). Sin DOM. Lo normativo (una sola solicitud
// activa, el reto despues de C, el contador propio de 5 fallos, borrar k_aprob) lo hace el nucleo con el estado que
// este telefono guarda por cada custodia: las mismas funciones que usa quien envia.
//
// El contador de 5 fallos es de ESTE telefono y S no lo puede reiniciar: de cada custodia que deja de estar en la
// lista queda una lapida (fallos, agotada, aprobada) hasta el vencimiento que firmo quien envia. Si S la vuelve a
// listar se retoma con esa cuenta, y una agotada o ya aprobada no se vuelve a descargar.
// Una aprobacion ya decidida (gasta la unica del nucleo) no se tira porque S conteste «ahora no»: se guarda y se
// repite hasta que S la reciba o diga que el enlace ya no esta.
//
// Diferencia con quien envia, a proposito: E contesta el reto solo, en cuanto ve la solicitud; un respaldo NO. La
// persona que recibe llama a alguien, y ese alguien tiene que ser quien la atiende: el respaldo toca «Atender» y
// solo entonces manda su reto. Si E (u otro respaldo) llego antes, S se lo dice y no pasa nada.
import { b64u, deB64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import {
  codificarRechazo, codificarReto, ErrorAprobacion, ErrorCodigo, ErrorProtocolo, ErrorServidor, leerRegistroServido, liberarSolicitud, MAX_INTENTOS,
  olvidarAprobacion, rechazar as rechazarNucleo, recibirSolicitud, verificarRevelacion, type MotivoRechazo, type RegistroInvitacion,
} from '@santo-y-sena/nucleo/enlaces';
import {
  abrirCustodia, aprobarComoRespaldo, buscarMiembro, codificarAprobacionRespaldo, firmarEntrada, leerCustodia,
  type CableAprobacionRespaldo, type GuardadoRespaldo,
} from '@santo-y-sena/nucleo/equipos';
import type { Almacen } from './almacen.js';
import { candadoDelNavegador, SIN_CANDADO, type Candado, type EnlaceVisto } from './enlaces.js';
import { ErrorEquipos, huellaCorta, RedEquipos, type Equipos } from './equipos.js';
import { neutralizar } from './logica.js';
import { ErrorRelevo } from './relevo.js';

export type EstadoRespaldo =
  /** nadie ha abierto el enlace */
  | 'sin-abrir'
  /** alguien lo abrio y este respaldo puede atenderlo (si nadie llego antes) */
  | 'por-atender'
  /** este respaldo mando el reto: le toca teclear el codigo */
  | 'mia'
  /** la atiende quien lo envio u otro respaldo */
  | 'de-otro'
  | 'aprobada';

export const TEXTO_RESPALDO: Record<EstadoRespaldo, string> = {
  'sin-abrir': 'Nadie lo ha abierto',
  'por-atender': 'Alguien lo abrió: puedes atenderlo',
  mia: 'Lo estás atendiendo tú: falta el código',
  'de-otro': 'Ya lo está atendiendo otra persona',
  aprobada: 'Aprobado: falta que termine de abrirse',
};
export const AVISO_RESPALDO = 'Abrieron un enlace del que eres respaldo.';

export interface SolicitudRespaldo {
  id: string;
  /** el nombre de quien lo envio, segun la nomina verificada */
  de: string;
  estado: EstadoRespaldo;
  texto: string;
  /** segundos Unix */
  vence: number;
  /** huella corta de la llave de quien lo envio (la de la nomina verificada) */
  huella: string;
  /** los fallos que conto ESTE telefono */
  fallos: number;
  /** true si este telefono ya aprobo y la aprobacion todavia no llego a S (se repite sola) */
  porEntregar: boolean;
  /** con la forma que usa la pantalla de aprobacion de quien envia; solo cuando la atiende este respaldo */
  e: EnlaceVisto | null;
}

interface Guardada {
  gr: GuardadoRespaldo;
  /** IK_E, en base64url: el de la nomina verificada con el que se abrio la custodia */
  ikE: string;
  retoEntregado: boolean;
  aprobacion: CableAprobacionRespaldo | null;
  rechazo: { motivo: MotivoRechazo; compromiso: string } | null;
}

interface ItemB {
  id: string;
  estado: string;
  ikE: string;
  solicitud: { compromiso: Bytes; compromisoTexto: string; navegador: string; desde: number; pkR: Bytes | null; pkRTexto: string | null; nR: Bytes | null; respaldo: string | null } | null;
}

/** Lo que queda de una custodia que ya no esta en la lista, hasta que vence: S no puede devolverla con la cuenta en cero. */
interface Lapida { id: string; vence: number; fallos: number; agotada: boolean; aprobada: boolean }
interface Estado { lista: Guardada[]; lapidas: Lapida[] }

export const TEXTO_POR_ENTREGAR = 'Aprobado en este teléfono: falta que llegue al servidor';
export const TEXTO_APROBACION_PENDIENTE =
  'La aprobación quedó guardada en este teléfono, pero el servidor no la recibió todavía. Se vuelve a mandar sola: no hace falta repetir el código.';
/** Respuestas con las que S dice que ya no hay nada que hacer con ese enlace (no existe, ya se aprobo, se cerro). */
const definitivo = (estado: number): boolean => estado === 404 || estado === 409 || estado === 410;

const CLAVE = 'equipos:custodias';
const CANDADO = 'santo-y-sena:equipos:custodias';
const MAX_NAVEGADOR = 60;
const iguales = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

function bytes32(x: unknown): Bytes | null {
  if (typeof x !== 'string' || x.length !== 43) return null;
  try {
    const b = deB64u(x);
    return b.length === 32 ? b : null;
  } catch {
    return null;
  }
}

function leerEstado(j: Record<string, unknown>): { v: number; items: Map<string, ItemB> } | null {
  if (typeof j.v !== 'number' || !Number.isSafeInteger(j.v) || j.v < 0 || !Array.isArray(j.invitaciones)) return null;
  const items = new Map<string, ItemB>();
  for (const x of j.invitaciones as unknown[]) {
    if (typeof x !== 'object' || x === null) continue;
    const i = x as { id?: unknown; estado?: unknown; ik_e?: unknown; solicitud?: unknown };
    if (typeof i.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(i.id) || typeof i.estado !== 'string' || bytes32(i.ik_e) === null) continue;
    let solicitud: ItemB['solicitud'] = null;
    if (typeof i.solicitud === 'object' && i.solicitud !== null) {
      const s = i.solicitud as { compromiso?: unknown; navegador?: unknown; desde?: unknown; pk_r?: unknown; n_r?: unknown; respaldo?: unknown };
      const compromiso = bytes32(s.compromiso);
      if (!compromiso) continue;
      const pkR = bytes32(s.pk_r);
      const nR = bytes32(s.n_r);
      const revelada = pkR !== null && nR !== null;
      solicitud = {
        compromiso, compromisoTexto: s.compromiso as string,
        navegador: typeof s.navegador === 'string' && s.navegador !== '' ? neutralizar(s.navegador).slice(0, MAX_NAVEGADOR) : 'Navegador desconocido',
        desde: typeof s.desde === 'number' && Number.isFinite(s.desde) ? s.desde * 1000 : 0,
        pkR: revelada ? pkR : null, pkRTexto: revelada ? (s.pk_r as string) : null, nR: revelada ? nR : null,
        respaldo: bytes32(s.respaldo) !== null ? (s.respaldo as string) : null,
      };
    }
    items.set(i.id, { id: i.id, estado: i.estado, ikE: i.ik_e as string, solicitud });
  }
  return { v: j.v, items };
}

export interface OpcionesRespaldos {
  almacen: Almacen;
  equipos: Equipos;
  reloj?: () => number;
  candado?: Candado | null;
}

export class Respaldos {
  private readonly red: RedEquipos;
  private readonly reloj: () => number;
  private readonly candado: Candado;
  private cola: Promise<unknown> = Promise.resolve();
  /** Lo ultimo que dijo S (solo en memoria): avisa de que hay algo; las decisiones salen del estado propio. */
  private items = new Map<string, ItemB>();
  private conocido = false;
  private v = 0;
  /** Las solicitudes de las que ya se aviso. */
  private avisadas = new Set<string>();
  /** Custodias que no abrieron: no se vuelven a pedir en esta sesion. */
  private malas = new Set<string>();

  constructor(private readonly o: OpcionesRespaldos) {
    this.red = o.equipos.red;
    this.reloj = o.reloj ?? this.red.reloj;
    this.candado = o.candado === undefined ? (candadoDelNavegador() ?? SIN_CANDADO) : (o.candado ?? SIN_CANDADO);
  }

  private enSerie<T>(f: () => Promise<T>): Promise<T> {
    const conCandado = (): Promise<T> => this.candado(CANDADO, f);
    const p = this.cola.then(conCandado, conCandado);
    this.cola = p.catch(() => undefined);
    return p;
  }

  private async leer(): Promise<Estado> {
    const x = await this.o.almacen.leer<Guardada[] | { v: 2; lista: Guardada[]; lapidas: Lapida[] }>(CLAVE);
    if (Array.isArray(x)) return { lista: x, lapidas: [] }; // el formato de antes de las lapidas
    return x && Array.isArray(x.lista) && Array.isArray(x.lapidas) ? { lista: x.lista, lapidas: x.lapidas } : { lista: [], lapidas: [] };
  }

  private guardar(e: Estado): Promise<void> {
    return this.o.almacen.guardar(CLAVE, { v: 2, lista: e.lista, lapidas: e.lapidas });
  }

  /** Saca una custodia de la lista: k_aprob se borra, y si no ha vencido queda su lapida con la cuenta de fallos. */
  private soltar(e: Estado, c: Guardada): void {
    const gd = c.gr.guardado;
    const lapida: Lapida = {
      id: gd.id, vence: gd.vence, fallos: gd.fallos, agotada: gd.agotada || gd.fallos >= MAX_INTENTOS, aprobada: gd.aprobadaPara !== null,
    };
    olvidarAprobacion(gd);
    const k = e.lista.indexOf(c);
    if (k >= 0) e.lista.splice(k, 1);
    e.lapidas = e.lapidas.filter((l) => l.id !== gd.id);
    if (this.reloj() / 1000 < lapida.vence) e.lapidas.push(lapida);
  }

  private async raiz(): Promise<{ base: string; yo: string }> {
    const v = await this.o.equipos.ver();
    if (!v || v.fase !== 'miembro') throw new ErrorEquipos('Este teléfono no tiene un equipo.', 'sin-equipo');
    return { base: `/api/equipos/${v.id}`, yo: b64u((await this.red.identidad()).publica) };
  }

  private async auditoria(equipoId: string, tipo: 'aprobar' | 'rechazar', id: string): Promise<string> {
    return b64u(firmarEntrada({ equipo: deB64u(equipoId), tipo, id, ts: this.reloj() }, await this.red.identidad()));
  }

  /** Olvida todas las custodias de este telefono (al salir del equipo): k_aprob se borra. Las lapidas quedan hasta vencer. */
  async olvidarTodo(): Promise<void> {
    await this.enSerie(async () => {
      const e = await this.leer();
      for (const c of [...e.lista]) this.soltar(e, c);
      e.lapidas = e.lapidas.filter((l) => this.reloj() / 1000 < l.vence);
      if (e.lapidas.length > 0) await this.guardar(e);
      else await this.o.almacen.borrar(CLAVE);
      this.items.clear();
      this.conocido = false;
    });
  }

  // ---------- lo que se muestra ----------

  private async ver(c: Guardada, yo: string): Promise<SolicitudRespaldo> {
    const gd = c.gr.guardado;
    const item = this.items.get(gd.id);
    const s = item?.solicitud ?? null;
    const act = gd.solicitudActiva;
    const esMia = s !== null && act !== null && iguales(act.compromiso, s.compromiso) && s.respaldo === yo;
    let estado: EstadoRespaldo;
    if (gd.aprobadaPara !== null || item?.estado === 'aprobada') estado = gd.aprobadaPara !== null ? 'aprobada' : 'de-otro';
    else if (s === null) estado = 'sin-abrir';
    else if (esMia) estado = 'mia';
    else if (s.respaldo !== null || s.pkR !== null) estado = 'de-otro'; // con reto de otro, o ya revelada sin reto mio
    else estado = 'por-atender';
    const de = (await this.o.equipos.nombreDe(c.gr.emisorPublica)) ?? 'un compañero';
    const porEntregar = c.aprobacion !== null && estado === 'aprobada';
    const base = {
      id: gd.id, de, huella: huellaCorta(c.gr.emisorPublica), estado, texto: porEntregar ? TEXTO_POR_ENTREGAR : TEXTO_RESPALDO[estado], vence: gd.vence,
      fallos: gd.fallos, porEntregar,
    };
    if (estado !== 'mia' || s === null || act === null) return { ...base, e: null };
    const filtrada = gd.posiblementeFiltrada || item?.estado === 'posiblemente-filtrada';
    return {
      ...base,
      e: {
        id: gd.id, nota: '', creada: 0, vence: gd.vence, estado: filtrada ? 'filtrada' : 'pendiente', texto: TEXTO_RESPALDO.mia, fallos: gd.fallos, viva: true,
        respaldos: 0, porRespaldo: false,
        solicitud: { navegador: s.navegador, desde: act.desde, lista: s.pkR !== null && s.nR !== null && verificarRevelacion(act.compromiso, s.pkR, s.nR), filtrada },
      },
    };
  }

  /** Los enlaces que este telefono custodia como respaldo. */
  async lista(): Promise<SolicitudRespaldo[]> {
    const v = await this.o.equipos.ver();
    if (!v || v.fase !== 'miembro') return [];
    const yo = b64u((await this.red.identidad()).publica);
    const { lista } = await this.leer();
    return Promise.all(lista.filter((c) => !c.gr.guardado.destruida).map((c) => this.ver(c, yo)));
  }

  async solicitud(id: string): Promise<SolicitudRespaldo | undefined> {
    return (await this.lista()).find((x) => x.id === id);
  }

  // ---------- sincronizar con S ----------

  /**
   * Pide a S el estado de lo que este telefono custodia (con espera larga si `espera` > 0), abre las custodias
   * nuevas y suelta las que ya terminaron. `nuevas` son los enlaces que alguien acaba de abrir y nadie atiende.
   */
  async sincronizar(espera = 0, senal?: AbortSignal): Promise<{ cambio: boolean; nuevas: string[] }> {
    const { base, yo } = await this.raiz();
    const consulta = espera > 0 && this.conocido ? `?v=${this.v}&espera=${Math.min(Math.floor(espera), 25)}` : '';
    const r = await this.red.pedir('GET', `${base}/respaldo`, undefined, { consulta, ...(senal ? { senal } : {}) });
    if (r.status !== 200) return RedEquipos.fallar(r);
    const estado = leerEstado(await RedEquipos.json(r));
    if (!estado) return { cambio: false, nuevas: [] };
    return this.enSerie(async () => {
      const e = await this.leer();
      const lista = e.lista;
      const antes = JSON.stringify(await Promise.all(lista.map((c) => this.ver(c, yo))));
      this.items = estado.items;
      this.v = estado.v;
      this.conocido = true;
      try {
        await this.aplicar(e, base, yo);
      } finally {
        await this.guardar(e);
      }
      const nuevas: string[] = [];
      for (const c of lista) {
        const s = this.items.get(c.gr.guardado.id)?.solicitud;
        const clave = s ? `${c.gr.guardado.id}:${s.compromisoTexto}` : '';
        if (s && s.respaldo === null && s.pkR === null && !this.avisadas.has(clave)) {
          this.avisadas.add(clave);
          nuevas.push(c.gr.guardado.id);
        }
      }
      return { cambio: JSON.stringify(await Promise.all(lista.map((c) => this.ver(c, yo)))) !== antes, nuevas };
    });
  }

  private async aplicar(e: Estado, base: string, yo: string): Promise<void> {
    const lista = e.lista;
    e.lapidas = e.lapidas.filter((l) => this.reloj() / 1000 < l.vence);
    // 1. custodias nuevas: la llave de quien envia sale de la nomina verificada, nunca de lo que diga S. Una que este
    //    telefono ya agoto o ya aprobo no se vuelve a descargar, aunque S la liste otra vez.
    const cerrada = (id: string): boolean => e.lapidas.some((l) => l.id === id && (l.agotada || l.aprobada || l.fallos >= MAX_INTENTOS));
    const faltan = [...this.items.values()].filter((i) => !lista.some((c) => c.gr.guardado.id === i.id) && !this.malas.has(i.id) && !cerrada(i.id));
    if (faltan.length > 0) {
      const { nomina } = await this.o.equipos.nomina();
      const hpke = await this.o.equipos.hpke();
      const identidad = await this.red.identidad();
      for (const item of faltan) {
        const ficha = buscarMiembro(nomina, deB64u(item.ikE));
        const r = ficha ? await this.red.pedir('GET', `${base}/custodias/${item.id}/${yo}`) : null;
        if (!ficha || !r || r.status !== 200) {
          if (r && r.status >= 500) throw new ErrorRelevo(r.status);
          this.malas.add(item.id);
          continue;
        }
        try {
          const j = await RedEquipos.json(r);
          const gr = await abrirCustodia({ custodia: leerCustodia(j.custodia), respaldo: { publica: identidad.publica, par: hpke.par }, emisorPublica: ficha.ik, ahora: this.reloj() });
          if (gr.guardado.id !== item.id) throw new ErrorAprobacion('custodia');
          // ya vista antes: sigue con los fallos que llevaba, nunca con la cuenta en cero
          const lapida = e.lapidas.find((l) => l.id === item.id);
          if (lapida) {
            gr.guardado.fallos = Math.max(gr.guardado.fallos, lapida.fallos);
            e.lapidas = e.lapidas.filter((l) => l !== lapida);
          }
          lista.push({ gr, ikE: item.ikE, retoEntregado: false, aprobacion: null, rechazo: null });
        } catch (x) {
          if (!(x instanceof ErrorProtocolo)) throw x;
          this.malas.add(item.id); // no es una custodia valida de ese companero para este telefono: se ignora
        }
      }
    }
    // 2. las que ya tiene
    for (const c of [...lista]) {
      const gd = c.gr.guardado;
      const item = this.items.get(gd.id);
      // un rechazo que S no llego a confirmar se repite, tambien si aqui ya se agotaron los intentos
      if (c.rechazo && item) {
        const s = item.solicitud;
        const vigente = s !== null && s.compromisoTexto === c.rechazo.compromiso && item.estado !== 'aprobada';
        if (!vigente || (await this.mandarRechazo(base, gd.id, c.rechazo.motivo))) c.rechazo = null;
        if (!gd.destruida) continue;
      }
      // S ya no la muestra (se abrio, se cancelo, vencio o E la retiro), vencio aqui o se agotaron los intentos de
      // este telefono: k_aprob se borra y queda la lapida
      if (!item || item.estado === 'usada' || item.estado === 'destruida' || this.reloj() / 1000 >= gd.vence || gd.destruida) {
        this.soltar(e, c);
        continue;
      }
      const s = item.solicitud;
      if (c.aprobacion) {
        // lo ya decidido que S no confirmo se repite mientras siga sirviendo para esa misma solicitud; un «ahora no»
        // (429, 5xx, sin red) no la descarta
        const laMisma = item.estado !== 'aprobada' && gd.aprobadaPara !== null && s?.pkRTexto === b64u(gd.aprobadaPara);
        if (!laMisma) c.aprobacion = null;
        else {
          const estado = await this.mandarAprobacion(base, gd.id, c.aprobacion);
          if (estado === 204 || definitivo(estado)) c.aprobacion = null;
        }
        continue;
      }
      // quien recibe solto su solicitud (cerro o recargo), o S muestra que la atiende otro: este respaldo olvida la suya
      const act = gd.solicitudActiva;
      if (act !== null && gd.aprobadaPara === null && !gd.posiblementeFiltrada) {
        const soltada = s === null && item.estado === 'abierta';
        const deOtro = s !== null && iguales(s.compromiso, act.compromiso) && s.respaldo !== yo && (s.respaldo !== null || s.pkR !== null);
        if (soltada || deOtro) {
          liberarSolicitud(gd);
          c.retoEntregado = false;
        }
      }
    }
  }

  /** true si S lo recibio o dijo que ya no hay nada que rechazar; false si hay que repetirlo (429 u otro «ahora no»). */
  private async mandarRechazo(base: string, id: string, motivo: MotivoRechazo): Promise<boolean> {
    const r = await this.red.pedir('POST', `${base}/respaldo/${id}/rechazo`, { ...codificarRechazo(id, motivo), auditoria: await this.auditoria(base.split('/').pop()!, 'rechazar', id) });
    if (r.status >= 500) throw new ErrorRelevo(r.status);
    return r.status < 300 || definitivo(r.status);
  }

  private async mandarAprobacion(base: string, id: string, cable: CableAprobacionRespaldo): Promise<number> {
    const r = await this.red.pedir('POST', `${base}/respaldo/${id}/aprobacion`, { ...cable, auditoria: await this.auditoria(base.split('/').pop()!, 'aprobar', id) });
    if (r.status >= 500) throw new ErrorRelevo(r.status);
    return r.status;
  }

  // ---------- lo que decide la persona ----------

  private buscar(e: Estado, id: string): Guardada {
    const c = e.lista.find((x) => x.gr.guardado.id === id);
    if (!c) throw new ErrorEquipos('Ese enlace ya no está entre los que respaldas.', 'respaldo');
    return c;
  }

  /**
   * «Atender»: este respaldo se hace cargo de la solicitud abierta. Solo entonces nace su reto (despues de C). Si
   * quien envio u otro respaldo ya mando el suyo, S contesta que no y aqui no queda nada.
   */
  async atender(id: string): Promise<void> {
    await this.sincronizar();
    const { base } = await this.raiz();
    await this.enSerie(async () => {
      const lista = await this.leer();
      const c = this.buscar(lista, id);
      const gd = c.gr.guardado;
      const s = this.items.get(id)?.solicitud;
      if (!s) throw new ErrorEquipos('Nadie tiene abierto ese enlace ahora mismo.', 'respaldo');
      let nE: Bytes;
      const act = gd.solicitudActiva;
      if (act !== null && iguales(act.compromiso, s.compromiso)) nE = act.nE; // el mismo reto, repetido
      else {
        try {
          nE = recibirSolicitud(gd, s.compromiso, this.reloj());
        } catch (e) {
          await this.guardar(lista);
          if (e instanceof ErrorCodigo && e.motivo === 'posiblemente-filtrada') {
            throw new ErrorEquipos('Ya habías atendido otra solicitud de este enlace que no se cerró. Puede que el enlace se haya filtrado: avísale a quien lo envió. Si fue un error, descarta la anterior y vuelve a intentar.', 'filtrada');
          }
          if (e instanceof ErrorServidor && e.motivo === 'vencida') throw new ErrorEquipos('Este enlace ya venció.', 'respaldo');
          if (e instanceof ErrorProtocolo) throw new ErrorEquipos('Este enlace ya no se puede aprobar desde este teléfono.', 'respaldo');
          throw e;
        }
      }
      c.retoEntregado = false;
      // el reto queda guardado antes de salir: si hay que repetirlo, es el mismo
      await this.guardar(lista);
      const r = await this.red.pedir('POST', `${base}/respaldo/${id}/reto`, { ...codificarReto(id, nE), compromiso: s.compromisoTexto });
      if (r.status === 204) {
        c.retoEntregado = true;
        await this.guardar(lista);
        return;
      }
      if (r.status >= 500) throw new ErrorRelevo(r.status);
      // S no lo acepto (otro llego antes, o la solicitud ya no esta): no queda nada de este lado
      liberarSolicitud(gd);
      await this.guardar(lista);
      if (r.status === 409) throw new ErrorEquipos('Ya la está atendiendo quien lo envió u otro respaldo.', 'de-otro');
      await RedEquipos.fallar(r);
    });
    await this.sincronizar().catch(() => undefined);
  }

  /** Olvida, sin contar fallo, la solicitud que este respaldo tenia por activa (la sospechosa de «posiblemente filtrada»). */
  async descartar(id: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leer();
      const c = this.buscar(lista, id);
      liberarSolicitud(c.gr.guardado);
      c.retoEntregado = false;
      await this.guardar(lista);
    });
  }

  /**
   * Aprueba por el companero con el codigo que dicto quien recibe. Mismas reglas que quien envia: un codigo que no
   * coincide cuenta un fallo y cierra la solicitud; al quinto fallo de este telefono su k_aprob se borra.
   */
  async aprobar(id: string, codigoEscrito: string): Promise<void> {
    await this.sincronizar();
    const { base, yo } = await this.raiz();
    await this.enSerie(async () => {
      const lista = await this.leer();
      const c = this.buscar(lista, id);
      const gd = c.gr.guardado;
      const act = gd.solicitudActiva;
      const s = this.items.get(id)?.solicitud;
      if (gd.aprobadaPara !== null) throw new ErrorEquipos('Este enlace ya fue aprobado.', 'respaldo');
      if (act === null || !s || !iguales(s.compromiso, act.compromiso) || (s.respaldo !== null && s.respaldo !== yo)) {
        throw new ErrorEquipos('No hay una solicitud que estés atendiendo. Pídele a la otra persona que abra el enlace de nuevo.', 'respaldo');
      }
      if (s.pkR === null || s.nR === null) throw new ErrorEquipos('Todavía no llega la respuesta del navegador de la otra persona. Espera unos segundos.', 'respaldo');
      const compromiso = s.compromisoTexto;

      // el registro lo sirve S y no se le cree: el nucleo lo compara con lo que dice la delegacion firmada por E
      const rr = await this.red.pedir('GET', `/api/enlaces/${id}`, undefined, { firmada: false });
      if (rr.status === 404) throw new ErrorEquipos('El servidor ya no tiene este enlace.', 'respaldo');
      if (rr.status !== 200) throw new ErrorRelevo(rr.status);
      let registro: RegistroInvitacion;
      try {
        registro = leerRegistroServido(await rr.json());
      } catch {
        throw new ErrorEquipos('El servidor devolvió datos que no corresponden a este enlace.', 'respaldo');
      }

      let cable: CableAprobacionRespaldo;
      try {
        const entrega = await aprobarComoRespaldo({
          respaldo: await this.red.identidad(), custodia: c.gr, registro, publicaR: s.pkR, nR: s.nR, codigoEscrito, ahora: this.reloj(),
        });
        cable = codificarAprobacionRespaldo(id, entrega);
      } catch (e) {
        if (e instanceof ErrorCodigo && (e.motivo === 'no-coincide' || e.motivo === 'compromiso')) {
          const quedan = MAX_INTENTOS - gd.fallos;
          c.rechazo = { motivo: 'codigo', compromiso };
          c.retoEntregado = false;
          await this.guardar(lista);
          // si no llega ahora, sincronizar lo repite; el fallo ya esta contado aqui, que es lo que vale
          try {
            if (await this.mandarRechazo(base, id, 'codigo')) c.rechazo = null;
          } catch {
            // queda pendiente
          }
          await this.guardar(lista);
          throw new ErrorEquipos(
            quedan <= 0
              ? 'El código no coincide. Se agotaron tus intentos: este teléfono ya no puede aprobar ese enlace.'
              : `El código no coincide. ${quedan === 1 ? 'Te queda 1 intento' : `Te quedan ${quedan} intentos`}. La otra persona tiene que abrir el enlace de nuevo.`,
            'codigo',
          );
        }
        await this.guardar(lista);
        if (e instanceof ErrorServidor && e.motivo === 'vencida') throw new ErrorEquipos('Este enlace ya venció.', 'respaldo');
        if (e instanceof ErrorAprobacion) throw new ErrorEquipos('El servidor devolvió datos que no corresponden a este enlace. No se aprobó nada.', 'respaldo');
        if (e instanceof ErrorProtocolo) throw new ErrorEquipos(e.message, 'respaldo');
        throw e;
      }
      // la entrega queda guardada antes de salir: si no llega, se repite la misma
      c.aprobacion = cable;
      await this.guardar(lista);
      // sin red o con un 5xx esto lanza y la entrega queda guardada: sincronizar la repite
      const estado = await this.mandarAprobacion(base, id, cable);
      if (estado === 204 || definitivo(estado)) {
        c.aprobacion = null;
        await this.guardar(lista);
        if (estado !== 204) throw new ErrorEquipos('El servidor no aceptó la aprobación: la solicitud ya no estaba abierta.', 'respaldo');
        return;
      }
      // «ahora no» (un limite, la hora): la aprobacion ya gasto la unica de este telefono, asi que NO se tira
      throw new ErrorEquipos(TEXTO_APROBACION_PENDIENTE, 'pendiente');
    });
  }

  /** Rechazo manual: cuenta un fallo en este telefono y en S, y cierra la solicitud. */
  async rechazar(id: string): Promise<void> {
    const { base } = await this.raiz();
    await this.enSerie(async () => {
      const lista = await this.leer();
      const c = this.buscar(lista, id);
      const act = c.gr.guardado.solicitudActiva;
      if (act === null) throw new ErrorEquipos('No hay una solicitud que estés atendiendo.', 'respaldo');
      const compromiso = b64u(act.compromiso);
      rechazarNucleo(c.gr.guardado);
      c.rechazo = { motivo: 'rechazado-por-emisor', compromiso };
      c.retoEntregado = false;
      await this.guardar(lista);
      if (await this.mandarRechazo(base, id, 'rechazado-por-emisor')) c.rechazo = null;
      await this.guardar(lista);
    });
  }
}
