// Quien envia (E) en los enlaces persona a persona: identidad IK_E, creacion, estado y aprobacion contra S
// (protocolo/ESPECIFICACION.md secciones 4, 5, 7 y 14). Sin DOM. Todo lo normativo de E (una sola solicitud
// activa, n_E despues de C, contador de 5 fallos, borrar k_aprob) lo hace el nucleo: aqui solo se le dan los
// datos, se guarda su estado y se habla con S. Lo que dice S nunca se toma como un hecho: solo avisa de que hay
// algo que atender.
import { b64u, deB64u, firmaNueva, firmar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import {
  aprobar as aprobarNucleo, codificarAprobacion, codificarRechazo, codificarRegistro, codificarReto, codificarSobre, crearInvitacion, crearInvitacionBytes,
  ErrorAprobacion, ErrorArchivo, ErrorCodigo, ErrorProtocolo, ErrorSecreto, ErrorServidor, formatearEnlace, leerRegistroServido, liberarSolicitud,
  MAX_INTENTOS, MAX_NOMBRE, MAX_NOTA_SOBRE, MAX_TIPO, olvidarAprobacion, planDeTrozos, prepararArchivo,
  rechazar as rechazarNucleo, recibirSolicitud, verificarRevelacion,
  type CableAprobacion, type GuardadoEmisor, type IdentidadEmisor, type MotivoRechazo, type PlanTrozos, type RegistroInvitacion,
} from '@santo-y-sena/nucleo/enlaces';
import type { Almacen } from './almacen.js';
import { bytesFirmaRelevo, cabeceraFirma, neutralizar } from './logica.js';
import { ErrorRelevo } from './relevo.js';
import { conPlazo, FalloSubida, PLAZO_SUBIDA_MS, subirArchivo, TEXTO_FALLO_SUBIDA, TEXTO_SUBIDA_CANCELADA, type Avance } from './subida.js';

export type { Avance } from './subida.js';

/** Un fallo que se le explica a la persona tal cual (siempre texto propio, en espanol). */
export class ErrorEnvio extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorEnvio';
  }
}

export type Vigencia = '24h' | '72h' | '7d';
const VIGENCIAS: Record<Vigencia, number> = { '24h': 86_400_000, '72h': 259_200_000, '7d': 604_800_000 };
export const VIGENCIA_POR_OMISION: Vigencia = '72h';
const MAX_NOTA = 80;
const MAX_NAVEGADOR = 60;

/** Lo que la persona eligio para adjuntar, ya leido. */
export interface ArchivoElegido { nombre: string; tipo: string; datos: Uint8Array }

export type EstadoVisto = 'subiendo' | 'abierta' | 'pendiente' | 'filtrada' | 'respaldo' | 'aprobada' | 'usada' | 'destruida' | 'vencida' | 'cancelando' | 'ausente';

export const TEXTO_ESTADO: Record<EstadoVisto, string> = {
  subiendo: 'Subida incompleta',
  abierta: 'Nadie lo ha abierto',
  pendiente: 'Alguien lo abrió: falta tu aprobación',
  filtrada: 'Alguien lo abrió: revisa el aviso antes de aprobar',
  respaldo: 'Alguien lo abrió: lo está atendiendo un respaldo',
  aprobada: 'Aprobado: falta que termine de abrirse',
  usada: 'Abierto y borrado del servidor',
  destruida: 'Destruido por intentos fallidos',
  vencida: 'Venció',
  cancelando: 'Cancelado: falta avisarle al servidor',
  ausente: 'El servidor ya no lo tiene',
};
/** Cuando quien aprobo fue un respaldo (lo dice S; R lo comprueba por su cuenta con la delegacion firmada). */
export const TEXTO_APROBADA_RESPALDO = 'Lo aprobó un respaldo: falta que termine de abrirse';
export const TEXTO_USADA_RESPALDO = 'Abierto con la aprobación de un respaldo y borrado del servidor';

/** Un enlace con archivo sigue aprobado hasta que quien recibe confirma que lo guardo. */
export const TEXTO_APROBADA_ARCHIVO = 'Aprobado: la descarga no terminó';

/** Lo que E hace con un enlace que tiene respaldos, para la auditoria del equipo. */
export type AccionEmisor = 'aprobar' | 'rechazar' | 'cancelar';

/** Lo que la pantalla necesita de cada enlace. `creada` y `vence` en segundos Unix; `desde` en milisegundos. */
export interface EnlaceVisto {
  id: string;
  nota: string;
  creada: number;
  vence: number;
  estado: EstadoVisto;
  texto: string;
  fallos: number;
  /** todavia se puede abrir (o se esta abriendo): tiene sentido cancelarlo */
  viva: boolean;
  /** cuantos companeros pueden aprobarlo ademas de E (aprobadores de respaldo); 0 si ninguno */
  respaldos: number;
  /** lo aprobo un respaldo (lo dice S, o se deduce de que se abrio sin que E aprobara) */
  porRespaldo: boolean;
  /** el archivo adjunto, si lleva: el nombre y los bytes reales (S solo conoce el escalon) */
  archivo?: { nombre: string; tamano: number };
  solicitud?: {
    /** lo dice S a partir de lo que dijo el navegador de quien pide: no es un hecho */
    navegador: string;
    desde: number;
    /** la revelacion llego y corresponde al compromiso: ya se puede teclear el codigo */
    lista: boolean;
    filtrada: boolean;
  };
}

type Fin = 'usada' | 'destruida' | 'vencida';

/** Lo que queda en el almacen por cada enlace. Nunca el secreto ni k_enlace (el enlace solo se muestra al crearlo). */
interface Guardada {
  guardado: GuardadoEmisor;
  nota: string;
  creada: number;
  fin: Fin | null;
  /** S confirmo que recibio el reto de la solicitud activa */
  retoEntregado: boolean;
  // Lo que ya se decidio aqui y S todavia no confirmo: se repite hasta que conteste (S es por estado: repetir no duplica).
  aprobacion: CableAprobacion | null;
  rechazo: { motivo: MotivoRechazo; compromiso: string } | null;
  /**
   * El C (base64url) de la ultima solicitud que E rechazo. Mientras S siga mostrando esa misma, E no la vuelve a
   * retar (no genera otro n_E para un compromiso ya rechazado); se olvida cuando S muestra otra o ninguna.
   */
  rechazado?: string | null;
  liberar: boolean;
  cancelar: boolean;
  /** Los IK_B (base64url) de los respaldos en los que E delego este enlace. */
  respaldos?: string[];
  porRespaldo?: boolean;
  /**
   * El archivo adjunto. `completo` es false hasta que S tiene todos los trozos: antes el enlace no se le mostro a
   * nadie y, si la app se cerro a medias, solo queda cancelarlo.
   */
  archivo?: { nombre: string; tamano: number; completo: boolean };
}

const subidaIncompleta = (g: Guardada): boolean => g.archivo?.completo === false;

