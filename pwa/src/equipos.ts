// Equipos en la app (fase 3; protocolo/ESPECIFICACION.md, «Equipos» y «Aprobadores de respaldo»). Sin DOM.
//
// Decisiones de esta capa:
// - La identidad del miembro en su equipo es la misma IK_E con la que envia enlaces (asi lo pide la especificacion:
//   la custodia la deposita, firmando, el IK_E dueno del enlace, y ese IK_E tiene que figurar en la nomina). La
//   llave HPKE del miembro es nueva y se guarda como su semilla (32 bytes): el par se deriva al usarlo.
// - Un equipo por telefono. Para entrar a otro hay que salir (u olvidar) el que se tiene.
// - S guarda y reparte, pero NADA de lo que dice se cree: la nomina se verifica siempre desde la llave de
//   administracion fijada (la de la invitacion, o la propia al crear), se guarda el ultimo documento verificado y
//   solo se avanza: una serie menor, o un documento distinto para la serie que ya se tiene, se rechaza.
// - La auditoria la sella S sin ningun secreto: la cadena sola no prueba nada contra S. Este telefono guarda la
//   cabeza (numero y hash) de lo ultimo que verifico y exige que lo nuevo la contenga; y de cada entrada exige que
//   la firma sea de alguien que figuro en una nomina verificada. Lo que eso deja fuera esta dicho en la especificacion.
// - Que alguien «pidio salir» tampoco se le cree a S: tiene que venir su baja firmada, para la nomina vigente.
// - Todo leer-modificar-guardar va en serie dentro de esta ventana y bajo un candado entre ventanas (Web Locks),
//   el mismo mecanismo que usa `Emisor`, con nombre propio para no esperarse el uno al otro.
import { b64u, deB64u, azar, firmar, hpkeNuevoDesde, sha256, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { ErrorProtocolo, type IdentidadEmisor } from '@santo-y-sena/nucleo/enlaces';
import {
  abrirNombre, bitacoraACsv, buscarMiembro, cifrarNombre, codificarCustodia, codificarInvitacionEquipo, crearCustodia, ErrorEquipo, eslabonNomina,
  firmarAlta, firmarBaja, firmarEntrada, leerInvitacionEquipo, leerNomina, leerPase, miembroDeAlta, nominaInicial, nominaSiguiente, verificarAlta,
  verificarBaja, verificarBitacora, verificarCadena, verificarNominaSiguiente,
  type Miembro, type NominaLeida, type RegistroBitacora, type Rol, type TipoBitacora,
} from '@santo-y-sena/nucleo/equipos';
import type { Almacen } from './almacen.js';
import { candadoDelNavegador, ErrorEnvio, SIN_CANDADO, type AccionEmisor, type Candado, type Emisor, type Vigencia } from './enlaces.js';
import { bytesFirmaRelevo, cabeceraFirma, neutralizar } from './logica.js';
import { ErrorRelevo } from './relevo.js';

/** Un fallo que se le explica a la persona tal cual (texto propio, en espanol). `codigo` es estable, para el codigo. */
export class ErrorEquipos extends Error {
  constructor(mensaje: string, readonly codigo: string = '') {
    super(mensaje);
    this.name = 'ErrorEquipos';
  }
}

export const TEXTO_CADENA = 'El servidor entregó una lista del equipo que no cuadra con la que este teléfono ya había verificado. No se aceptó ningún cambio.';
export const TEXTO_RETROCESO = 'El servidor mostró una lista del equipo más vieja que la que este teléfono ya tiene. No se aceptó.';
export const TEXTO_FUERA = 'Ya no perteneces a este equipo, o el equipo ya no existe en este servidor.';
export const TEXTO_SIN_EQUIPOS = 'Este servidor no ofrece equipos.';
export const NOTA_INVITACION = 'Invitación al equipo';
export const TEXTO_AUDITORIA_CABEZA = 'El registro que da el servidor no coincide con el que ya habías visto.';
export const TEXTO_AUDITORIA_AJENA = 'El registro trae la firma de alguien que nunca fue del equipo. No se muestra.';
export const TEXTO_MISMO_NOMBRE = 'Hay otra persona con este mismo nombre. Distínguelas por la llave, y confirma la llave con la persona.';
const DIA_MS = 86_400_000;
/** Diferencia de reloj que se le tolera a S al decidir si lo ya visto quedo fuera de lo que el plan guarda. */
const HOLGURA_RETENCION_MS = 600_000;

/**
 * Huella corta de una llave de firma, para tener algo mas que el nombre: los primeros 4 bytes en hexadecimal, en dos
 * grupos. Es una ayuda para distinguir a dos personas, no una prueba: 8 caracteres se pueden buscar a proposito.
 */
export function huellaCorta(ik: Bytes): string {
  const h = Array.from(ik.subarray(0, 4), (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  return `${h.slice(0, 4)} ${h.slice(4)}`;
}

/** Dos nombres que una persona leeria como el mismo: sin mayusculas, sin espacios y con las letras equivalentes unidas (NFKC). */
export function nombreNormalizado(nombre: string): string {
  return nombre.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}
const MAX_NOMBRE_BYTES = 64;

const TEXTOS_S: Record<string, string> = {
  firma: 'El servidor no aceptó la firma de este teléfono. Revisa que la hora del teléfono esté bien y vuelve a intentar.',
  desconocido: TEXTO_FUERA,
  permiso: 'Solo un administrador del equipo puede hacer esto.',
  invalido: 'El servidor no aceptó los datos. Revisa que la hora del teléfono esté bien y vuelve a intentar.',
  existe: 'Eso ya estaba hecho.',
  conflicto: 'El equipo cambió mientras tanto. Vuelve a intentarlo.',
  limite: 'Se alcanzó un límite del servidor. Espera un rato y vuelve a intentar.',
  grande: 'Los datos son demasiado grandes para el servidor.',
};
const NOMBRE_TOPE: Record<string, string> = { miembros: 'miembros', respaldos: 'respaldos por enlace' };

/** El plan que rige, tal como lo dice S: la app no conoce ningun numero de ningun plan. */
export interface PlanVisto {
  plan: string; miembros: number; diasAuditoria: number; respaldosPorEnlace: number; hasta: number | null;
  /** segundos Unix desde los que rige un pase ya registrado que todavia no entra en vigor; null si no hay */
  siguienteDesde: number | null;
}
/** Lo que se muestra de un miembro cuyo nombre no abre con la llave del equipo. */
export const NOMBRE_ILEGIBLE = 'Nombre ilegible';
export interface MiembroVisto {
  ik: string; nombre: string; rol: Rol; yo: boolean;
  /** huella corta de su llave (huellaCorta) */
  huella: string;
  /** true si otro miembro figura con el mismo nombre (tras normalizar) */
  repetido: boolean;
}
export type FaseEquipo = 'creando' | 'pendiente' | 'miembro' | 'fuera';
export interface EquipoVisto {
  id: string;
  fase: FaseEquipo;
  /** el nombre con el que esta persona figura */
  nombre: string;
  serie: number;
  /** de la nomina VERIFICADA, nunca de lo que diga S */
  rol: Rol | null;
  miembros: MiembroVisto[];
  plan: PlanVisto | null;
  /** solo para administradores: cuantas altas esperan y cuantos pidieron salir (lo dice S) */
  altas: number;
  salidas: number;
}
export interface AltaVista {
  ik: string;
  /** null si el nombre no abre con la llave del equipo: esa alta no viene de una invitacion de este equipo */
  nombre: string | null;
  desde: number;
  huella: string;
  /** true si un miembro u otra solicitud lleva el mismo nombre (tras normalizar) */
  repetido: boolean;
}
export interface FilaAuditoria { n: number; cuando: number; tipo: TipoBitacora; texto: string; quien: string; sobre: string; enlace: string }

const TEXTO_TIPO: Record<TipoBitacora, string> = {
  'enlace-respaldo': 'Nombró un respaldo para un enlace',
  aprobar: 'Aprobó un enlace',
  rechazar: 'Rechazó un intento',
  cancelar: 'Canceló un enlace',
  alta: 'Incorporó a un miembro',
  baja: 'Salió o fue quitado un miembro',
  nomina: 'Firmó la lista del equipo',
  plan: 'Registró un pase de plan',
};

/** Lo que queda en el almacen. Las llaves (k_equipo) no salen de este telefono. */
interface Guardado {
  equipo: Bytes;
  llaveAdmin: Bytes;
  kEquipo: Bytes;
  nombre: string;
  fase: FaseEquipo;
  /** El ultimo documento de la nomina ya verificado (en `creando`, la serie 1 propia que falta subir). */
  ultimo: Bytes | null;
  /** El alta mandada, mientras se espera a un administrador. */
  alta: Bytes | null;
  plan: PlanVisto | null;
  altas: number;
  salidas: number;
  /** Las ik (base64url) que figuraron en alguna nomina VERIFICADA de la cadena: de quien puede ser una firma de la auditoria. */
  conocidos?: string[];
  /** El ultimo registro de la auditoria que este telefono verifico (numero, hash y sello de S). */
  cabeza?: { n: number; hash: string; sello: number } | null;
}

const CLAVE_ESTADO = 'equipos:estado';
const CLAVE_HPKE = 'equipos:hpke';
const CANDADO_EQUIPO = 'santo-y-sena:equipos:estado';
const PLAZO_MS = 20_000;
const MAX_PAGINAS = 400;
const enc = new TextEncoder();
const VACIO = new Uint8Array(0);
const iguales = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const RE_ID = /^[A-Za-z0-9_-]{22}$/;

export interface OpcionesRed {
  /** '' en el navegador (mismo origen); http://127.0.0.1:<puerto> en las pruebas. */
  base?: string;
  reloj?: () => number;
  fetch?: typeof fetch;
  identidad: () => Promise<IdentidadEmisor>;
}

/** Las peticiones al servidor de equipos: firmadas con la ik del miembro (`x-santo-ik` y `x-santo-firma`, 14.2). */
export class RedEquipos {
  private readonly base: string;
  readonly reloj: () => number;
  private readonly f: typeof fetch;
  private ultimoTs = 0;

  constructor(private readonly o: OpcionesRed) {
    this.base = o.base ?? '';
    this.reloj = o.reloj ?? (() => Date.now());
    this.f = o.fetch ?? ((...a) => fetch(...a));
  }

  identidad(): Promise<IdentidadEmisor> {
    return this.o.identidad();
  }

  async pedir(metodo: string, ruta: string, cuerpo?: object, o: { firmada?: boolean; consulta?: string; senal?: AbortSignal } = {}): Promise<Response> {
    const datos = cuerpo === undefined ? VACIO : enc.encode(JSON.stringify(cuerpo));
    const cab: Record<string, string> = {};
    if (cuerpo !== undefined) cab['content-type'] = 'application/json';
    if (o.firmada !== false) {
      const ik = await this.o.identidad();
      // ts estrictamente creciente: S acepta cada firma una sola vez
      this.ultimoTs = Math.max(this.reloj(), this.ultimoTs + 1);
      cab['x-santo-ik'] = b64u(ik.publica);
      cab['x-santo-firma'] = cabeceraFirma(this.ultimoTs, firmar(ik.privada, bytesFirmaRelevo(metodo, ruta, this.ultimoTs, datos)));
    }
    const senal = o.senal ?? (typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(PLAZO_MS) : undefined);
    try {
      return await this.f(this.base + ruta + (o.consulta ?? ''), {
        method: metodo,
        headers: cab,
        cache: 'no-store',
        ...(cuerpo === undefined ? {} : { body: datos.slice().buffer as ArrayBuffer }),
        ...(senal ? { signal: senal } : {}),
      });
    } catch (e) {
      if (o.senal && (e as { name?: string } | null)?.name === 'AbortError') throw e;
      throw new ErrorRelevo(0);
    }
  }

  /** El cuerpo JSON de una respuesta, o {} si no lo es. */
  static async json(r: Response): Promise<Record<string, unknown>> {
    try {
      const j: unknown = await r.json();
      if (typeof j === 'object' && j !== null && !Array.isArray(j)) return j as Record<string, unknown>;
    } catch {
      // no es JSON
    }
    return {};
  }

  /** Convierte una respuesta de error de S en el fallo que se le explica a la persona. Nunca devuelve. */
  static async fallar(r: Response): Promise<never> {
    if (r.status >= 500) throw new ErrorRelevo(r.status);
    const j = await RedEquipos.json(r);
    const codigo = typeof j.codigo === 'string' ? j.codigo : '';
    if (codigo === 'plan') {
      // el tope lo explica S con su texto; la app solo le pone el numero que S manda
      const texto = typeof j.error === 'string' && j.error !== '' ? neutralizar(j.error).slice(0, 200) : 'El plan del equipo no permite añadir más.';
      const tope = typeof j.tope === 'string' ? NOMBRE_TOPE[j.tope] : undefined;
      const limite = typeof j.limite === 'number' && Number.isSafeInteger(j.limite) ? j.limite : null;
      throw new ErrorEquipos(tope && limite !== null ? `${texto} (Tope del plan: ${limite} ${tope}.)` : texto, 'plan');
    }
    if (codigo === '' && r.status === 404) throw new ErrorEquipos(TEXTO_SIN_EQUIPOS, 'sin-equipos');
    throw new ErrorEquipos(TEXTOS_S[codigo] ?? 'El servidor no aceptó la petición.', codigo);
  }
}

export interface OpcionesEquipos {
  almacen: Almacen;
  /** El emisor de los enlaces de este telefono: de el sale la identidad (IK_E) y con el se crea el enlace de la invitacion. */
  emisor: Emisor;
  base?: string;
  reloj?: () => number;
  fetch?: typeof fetch;
  /** Exclusion entre ventanas; por omision, Web Locks si el navegador los tiene. */
  candado?: Candado | null;
}

function leerPlan(x: unknown): PlanVisto | null {
  if (typeof x !== 'object' || x === null) return null;
  const p = x as Record<string, unknown>;
  const n = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (typeof p.plan !== 'string' || !n(p.miembros) || !n(p.dias_auditoria) || !n(p.respaldos_por_enlace)) return null;
  const sig = typeof p.siguiente === 'object' && p.siguiente !== null ? (p.siguiente as Record<string, unknown>).desde : null;
  return {
    plan: neutralizar(p.plan).slice(0, 40), miembros: p.miembros, diasAuditoria: p.dias_auditoria, respaldosPorEnlace: p.respaldos_por_enlace,
    hasta: n(p.hasta) ? p.hasta : null, siguienteDesde: n(sig) ? sig : null,
  };
}

function nombreValido(nombre: string): string {
  const n = nombre.trim();
  if (n === '') throw new ErrorEquipos('Escribe tu nombre: es como te va a ver tu equipo.');
  if (enc.encode(n).length > MAX_NOMBRE_BYTES) throw new ErrorEquipos('Ese nombre es muy largo. Usa uno más corto.');
  return n;
}

function bytesDe(x: unknown): Bytes | null {
  if (typeof x !== 'string') return null;
  try {
    const b = deB64u(x);
    return b64u(b) === x ? b : null;
  } catch {
    return null;
  }
}

export class Equipos {
  readonly red: RedEquipos;
  private readonly reloj: () => number;
  private readonly candado: Candado;
  private cola: Promise<unknown> = Promise.resolve();
  private hay: boolean | null = null;

  constructor(private readonly o: OpcionesEquipos) {
    this.reloj = o.reloj ?? (() => Date.now());
    this.red = new RedEquipos({ identidad: () => o.emisor.identidad(), reloj: this.reloj, ...(o.base !== undefined ? { base: o.base } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) });
    this.candado = o.candado === undefined ? (candadoDelNavegador() ?? SIN_CANDADO) : (o.candado ?? SIN_CANDADO);
    // lo que E hace con un enlace que tiene respaldos se anota en la auditoria del equipo (firmado por este telefono)
    o.emisor.alActuar = (accion, id) => void this.anotar(accion, id).catch(() => undefined);
  }

  // ---------- almacen ----------

  private enSerie<T>(f: () => Promise<T>): Promise<T> {
    const conCandado = (): Promise<T> => this.candado(CANDADO_EQUIPO, f);
    const p = this.cola.then(conCandado, conCandado);
    this.cola = p.catch(() => undefined);
    return p;
  }

  private async leer(): Promise<Guardado | null> {
    const g = await this.o.almacen.leer<Guardado>(CLAVE_ESTADO);
    return g && g.equipo instanceof Uint8Array && g.equipo.length === 16 ? g : null;
  }

  private guardar(g: Guardado): Promise<void> {
    return this.o.almacen.guardar(CLAVE_ESTADO, g);
  }

  private async exigir(fase?: FaseEquipo): Promise<Guardado> {
    const g = await this.leer();
    if (!g) throw new ErrorEquipos('Este teléfono no tiene un equipo.', 'sin-equipo');
    if (fase && g.fase !== fase) throw new ErrorEquipos(g.fase === 'fuera' ? TEXTO_FUERA : 'Todavía no eres miembro del equipo.', g.fase);
    return g;
  }

  /** La llave HPKE del miembro: nace aqui y se guarda como semilla; la publica va en el alta y en la nomina. */
  async hpke(): Promise<{ publica: Bytes; par: CryptoKeyPair }> {
    let h = await this.o.almacen.leer<{ ikm: Bytes }>(CLAVE_HPKE);
    if (!h || !(h.ikm instanceof Uint8Array) || h.ikm.length !== 32) {
      h = { ikm: azar(32) };
      await this.o.almacen.guardar(CLAVE_HPKE, h);
    }
    return hpkeNuevoDesde(h.ikm);
  }

  private entrada(g: Guardado, yo: IdentidadEmisor, tipo: TipoBitacora, o: { id?: string; sujeto?: Bytes } = {}): string {
    return b64u(firmarEntrada({ equipo: g.equipo, tipo, ts: this.reloj(), ...o }, yo));
  }

  // ---------- hay equipos en este servidor? ----------

  /**
   * true si S tiene el servidor de equipos: lo dice `/api/salud` con `equipos: true` (un relevo sin el responde
   * `{"ok":true}` a secas, y la app no muestra nada de equipos). Se pregunta ahi, y no a una ruta de equipos, para
   * no provocar un 404 en cada arranque contra un relevo que no los ofrece. Sin red: lo que diga el telefono (si
   * ya tiene un equipo guardado, se muestra).
   */
  async disponible(): Promise<boolean> {
    if (this.hay !== null) return this.hay;
    try {
      const r = await this.red.pedir('GET', '/api/salud', undefined, { firmada: false });
      if (r.status >= 500) return (await this.leer()) !== null;
      this.hay = r.status === 200 && (await RedEquipos.json(r)).equipos === true;
      return this.hay;
    } catch {
      return (await this.leer()) !== null;
    }
  }

  // ---------- lo que se muestra (sin red) ----------

  private vista(g: Guardado, yo: IdentidadEmisor): EquipoVisto {
    const n = g.ultimo && g.fase !== 'pendiente' ? leerNomina(g.ultimo) : null;
    const miembros: MiembroVisto[] = (n?.miembros ?? []).map((m) => {
      let nombre: string;
      try {
        nombre = neutralizar(abrirNombre(g.kEquipo, g.equipo, m));
      } catch {
        nombre = NOMBRE_ILEGIBLE;
      }
      return { ik: b64u(m.ik), nombre, rol: m.rol, yo: iguales(m.ik, yo.publica), huella: huellaCorta(m.ik), repetido: false };
    });
    const veces = new Map<string, number>();
    for (const m of miembros) veces.set(nombreNormalizado(m.nombre), (veces.get(nombreNormalizado(m.nombre)) ?? 0) + 1);
    for (const m of miembros) m.repetido = (veces.get(nombreNormalizado(m.nombre)) ?? 0) > 1;
    miembros.sort((a, b) => (a.yo === b.yo ? a.nombre.localeCompare(b.nombre, 'es') : a.yo ? -1 : 1));
    const rol = miembros.find((m) => m.yo)?.rol ?? null;
    return {
      id: b64u(g.equipo), fase: g.fase, nombre: g.nombre, serie: n?.serie ?? 0, rol, miembros, plan: g.plan,
      altas: rol === 'admin' ? g.altas : 0, salidas: rol === 'admin' ? g.salidas : 0,
    };
  }

  /** El equipo de este telefono como esta guardado, o null. No pide nada a S. */
  async ver(): Promise<EquipoVisto | null> {
    const g = await this.leer();
    return g ? this.vista(g, await this.red.identidad()) : null;
  }

  // ---------- crear ----------

  /** Crea el equipo: esta persona es su administradora, y su llave de firma queda como la llave de administracion. */
  async crear(nombre: string): Promise<EquipoVisto> {
    const miNombre = nombreValido(nombre);
    return this.enSerie(async () => {
      if (await this.leer()) throw new ErrorEquipos('Este teléfono ya tiene un equipo. Para crear otro, primero sal del que tienes.', 'ya');
      const yo = await this.red.identidad();
      const hpke = await this.hpke();
      const equipo = azar(16);
      const kEquipo = azar(32);
      const doc = nominaInicial({
        equipo, admin: yo, miembros: [{ ik: yo.publica, hpke: hpke.publica, rol: 'admin', nombreCifrado: cifrarNombre(kEquipo, equipo, yo.publica, miNombre) }],
      });
      // queda guardado antes de subirlo: si la respuesta se pierde, `actualizar` lo vuelve a subir (S no lo duplica)
      const g: Guardado = {
        equipo, llaveAdmin: yo.publica, kEquipo, nombre: miNombre, fase: 'creando', ultimo: doc, alta: null, plan: null, altas: 0, salidas: 0,
        conocidos: [b64u(yo.publica)], cabeza: null,
      };
      await this.guardar(g);
      await this.subirCreacion(g, yo);
      return this.vista(g, yo);
    });
  }

  private async subirCreacion(g: Guardado, yo: IdentidadEmisor): Promise<void> {
    const doc = g.ultimo!;
    const r = await this.red.pedir('POST', '/api/equipos', {
      version: 1, nomina: b64u(doc),
      auditoria: [this.entrada(g, yo, 'alta', { sujeto: yo.publica }), this.entrada(g, yo, 'nomina', { sujeto: eslabonNomina(doc) })],
    });
    if (r.status !== 201 && !(r.status === 409 && (await RedEquipos.json(r)).codigo === 'existe')) {
      if (r.status < 500) await this.o.almacen.borrar(CLAVE_ESTADO); // S lo rechazo: no queda un equipo a medias
      await RedEquipos.fallar(r);
    }
    g.fase = 'miembro';
    await this.guardar(g);
  }

  // ---------- invitar y unirse ----------

  /** El texto de la invitacion (equipo, llave de administracion y llave de los nombres). Es un secreto: va por un enlace. */
  async invitacion(): Promise<string> {
    const g = await this.exigir('miembro');
    return codificarInvitacionEquipo({ equipo: g.equipo, llaveAdmin: g.llaveAdmin, kEquipo: g.kEquipo });
  }

  /** Crea un enlace de la fase 2 cuyo secreto es la invitacion: quien lo abra (con tu aprobacion) puede pedir entrar. */
  async invitar(o: { vigencia?: Vigencia } = {}): Promise<{ id: string; enlace: string; vence: number }> {
    return this.o.emisor.crear(await this.invitacion(), { nota: NOTA_INVITACION, ...(o.vigencia ? { vigencia: o.vigencia } : {}) });
  }

  /**
   * Con la invitacion recibida: fija el equipo y su llave de administracion, y manda el alta firmada. Queda en
   * `pendiente` hasta que un administrador la incorpore en la nomina.
   */
  async unirse(invitacion: string, nombre: string): Promise<EquipoVisto> {
    const miNombre = nombreValido(nombre);
    let inv: ReturnType<typeof leerInvitacionEquipo>;
    try {
      inv = leerInvitacionEquipo(invitacion);
    } catch (e) {
      throw new ErrorEquipos(e instanceof ErrorEquipo ? e.message : 'La invitación al equipo no es válida.', 'invitacion');
    }
    return this.enSerie(async () => {
      if (await this.leer()) throw new ErrorEquipos('Este teléfono ya tiene un equipo. Para unirte a otro, primero sal del que tienes.', 'ya');
      const yo = await this.red.identidad();
      const hpke = await this.hpke();
      const alta = firmarAlta({ equipo: inv.equipo, hpke: hpke.publica, nombreCifrado: cifrarNombre(inv.kEquipo, inv.equipo, yo.publica, miNombre) }, yo);
      const g: Guardado = {
        equipo: inv.equipo, llaveAdmin: inv.llaveAdmin, kEquipo: inv.kEquipo, nombre: miNombre, fase: 'pendiente', ultimo: null, alta, plan: null, altas: 0,
        salidas: 0, conocidos: [], cabeza: null,
      };
      await this.mandarAlta(g);
      await this.guardar(g);
      return this.vista(g, yo);
    });
  }

  private async mandarAlta(g: Guardado): Promise<void> {
    // sin firma de la peticion: el alta ya va firmada. S contesta lo mismo exista o no el equipo.
    const r = await this.red.pedir('POST', `/api/equipos/${b64u(g.equipo)}/altas`, { version: 1, alta: b64u(g.alta!) }, { firmada: false });
    if (r.status !== 202) await RedEquipos.fallar(r);
  }

  /** Vuelve a mandar el alta (S pudo perderla o caducarla). */
  async repetirAlta(): Promise<void> {
    await this.enSerie(async () => this.mandarAlta(await this.exigir('pendiente')));
  }

  // ---------- la cadena de nominas: verificar siempre, y solo avanzar ----------

  private async pagina(g: Guardado, desde: number): Promise<{ serie: number; docs: Bytes[] } | null> {
    const r = await this.red.pedir('GET', `/api/equipos/${b64u(g.equipo)}/nominas`, undefined, { consulta: `?desde=${desde}` });
    if (r.status === 404 && (await RedEquipos.json(r.clone())).codigo === 'desconocido') return null;
    if (r.status !== 200) return RedEquipos.fallar(r);
    const j = await RedEquipos.json(r);
    const docs = Array.isArray(j.nominas) ? j.nominas.map(bytesDe) : null;
    if (typeof j.serie !== 'number' || !Number.isSafeInteger(j.serie) || docs === null || docs.some((d) => d === null)) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
    return { serie: j.serie, docs: docs as Bytes[] };
  }

  /**
   * Trae de S lo que falta de la cadena y lo verifica con el nucleo. Devuelve false si S ya no trata a este
   * telefono como miembro. Lanza `cadena` o `retroceso` sin cambiar lo guardado.
   */
  private async avanzar(g: Guardado): Promise<boolean> {
    // Un guardado sin `conocidos` (de antes de llevar esa cuenta) recorre la cadena otra vez desde la serie 1, y el
    // documento que ya tenia tiene que aparecer en ella tal cual.
    const fijo = g.ultimo && !g.conocidos ? g.ultimo : null;
    const serieFija = fijo ? leerNomina(fijo).serie : 0;
    let ultimo = fijo ? null : g.ultimo;
    let serie = ultimo ? leerNomina(ultimo).serie : 0;
    const conocidos = new Set(fijo ? [] : (g.conocidos ?? []));
    const anotar = (doc: Bytes): void => {
      for (const m of leerNomina(doc).miembros) conocidos.add(b64u(m.ik));
      if (fijo && serie === serieFija && !iguales(doc, fijo)) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
    };
    try {
      for (let vueltas = 0; vueltas < MAX_PAGINAS; vueltas++) {
        // se pide desde la serie que ya se tiene: S tiene que mostrar ESE mismo documento, no otra rama
        const p = await this.pagina(g, Math.max(serie, 1));
        if (p === null) return false;
        if (p.serie < serie) throw new ErrorEquipos(TEXTO_RETROCESO, 'retroceso');
        let docs = p.docs;
        if (ultimo) {
          if (docs.length === 0 || !iguales(docs[0]!, ultimo)) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
          docs = docs.slice(1);
        } else {
          if (docs.length === 0) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
          verificarCadena([docs[0]!], { equipo: g.equipo, llaveAdmin: g.llaveAdmin });
          ultimo = docs[0]!;
          serie = 1;
          anotar(ultimo);
          docs = docs.slice(1);
        }
        for (const d of docs) {
          verificarNominaSiguiente(ultimo, d);
          ultimo = d;
          serie += 1;
          anotar(d);
        }
        if (serie >= p.serie) break;
        if (docs.length === 0) throw new ErrorEquipos(TEXTO_CADENA, 'cadena'); // S dice que hay mas y no las da
      }
    } catch (e) {
      if (e instanceof ErrorProtocolo) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
      throw e;
    }
    if (fijo && serie < serieFija) throw new ErrorEquipos(TEXTO_RETROCESO, 'retroceso');
    g.ultimo = ultimo;
    g.conocidos = [...conocidos];
    return true;
  }

  /** Lo que S dice del equipo (plan y pendientes), cotejado con la cadena ya verificada. */
  private async resumen(g: Guardado): Promise<boolean> {
    const r = await this.red.pedir('GET', `/api/equipos/${b64u(g.equipo)}`);
    if (r.status === 404 && (await RedEquipos.json(r.clone())).codigo === 'desconocido') return false;
    if (r.status !== 200) return RedEquipos.fallar(r);
    const j = await RedEquipos.json(r);
    const n = leerNomina(g.ultimo!);
    if (typeof j.serie !== 'number' || j.serie < n.serie) throw new ErrorEquipos(TEXTO_RETROCESO, 'retroceso');
    if (j.serie === n.serie && j.eslabon !== b64u(n.eslabon)) throw new ErrorEquipos(TEXTO_CADENA, 'cadena');
    g.plan = leerPlan(j.plan);
    const cuenta = (x: unknown): number => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : 0);
    g.altas = cuenta(j.altas);
    g.salidas = cuenta(j.salidas);
    return true;
  }

  /**
   * Se pone al dia con S: sube lo que quedo a medias, verifica la cadena de nominas y lee el plan. Quien esperaba
   * el alta pasa a miembro cuando un administrador lo incorporo; a quien S ya no reconoce se le dice.
   */
  async actualizar(): Promise<EquipoVisto | null> {
    return this.enSerie(async () => {
      const g = await this.leer();
      if (!g) return null;
      const yo = await this.red.identidad();
      if (g.fase === 'creando') await this.subirCreacion(g, yo);
      const eraMiembro = g.fase === 'miembro';
      const dentro = (await this.avanzar(g)) && buscarMiembro(leerNomina(g.ultimo!), yo.publica) !== null && (await this.resumen(g));
      if (dentro) {
        g.fase = 'miembro';
        g.alta = null;
      } else if (eraMiembro) g.fase = 'fuera';
      else if (g.fase === 'pendiente') {
        // todavia no hay nada que fiar
        g.ultimo = null;
        g.conocidos = [];
      }
      await this.guardar(g);
      return this.vista(g, yo);
    });
  }

  /** La nomina verificada y al dia (o el fallo que lo impide): de aqui salen las llaves de los companeros, nunca de S. */
  async nomina(): Promise<{ nomina: NominaLeida; equipo: Bytes; kEquipo: Bytes; plan: PlanVisto | null }> {
    return this.enSerie(async () => {
      const g = await this.exigir('miembro');
      if (!(await this.avanzar(g))) {
        g.fase = 'fuera';
        await this.guardar(g);
        throw new ErrorEquipos(TEXTO_FUERA, 'fuera');
      }
      await this.guardar(g);
      return { nomina: leerNomina(g.ultimo!), equipo: g.equipo, kEquipo: g.kEquipo, plan: g.plan };
    });
  }

  /** El nombre de un companero segun la nomina guardada (ya verificada); null si no figura. */
  async nombreDe(ik: Bytes): Promise<string | null> {
    const g = await this.leer();
    if (!g || !g.ultimo || g.fase === 'pendiente') return null;
    const m = buscarMiembro(leerNomina(g.ultimo), ik);
    if (!m) return null;
    try {
      return neutralizar(abrirNombre(g.kEquipo, g.equipo, m));
    } catch {
      return 'Nombre ilegible';
    }
  }

  // ---------- administrar: altas, quitar, roles ----------

  /**
   * Lo que S dice que esta pendiente. Las altas se verifican al usarlas. Una salida solo cuenta si trae la baja
   * firmada por ese `ik`, para este equipo y para la nomina vigente (`previa`), donde tiene que figurar: lo que S
   * diga sin esa firma, o con la de otra nomina, se ignora.
   */
  private async pendientes(g: Guardado, previa: NominaLeida): Promise<{ altas: Array<{ alta: Bytes; desde: number }>; salidas: Bytes[] }> {
    const r = await this.red.pedir('GET', `/api/equipos/${b64u(g.equipo)}/altas`);
    if (r.status !== 200) return RedEquipos.fallar(r);
    const j = await RedEquipos.json(r);
    const altas: Array<{ alta: Bytes; desde: number }> = [];
    for (const x of Array.isArray(j.altas) ? (j.altas as unknown[]) : []) {
      const a = typeof x === 'object' && x !== null ? bytesDe((x as { alta?: unknown }).alta) : null;
      const desde = (x as { desde?: unknown } | null)?.desde;
      if (a) altas.push({ alta: a, desde: typeof desde === 'number' ? desde : 0 });
    }
    const salidas: Bytes[] = [];
    for (const x of Array.isArray(j.salidas) ? (j.salidas as unknown[]) : []) {
      const baja = typeof x === 'object' && x !== null ? bytesDe((x as { baja?: unknown }).baja) : null;
      if (!baja) continue;
      try {
        const b = verificarBaja(baja, g.equipo);
        if (iguales(b.eslabon, previa.eslabon) && buscarMiembro(previa, b.ik) !== null && !salidas.some((s) => iguales(s, b.ik))) salidas.push(b.ik);
      } catch {
        // una baja que no verifica no cuenta
      }
    }
    return { altas, salidas };
  }

  /** Las solicitudes para entrar. El nombre se abre con la llave del equipo: si no abre, no la mando un invitado. */
  async altas(): Promise<AltaVista[]> {
    const g = await this.exigir('miembro');
    const previa = leerNomina(g.ultimo!);
    const { altas } = await this.pendientes(g, previa);
    const vistas: AltaVista[] = [];
    for (const { alta, desde } of altas) {
      try {
        const a = verificarAlta(alta, g.equipo);
        // quien ya esta en la nomina verificada no «quiere entrar»: es S repitiendo un alta vieja
        if (buscarMiembro(previa, a.ik) !== null || vistas.some((v) => v.ik === b64u(a.ik))) continue;
        let nombre: string | null = null;
        try {
          nombre = neutralizar(abrirNombre(g.kEquipo, g.equipo, miembroDeAlta(a, 'miembro')));
        } catch {
          nombre = null;
        }
        vistas.push({ ik: b64u(a.ik), nombre, desde, huella: huellaCorta(a.ik), repetido: false });
      } catch {
        // un alta que no verifica no se muestra
      }
    }
    const deMiembros = new Set(this.vista(g, await this.red.identidad()).miembros.map((m) => nombreNormalizado(m.nombre)));
    for (const v of vistas) {
      if (v.nombre === null) continue;
      const n = nombreNormalizado(v.nombre);
      v.repetido = deMiembros.has(n) || vistas.some((x) => x !== v && x.nombre !== null && nombreNormalizado(x.nombre) === n);
    }
    return vistas;
  }

  /**
   * Firma y publica la nomina siguiente. `cambiar` recibe los miembros vigentes (ya sin quienes pidieron salir CON
   * SU FIRMA, que S obliga a quitar) y devuelve los nuevos. `salidas` dice cuantos son esos.
   */
  private async publicar(
    cambiar: (miembros: Miembro[], p: { g: Guardado; altas: Array<{ alta: Bytes }>; yo: IdentidadEmisor; previa: NominaLeida; salidas: number }) => Miembro[],
  ): Promise<EquipoVisto> {
    return this.enSerie(async () => {
      const g = await this.exigir('miembro');
      const yo = await this.red.identidad();
      if (!(await this.avanzar(g))) throw new ErrorEquipos(TEXTO_FUERA, 'fuera');
      await this.guardar(g);
      const previa = leerNomina(g.ultimo!);
      if (buscarMiembro(previa, yo.publica)?.rol !== 'admin') throw new ErrorEquipos(TEXTOS_S.permiso!, 'permiso');
      const { altas, salidas } = await this.pendientes(g, previa);
      const salio = (ik: Bytes): boolean => salidas.some((s) => iguales(s, ik));
      const nuevos = cambiar(previa.miembros.filter((m) => !salio(m.ik)), { g, altas, yo, previa, salidas: salidas.length });
      let doc: Bytes;
      try {
        doc = nominaSiguiente({ anterior: g.ultimo!, admin: yo, miembros: nuevos });
        verificarNominaSiguiente(g.ultimo!, doc);
      } catch (e) {
        if (e instanceof ErrorEquipo) throw new ErrorEquipos('Ese cambio no se puede hacer: el equipo tiene que conservar al menos un administrador.', 'nomina');
        throw e;
      }
      const esta = (lista: Miembro[], ik: Bytes): boolean => lista.some((m) => iguales(m.ik, ik));
      const auditoria = [
        ...nuevos.filter((m) => !esta(previa.miembros, m.ik)).map((m) => this.entrada(g, yo, 'alta', { sujeto: m.ik })),
        ...previa.miembros.filter((m) => !esta(nuevos, m.ik) && !salio(m.ik)).map((m) => this.entrada(g, yo, 'baja', { sujeto: m.ik })),
        this.entrada(g, yo, 'nomina', { sujeto: eslabonNomina(doc) }),
      ];
      const r = await this.red.pedir('PUT', `/api/equipos/${b64u(g.equipo)}/nomina`, { version: 1, nomina: b64u(doc), auditoria });
      if (r.status !== 200) await RedEquipos.fallar(r);
      g.ultimo = doc;
      g.conocidos = [...new Set([...(g.conocidos ?? []), ...nuevos.map((m) => b64u(m.ik))])];
      await this.guardar(g);
      await this.resumen(g).catch(() => undefined);
      await this.guardar(g);
      return this.vista(g, yo);
    });
  }

  /**
   * Incorpora a quien mando esa alta. Solo si su nombre abre con la llave del equipo y si esa llave NO esta ya en la
   * nomina: un alta vieja repetida por S no pisa a un miembro (le cambiaria el rol y la llave HPKE).
   */
  async aprobarAlta(ik: string): Promise<EquipoVisto> {
    return this.publicar((miembros, { g, altas, previa }) => {
      if (buscarMiembro(previa, bytesDe(ik) ?? VACIO) !== null) throw new ErrorEquipos('Esa persona ya es parte del equipo. No se cambió nada.', 'alta');
      for (const { alta } of altas) {
        let a: ReturnType<typeof verificarAlta>;
        try {
          a = verificarAlta(alta, g.equipo);
        } catch {
          continue;
        }
        if (b64u(a.ik) !== ik) continue;
        const m = miembroDeAlta(a, 'miembro');
        try {
          abrirNombre(g.kEquipo, g.equipo, m);
        } catch {
          throw new ErrorEquipos('Esa solicitud no viene de una invitación de este equipo. No se incorporó.', 'alta');
        }
        return [...miembros, m];
      }
      throw new ErrorEquipos('Esa solicitud ya no está pendiente.', 'alta');
    });
  }

  async descartarAlta(ik: string): Promise<void> {
    const g = await this.exigir('miembro');
    const r = await this.red.pedir('DELETE', `/api/equipos/${b64u(g.equipo)}/altas/${ik}`);
    if (r.status !== 204) await RedEquipos.fallar(r);
  }

  async quitar(ik: string): Promise<EquipoVisto> {
    return this.publicar((miembros, { yo }) => {
      if (ik === b64u(yo.publica)) throw new ErrorEquipos('Para irte tú, usa «Salir del equipo».');
      return miembros.filter((m) => b64u(m.ik) !== ik);
    });
  }

  async cambiarRol(ik: string, rol: Rol): Promise<EquipoVisto> {
    return this.publicar((miembros) => miembros.map((m) => (b64u(m.ik) === ik ? { ...m, rol } : m)));
  }

  /** Firma la nomina siguiente sin mas cambio que quitar a quienes pidieron salir (con su baja firmada a la vista). */
  async aplicarSalidas(): Promise<EquipoVisto> {
    return this.publicar((miembros, { salidas }) => {
      if (salidas === 0) throw new ErrorEquipos('El servidor dice que alguien pidió salir, pero no trae su salida firmada. No se cambió nada.', 'salida');
      return miembros;
    });
  }

  // ---------- salir ----------

  /** Sale del equipo: S deja de tratarlo como miembro y este telefono olvida el equipo. */
  async salir(): Promise<void> {
    await this.enSerie(async () => {
      const g = await this.exigir();
      if (g.fase === 'miembro') {
        const yo = await this.red.identidad();
        // La baja la firma quien sale y nombra la nomina vigente: un administrador no quita a nadie por lo que diga S.
        // Si otra nomina llego mientras tanto, S contesta 409: se lee de nuevo y se firma una vez mas para esa.
        for (let intento = 0; ; intento++) {
          const antes = g.ultimo;
          let dentro = true;
          try {
            dentro = await this.avanzar(g);
          } catch (e) {
            // si la lista que da S no cuadra, igual se puede salir: se firma para la ultima nomina verificada
            if (!(e instanceof ErrorEquipos)) throw e;
          }
          // S ya no lo tenia por miembro: el resultado es el mismo
          if (!dentro) break;
          if (intento > 0 && antes && iguales(antes, g.ultimo!)) {
            throw new ErrorEquipos('Eres la única persona que administra este equipo. Nombra a otro administrador antes de salir.', 'conflicto');
          }
          const r = await this.red.pedir('POST', `/api/equipos/${b64u(g.equipo)}/salida`, {
            version: 1, baja: b64u(firmarBaja({ equipo: g.equipo, eslabon: eslabonNomina(g.ultimo!) }, yo)),
            auditoria: this.entrada(g, yo, 'baja', { sujeto: yo.publica }),
          });
          if (r.status === 204 || r.status === 404) break;
          if (r.status !== 409 || intento >= 2) await RedEquipos.fallar(r);
        }
      }
      await this.o.almacen.borrar(CLAVE_ESTADO);
    });
  }

  /** Olvida el equipo en este telefono sin avisarle a S (para quien ya esta fuera o nunca fue aprobado). */
  async olvidar(): Promise<void> {
    await this.enSerie(() => this.o.almacen.borrar(CLAVE_ESTADO));
  }

  // ---------- plan ----------

  /** Registra un pase pegado como texto. S lo verifica con su llave de emision; aqui solo se mira que sea de este equipo. */
  async registrarPase(texto: string): Promise<EquipoVisto> {
    return this.enSerie(async () => {
      const g = await this.exigir('miembro');
      const yo = await this.red.identidad();
      const pase = bytesDe(texto.trim());
      try {
        if (!pase) throw new ErrorEquipo('pase:forma');
        if (!iguales(leerPase(pase).equipo, g.equipo)) throw new ErrorEquipos('Ese pase es de otro equipo.', 'pase');
      } catch (e) {
        if (e instanceof ErrorEquipo) throw new ErrorEquipos('Eso no es un pase de plan. Pégalo completo, tal como te lo dieron.', 'pase');
        throw e;
      }
      const r = await this.red.pedir('PUT', `/api/equipos/${b64u(g.equipo)}/pase`, { version: 1, pase: b64u(pase), auditoria: this.entrada(g, yo, 'plan', { sujeto: sha256(pase) }) });
      if (r.status !== 200) {
        const codigo = r.status < 500 ? (await RedEquipos.json(r.clone())).codigo : '';
        if (codigo === 'invalido') throw new ErrorEquipos('El servidor no aceptó el pase: no es válido para este equipo o ya venció. El equipo sigue como estaba.', 'pase');
        if (codigo === 'conflicto') throw new ErrorEquipos('Ese pase vence antes que el que el equipo ya tiene, o ya fue sustituido por otro. El equipo sigue como estaba.', 'pase');
        await RedEquipos.fallar(r);
      }
      g.plan = leerPlan((await RedEquipos.json(r)).plan) ?? g.plan;
      await this.guardar(g);
      return this.vista(g, yo);
    });
  }

  // ---------- auditoria ----------

  /** Anota en la auditoria lo que E hizo con un enlace suyo que tiene respaldos. */
  async anotar(accion: AccionEmisor, id: string): Promise<void> {
    const g = await this.leer();
    if (!g || g.fase !== 'miembro' || !RE_ID.test(id)) return;
    const yo = await this.red.identidad();
    await this.red.pedir('POST', `/api/equipos/${b64u(g.equipo)}/auditoria`, { version: 1, auditoria: this.entrada(g, yo, accion, { id }) });
  }

  /**
   * Para administradores: lee la auditoria, la VERIFICA y la devuelve lista para mostrar y para exportar (CSV). Si
   * algo no cuadra no devuelve nada. Lo que comprueba, y por que:
   *  - la cadena y la firma de cada entrada (formato);
   *  - que cada firma sea de alguien que figuro en una nomina verificada: S puede fabricar llaves, no miembros;
   *  - que lo entregado contenga la cabeza que este telefono ya habia visto. La cadena la calcula S sin secreto, asi
   *    que sin esto podria quitar o reordenar y recalcular. Si lo ya visto falta, solo se acepta cuando ya quedo
   *    fuera de los dias que el plan guarda (los dice S, y se muestran en pantalla).
   * Con `aceptar` se toma lo que S entrega ahora como nuevo punto de partida (lo decide la persona, a sabiendas).
   */
  async auditoria(o: { aceptar?: boolean } = {}): Promise<{ filas: FilaAuditoria[]; csv: string }> {
    return this.enSerie(async () => {
      const g = await this.exigir('miembro');
      // al dia con la cadena (de ahi sale quien fue del equipo) y con el plan (de ahi, cuantos dias se guardan)
      if (!(await this.avanzar(g)) || !(await this.resumen(g))) {
        g.fase = 'fuera';
        await this.guardar(g);
        throw new ErrorEquipos(TEXTO_FUERA, 'fuera');
      }
      await this.guardar(g);
      const registros: RegistroBitacora[] = [];
      let desde = 1;
      for (let vueltas = 0; vueltas < MAX_PAGINAS; vueltas++) {
        const r = await this.red.pedir('GET', `/api/equipos/${b64u(g.equipo)}/auditoria`, undefined, { consulta: `?desde=${desde}` });
        if (r.status !== 200) await RedEquipos.fallar(r);
        const j = await RedEquipos.json(r);
        if (!Array.isArray(j.registros)) throw new ErrorEquipos('El servidor devolvió una auditoría que no se entiende.', 'auditoria');
        registros.push(...(j.registros as RegistroBitacora[]));
        if (typeof j.sigue !== 'number' || j.sigue <= desde) break;
        desde = j.sigue;
      }
      const cabeza = o.aceptar ? null : (g.cabeza ?? null);
      const conocidos = new Set(g.conocidos ?? []);
      let entradas: ReturnType<typeof verificarBitacora>;
      try {
        entradas = verificarBitacora(registros, g.equipo, { cabeza, esMiembro: (ik) => conocidos.has(b64u(ik)) });
      } catch (e) {
        const motivo = e instanceof ErrorEquipo ? e.motivo : '';
        if (motivo === 'bitacora:cabeza') throw new ErrorEquipos(TEXTO_AUDITORIA_CABEZA, 'auditoria-cabeza');
        if (motivo === 'bitacora:actor') throw new ErrorEquipos(TEXTO_AUDITORIA_AJENA, 'auditoria');
        throw new ErrorEquipos('La auditoría que entregó el servidor no cuadra: falta una entrada, alguna fue cambiada o una firma no es válida. No se muestra.', 'auditoria');
      }
      if (cabeza && !registros.some((r) => r.n === cabeza.n)) {
        // lo ya visto no viene: solo se explica si ya paso de los dias que el plan guarda
        const dias = g.plan?.diasAuditoria;
        const oculta = dias !== undefined && this.reloj() + HOLGURA_RETENCION_MS >= cabeza.sello + dias * DIA_MS;
        if (!oculta) throw new ErrorEquipos(TEXTO_AUDITORIA_CABEZA, 'auditoria-cabeza');
      }
      const ultimo = registros.at(-1);
      if (ultimo) g.cabeza = { n: ultimo.n, hash: ultimo.hash, sello: ultimo.sello };
      else if (o.aceptar) g.cabeza = null;
      await this.guardar(g);
      const quien = async (ik: Bytes | null): Promise<string> => (ik === null ? '' : ((await this.nombreDe(ik)) ?? `Alguien que ya no está (llave ${huellaCorta(ik)})`));
      const filas: FilaAuditoria[] = [];
      for (const [k, e] of entradas.entries()) {
        const conPersona = e.tipo === 'enlace-respaldo' || e.tipo === 'alta' || e.tipo === 'baja';
        filas.push({
          n: registros[k]!.n, cuando: registros[k]!.sello, tipo: e.tipo, texto: TEXTO_TIPO[e.tipo], quien: await quien(e.actor),
          sobre: conPersona ? await quien(e.sujeto) : '', enlace: e.id === null ? '' : `${e.id.slice(0, 6)}…`,
        });
      }
      return { filas: filas.reverse(), csv: bitacoraACsv(registros) };
    });
  }

  // ---------- aprobadores de respaldo: E delega un enlace ----------

  /** Los companeros que pueden ser respaldo (de la nomina VERIFICADA) y cuantos permite el plan por enlace (lo dice S). */
  async candidatos(): Promise<{ candidatos: MiembroVisto[]; tope: number | null }> {
    const g = await this.leer();
    if (!g || g.fase !== 'miembro' || !g.ultimo) return { candidatos: [], tope: null };
    const v = this.vista(g, await this.red.identidad());
    return { candidatos: v.miembros.filter((m) => !m.yo), tope: g.plan?.respaldosPorEnlace ?? null };
  }

  /**
   * «Un companero puede aprobar por mi»: para cada respaldo elegido crea la custodia y la delegacion con el nucleo
   * y las deposita. Las llaves de cada respaldo salen de la nomina verificada. Si el plan frena alguno, lanza con el
   * texto de S; los que ya entraron quedan.
   */
  async delegar(id: string, respaldos: string[]): Promise<void> {
    if (respaldos.length === 0) return;
    const { nomina, equipo } = await this.nomina();
    const g = await this.exigir('miembro');
    const { emisor, guardado, registro } = await this.o.emisor.paraCustodia(id);
    for (const ik of respaldos) {
      const ficha = buscarMiembro(nomina, bytesDe(ik) ?? VACIO);
      if (!ficha) throw new ErrorEquipos('Esa persona ya no está en tu equipo.', 'respaldo');
      let custodia: Awaited<ReturnType<typeof crearCustodia>>;
      try {
        custodia = await crearCustodia({ emisor, guardado, registro, respaldo: { ik: ficha.ik, hpke: ficha.hpke }, ahora: this.reloj() });
      } catch (e) {
        if (e instanceof ErrorProtocolo) throw new ErrorEnvio('No se pudo delegar este enlace: ya no está abierto o el servidor devolvió datos que no le corresponden.');
        throw e;
      }
      const r = await this.red.pedir('PUT', `/api/equipos/${b64u(equipo)}/custodias/${id}/${ik}`, {
        version: 1, custodia: codificarCustodia(custodia), auditoria: this.entrada(g, emisor, 'enlace-respaldo', { id, sujeto: ficha.ik }),
      });
      if (r.status !== 201 && r.status !== 204) await RedEquipos.fallar(r);
      await this.o.emisor.marcarRespaldo(id, ik);
    }
  }
}