/** Lo que S dice de una invitacion, ya con la forma comprobada. */
interface ItemS {
  estado: string;
  solicitud: { compromiso: Bytes; compromisoTexto: string; navegador: string; pkR: Bytes | null; pkRTexto: string | null; nR: Bytes | null; respaldo: string | null } | null;
  conArchivo?: boolean;
}

/**
 * Exclusion entre contextos (ventanas, pestanas) del mismo origen: corre `f` cuando nadie mas tiene el candado de
 * ese nombre. Es lo que hace `navigator.locks.request`.
 */
export type Candado = <T>(nombre: string, f: () => Promise<T>) => Promise<T>;

/** Web Locks del navegador, o null si no los tiene. */
export function candadoDelNavegador(): Candado | null {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as { locks?: LockManager }).locks;
  if (!locks || typeof locks.request !== 'function') return null;
  return <T>(nombre: string, f: () => Promise<T>): Promise<T> => locks.request(nombre, f) as Promise<T>;
}

/** Sin exclusion: para un navegador sin Web Locks (queda la fusion al guardar). */
export const SIN_CANDADO: Candado = (_nombre, f) => f();
const CANDADO_LISTA = 'santo-y-sena:enlaces:lista';
const CANDADO_IDENTIDAD = 'santo-y-sena:enlaces:identidad';
/** Tope de cada peticion que se hace con el candado tomado: otra ventana no espera mas que esto por una red colgada. */
const PLAZO_CON_CANDADO_MS = 20_000;

export interface OpcionesEmisor {
  almacen: Almacen;
  /**
   * Exclusion entre ventanas para todo leer-modificar-guardar. Por omision, Web Locks si el navegador los tiene;
   * null (o un navegador sin ellos) deja solo la fusion segura al guardar.
   */
  candado?: Candado | null;
  /** '' en el navegador (mismo origen); http://127.0.0.1:<puerto> en las pruebas. */
  base?: string;
  /** El origen que va en el enlace (`https://<host>`), sin barra final. */
  origen: string;
  reloj?: () => number;
  fetch?: typeof fetch;
  /** La primera pausa al retomar una subida que fallo; cada ronda la duplica, hasta 8 veces. */
  pausaSubidaMs?: number;
  /** Lo que se espera por cada peticion de la subida antes de darla por caida. */
  plazoSubidaMs?: number;
}

const PAUSA_SUBIDA_MS = 1000;
const MIB = 1_048_576;
/** Hasta aqui, lo que sigue al ultimo punto se toma por la extension del archivo. */
const MAX_EXTENSION = 16;

const CLAVE_IDENTIDAD = 'enlaces:identidad';
const CLAVE_LISTA = 'enlaces:lista';
/** El `v` mas alto de un estado de S que alguna ventana ya atendio. */
const CLAVE_V = 'enlaces:v';
const enc = new TextEncoder();
const VACIO = new Uint8Array(0);

const iguales = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Funde en `g` (lo que esta ventana va a guardar) lo que hay guardado ahora (`a`), que pudo escribir otra ventana
 * despues de que esta leyo. Solo en el sentido que no se puede deshacer: los fallos no bajan, lo cancelado o
 * terminado no revive, un k_aprob borrado no vuelve y una aprobacion ya dada no se olvida. Con un solo contexto
 * (o con el candado) no cambia nada.
 */
function fundir(g: Guardada, a: Guardada): void {
  const mg = g.guardado;
  const ag = a.guardado;
  if (ag.fallos > mg.fallos) {
    // la otra ventana conto un fallo que esta no vio: ese fallo cerro la solicitud que esta tenia por activa
    mg.fallos = ag.fallos;
    mg.solicitudActiva = ag.solicitudActiva;
    mg.posiblementeFiltrada = ag.posiblementeFiltrada;
    g.retoEntregado = a.retoEntregado;
    g.rechazo = a.rechazo;
    g.rechazado = a.rechazado ?? null;
  }
  if (a.cancelar && !g.cancelar) {
    g.cancelar = true;
    g.aprobacion = null;
    g.rechazo = null;
    g.liberar = false;
  }
  if ((ag.destruida || ag.kAprob.length !== 32 || g.cancelar) && !(mg.destruida && mg.kAprob.length === 0)) olvidarAprobacion(mg);
  if (ag.agotada) mg.agotada = true;
  if (a.fin !== null && g.fin === null) g.fin = a.fin;
  if (ag.aprobadaPara !== null && mg.aprobadaPara === null) mg.aprobadaPara = ag.aprobadaPara;
  // un respaldo ya nombrado no se pierde, ni que lo aprobo un respaldo
  const respaldos = [...new Set([...(g.respaldos ?? []), ...(a.respaldos ?? [])])];
  if (respaldos.length > 0) g.respaldos = respaldos;
  if (a.porRespaldo) g.porRespaldo = true;
  // una subida terminada no vuelve a estar a medias
  if (g.archivo && a.archivo?.completo) g.archivo.completo = true;
}

const largoUtf8 = (t: string): number => enc.encode(t).length;

/** El nombre recortado a lo que cabe en el sobre, por caracteres enteros y sin perder la extension. */
function nombreQueCabe(nombre: string): string {
  if (nombre === '') return 'archivo';
  if (largoUtf8(nombre) <= MAX_NOMBRE) return nombre;
  const letras = Array.from(nombre);
  const punto = letras.lastIndexOf('.');
  const extension = punto > 0 && letras.length - punto - 1 <= MAX_EXTENSION ? letras.splice(punto).join('') : '';
  let quedan = MAX_NOMBRE - largoUtf8(extension);
  let base = '';
  for (const l of letras) {
    quedan -= largoUtf8(l);
    if (quedan < 0) break;
    base += l;
  }
  return base + extension;
}

function vigenciaMs(v: Vigencia | undefined): number {
  const ms = VIGENCIAS[v ?? VIGENCIA_POR_OMISION];
  if (ms === undefined) throw new ErrorEnvio('Elige cuánto dura el enlace.');
  return ms;
}

function bytes32(x: unknown): Bytes | null {
  if (typeof x !== 'string' || x.length !== 43) return null;
  try {
    const b = deB64u(x);
    return b.length === 32 ? b : null;
  } catch {
    return null;
  }
}

/** El estado que manda S, leido sin fiarse de su forma: lo que no se entiende se ignora. null si no es un estado. */
function leerEstado(j: unknown): { v: number; items: Map<string, ItemS> } | null {
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null;
  const o = j as { v?: unknown; invitaciones?: unknown };
  if (typeof o.v !== 'number' || !Number.isSafeInteger(o.v) || o.v < 0 || !Array.isArray(o.invitaciones)) return null;
  const items = new Map<string, ItemS>();
  for (const x of o.invitaciones as unknown[]) {
    if (typeof x !== 'object' || x === null) continue;
    const i = x as { id?: unknown; estado?: unknown; solicitud?: unknown; archivo?: unknown };
    if (typeof i.id !== 'string' || typeof i.estado !== 'string') continue;
    let solicitud: ItemS['solicitud'] = null;
    if (i.solicitud !== undefined) {
      if (typeof i.solicitud !== 'object' || i.solicitud === null) continue;
      const s = i.solicitud as { compromiso?: unknown; navegador?: unknown; pk_r?: unknown; n_r?: unknown; respaldo?: unknown };
      const compromiso = bytes32(s.compromiso);
      if (!compromiso) continue;
      const pkR = bytes32(s.pk_r);
      const nR = bytes32(s.n_r);
      const revelada = pkR !== null && nR !== null;
      solicitud = {
        compromiso,
        compromisoTexto: s.compromiso as string,
        navegador: typeof s.navegador === 'string' && s.navegador !== '' ? neutralizar(s.navegador).slice(0, MAX_NAVEGADOR) : 'Navegador desconocido',
        pkR: revelada ? pkR : null,
        pkRTexto: revelada ? (s.pk_r as string) : null,
        nR: revelada ? nR : null,
        respaldo: typeof s.respaldo === 'string' && bytes32(s.respaldo) !== null ? s.respaldo : null,
      };
    }
    items.set(i.id, { estado: i.estado, solicitud, conArchivo: typeof i.archivo === 'object' && i.archivo !== null });
  }
  return { v: o.v, items };
}

export class Emisor {
  private readonly base: string;
  private readonly reloj: () => number;
  private readonly f: typeof fetch;
  private readonly candado: Candado;
  /** Los id que esta ventana tenia en la mano al leer la lista (y los que guardo despues): para la fusion al guardar. */
  private leidos = new Set<string>();
  private ultimoTs = 0;
  private cola: Promise<unknown> = Promise.resolve();
  /** Lo ultimo que dijo S (solo en memoria): de aqui salen el navegador y la revelacion, nunca C ni n_E. */
  private items = new Map<string, ItemS>();
  private conocido = false;
  private v = 0;
  /**
   * Aviso de lo que E hizo con un enlace que tiene respaldos (aprobar, rechazar, cancelar), para que el equipo lo
   * anote en su auditoria. No cambia nada del enlace; lo que falle ahi no llega aqui.
   */
  alActuar: ((accion: AccionEmisor, id: string) => void) | null = null;

  constructor(private readonly o: OpcionesEmisor) {
    this.base = o.base ?? '';
    this.reloj = o.reloj ?? (() => Date.now());
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.candado = o.candado === undefined ? (candadoDelNavegador() ?? SIN_CANDADO) : (o.candado ?? SIN_CANDADO);
  }

  // ---------- almacen ----------

  /**
   * Una operacion a la vez sobre la lista: el sondeo y los botones no se pisan, ni dentro de esta ventana (la
   * cola) ni con otras ventanas del mismo origen (el candado). Cada operacion vuelve a leer la lista al empezar.
   * La espera larga del estado va siempre por fuera; las peticiones cortas que van por dentro tienen plazo.
   */
  private enSerie<T>(f: () => Promise<T>): Promise<T> {
    const conCandado = (): Promise<T> => this.candado(CANDADO_LISTA, f);
    const p = this.cola.then(conCandado, conCandado);
    this.cola = p.catch(() => undefined);
    return p;
  }

  private async leerCruda(): Promise<Guardada[]> {
    return (await this.o.almacen.leer<Guardada[]>(CLAVE_LISTA)) ?? [];
  }

  /** La lista para trabajar sobre ella (dentro de `enSerie`): recuerda que id tenia, para la fusion al guardar. */
  private async leerLista(): Promise<Guardada[]> {
    const lista = await this.leerCruda();
    this.leidos = new Set(lista.map((g) => g.guardado.id));
    return lista;
  }

  /**
   * Guarda la lista fundiendola con lo que haya guardado en ese momento (defensa por si no hay candado, o falla):
   * lo que otra ventana borro no revive, lo que otra ventana creo se conserva, y cada enlace pasa por `fundir`.
   */
  private async guardarLista(lista: Guardada[]): Promise<void> {
    const actual = await this.leerCruda();
    const mias = new Map(lista.map((g) => [g.guardado.id, g]));
    const salida: Guardada[] = [];
    const puestas = new Set<string>();
    for (const a of actual) {
      const id = a.guardado.id;
      const g = mias.get(id);
      if (g) {
        if (g !== a) fundir(g, a);
        salida.push(g);
        puestas.add(id);
      } else if (!this.leidos.has(id)) {
        salida.push(a); // la creo otra ventana despues de que esta leyo
      }
      // si esta ventana la tenia y ya no esta en `lista`, la quito esta ventana: no se guarda
    }
    for (const g of lista) {
      const id = g.guardado.id;
      // lo que no esta guardado y esta ventana ya tenia, lo borro otra ventana: no revive. Lo demas es nuevo de aqui.
      if (!puestas.has(id) && !this.leidos.has(id)) {
        salida.push(g);
        puestas.add(id);
      }
    }
    await this.o.almacen.guardar(CLAVE_LISTA, salida);
    for (const id of puestas) this.leidos.add(id);
  }

  /** IK_E: se crea la primera vez y queda en el almacen de este navegador. Quien borra los datos la pierde. */
  async identidad(): Promise<IdentidadEmisor> {
    const leer = async (): Promise<IdentidadEmisor | null> => {
      const ya = await this.o.almacen.leer<IdentidadEmisor>(CLAVE_IDENTIDAD);
      return ya && ya.publica instanceof Uint8Array && ya.publica.length === 32 && ya.privada instanceof Uint8Array ? ya : null;
    };
    const ya = await leer();
    if (ya) return ya;
    // dos ventanas que la piden a la vez no crean dos: la segunda encuentra la de la primera
    return this.candado(CANDADO_IDENTIDAD, async () => {
      const otra = await leer();
      if (otra) return otra;
      const nueva = firmaNueva();
      await this.o.almacen.guardar(CLAVE_IDENTIDAD, nueva);
      return nueva;
    });
  }

  /** true si hay algo que sondear: algun enlace sin terminar o algo pendiente de avisarle a S. */
  async hayVivos(): Promise<boolean> {
    return (await this.leerCruda()).some((g) => g.fin === null || g.cancelar || g.rechazo !== null);
  }

  private avisar(g: Guardada, accion: AccionEmisor): void {
    if ((g.respaldos ?? []).length === 0 || !this.alActuar) return;
    try {
      this.alActuar(accion, g.guardado.id);
    } catch {
      // la auditoria no detiene nada del enlace
    }
  }

  /** true si S dice que esa solicitud la atiende un respaldo en el que E delego este enlace. */
  private static atiendeRespaldo(g: Guardada, item: ItemS | undefined): boolean {
    const r = item?.solicitud?.respaldo;
    return typeof r === 'string' && (g.respaldos ?? []).includes(r);
  }

  // ---------- aprobadores de respaldo (fase 3): lo que necesita quien arma la custodia ----------

  /**
   * Lo que hace falta para delegar un enlace vivo en un respaldo: IK_E, lo guardado (con k_aprob) y el registro,
   * que se le pide a S y NO se le cree: el nucleo (`crearCustodia`) lo compara con lo que E guardo al crear.
   */
  async paraCustodia(id: string): Promise<{ emisor: IdentidadEmisor; guardado: GuardadoEmisor; registro: RegistroInvitacion }> {
    const g = (await this.leerCruda()).find((x) => x.guardado.id === id);
    if (!g || g.cancelar || g.fin !== null || subidaIncompleta(g)) throw new ErrorEnvio('Ese enlace ya no se puede delegar.');
    const r = await this.pedirCorta('GET', `/api/enlaces/${id}`, undefined, { firmada: false });
    if (r.status === 404) throw new ErrorEnvio('El servidor ya no tiene este enlace.');
    if (r.status !== 200) throw new ErrorRelevo(r.status);
    let registro: RegistroInvitacion;
    try {
      registro = leerRegistroServido(await r.json());
    } catch {
      throw new ErrorEnvio('El servidor devolvió datos que no corresponden a este enlace.');
    }
    return { emisor: await this.identidad(), guardado: g.guardado, registro };
  }

  /** Anota que ese enlace quedo delegado en ese respaldo (su IK_B en base64url). */
  async marcarRespaldo(id: string, ikB: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      const g = lista.find((x) => x.guardado.id === id);
      if (!g) return;
      if (!(g.respaldos ?? []).includes(ikB)) g.respaldos = [...(g.respaldos ?? []), ikB];
      await this.guardarLista(lista);
    });
  }

  // ---------- red ----------

  /** ts estrictamente creciente: S acepta cada firma una sola vez. */
  private ts(): number {
    this.ultimoTs = Math.max(this.reloj(), this.ultimoTs + 1);
    return this.ultimoTs;
  }

  /** Un cuerpo en bytes va tal cual; cualquier otro, como JSON. */
  private async pedir(metodo: string, ruta: string, cuerpo?: object | Bytes, o: { firmada?: boolean; consulta?: string; senal?: AbortSignal; plazoMs?: number } = {}): Promise<Response> {
    const crudo = cuerpo instanceof Uint8Array;
    const datos = cuerpo === undefined ? VACIO : crudo ? cuerpo : enc.encode(JSON.stringify(cuerpo));
    const cab: Record<string, string> = {};
    if (cuerpo !== undefined) cab['content-type'] = crudo ? 'application/octet-stream' : 'application/json';
    if (o.firmada !== false) {
      const ik = await this.identidad();
      const ts = this.ts();
      cab['x-santo-firma'] = cabeceraFirma(ts, firmar(ik.privada, bytesFirmaRelevo(metodo, ruta, ts, datos)));
    }
    // con plazo, la peticion se corta sola (y sale como un fallo de red cualquiera)
    const senal = o.senal ?? (o.plazoMs !== undefined && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(o.plazoMs) : undefined);
    try {
      return await this.f(this.base + ruta + (o.consulta ?? ''), {
        method: metodo,
        headers: cab,
        cache: 'no-store',
        ...(cuerpo === undefined ? {} : { body: datos.slice().buffer as ArrayBuffer }),
        ...(senal ? { signal: senal } : {}),
      });
    } catch (e) {
      if ((e as { name?: string } | null)?.name === 'AbortError') throw e;
      throw new ErrorRelevo(0);
    }
  }

  /** Una peticion corta de las que se hacen con el candado de la lista tomado: con plazo. */
  private pedirCorta(metodo: string, ruta: string, cuerpo?: object, o: { firmada?: boolean } = {}): Promise<Response> {
    return this.pedir(metodo, ruta, cuerpo, { ...o, plazoMs: PLAZO_CON_CANDADO_MS });
  }

  private static async codigoDe(r: Response): Promise<string> {
    try {
      const j = (await r.json()) as { codigo?: unknown };
      return typeof j.codigo === 'string' ? j.codigo : '';
    } catch {
      return '';
    }
  }

  // ---------- crear ----------

  /**
   * Crea la invitacion, sube el registro firmado y guarda lo de E. El enlace (que lleva k_enlace) solo se devuelve:
   * no se guarda en ningun sitio. `vence` en segundos Unix.
   */
  async crear(secreto: string, o: { nota?: string; vigencia?: Vigencia }): Promise<{ id: string; enlace: string; vence: number }> {
    const vigencia = vigenciaMs(o.vigencia);
    const emisor = await this.identidad();
    let inv: ReturnType<typeof crearInvitacion>;
    try {
      inv = crearInvitacion(secreto, emisor, this.reloj(), vigencia);
    } catch (e) {
      if (e instanceof ErrorSecreto) throw new ErrorEnvio(e.message);
      throw e;
    }
    await this.registrar(inv, o.nota);
    return this.creado(inv);
  }

  private creado(inv: ReturnType<typeof crearInvitacion>): { id: string; enlace: string; vence: number } {
    return { id: inv.registro.id, enlace: formatearEnlace(this.o.origen, inv.registro.id, inv.fragmento), vence: inv.registro.vence };
  }

  /** Sube el registro firmado y, si S lo acepta, guarda lo de E. */
  private async registrar(inv: ReturnType<typeof crearInvitacion>, nota: string | undefined, archivo?: Guardada['archivo'], senal?: AbortSignal): Promise<void> {
    const r = await this.pedir('POST', '/api/enlaces', codificarRegistro(inv.registro), senal ? { senal } : {});
    if (r.status !== 201) {
      const codigo = await Emisor.codigoDe(r);
      if (codigo === 'limite') throw new ErrorEnvio('Llegaste al tope de enlaces por ahora. Cancela alguno o espera un rato.');
      throw new ErrorRelevo(r.status);
    }
    const nueva: Guardada = {
      guardado: inv.guardado,
      nota: (nota ?? '').trim().slice(0, MAX_NOTA),
      creada: inv.registro.creada,
      fin: null,
      retoEntregado: false,
      aprobacion: null,
      rechazo: null,
      rechazado: null,
      liberar: false,
      cancelar: false,
      ...(archivo ? { archivo } : {}),
    };
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      lista.push(nueva);
      await this.guardarLista(lista);
      this.items.set(inv.registro.id, { estado: 'abierta', solicitud: null });
    });
  }

  // ---------- crear con archivo ----------

  /** Lo que puede medir un archivo de este emisor, con su relleno; null si S no ofrece archivos. */
  async topeArchivo(senal?: AbortSignal): Promise<{ tope: number; conPlan: boolean } | null> {
    const ruta = `/api/enlaces/emisor/${b64u((await this.identidad()).publica)}/archivos`;
    return conPlazo(PLAZO_CON_CANDADO_MS, senal, async (s) => Emisor.leerTope(await this.pedir('GET', ruta, undefined, { senal: s })));
  }

  /**
   * Lo mismo, para ofrecer adjuntar: primero mira en `/api/salud` si S tiene archivos. Pedirle el tope a uno que no
   * los ofrece daria un 404 cada vez que se abre el formulario, tambien para mandar solo texto.
   */
  async topeSiHay(): Promise<{ tope: number; conPlan: boolean } | null> {
    let salud: { archivos?: unknown } | null = null;
    try {
      const r = await this.pedirCorta('GET', '/api/salud', undefined, { firmada: false });
      if (r.status === 200) salud = (await r.json()) as { archivos?: unknown } | null;
    } catch {
      // no contesto o no se entiende: que lo diga la ruta del tope
    }
    return salud && salud.archivos !== true ? null : this.topeArchivo();
  }

  private static async leerTope(r: Response): Promise<{ tope: number; conPlan: boolean } | null> {
    let j: Partial<Record<'tope' | 'con_plan' | 'codigo', unknown>> | undefined;
    try {
      const x: unknown = await r.json();
      if (typeof x === 'object' && x !== null) j = x;
    } catch {
      // no contesto S (un proxy) o se corto: no dice nada de los archivos
    }
    // una ruta que S no tiene responde 404 sin `codigo`; con `codigo`, lo que no valio fue la firma
    if (r.status === 404 && j && j.codigo === undefined) return null;
    if (r.status !== 200 || typeof j?.tope !== 'number' || !Number.isSafeInteger(j.tope) || j.tope < 0) throw new ErrorRelevo(r.status);
    return { tope: j.tope, conPlan: j.con_plan === true };
  }

  /**
   * Como `crear`, con un archivo: `mensaje` es la nota que va cifrada con el, y `nota` la etiqueta que se queda aqui.
   * Devuelve el enlace solo cuando S tiene todos los trozos. Si la subida no termina (o se aborta con `senal`),
   * cancela en S y no deja nada; si ni eso se pudo, el enlace queda en la lista como 'subiendo'.
   */
  async crearConArchivo(
    a: ArchivoElegido,
    o: { nota?: string; mensaje?: string; vigencia?: Vigencia; alAvanzar?: (a: Avance) => void; senal?: AbortSignal },
  ): Promise<{ id: string; enlace: string; vence: number }> {
    const vigencia = vigenciaMs(o.vigencia);
    const mensaje = o.mensaje ?? '';
    if (a.datos.length === 0) throw new ErrorEnvio('El archivo está vacío.');
    if (largoUtf8(mensaje) > MAX_NOTA_SOBRE) throw new ErrorEnvio('La nota es demasiado larga.');
    const seguir = (): void => {
      if (o.senal?.aborted) throw new ErrorEnvio(TEXTO_SUBIDA_CANCELADA);
    };
    seguir();
    let t: Awaited<ReturnType<Emisor['topeArchivo']>>;
    try {
      t = await this.topeArchivo(o.senal);
    } catch (e) {
      seguir();
      throw e;
    }
    seguir();
    if (!t) throw new ErrorEnvio('Este servidor no admite archivos adjuntos.');
    if (planDeTrozos(a.datos.length).relleno > t.tope) {
      throw new ErrorEnvio(`El archivo es demasiado grande: el máximo es ${(t.tope / MIB).toLocaleString('es-VE', { maximumFractionDigits: 2 })} MiB.`);
    }

    const nombre = nombreQueCabe(a.nombre);
    let listo: Awaited<ReturnType<typeof prepararArchivo>>;
    try {
      listo = await prepararArchivo(a.datos, { nombre, tipo: largoUtf8(a.tipo) > MAX_TIPO ? '' : a.tipo, nota: mensaje });
    } catch (e) {
      if (e instanceof ErrorArchivo) throw new ErrorEnvio(e.message);
      throw e;
    }
    const { sobre, plan } = listo;
    const m = codificarSobre(sobre);
    try {
      const inv = crearInvitacionBytes(m, await this.identidad(), this.reloj(), vigencia);
      seguir();
      await this.registrarYSubir(inv, { a, nombre, plan, kArchivo: sobre.kArchivo }, o);
      return this.creado(inv);
    } finally {
      // la llave del archivo solo hacia falta para subirlo: a quien recibe le llega cifrada en el enlace
      m.fill(0);
      sobre.kArchivo.fill(0);
    }
  }

  /** Registra el enlace y sube el archivo. Si algo falla desde que S pudo tenerlo, no deja nada (ver `descartarSubida`). */
  private async registrarYSubir(
    inv: ReturnType<typeof crearInvitacion>,
    f: { a: ArchivoElegido; nombre: string; plan: PlanTrozos; kArchivo: Bytes },
    o: { nota?: string; alAvanzar?: (a: Avance) => void; senal?: AbortSignal },
  ): Promise<void> {
    const id = inv.registro.id;
    let registrado = false;
    try {
      await conPlazo(PLAZO_CON_CANDADO_MS, o.senal, (s) => this.registrar(inv, o.nota, { nombre: f.nombre, tamano: f.a.datos.length, completo: false }, s));
      registrado = true;
      await subirArchivo({
        pedir: (metodo, ruta, cuerpo, senal) => this.pedir(metodo, ruta, cuerpo, { senal }),
        id, datos: f.a.datos, kArchivo: f.kArchivo, plan: f.plan, alAvanzar: o.alAvanzar, senal: o.senal,
        pausaMs: this.o.pausaSubidaMs ?? PAUSA_SUBIDA_MS, plazoMs: this.o.plazoSubidaMs ?? PLAZO_SUBIDA_MS,
      });
      await this.enSerie(async () => {
        const lista = await this.leerLista();
        const g = lista.find((x) => x.guardado.id === id);
        // cancelado aqui o desde la lista mientras subia el ultimo trozo: el enlace ya no se entrega
        if (o.senal?.aborted || !g?.archivo || g.cancelar) throw new ErrorEnvio(TEXTO_SUBIDA_CANCELADA);
        g.archivo.completo = true;
        await this.guardarLista(lista);
      });
    } catch (e) {
      // S rechazo el registro o no hubo red: se dice igual que al crear uno de texto
      if (!registrado && !o.senal?.aborted) throw e;
      const cancelada = await this.descartarSubida(id);
      if (cancelada || o.senal?.aborted) throw new ErrorEnvio(TEXTO_SUBIDA_CANCELADA);
      throw new ErrorEnvio(e instanceof FalloSubida || e instanceof ErrorEnvio ? e.message : TEXTO_FALLO_SUBIDA);
    }
  }

  /**
   * Borra en S una subida que no termino y la quita de aqui. Si S no contesta, queda como 'subiendo'. Devuelve true
   * si la persona ya la habia cancelado desde la lista.
   */
  private async descartarSubida(id: string): Promise<boolean> {
    let cancelada = false;
    try {
      await this.enSerie(async () => {
        const g = (await this.leerCruda()).find((x) => x.guardado.id === id);
        cancelada = !g || g.cancelar;
        await this.borrarEnS(id);
        const lista = await this.leerLista();
        await this.guardarLista(lista.filter((x) => x.guardado.id !== id));
        this.items.delete(id);
      });
    } catch {
      // la persona la puede cancelar despues desde la lista
    }
    return cancelada;
  }

  // ---------- lo que se muestra ----------

  /** Pasado `vence` E borra k_aprob (spec 7), con red o sin ella. Devuelve true si cambio algo. */
  private vencer(lista: Guardada[]): boolean {
    let cambio = false;
    for (const g of lista) {
      if (g.fin === null && this.reloj() / 1000 >= g.guardado.vence) {
        olvidarAprobacion(g.guardado);
        g.fin = 'vencida';
        g.aprobacion = null;
        g.rechazo = null;
        g.liberar = false;
        cambio = true;
      }
    }
    return cambio;
  }

  private ver(g: Guardada): EnlaceVisto {
    const gd = g.guardado;
    const item = this.items.get(gd.id);
    const act = gd.solicitudActiva;
    const filtrada = act !== null && (gd.posiblementeFiltrada || item?.estado === 'posiblemente-filtrada');
    let estado: EstadoVisto;
    if (g.cancelar) estado = 'cancelando';
    else if (g.fin !== null) estado = g.fin;
    else if (subidaIncompleta(g)) estado = 'subiendo';
    else if (gd.aprobadaPara !== null) estado = 'aprobada';
    else if (g.porRespaldo && item?.estado === 'aprobada') estado = 'aprobada';
    else if (act !== null) estado = filtrada ? 'filtrada' : 'pendiente';
    else if (Emisor.atiendeRespaldo(g, item)) estado = 'respaldo';
    else estado = this.conocido && !item ? 'ausente' : 'abierta';
    const porRespaldo = g.porRespaldo === true && gd.aprobadaPara === null;
    const conArchivo = g.archivo !== undefined || item?.conArchivo === true;
    let texto = TEXTO_ESTADO[estado];
    if (estado === 'aprobada' && conArchivo) texto = TEXTO_APROBADA_ARCHIVO;
    else if (estado === 'aprobada' && porRespaldo) texto = TEXTO_APROBADA_RESPALDO;
    else if (estado === 'usada' && porRespaldo) texto = TEXTO_USADA_RESPALDO;
    const v: EnlaceVisto = {
      id: gd.id, nota: g.nota, creada: g.creada, vence: gd.vence, estado, texto, fallos: gd.fallos,
      viva: g.fin === null && !g.cancelar, respaldos: (g.respaldos ?? []).length, porRespaldo,
      ...(g.archivo ? { archivo: { nombre: g.archivo.nombre, tamano: g.archivo.tamano } } : {}),
    };
    if ((estado === 'pendiente' || estado === 'filtrada') && act !== null) {
      const s = item?.solicitud;
      const esLaMisma = s !== undefined && s !== null && iguales(s.compromiso, act.compromiso);
      v.solicitud = {
        navegador: esLaMisma ? s.navegador : 'Navegador desconocido',
        desde: act.desde,
        lista: esLaMisma && s.pkR !== null && s.nR !== null && verificarRevelacion(act.compromiso, s.pkR, s.nR),
        filtrada,
      };
    }
    return v;
  }

  /** Los enlaces de este navegador, del mas nuevo al mas viejo. */
  async lista(): Promise<EnlaceVisto[]> {
    return this.enSerie(async () => {
      const lista = await this.leerLista();
      if (this.vencer(lista)) await this.guardarLista(lista);
      return lista.map((g) => this.ver(g)).reverse();
    });
  }

  async enlace(id: string): Promise<EnlaceVisto | undefined> {
    return (await this.lista()).find((x) => x.id === id);
  }

  /** Quita de la lista un enlace que ya termino. */
  async quitar(id: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      await this.guardarLista(lista.filter((g) => !(g.guardado.id === id && g.fin !== null && !g.cancelar)));
    });
  }

  // ---------- sincronizar con S ----------

  /**
   * Pide el estado a S (con espera larga si `espera` > 0) y actua: manda el reto de una solicitud nueva, comprueba
   * la revelacion, repite lo que S no llego a confirmar y borra k_aprob cuando toca. `nuevas` son los enlaces que
   * alguien acaba de abrir.
   */
  async sincronizar(espera = 0, senal?: AbortSignal): Promise<{ cambio: boolean; nuevas: string[] }> {
    const nuevas: string[] = [];
    let cambio = false;
    for (let vuelta = 0; vuelta < 4; vuelta++) {
      const ik = b64u((await this.identidad()).publica);
      const consulta = vuelta === 0 && espera > 0 && this.conocido ? `?v=${this.v}&espera=${Math.min(Math.floor(espera), 25)}` : '';
      const r = await this.pedir('GET', `/api/enlaces/emisor/${ik}`, undefined, { consulta, ...(senal ? { senal } : {}) });
      if (r.status !== 200) throw new ErrorRelevo(r.status);
      let estado: ReturnType<typeof leerEstado> = null;
      try {
        estado = leerEstado(await r.json());
      } catch {
        estado = null;
      }
      if (!estado) return { cambio, nuevas };
      const visto = estado;
      const otraVez = await this.enSerie(async () => {
        const lista = await this.leerLista();
        const antes = JSON.stringify(lista.map((g) => this.ver(g)));
        this.items = visto.items;
        this.v = visto.v;
        this.conocido = true;
        // otra ventana pudo atender ya un estado mas nuevo que este (su respuesta llego antes): de uno atrasado no se
        // saca nada por lo que le falta
        const vGuardado = await this.o.almacen.leer<unknown>(CLAVE_V);
        const alDia = typeof vGuardado !== 'number' || visto.v >= vGuardado;
        if (typeof vGuardado !== 'number' || visto.v > vGuardado) await this.o.almacen.guardar(CLAVE_V, visto.v);
        try {
          return await this.aplicar(lista, nuevas, alDia);
        } finally {
          await this.guardarLista(lista);
          if (JSON.stringify(lista.map((g) => this.ver(g))) !== antes) cambio = true;
        }
      });
      if (!otraVez) break;
    }
    return { cambio, nuevas };
  }

  /**
   * Devuelve true si se le mando algo a S que cambia su estado: hay que volver a pedirlo antes de seguir. `alDia`
   * es false si el estado de S que se aplica es mas viejo que uno que ya atendio otra ventana.
   */
  private async aplicar(lista: Guardada[], nuevas: string[], alDia: boolean): Promise<boolean> {
    let otraVez = false;
    this.vencer(lista);
    for (const g of [...lista]) {
      const gd = g.guardado;
      const id = gd.id;
      const item = this.items.get(id);

      // 1. lo que quedo por avisarle a S
      if (g.cancelar) {
        if (await this.borrarEnS(id)) lista.splice(lista.indexOf(g), 1);
        continue;
      }
      if (g.liberar && g.fin === null) {
        const r = await this.pedirCorta('POST', `/api/enlaces/${id}/liberar`, { version: 1, id });
        if (r.status >= 500) throw new ErrorRelevo(r.status);
        g.liberar = false;
        otraVez = true;
        continue;
      }
      // el rechazo tambien se avisa si aqui el enlace ya quedo destruido (quinto fallo): asi S borra el cifrado
      if (g.rechazo) {
        // solo si S sigue con esa misma solicitud: nunca se rechaza una que llego despues
        const laMisma = item?.solicitud?.compromisoTexto === g.rechazo.compromiso && item.estado !== 'aprobada';
        if (laMisma) {
          const r = await this.pedirCorta('POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, g.rechazo.motivo));
          if (r.status >= 500) throw new ErrorRelevo(r.status);
          otraVez = true;
        }
        g.rechazo = null;
        if (laMisma) continue;
      }
      // una subida a medias no se le ha dado a nadie: diga lo que diga S, no hay nada que atender
      if (g.fin !== null || subidaIncompleta(g)) continue;
      if (g.aprobacion) {
        const entregada = item?.estado === 'aprobada' || item?.estado === 'usada';
        const laMisma = !entregada && gd.aprobadaPara !== null && item?.solicitud?.pkRTexto === b64u(gd.aprobadaPara);
        if (laMisma) {
          const r = await this.pedirCorta('POST', `/api/enlaces/${id}/aprobacion`, g.aprobacion);
          if (r.status >= 500) throw new ErrorRelevo(r.status);
          otraVez = true;
        }
        g.aprobacion = null;
        if (laMisma) continue;
      }

      // 2. lo que dice S, que solo avisa: las decisiones salen del estado propio
      if (!item) continue;
      // la solicitud que E rechazo ya no es la que S muestra: se olvida
      if (typeof g.rechazado === 'string' && item.solicitud?.compromisoTexto !== g.rechazado) g.rechazado = null;
      if (item.estado === 'usada' || item.estado === 'destruida') {
        // se abrio sin que E aprobara y E habia delegado: lo aprobo un respaldo
        if (item.estado === 'usada' && gd.aprobadaPara === null && (g.respaldos ?? []).length > 0) g.porRespaldo = true;
        // el acuse (o el tope de fallos de S): k_aprob se borra y el enlace queda cerrado
        olvidarAprobacion(gd);
        g.fin = item.estado;
        continue;
      }
      const s = item.solicitud;
      if (!s) {
        // S la tiene abierta y sin solicitud: quien recibe solto la suya (cerro o recargo la pagina, 14.4). E olvida
        // la que tenia, para que la siguiente no salga como «posiblemente filtrada». Con ese aviso ya puesto no se
        // toca: lo descarta la persona.
        if (alDia && item.estado === 'abierta' && gd.solicitudActiva !== null && gd.aprobadaPara === null && !gd.posiblementeFiltrada) {
          liberarSolicitud(gd);
          g.retoEntregado = false;
        }
        continue;
      }
      if (item.estado === 'aprobada' || gd.aprobadaPara !== null) {
        if (gd.aprobadaPara === null && Emisor.atiendeRespaldo(g, item)) g.porRespaldo = true;
        continue;
      }
      if (Emisor.atiendeRespaldo(g, item)) {
        // el reto de esa solicitud lo mando un respaldo (el primer reto gana): E no la atiende. Si E llego tarde con
        // el suyo, suelta lo que guardo para ella, sin contar fallo.
        const mia = gd.solicitudActiva;
        if (alDia && mia !== null && iguales(mia.compromiso, s.compromiso) && !gd.posiblementeFiltrada) {
          liberarSolicitud(gd);
          g.retoEntregado = false;
        }
        continue;
      }
      // S sigue con una solicitud que E ya rechazo (no aplico el rechazo): no se le da otro reto
      if (s.compromisoTexto === g.rechazado) continue;
      const act = gd.solicitudActiva;
      if (act === null || !iguales(act.compromiso, s.compromiso)) {
        let nE: Bytes;
        try {
          // con otra activa de menos de 24 h el nucleo no genera nada y marca «posiblemente filtrada»
          nE = recibirSolicitud(gd, s.compromiso, this.reloj());
        } catch (e) {
          if (e instanceof ErrorServidor && e.motivo === 'vencida') g.fin = 'vencida';
          else if (!(e instanceof ErrorProtocolo)) throw e;
          continue;
        }
        g.retoEntregado = false;
        nuevas.push(id);
        // n_E queda guardado antes de salir: si hay que repetir el reto, es el mismo
        await this.guardarLista(lista);
        await this.mandarReto(g, nE, s.compromisoTexto);
        continue;
      }
      if (!g.retoEntregado) await this.mandarReto(g, act.nE, s.compromisoTexto);
      if (s.pkR !== null && s.nR !== null && !verificarRevelacion(act.compromiso, s.pkR, s.nR)) {
        // paso 3: la revelacion no corresponde al compromiso. Cuenta un fallo y cierra la solicitud (spec 5 y 7).
        rechazarNucleo(gd);
        this.trasFallo(g);
        g.rechazo = { motivo: 'codigo', compromiso: s.compromisoTexto };
        g.rechazado = s.compromisoTexto;
        await this.guardarLista(lista);
        this.avisar(g, 'rechazar');
        const r = await this.pedirCorta('POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, 'codigo'));
        if (r.status >= 500) throw new ErrorRelevo(r.status);
        g.rechazo = null;
        otraVez = true;
      }
    }
    return otraVez;
  }

  private async mandarReto(g: Guardada, nE: Bytes, compromiso: string): Promise<void> {
    const id = g.guardado.id;
    const r = await this.pedirCorta('POST', `/api/enlaces/${id}/reto`, { ...codificarReto(id, nE), compromiso });
    if (r.status >= 500) throw new ErrorRelevo(r.status);
    // 409: S ya tiene otra solicitud; el proximo estado lo dira
    if (r.status === 204) g.retoEntregado = true;
  }

  /** true si S ya no tiene el enlace (lo borro ahora o no lo tenia). */
  private async borrarEnS(id: string): Promise<boolean> {
    const r = await this.pedirCorta('DELETE', `/api/enlaces/${id}`);
    if (r.status === 204 || r.status === 404) return true;
    throw new ErrorRelevo(r.status);
  }

  private trasFallo(g: Guardada): void {
    g.retoEntregado = false;
    if (g.guardado.destruida) g.fin = 'destruida';
  }

  // ---------- lo que decide la persona ----------

  private buscar(lista: Guardada[], id: string): Guardada {
    const g = lista.find((x) => x.guardado.id === id);
    if (!g || g.cancelar) throw new ErrorEnvio('Ese enlace ya no está en este teléfono.');
    return g;
  }

  /**
   * Aprueba la solicitud activa con el codigo que dicto la otra persona. Un codigo que no coincide cuenta un fallo
   * y cierra la solicitud; al quinto el enlace queda destruido. Un codigo mal escrito (no son 4 digitos) no cuenta.
   */
  async aprobar(id: string, codigoEscrito: string): Promise<void> {
    await this.sincronizar();
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      const g = this.buscar(lista, id);
      const gd = g.guardado;
      if (this.vencer(lista)) await this.guardarLista(lista);
      if (g.fin !== null) throw new ErrorEnvio(g.fin === 'vencida' ? 'Este enlace ya venció.' : 'Este enlace ya no se puede aprobar.');
      const act = gd.solicitudActiva;
      const s = this.items.get(id)?.solicitud;
      if (gd.aprobadaPara !== null) throw new ErrorEnvio('Este enlace ya fue aprobado.');
      if (act === null || !s || !iguales(s.compromiso, act.compromiso)) {
        throw new ErrorEnvio('No hay una solicitud abierta. Pídele a la otra persona que abra el enlace de nuevo.');
      }
      if (s.pkR === null || s.nR === null) throw new ErrorEnvio('Todavía no llega la respuesta del navegador de la otra persona. Espera unos segundos.');
      const compromiso = s.compromisoTexto;

      // el registro lo sirve S y no se le cree: el nucleo lo compara con lo que E guardo al crear
      const rr = await this.pedirCorta('GET', `/api/enlaces/${id}`, undefined, { firmada: false });
      if (rr.status === 404) throw new ErrorEnvio('El servidor ya no tiene este enlace.');
      if (rr.status !== 200) throw new ErrorRelevo(rr.status);
      let registro: RegistroInvitacion;
      try {
        registro = leerRegistroServido(await rr.json());
      } catch {
        throw new ErrorEnvio('El servidor devolvió datos que no corresponden a este enlace.');
      }

      let cable: CableAprobacion;
      try {
        const entrega = await aprobarNucleo({
          emisor: await this.identidad(), guardado: gd, registro, publicaR: s.pkR, nR: s.nR, codigoEscrito, ahora: this.reloj(),
        });
        cable = codificarAprobacion(id, entrega);
      } catch (e) {
        if (e instanceof ErrorCodigo && (e.motivo === 'no-coincide' || e.motivo === 'compromiso')) {
          this.trasFallo(g);
          g.rechazo = { motivo: 'codigo', compromiso };
          g.rechazado = compromiso;
          await this.guardarLista(lista);
          this.avisar(g, 'rechazar');
          // si no llega ahora, sincronizar lo repite; el fallo ya esta contado aqui, que es lo que vale
          try {
            const r = await this.pedirCorta('POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, 'codigo'));
            if (r.status < 500) g.rechazo = null;
          } catch {
            // queda pendiente
          }
          await this.guardarLista(lista);
          const quedan = MAX_INTENTOS - gd.fallos;
          throw new ErrorEnvio(
            quedan <= 0
              ? 'El código no coincide. Se agotaron los intentos: el enlace quedó destruido y ya nadie puede abrirlo.'
              : `El código no coincide. ${quedan === 1 ? 'Queda 1 intento' : `Quedan ${quedan} intentos`}. La otra persona tiene que abrir el enlace de nuevo.`,
          );
        }
        await this.guardarLista(lista);
        if (e instanceof ErrorServidor && e.motivo === 'vencida') {
          g.fin = 'vencida';
          await this.guardarLista(lista);
          throw new ErrorEnvio('Este enlace ya venció.');
        }
        if (e instanceof ErrorAprobacion) throw new ErrorEnvio('El servidor devolvió datos que no corresponden a este enlace. No se aprobó nada.');
        if (e instanceof ErrorProtocolo) throw new ErrorEnvio(e.message);
        throw e;
      }
      // la entrega queda guardada antes de salir: si no llega, se repite la misma (S acepta la misma dos veces)
      g.aprobacion = cable;
      await this.guardarLista(lista);
      const r = await this.pedirCorta('POST', `/api/enlaces/${id}/aprobacion`, cable);
      if (r.status >= 500) throw new ErrorRelevo(r.status);
      g.aprobacion = null;
      await this.guardarLista(lista);
      if (r.status !== 204) throw new ErrorEnvio('El servidor no aceptó la aprobación: la solicitud ya no estaba abierta.');
      this.avisar(g, 'aprobar');
    });
  }

  /** Rechazo manual: cuenta un fallo y cierra la solicitud. */
  async rechazar(id: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      const g = this.buscar(lista, id);
      const act = g.guardado.solicitudActiva;
      if (g.fin !== null || act === null) throw new ErrorEnvio('No hay una solicitud abierta que rechazar.');
      const compromiso = b64u(act.compromiso);
      rechazarNucleo(g.guardado);
      this.trasFallo(g);
      g.rechazo = { motivo: 'rechazado-por-emisor', compromiso };
      g.rechazado = compromiso;
      await this.guardarLista(lista);
      this.avisar(g, 'rechazar');
      const r = await this.pedirCorta('POST', `/api/enlaces/${id}/rechazo`, codificarRechazo(id, 'rechazado-por-emisor'));
      if (r.status >= 500) throw new ErrorRelevo(r.status);
      g.rechazo = null;
      await this.guardarLista(lista);
    });
  }

  /** Descarta la solicitud activa (la sospechosa de «posiblemente filtrada») sin contar fallo. */
  async liberar(id: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      const g = this.buscar(lista, id);
      if (g.fin !== null) return;
      liberarSolicitud(g.guardado);
      g.retoEntregado = false;
      g.liberar = true;
      await this.guardarLista(lista);
      const r = await this.pedirCorta('POST', `/api/enlaces/${id}/liberar`, { version: 1, id });
      if (r.status >= 500) throw new ErrorRelevo(r.status);
      g.liberar = false;
      const item = this.items.get(id);
      if (item) this.items.set(id, { estado: 'abierta', solicitud: null });
      await this.guardarLista(lista);
    });
  }

  /** Cancela el enlace: k_aprob se borra aqui primero (eso es lo que lo mata) y S borra todo lo suyo. */
  async cancelar(id: string): Promise<void> {
    await this.enSerie(async () => {
      const lista = await this.leerLista();
      const g = this.buscar(lista, id);
      olvidarAprobacion(g.guardado);
      g.cancelar = true;
      g.aprobacion = null;
      g.rechazo = null;
      g.liberar = false;
      await this.guardarLista(lista);
      await this.borrarEnS(id);
      await this.guardarLista(lista.filter((x) => x !== g));
      this.items.delete(id);
      this.avisar(g, 'cancelar');
    });
  }

  // ---------- avisos ----------

  /** Clave publica VAPID de S, o null si no tiene Web Push. */
  async vapid(): Promise<string | null> {
    const r = await this.pedir('GET', '/api/vapid', undefined, { firmada: false });
    if (r.status !== 200) return null;
    try {
      const j = (await r.json()) as { publica?: unknown };
      return typeof j.publica === 'string' ? j.publica : null;
    } catch {
      return null;
    }
  }

  /** Deja (o quita, con null) la suscripcion Web Push de este IK_E. S solo la guarda mientras haya enlaces. */
  async activarAvisos(suscripcion: unknown): Promise<void> {
    const ik = b64u((await this.identidad()).publica);
    const r = await this.pedir('PUT', `/api/enlaces/emisor/${ik}/push`, { version: 1, suscripcion });
    if (r.status !== 204 && r.status !== 404) throw new ErrorRelevo(r.status);
  }
}
