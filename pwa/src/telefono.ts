// El telefono aprobador: emparejar, leer el buzon, aprobar, rechazar, bloquear y revocar.
// Sin DOM: lo usan app.ts y pantallas.ts, y las pruebas lo manejan en Node con un autenticador de software.
import {
  decodificarSolicitud, codigoEmparejar, macEmparejar, retoDeCanonica, transcripcionEmparejar, VIGENCIA_LOCAL_MS, type Solicitud,
} from '@santo-y-sena/nucleo/aprobacion-local';
import {
  azar, b64u, concatenar, hpkeAbrirAuth, hpkeSellar, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { bytesPanel } from '@santo-y-sena/nucleo/puerta';
import { ErrorAlmacen, vigilado, type Almacen } from './almacen.js';
import {
  aesNueva, cifrarAes, descifrarAes, firmarP256, llavePrfDe, p256Nueva, parX25519, publicaP256, x25519Nueva, type Cifrado,
} from './cripto.js';
import { candadoDelNavegador, SIN_CANDADO, type Candado } from './enlaces.js';
import {
  armarControl, armarEmparejar, armarRespuestaAprobar, armarRespuestaRechazar, AVISO_SIN_PRF, buzonDelAgente, bytesControl,
  infoRelevo, leerEstado, neutralizar, leerMensajeEntrante, textoSolicitud, vigencia, type Enlace, type Estado, type MensajeEntrante, type TipoControl,
} from './logica.js';
import { Lecturas } from './lecturas.js';
import { leerAviso, leerRPanel, type AvisoGuardado, type EquipoCache, type RespuestaPanel } from './panel.js';
import { afirmar, crearPasskey, ErrorPasskey, type Credenciales } from './passkey.js';
import { ClienteRelevo, ErrorRelevo, type Lectura } from './relevo.js';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

/** Lo que queda en el almacen bajo 'tel'. Las llaves privadas nunca en claro. */
export type DatosTel = {
  version: 1;
  credId: Bytes;
  /**
   * El id del buzon que se le dio al agente al emparejar. No se reescribe nunca. En una conexion de antes es uno al azar:
   * con el relevo se usa siempre `idBuzon`.
   */
  buzonTel: string;
  pkAgente: Bytes;
  idSesion: Bytes;
  idTel: string | null;
  /** ECDSA P-256 no exportable de WebCrypto. */
  lecturaP256: CryptoKeyPair;
  pkLecturaP256: Bytes;
  /** ikm de la X25519 de lectura, bajo la llave del aparato (sin huella). */
  lecturaX25519: Cifrado;
  pkLecturaX25519: Bytes;
  /** ikm de la X25519 de entrega, solo bajo llavePrf (tras una huella). */
  entrega: Cifrado;
  pkEntregaX25519: Bytes;
  /** K_tel, solo bajo llavePrf. null hasta que llega del agente. */
  ktel: Cifrado | null;
  creado: number;
};

export type Pendiente = { id: string; canonica: Bytes; solicitud: Solicitud; recibida: number };
type KtelGuardado = { sesion: Bytes; idTel: string; enc: Bytes; ct: Bytes };
/** Hasta donde se leyo un buzon en su epoca. Bajo 'leidoBuzon', una por buzon: Record<idBuzon, Marca>. */
type Marca = { epoca: string; hasta: number };
/** De donde salio un mensaje. */
type Origen = { buzon: string; epoca: string; n: number };
/**
 * Lo que un mensaje cambia en lo guardado: se corre dentro de `enLista`, junto con la marca. Un evento (o null) es que ya
 * esta hecho, o que no hay nada que guardar.
 */
type Cambio = Evento | null | (() => Promise<Evento | null>);
/** En que quedo un mensaje del lote. `fallo`: el almacen no pudo, y hay que volver a leerlo. */
type Hecho = { ev: Evento | null; nuevo: boolean; otraConexion?: boolean; fallo?: ErrorAlmacen };
/** Un acuse que salio: `fin` nunca se rechaza, da el fallo (o null). */
type Acuse = Marca & { fin: Promise<unknown> };
type GeneradaGuardada = { id: Bytes; enc: Bytes; ct: Bytes; recibida: number };

export type Fase = 'nuevo' | 'esperando-ktel' | 'falta-huella' | 'listo';

export type Evento =
  | { t: 'solicitud'; id: string }
  | { t: 'resuelta'; id: string }
  | { t: 'estado' }
  | { t: 'emparejado' }
  | { t: 'falta-huella' }
  | { t: 'generada'; id: string }
  | { t: 'aviso' }
  /** llego algo y el almacen no pudo guardarlo tras varios intentos: se perdio */
  | { t: 'no-guardado' };

/** `contestada`: ya hay una respuesta en camino, o una que no se sabe si llego; no se manda otra. */
export type ResultadoRespuesta = 'ok' | 'vencida' | 'no-esta' | 'contestada';

export type Decision = 'aprobar' | 'rechazar';

/**
 * La respuesta de una solicitud que sigue en la lista: `enviando` desde esta ventana; `sin-saber` en que quedo (la
 * manda otra ventana, o la app se cerro con el envio en camino); o `repetir-…`: fallo sin saberse si llego, y solo se
 * puede mandar otra vez la misma.
 */
export type EstadoRespuesta = 'ninguna' | 'enviando' | 'sin-saber' | `repetir-${Decision}`;

/** `incierta`: el envio fallo sin saberse si llego; sin ella, sigue en camino (o la app se cerro antes de saberlo). */
type Enviada = { id: string; hasta: number; decision: Decision; incierta: boolean };

export type Dependencias = {
  almacen: Almacen;
  credenciales: Credenciales;
  base?: string;
  reloj?: () => number;
  fetch?: typeof fetch;
  /** SOLO PARA PRUEBAS: cuanto espera `pedirPanel` el r-panel (20 s) */
  esperaPanelMs?: number;
  /** las lecturas del buzon en marcha, compartidas con el sondeo de la app: va una a la vez */
  lecturas?: Lecturas;
  /** false con la app oculta: no se empiezan lecturas del buzon */
  aLaVista?: () => boolean;
  /** exclusion con otras ventanas de la app; sin indicar, la del navegador */
  candado?: Candado | null;
};

/**
 * Las claves del almacen que son del telefono aprobador (el dueno), en el orden en que se borran: 'telAnterior' antes
 * que 'tel', o al morir la app en medio volveria una conexion que se quiso quitar.
 */
export const CLAVES_TELEFONO = ['telAnterior', 'tel', 'ktelPendiente', 'aparato', 'estado', 'generadas', 'resueltas', 'respuestasEnviadas', 'solicitudes', 'ultimoTs', 'avisosPuerta', 'equipoCache', 'puertaVista', 'leidoBuzon'] as const;

const TOPE_PENDIENTES = 20;
const TOPE_GENERADAS = 10;
const TOPE_RESUELTAS = 200;
const TOPE_AVISOS = 20;
/** el texto de un r-panel mide a lo sumo 48 000 bytes (13.3) */
const TOPE_TEXTO_PANEL = 48_000;
/** lo que se acepta de un cuerpo de `panel` antes de sellarlo (cabe de sobra en el mensaje de 65 536 bytes) */
const TOPE_CUERPO_PANEL = 40_000;
/** cuanto espera un r-panel (13.3) */
export const ESPERA_PANEL_MS = 20_000;
export const MENSAJE_SIN_RESPUESTA = 'El servidor no respondió';
/**
 * Un mensaje que no se puede guardar se salta (y se pierde) solo tras estos intentos y este tiempo desde el primer fallo:
 * un tropiezo corto del almacen no debe borrar la unica copia de una clave. Mientras tanto, los demas se guardan igual.
 */
const INTENTOS_GUARDAR = 3;
const ESPERA_GUARDAR_MS = 60_000;
const GRACIA_VENCIDA_MS = 10 * 60_000;
const VIDA_EMPAREJO_MS = 10 * 60_000;

export class ErrorTelefono extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorTelefono';
  }
}

const CANDADO_SOLICITUDES = 'santo-y-sena:telefono:solicitudes';
/** pausa entre lecturas del buzon tras un fallo de red mientras se espera un r-panel */
const PAUSA_REINTENTO_MS = 500;
/** cada cuanto mira si la app volvio a la vista */
const PAUSA_OCULTA_MS = 500;
/** lo que se le da a una lectura por encima de su espera, para que llegue la respuesta */
const MARGEN_LECTURA_MS = 2000;

/** Un acuse se repite si fallo por la red, por el ritmo o por el relevo. Con cualquier otra respuesta no sirve repetirlo. */
function seRepite(fallo: unknown): boolean {
  return fallo instanceof ErrorRelevo && (fallo.estado === 0 || fallo.estado === 429 || fallo.estado >= 500);
}

const yaPaso = (m: Marca | undefined, o: Origen): boolean => m?.epoca === o.epoca && o.n <= m.hasta;
/** El buzon de esa conexion en el relevo: sale de su llave, sea cual sea el `buzonTel` guardado. */
const idBuzon = (t: Pick<DatosTel, 'pkLecturaP256'>): string => idBuzonTelefono(t.pkLecturaP256);
const claveDe = (o: Origen): string => `${o.epoca}:${o.n}`;

/** Espera a `p`, y a lo sumo `ms`. */
async function esperar(p: Promise<unknown>, ms: number): Promise<void> {
  let reloj: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((ok) => (reloj = setTimeout(ok, ms)))]);
  clearTimeout(reloj);
}

export class Telefono {
  private readonly reloj: () => number;
  /** llavePrf en memoria solo durante el emparejamiento (para abrir K_tel sin otra huella). */
  private prfEmparejo: { llave: CryptoKey; hasta: number } | null = null;
  private cliente: ClienteRelevo | null = null;
  /** turno para lo que cambia que conexion esta guardada (ver `enTurno`) */
  private turno: Promise<unknown> = Promise.resolve();
  /** el buzon ya se registro en esta apertura de la app */
  private registrado = false;
  /** el ultimo acuse de cada buzon, hasta que se sabe que no hace falta repetirlo */
  private readonly acuses = new Map<string, Acuse>();
  /** el ultimo acuse de cada buzon que se cerro sin lograrlo, hasta que uno funcione (ver `recibir`) */
  private readonly rechazados = new Map<string, Marca & { fallo: unknown }>();
  /** cuantas veces fallo el almacen con cada mensaje (`claveDe`), y cuando fue la primera */
  private readonly intentos = new Map<string, { veces: number; desde: number }>();
  /** mensajes ya tratados en esta ventana cuya marca no subio: no se tratan ni se avisan otra vez */
  private readonly sinMarcar = new Set<string>();
  /** la ultima lectura de ese buzon dejo algo sin guardar: la siguiente falla una vez, para que quien lee haga su pausa */
  private pausa: { buzon: string; fallo: ErrorAlmacen } | null = null;
  /** r-panel que se esperan, por el `ts` del pedido */
  private tsMemoria = 0;
  private envioPanel: Promise<unknown> = Promise.resolve();
  private readonly esperasPanel = new Map<number, (r: RespuestaPanel) => void>();
  /** quienes pintan la app: reciben los eventos de las lecturas que hace `pedirPanel` por su cuenta */
  private readonly oyentes = new Set<(ev: Evento[]) => void>();
  private readonly lecturas: Lecturas;
  private readonly candado: Candado;
  /** turno para lo que cambia las listas de solicitudes y respuestas (ver `enLista`) */
  private colaLista: Promise<unknown> = Promise.resolve();
  /** ids que se estan contestando aqui, desde antes de la huella hasta que el envio termina */
  private readonly contestando = new Set<string>();

  private readonly d: Dependencias;

  constructor(d: Dependencias) {
    this.d = { ...d, almacen: vigilado(d.almacen) };
    this.reloj = d.reloj ?? (() => Date.now());
    this.lecturas = d.lecturas ?? new Lecturas();
    this.candado = d.candado === undefined ? (candadoDelNavegador() ?? SIN_CANDADO) : (d.candado ?? SIN_CANDADO);
  }

  private async datos(): Promise<DatosTel | undefined> {
    return this.d.almacen.leer<DatosTel>('tel');
  }

  private async datosSeguro(): Promise<DatosTel> {
    const t = await this.datos();
    if (!t) throw new ErrorTelefono('Este teléfono todavía no está conectado.');
    return t;
  }

  private clienteDe(t: Pick<DatosTel, 'pkLecturaP256' | 'lecturaP256'>): ClienteRelevo {
    return new ClienteRelevo({
      base: this.d.base ?? '',
      buzon: idBuzon(t),
      firmar: (m) => firmarP256(t.lecturaP256.privateKey, m),
      reloj: this.reloj,
      fetch: this.d.fetch,
    });
  }

  private relevo(t: Pick<DatosTel, 'pkLecturaP256' | 'lecturaP256'>): ClienteRelevo {
    if (!this.cliente || this.cliente.buzon !== idBuzon(t)) this.cliente = this.clienteDe(t);
    return this.cliente;
  }

  /** Registra el buzon de `t`: nombra a su agente y, mientras no haya K_tel, la sesion con la que empareja. */
  private registrar(relevo: ClienteRelevo, t: DatosTel): Promise<void> {
    return relevo.crear(t.pkLecturaP256, { agente: buzonDelAgente(t.pkAgente), ...(t.ktel ? {} : { sesion: b64u(t.idSesion) }) });
  }

  /**
   * De a uno: guardar la K_tel que llega, cancelar un intento, empezar otro y devolver el anterior leen lo guardado y
   * despues lo cambian. Cruzados podrian dejar el telefono sin la conexion nueva ni la anterior.
   */
  private enTurno<R>(f: () => Promise<R>): Promise<R> {
    const r = this.turno.then(f);
    this.turno = r.catch(() => undefined);
    return r;
  }

  /**
   * De a uno, tambien entre ventanas: lo que lee las listas de solicitudes y respuestas y despues las cambia. Nunca con
   * una espera de red dentro, ni una `enLista` dentro de otra.
   */
  private enLista<R>(f: () => Promise<R>): Promise<R> {
    const conCandado = (): Promise<R> => this.candado(CANDADO_SOLICITUDES, f);
    const r = this.colaLista.then(conCandado, conCandado);
    this.colaLista = r.catch(() => undefined);
    return r;
  }

  /** true si lo guardado sigue siendo ese intento, sin K_tel: ni cancelado ni reemplazado por otro. */
  private async sigueEnIntento(t: Pick<DatosTel, 'buzonTel'>): Promise<boolean> {
    const ahora = await this.datos();
    return !!ahora && !ahora.ktel && ahora.buzonTel === t.buzonTel;
  }

  /**
   * Borra el buzon de un emparejamiento que ya no se usa (sin relevo, queda y vence solo a los 30 dias). Nunca falla, y
   * nadie lo espera: con la red colgada no contesta.
   */
  private async borrarBuzon(t: Pick<DatosTel, 'pkLecturaP256' | 'lecturaP256'>): Promise<void> {
    try {
      await this.clienteDe(t).borrar();
    } catch {
      // sin relevo no se puede; el relevo lo borra a los 30 dias sin lectura
    }
  }

  // ---------- volver a emparejar ----------
  // Un emparejamiento anterior (con K_tel) no se borra al empezar otro: se aparta bajo 'telAnterior' y se
  // borra solo cuando llega la K_tel nueva. Si el nuevo no se confirma en 10 minutos (el codigo no
  // coincidio, se cerro la terminal...), vuelve el anterior.

  /**
   * Guarda el intento nuevo y aparta la conexion anterior. Solo dentro de `enTurno`. 'tel' se reemplaza de una vez, nunca
   * se borra antes: si la app muere entre dos escrituras, o una falla, la conexion anterior sigue en 'tel' o en
   * 'telAnterior' con el intento en 'tel', y de ahi la repone `cancelarConexion`. Devuelve el intento sin K_tel que
   * habia, si lo habia, para borrar su buzon.
   */
  private async guardarIntento(datos: DatosTel): Promise<DatosTel | undefined> {
    const t = await this.datos();
    await this.d.almacen.borrar('ktelPendiente');
    // uno a medias (sin K_tel) no se conserva; si habia uno apartado, sigue apartado
    if (t?.ktel) await this.d.almacen.guardar('telAnterior', t);
    await this.d.almacen.guardar('tel', datos);
    return t?.ktel ? undefined : t;
  }

  /**
   * Llego la K_tel nueva: el emparejamiento anterior (si lo habia) se borra con lo que recibio. Devuelve el anterior
   * para borrar su buzon fuera del turno: sin red no se frena a nadie.
   */
  private async confirmarNuevo(): Promise<DatosTel | undefined> {
    const ant = await this.d.almacen.leer<DatosTel>('telAnterior');
    if (!ant) return;
    // los avisos de la puerta y el equipo leido tambien: si quedaran, volverian a probar una puerta que es del anterior
    await this.enLista(async () => {
      for (const k of ['solicitudes', 'resueltas', 'respuestasEnviadas', 'estado', 'generadas', 'avisosPuerta', 'equipoCache', 'puertaVista']) await this.d.almacen.borrar(k);
    });
    await this.d.almacen.borrar('telAnterior');
    return ant;
  }

  /** Si el emparejamiento nuevo no se confirmo a tiempo, vuelve el anterior. */
  private async restaurarSiVencio(): Promise<void> {
    const vencido = (t: DatosTel | undefined): t is DatosTel => !!t && !t.ktel && this.reloj() > t.creado + VIDA_EMPAREJO_MS;
    // casi siempre no hay nada que hacer, y entonces no se pide turno
    if (!vencido(await this.datos())) return;
    const intento = await this.enTurno(async () => {
      const t = await this.datos();
      // si K_tel ya llego y solo falta la huella, se termina con terminarEmparejo
      if (!vencido(t) || !(await this.d.almacen.leer<DatosTel>('telAnterior')) || (await this.d.almacen.leer<KtelGuardado>('ktelPendiente'))) return null;
      await this.deshacerIntento();
      return t;
    });
    if (intento) void this.borrarBuzon(intento);
  }

  /** Quita el intento guardado y deja la conexion anterior, si la habia. Solo dentro de `enTurno` y sin K_tel. */
  private async deshacerIntento(): Promise<void> {
    const ant = await this.d.almacen.leer<DatosTel>('telAnterior');
    await this.d.almacen.borrar('ktelPendiente');
    // la anterior vuelve a su sitio antes de quitar la copia: si la app se cierra en medio, no se pierde
    if (ant) await this.d.almacen.guardar('tel', ant);
    else await this.d.almacen.borrar('tel');
    await this.d.almacen.borrar('telAnterior');
    this.prfEmparejo = null;
    this.cliente = null;
    this.registrado = false;
  }

  /**
   * Cancela un intento de conexion sin terminar (esperando al servidor, o a la huella del ultimo paso): borra sus llaves
   * y el telefono queda como antes de empezarlo; su buzon se borra aparte, sin esperarlo. Con la conexion completa, o sin
   * intento, no hace nada.
   * Si la respuesta del servidor llega a la vez, gana quien tome el turno primero: conectado del todo, o cancelado.
   * No manda nada al servidor; sin el buzon no puede entregar la K_tel y descarta el telefono que habia anotado.
   */
  async cancelarConexion(): Promise<void> {
    const intento = await this.enTurno(async () => {
      const t = await this.datos();
      if (!t || t.ktel) return null;
      await this.deshacerIntento();
      return t;
    });
    if (intento) void this.borrarBuzon(intento);
  }

  /** Si hay una conexion completa: la de ahora, o la anterior apartada mientras se hace otra. */
  async hayConexion(): Promise<boolean> {
    return !!((await this.datos())?.ktel || (await this.d.almacen.leer<DatosTel>('telAnterior')));
  }

  private async llaveAparato(): Promise<CryptoKey> {
    let k = await this.d.almacen.leer<CryptoKey>('aparato');
    if (!k) {
      k = await aesNueva();
      await this.d.almacen.guardar('aparato', k);
    }
    return k;
  }

  async fase(): Promise<Fase> {
    await this.restaurarSiVencio();
    const t = (await this.datos()) ?? (await this.reponerAnterior());
    if (!t) return 'nuevo';
    if (t.ktel) return 'listo';
    if (await this.d.almacen.leer<KtelGuardado>('ktelPendiente')) return 'falta-huella';
    return 'esperando-ktel';
  }

  /** Una version anterior podia dejar la conexion apartada y nada en su sitio: vuelve. */
  private async reponerAnterior(): Promise<DatosTel | undefined> {
    if (!(await this.d.almacen.leer<DatosTel>('telAnterior'))) return undefined;
    return this.enTurno(async () => {
      if (!(await this.datos()) && (await this.d.almacen.leer<DatosTel>('telAnterior'))) await this.deshacerIntento();
      return this.datos();
    });
  }

  async datosPublicos(): Promise<{ idTel: string | null; buzonTel: string } | null> {
    const t = await this.datos();
    return t ? { idTel: t.idTel, buzonTel: t.buzonTel } : null;
  }

  /** Si este telefono ya vio la puerta configurada: entonces «Mi negocio» tiene su pestana. */
  async puertaVista(): Promise<boolean> {
    if ((await this.d.almacen.leer<boolean>('puertaVista')) === true) return true;
    // un aviso guardado de antes, o un equipo leido con alguien dentro, tambien prueban que hay puerta
    if ((await this.avisosPuerta()).length === 0 && !(await this.equipoCache())?.personas.length) return false;
    await this.anotarPuerta();
    return true;
  }

  async anotarPuerta(): Promise<void> {
    await this.d.almacen.guardar('puertaVista', true);
  }

  /** Borra todo lo de este telefono; su buzon en el relevo, aparte y si se puede. */
  async olvidar(): Promise<void> {
    const buzones = await this.enTurno(async () => {
      const b = [await this.datos(), await this.d.almacen.leer<DatosTel>('telAnterior')];
      this.prfEmparejo = null;
      this.cliente = null;
      this.registrado = false;
      // solo lo suyo: el modo miembro ('miembro', 'miembroAlta') es de otra parte de la app y queda
      await this.enLista(async () => {
        for (const k of CLAVES_TELEFONO) await this.d.almacen.borrar(k);
      });
      return b;
    });
    for (const t of buzones) if (t) void this.borrarBuzon(t);
  }

  /**
   * Emparejar (11.4 paso 2): passkey con PRF (una huella), llaves, buzon y mensaje al agente.
   * Devuelve el codigo de 6 digitos que la persona escribe en la terminal.
   */
  async emparejar(e: Enlace, nombre: string): Promise<{ codigo: string }> {
    const pk = await crearPasskey(this.d.credenciales, { userId: azar(16), nombre, challenge: azar(32) });
    const llavePrf = await llavePrfDe(pk.prf);
    pk.prf.fill(0);

    const lecturaP256 = await p256Nueva();
    const pkLecturaP256 = await publicaP256(lecturaP256.publicKey);
    const lx = await x25519Nueva();
    const en = await x25519Nueva();
    const aparato = await this.llaveAparato();
    const datos: DatosTel = {
      version: 1,
      credId: pk.credId,
      buzonTel: idBuzonTelefono(pkLecturaP256),
      pkAgente: e.pkAgente,
      idSesion: e.idSesion,
      idTel: null,
      lecturaP256,
      pkLecturaP256,
      lecturaX25519: await cifrarAes(aparato, lx.ikm),
      pkLecturaX25519: lx.publica,
      entrega: await cifrarAes(llavePrf, en.ikm),
      pkEntregaX25519: en.publica,
      ktel: null,
      creado: this.reloj(),
    };
    lx.ikm.fill(0);
    en.ikm.fill(0);

    const transcripcion = transcripcionEmparejar({
      idSesion: e.idSesion,
      pkAgente: e.pkAgente,
      spki: pk.spki,
      credId: pk.credId,
      pkLecturaX25519: datos.pkLecturaX25519,
      pkLecturaP256,
      pkEntregaX25519: datos.pkEntregaX25519,
    });
    const mac = macEmparejar(e.secreto, transcripcion);
    const codigo = codigoEmparejar(e.secreto, transcripcion);

    const relevo = this.clienteDe(datos);
    await this.registrar(relevo, datos);
    // lo de un emparejamiento anterior se aparta (no se borra) solo con la passkey y el buzon nuevos ya creados:
    // si algo fallo antes (la red, un tope del relevo), el anterior sigue intacto
    const aMedias = await this.enTurno(async () => {
      const previo = await this.guardarIntento(datos);
      this.cliente = relevo;
      this.registrado = true;
      this.prfEmparejo = { llave: llavePrf, hasta: this.reloj() + VIDA_EMPAREJO_MS };
      return previo;
    });
    if (aMedias) void this.borrarBuzon(aMedias);
    await this.mandarAlAgente(datos, 'emparejar', armarEmparejar({
      idSesion: e.idSesion,
      spki: pk.spki,
      credId: pk.credId,
      pkLecturaX25519: datos.pkLecturaX25519,
      pkLecturaP256,
      pkEntregaX25519: datos.pkEntregaX25519,
      buzonTel: datos.buzonTel,
      mac,
    }));
    return { codigo };
  }

  /**
   * Sella el JSON para el agente (modo base, info por tipo) y lo deja en su buzon: {"t","enc","ct"} (11.8). Si el relevo
   * no reconoce al telefono (perdio su buzon, o no sabe de que agente es), lo registra y repite una vez.
   */
  private async mandarAlAgente(t: DatosTel, tipo: string, json: string): Promise<void> {
    const { enc, ct } = await hpkeSellar(t.pkAgente, infoRelevo(tipo), new Uint8Array(0), utf8(json));
    const relevo = this.relevo(t);
    const buzon = buzonDelAgente(t.pkAgente);
    const cuerpo = { t: tipo, enc: b64u(enc), ct: b64u(ct) };
    try {
      return await relevo.dejar(buzon, cuerpo);
    } catch (rechazo) {
      if (!(rechazo instanceof ErrorRelevo) || (rechazo.estado !== 401 && rechazo.estado !== 403)) throw rechazo;
      try {
        await this.registrar(relevo, t);
      } catch (e) {
        // el mensaje seguro no llego: un corte en el alta no puede hacerlo pasar por dudoso (`quizaLlego`). Del alta solo
        // se cuenta lo que le dice a la persona que hacer
        throw e instanceof ErrorRelevo && (e.estado === 403 || e.estado === 426) ? e : rechazo;
      }
    }
    await relevo.dejar(buzon, cuerpo);
  }

  private async parLectura(t: DatosTel): Promise<CryptoKeyPair> {
    const ikm = await descifrarAes(await this.llaveAparato(), t.lecturaX25519);
    try {
      return await parX25519(ikm);
    } finally {
      ikm.fill(0);
    }
  }

  private async parEntrega(t: DatosTel, llavePrf: CryptoKey): Promise<CryptoKeyPair> {
    const ikm = await descifrarAes(llavePrf, t.entrega);
    try {
      return await parX25519(ikm);
    } finally {
      ikm.fill(0);
    }
  }

  // ---------- buzon ----------

  private async marcaDe(buzon: string): Promise<Marca | undefined> {
    return (await this.d.almacen.leer<Record<string, Marca>>('leidoBuzon'))?.[buzon];
  }

  /**
   * Cambia la marca de un buzon y quita las de buzones que ya no son de este telefono. No escribe si el propio ya no lo es.
   * Solo dentro de `enLista`.
   */
  private async cambiarMarca(buzon: string, f: (m: Marca | undefined) => Marca | undefined): Promise<void> {
    const vivos = [await this.datos(), await this.d.almacen.leer<DatosTel>('telAnterior')].map((t) => t && idBuzon(t));
    if (!vivos.includes(buzon)) return;
    const marcas = (await this.d.almacen.leer<Record<string, Marca>>('leidoBuzon')) ?? {};
    const m = f(marcas[buzon]);
    const quedan = Object.entries(marcas).filter(([b]) => b !== buzon && vivos.includes(b));
    await this.d.almacen.guardar('leidoBuzon', Object.fromEntries(m ? [...quedan, [buzon, m]] : quedan));
  }

  /** Manda el acuse sin esperarlo. Si falla se recuerda, y lo trata la lectura siguiente (`cerrarAcuse`). */
  private acusar(t: DatosTel, epoca: string, hasta: number): Acuse {
    const a: Acuse = { epoca, hasta, fin: this.relevo(t).acusar(epoca, hasta).then(() => null, (e: unknown) => e) };
    this.acuses.set(idBuzon(t), a);
    return a;
  }

  /**
   * Espera el acuse pendiente de ese buzon y, si fallo por algo pasajero, lo repite una vez; lanza si vuelve a fallar.
   * Cualquier otro rechazo lo cierra y deja leer (lo nuevo siempre entra), pero se recuerda.
   */
  private async cerrarAcuse(t: DatosTel): Promise<void> {
    const buzon = idBuzon(t);
    let a = this.acuses.get(buzon);
    if (!a) return;
    let fallo = await a.fin;
    if (seRepite(fallo)) {
      a = this.acusar(t, a.epoca, a.hasta);
      fallo = await a.fin;
      if (seRepite(fallo)) throw fallo;
    }
    if (this.acuses.get(buzon) === a) this.acuses.delete(buzon);
    if (fallo) this.rechazados.set(buzon, { epoca: a.epoca, hasta: a.hasta, fallo });
    else this.rechazados.delete(buzon);
    // el relevo no conoce el buzon: se registra en esta misma lectura
    if (fallo instanceof ErrorRelevo && fallo.estado === 401) this.registrado = false;
  }

  /**
   * Lee el buzon (sondeo largo de `espera` s), procesa lo que llegue y despues lo acusa: el relevo no borra nada que no
   * este ya guardado aqui. Lo que se lee repetido no se procesa otra vez.
   * Si el almacen falla con un mensaje, los demas se guardan y se muestran igual, pero desde ese no se marca ni se acusa:
   * la lectura siguiente falla sin preguntar nada, y la otra lo vuelve a traer.
   */
  async recibir(espera: number): Promise<Evento[]> {
    await this.restaurarSiVencio();
    const t = await this.datosSeguro();
    const buzon = idBuzon(t);
    const { pausa } = this;
    this.pausa = null;
    if (pausa?.buzon === buzon) throw pausa.fallo;
    await this.cerrarAcuse(t);
    // la primera lectura de cada apertura vuelve a registrar el buzon (idempotente): el relevo borra los
    // que su dueno no lee en 30 dias
    if (!this.registrado) {
      try {
        await this.registrar(this.relevo(t), t);
        this.registrado = true;
      } catch (e) {
        // 429: su agente todavia no lo puso en la lista y no tiene lugar para otro. El buzon puede estar ahi igual: se
        // lee, y el alta se repite en la lectura siguiente
        if (!(e instanceof ErrorRelevo) || e.estado !== 429) throw e;
      }
    }
    const previa = await this.marcaDe(buzon);
    let lectura: Lectura;
    try {
      lectura = await this.relevo(t).recibir(espera);
    } catch (e) {
      // 401: el relevo no conoce el buzon (vencio o perdio sus datos); se registra en la proxima vuelta
      if (e instanceof ErrorRelevo && e.estado === 401) this.registrado = false;
      throw e;
    }
    const { epoca, mensajes } = lectura;
    if (mensajes.length === 0) return [];
    // lo recibido, nunca la marca: el relevo rechaza un `n` que todavia no dio
    const ultimo = Math.max(...mensajes.map((m) => m.n));
    // todo por debajo de la marca que habia antes de preguntar: la numeracion retrocedio (el relevo volvio a una copia de
    // su archivo) y son mensajes nuevos. Se empieza de cero, salvo que otra ventana ya haya movido la marca
    if (previa?.epoca === epoca && ultimo < previa.hasta) {
      await this.enLista(() => this.cambiarMarca(buzon, (m) => (m?.epoca === epoca && m.hasta === previa.hasta ? undefined : m)));
      this.intentos.clear();
      this.sinMarcar.clear();
    }
    const eventos: Evento[] = [];
    let hayNuevo = false;
    let fallo: ErrorAlmacen | undefined;
    let acusable = 0;
    for (const { n, cuerpo } of mensajes) {
      const h = await this.tratar(cuerpo, t, { buzon, epoca, n }, !fallo);
      if (h.ev) eventos.push(h.ev);
      if (h.nuevo) hayNuevo = true;
      // otra conexion en su sitio: lo que falta espera en el relevo por si esta vuelve
      if (h.otraConexion) return eventos;
      fallo ??= h.fallo;
      if (!fallo) acusable = Math.max(acusable, n);
    }
    if (acusable > 0) this.acusar(t, epoca, acusable);
    if (fallo) {
      this.pausa = { buzon, fallo };
      return eventos;
    }
    // solo vino lo ya visto, y el relevo (o algo en medio) ya habia rechazado acusarlo: volveria a entregarlo al
    // instante una y otra vez. Cuenta como lectura fallida, para que quien lee haga su pausa
    const r = this.rechazados.get(buzon);
    if (!hayNuevo && r?.epoca === epoca && ultimo <= r.hasta) throw r.fallo;
    return eventos;
  }

  /**
   * Un mensaje del lote, de punta a punta. Lo que cambia las listas va en una misma `enLista` con mirar la marca y subirla:
   * dos ventanas que leen el mismo lote no se pisan ni lo guardan dos veces. Descifrar queda fuera del turno.
   * Sin `marcar` (uno anterior del lote no se pudo guardar), se trata igual pero la marca no lo pasa.
   */
  private async tratar(cuerpo: unknown, t: DatosTel, origen: Origen, marcar: boolean): Promise<Hecho> {
    const clave = claveDe(origen);
    const tratado = this.sinMarcar.has(clave);
    let ev: Evento | null = null;
    const m = leerMensajeEntrante(cuerpo);
    // un estado se vuelve a guardar siempre: uno anterior del lote, reintentado, pudo quedar encima
    const hecho = tratado && m?.t !== 'estado';
    let guardado = hecho;
    const pasar = (cambio: Cambio): Promise<boolean> =>
      this.enLista(async () => {
        const ahora = await this.datos();
        if (!ahora || idBuzon(ahora) !== origen.buzon) return false;
        if (!yaPaso(await this.marcaDe(origen.buzon), origen)) {
          if (typeof cambio === 'function') ev = await this.siSirve(cambio);
          guardado = true;
          if (!marcar) {
            this.sinMarcar.add(clave);
            return true;
          }
          const { epoca, n } = origen;
          await this.cambiarMarca(origen.buzon, (m) => ({ epoca, hasta: m?.epoca === epoca ? Math.max(m.hasta, n) : n }));
        }
        this.sinMarcar.delete(clave);
        this.intentos.delete(clave);
        return true;
      });
    try {
      const visto = yaPaso(await this.marcaDe(origen.buzon), origen);
      // un r-panel pasa siempre: la marca pudo subirla otra ventana, y quien lo espera puede estar en esta
      if (visto && m?.t !== 'r-panel') return { ev, nuevo: false };
      const cambio = m && !hecho ? await this.siSirve(() => this.procesar(m, t, origen)) : null;
      if (typeof cambio !== 'function') {
        ev = cambio;
        // K_tel ya quedo guardada, o no habia nada que guardar: lo que falle desde aqui es solo la marca
        guardado = true;
      }
      const sigue = await pasar(cambio);
      return { ev, nuevo: !visto && !tratado, otraConexion: !sigue };
    } catch (e) {
      if (!(e instanceof ErrorAlmacen)) throw e;
      const previos = this.intentos.get(clave);
      const veces = (previos?.veces ?? 0) + 1;
      const desde = previos?.desde ?? this.reloj();
      this.intentos.set(clave, { veces, desde });
      if (guardado) this.sinMarcar.add(clave);
      // ya guardado y sin poder marcarlo no se pierde nada: un acuse sin marca solo puede repetirlo, y no hace falta el minuto
      const bastante = veces >= INTENTOS_GUARDAR && (guardado || this.reloj() - desde >= ESPERA_GUARDAR_MS);
      if (!bastante) return { ev, nuevo: !tratado, fallo: e };
      // se pasa de largo, o llenaria el buzon para siempre
      // un estado que ya se habia guardado y se vuelve a tratar no se perdio
      if (!guardado && !tratado) ev = { t: 'no-guardado' };
      this.sinMarcar.add(clave);
      await pasar(null).catch(() => undefined);
      return { ev, nuevo: !tratado };
    }
  }

  /** Lo que da `f`, o null si el mensaje no sirve: uno que no abre se descarta sin mostrarlo (11.5). */
  private async siSirve<T>(f: () => Promise<T>): Promise<T | null> {
    try {
      return await f();
    } catch (e) {
      if (e instanceof ErrorAlmacen) throw e;
      return null;
    }
  }

  /**
   * Abre un mensaje y dice que cambia en lo guardado. `t`: la conexion con la que se leyo. Algo que ya estaba en su lista
   * da su evento igual: llega aqui solo si su marca no subio, y la pantalla pudo no enterarse.
   */
  private async procesar(m: MensajeEntrante, t: DatosTel, origen: Origen): Promise<Cambio> {
    const vacio = new Uint8Array(0);
    switch (m.t) {
      case 'solicitud': {
        const canonica = await hpkeAbrirAuth(await this.parLectura(t), t.pkAgente, m.enc, infoRelevo('solicitud'), vacio, m.ct);
        const solicitud = decodificarSolicitud(canonica);
        const id = b64u(solicitud.id);
        return async () => {
          // una que ya se aprobo, rechazo o resolvio no se vuelve a mostrar (el relevo puede repetirla)
          if (await this.yaResuelta(id)) return null;
          const lista = await this.listaCruda();
          if (!lista.some((p) => p.id === id)) {
            await this.d.almacen.guardar('solicitudes', [...lista, { id, canonica, recibida: this.reloj() }].slice(-TOPE_PENDIENTES));
          }
          return { t: 'solicitud', id };
        };
      }
      case 'resuelta': {
        const id = b64u(m.id);
        return async () => {
          const p = (await this.listaCruda()).find((x) => x.id === id);
          let vence = this.reloj() + VIGENCIA_LOCAL_MS;
          try {
            if (p) vence = decodificarSolicitud(p.canonica).vence;
          } catch {
            // se valido al llegar
          }
          await this.anotarResuelta(id, vence);
          await this.quitar(id);
          return { t: 'resuelta', id };
        };
      }
      case 'estado': {
        const texto = await hpkeAbrirAuth(await this.parLectura(t), t.pkAgente, m.enc, infoRelevo('estado'), vacio, m.ct);
        const e = leerEstado(new TextDecoder('utf-8', { fatal: true }).decode(texto));
        if (!e) return null;
        return async () => {
          await this.d.almacen.guardar('estado', { ...e, recibido: this.reloj() });
          return { t: 'estado' };
        };
      }
      case 'ktel': {
        if (t.ktel || b64u(m.sesion) !== b64u(t.idSesion)) return null;
        const g: KtelGuardado = { sesion: m.sesion, idTel: m.idTel, enc: m.enc, ct: m.ct };
        const p = this.prfEmparejo;
        if (p && this.reloj() <= p.hasta) {
          if (!(await this.guardarKtel(t, g, p.llave))) return null;
          this.prfEmparejo = null;
          return { t: 'emparejado' };
        }
        const anotada = await this.enTurno(async () => {
          if (!(await this.sigueEnIntento(t))) return false;
          await this.d.almacen.guardar('ktelPendiente', g);
          return true;
        });
        return anotada ? { t: 'falta-huella' } : null;
      }
      case 'r-panel': {
        // sellado por el agente del enlace; lo que no abre, o no es de un pedido en espera, se descarta
        const texto = await hpkeAbrirAuth(await this.parLectura(t), t.pkAgente, m.enc, infoRelevo('r-panel'), vacio, m.ct);
        if (texto.length > TOPE_TEXTO_PANEL) return null;
        const r = leerRPanel(new TextDecoder('utf-8', { fatal: true }).decode(texto));
        if (!r) return null;
        const espera = this.esperasPanel.get(r.ts);
        if (!espera) return null;
        this.esperasPanel.delete(r.ts);
        espera(r.res);
        return null;
      }
      case 'aviso': {
        const texto = await hpkeAbrirAuth(await this.parLectura(t), t.pkAgente, m.enc, infoRelevo('aviso'), vacio, m.ct);
        const a = leerAviso(new TextDecoder('utf-8', { fatal: true }).decode(texto));
        if (!a) return null;
        const de = claveDe(origen);
        return async () => {
          // antes que el aviso: si esto falla, el aviso no queda a medias
          await this.anotarPuerta();
          const lista = (await this.d.almacen.leer<AvisoGuardado[]>('avisosPuerta')) ?? [];
          // con la hora: un relevo que vuelve a una copia puede repetir el numero con otro aviso
          if (!lista.some((x) => x.de === de && x.hora === a.hora)) {
            await this.d.almacen.guardar('avisosPuerta', [...lista, { ...a, recibido: this.reloj(), de }].slice(-TOPE_AVISOS));
          }
          return { t: 'aviso' };
        };
      }
      case 'generada': {
        const id = b64u(m.id);
        return async () => {
          const lista = (await this.d.almacen.leer<GeneradaGuardada[]>('generadas')) ?? [];
          if (!lista.some((g) => b64u(g.id) === id)) {
            await this.d.almacen.guardar('generadas', [...lista, { id: m.id, enc: m.enc, ct: m.ct, recibida: this.reloj() }].slice(-TOPE_GENERADAS));
          }
          return { t: 'generada', id };
        };
      }
    }
  }

  /**
   * Abre K_tel con la llave de entrega (11.4 paso 4) y la guarda solo bajo llavePrf. El info lleva
   * idSesion ‖ idTel: si el relevo cambia el idTel del mensaje, no abre. false si mientras tanto el intento se cancelo.
   */
  private async guardarKtel(t: DatosTel, g: KtelGuardado, llavePrf: CryptoKey): Promise<boolean> {
    const par = await this.parEntrega(t, llavePrf);
    const info = infoRelevo('ktel', concatenar(t.idSesion, utf8(g.idTel)));
    const ktel = await hpkeAbrirAuth(par, t.pkAgente, g.enc, info, new Uint8Array(0), g.ct);
    try {
      if (ktel.length !== 32) throw new ErrorTelefono('No se pudo guardar tu llave: lo que mandó tu servidor no es válido.');
      const nuevo: DatosTel = { ...t, idTel: g.idTel, ktel: await cifrarAes(llavePrf, ktel) };
      const hecho = await this.enTurno(async () => {
        if (!(await this.sigueEnIntento(t))) return null;
        await this.d.almacen.guardar('tel', nuevo);
        await this.d.almacen.borrar('ktelPendiente');
        return { anterior: await this.confirmarNuevo() };
      });
      if (hecho?.anterior) void this.borrarBuzon(hecho.anterior);
      return !!hecho;
    } finally {
      ktel.fill(0);
    }
  }

  /** Si K_tel llego cuando ya no habia llavePrf en memoria: una huella para terminar de emparejar. */
  async terminarEmparejo(): Promise<void> {
    const t = await this.datosSeguro();
    const g = await this.d.almacen.leer<KtelGuardado>('ktelPendiente');
    if (!g) return;
    const { prf } = await afirmar(this.d.credenciales, t.credId, azar(32));
    if (!prf) throw new ErrorPasskey('sin-prf', AVISO_SIN_PRF);
    const llave = await llavePrfDe(prf);
    prf.fill(0);
    if (!(await this.guardarKtel(t, g, llave))) throw new ErrorTelefono('Este intento de conexión ya se canceló.');
  }

  // ---------- solicitudes ----------

  private async listaCruda(): Promise<Array<{ id: string; canonica: Bytes; recibida: number }>> {
    return (await this.d.almacen.leer<Array<{ id: string; canonica: Bytes; recibida: number }>>('solicitudes')) ?? [];
  }

  /** ids ya respondidos o resueltos, hasta que vencen (mas la gracia). */
  private async resueltas(): Promise<Array<{ id: string; hasta: number }>> {
    const ahora = this.reloj();
    return ((await this.d.almacen.leer<Array<{ id: string; hasta: number }>>('resueltas')) ?? []).filter((r) => r.hasta >= ahora);
  }

  private async yaResuelta(id: string): Promise<boolean> {
    return (await this.resueltas()).some((r) => r.id === id);
  }

  private async anotarResuelta(id: string, vence: number): Promise<void> {
    const lista = (await this.resueltas()).filter((r) => r.id !== id);
    lista.push({ id, hasta: vence + GRACIA_VENCIDA_MS });
    await this.d.almacen.guardar('resueltas', lista.slice(-TOPE_RESUELTAS));
  }

  private async quitar(id: string): Promise<void> {
    const lista = await this.listaCruda();
    const resto = lista.filter((p) => p.id !== id);
    if (resto.length !== lista.length) await this.d.almacen.guardar('solicitudes', resto);
  }

  /** Pendientes, de la mas nueva a la mas vieja. Las vencidas hace mucho se olvidan. */
  async solicitudes(): Promise<Pendiente[]> {
    const ahora = this.reloj();
    const lista = await this.listaCruda();
    const salida: Pendiente[] = [];
    const viejas = new Set<string>();
    for (const p of lista) {
      try {
        const s = decodificarSolicitud(p.canonica);
        if (ahora > s.vence + GRACIA_VENCIDA_MS) viejas.add(p.id);
        else salida.push({ ...p, solicitud: s });
      } catch {
        // no deberia pasar: se valido al llegar
        viejas.add(p.id);
      }
    }
    // se vuelve a leer dentro del turno: pudo llegar otra
    if (viejas.size > 0) {
      await this.enLista(async () => this.d.almacen.guardar('solicitudes', (await this.listaCruda()).filter((p) => !viejas.has(p.id))));
    }
    return salida.reverse();
  }

  async solicitud(id: string): Promise<Pendiente | null> {
    return (await this.solicitudes()).find((p) => p.id === id) ?? null;
  }

  /** «Quitar de la lista»: solo una ya vencida; se anota como resuelta para que el relevo no la devuelva. */
  async quitarVencida(id: string): Promise<boolean> {
    const p = await this.solicitud(id);
    if (!p || this.contestando.has(id) || vigencia(p.solicitud, this.reloj()).viva) return false;
    await this.enLista(() => this.cerrar(id, p.solicitud.vence));
    return true;
  }

  // ---------- una sola respuesta por solicitud ----------
  // El agente toma la primera que llega: si salieran dos distintas, la pantalla diria una cosa y el servidor haria otra.
  // Aqui dentro lo impide `contestando`. Entre ventanas, y si la app se recarga con el envio en camino, lo impide
  // 'respuestasEnviadas': se anota justo antes de enviar y solo se borra si es seguro que no llego. Si no se sabe, queda
  // con su decision y solo se puede repetir esa: la misma dos veces no hace dano, la contraria mostraria algo falso.

  private async enviadas(): Promise<Enviada[]> {
    const ahora = this.reloj();
    return ((await this.d.almacen.leer<Enviada[]>('respuestasEnviadas')) ?? []).filter((r) => r.hasta >= ahora);
  }

  private async enviada(id: string): Promise<Enviada | undefined> {
    return (await this.enviadas()).find((r) => r.id === id);
  }

  /** Si con lo ya enviado de una solicitud todavia se puede mandar `decision`. */
  private static cabe(previa: Enviada | undefined, decision: Decision): boolean {
    return !previa || (previa.incierta && previa.decision === decision);
  }

  async respuestaDe(id: string): Promise<EstadoRespuesta> {
    if (this.contestando.has(id)) return 'enviando';
    const e = await this.enviada(id);
    if (!e) return 'ninguna';
    return e.incierta ? `repetir-${e.decision}` : 'sin-saber';
  }

  /** Corre `f`, que contesta `id` con `decision`, si no hay otra respuesta suya en marcha ni una enviada que lo impida. */
  private async unaSola(id: string, decision: Decision, f: () => Promise<ResultadoRespuesta>): Promise<ResultadoRespuesta> {
    if (this.contestando.has(id)) return 'contestada';
    this.contestando.add(id);
    try {
      return Telefono.cabe(await this.enviada(id), decision) ? await f() : 'contestada';
    } finally {
      this.contestando.delete(id);
    }
  }

  /**
   * La unica salida de una respuesta. Si salio, no se contesta mas; si es seguro que no llego, se puede contestar
   * cualquier cosa; si no se sabe, solo lo mismo.
   */
  private async responder(t: DatosTel, p: Pendiente, decision: Decision, json: string): Promise<ResultadoRespuesta> {
    const { id } = p;
    const { vence } = p.solicitud;
    const marca = { id, hasta: vence + GRACIA_VENCIDA_MS, decision };
    // ya hubo un envio incierto: lo que pase con este no quita esa duda
    let repetida = false;
    const turno = await this.enLista(async (): Promise<ResultadoRespuesta> => {
      // pudo contestarse en otra ventana, o resolverse, mientras se ponia la huella
      if (await this.yaResuelta(id)) return 'no-esta';
      const previa = await this.enviada(id);
      if (!Telefono.cabe(previa, decision)) return 'contestada';
      repetida = previa !== undefined;
      await this.anotarEnviada({ ...marca, incierta: false });
      return 'ok';
    });
    if (turno !== 'ok') return turno;
    try {
      await this.mandarAlAgente(t, 'respuesta', json);
    } catch (e) {
      // un fallo que no es del relevo ocurrio antes de enviar nada
      const incierta = repetida || (e instanceof ErrorRelevo && e.quizaLlego);
      await this.enLista(() => (incierta ? this.anotarEnviada({ ...marca, incierta }) : this.soltarEnviada(id))).catch(() => undefined);
      throw e;
    }
    try {
      await this.enLista(() => this.cerrar(id, vence));
    } catch {
      // la respuesta ya salio: sigue anotada como enviada y no se contesta otra vez
    }
    return 'ok';
  }

  private async anotarEnviada(e: Enviada): Promise<void> {
    await this.d.almacen.guardar('respuestasEnviadas', [...(await this.enviadas()).filter((r) => r.id !== e.id), e]);
  }

  private async soltarEnviada(id: string): Promise<void> {
    await this.d.almacen.guardar('respuestasEnviadas', (await this.enviadas()).filter((r) => r.id !== id));
  }

  /** La solicitud termino: fuera de la lista, y no vuelve aunque el relevo la repita. Solo dentro de `enLista`. */
  private async cerrar(id: string, vence: number): Promise<void> {
    await this.anotarResuelta(id, vence);
    await this.quitar(id);
    await this.soltarEnviada(id);
  }

  /** Aprobar (11.6): una huella con PRF; en desbloquear, K_tel sellada para pk_efimera. */
  aprobar(id: string): Promise<ResultadoRespuesta> {
    return this.unaSola(id, 'aprobar', () => this.mandarAprobacion(id));
  }

  private async mandarAprobacion(id: string): Promise<ResultadoRespuesta> {
    const t = await this.datosSeguro();
    if (!t.ktel) throw new ErrorTelefono('Este teléfono todavía no terminó de conectarse.');
    const p = await this.solicitud(id);
    if (!p) return 'no-esta';
    const s = p.solicitud;
    if (!vigencia(s, this.reloj()).viva) return 'vencida';
    // lo que el dueno ve es lo que se aplica: una forma que no se entiende no se aprueba
    if (!textoSolicitud(s).entendida) throw new ErrorTelefono('Este teléfono no entiende esta solicitud, así que no la puede aprobar. Toca «No fui yo».');
    const reto = retoDeCanonica(p.canonica);
    const { asercion, prf } = await afirmar(this.d.credenciales, t.credId, reto);

    let ktel: { enc: Bytes; ct: Bytes } | undefined;
    if (s.tipo === 'desbloquear') {
      if (!prf) throw new ErrorPasskey('sin-prf', AVISO_SIN_PRF);
      const llave = await llavePrfDe(prf);
      prf.fill(0);
      const k = await descifrarAes(llave, t.ktel);
      try {
        ktel = await hpkeSellar(s.pkEfimera, concatenar(utf8('SyS v1 desbloqueo'), s.id), new Uint8Array(0), k);
      } finally {
        k.fill(0);
      }
    } else {
      prf?.fill(0);
    }
    // la huella pudo tardar: si vencio en el medio, no se manda
    if (!vigencia(s, this.reloj()).viva) return 'vencida';
    return this.responder(t, p, 'aprobar', armarRespuestaAprobar({ id: s.id, asercion, ktel }));
  }

  /** Rechazar no cuesta huella: firma de la llave de lectura sobre el challenge. */
  rechazar(id: string): Promise<ResultadoRespuesta> {
    return this.unaSola(id, 'rechazar', () => this.mandarRechazo(id));
  }

  private async mandarRechazo(id: string): Promise<ResultadoRespuesta> {
    const t = await this.datosSeguro();
    const p = await this.solicitud(id);
    if (!p) return 'no-esta';
    // vencida ya no se contesta: se queda en la lista para verla y quitarla
    if (!vigencia(p.solicitud, this.reloj()).viva) return 'vencida';
    const firmaLectura = await firmarP256(t.lecturaP256.privateKey, retoDeCanonica(p.canonica));
    return this.responder(t, p, 'rechazar', armarRespuestaRechazar({ id: p.solicitud.id, firmaLectura }));
  }

  // ---------- control y estado ----------

  /** El `ts` de lo que firma la llave de lectura: creciente (11.8), compartido por bloquear, revocar y panel. */
  private async siguienteTs(): Promise<number> {
    const ultimo = (await this.d.almacen.leer<number>('ultimoTs')) ?? 0;
    const ts = Math.max(this.reloj(), ultimo + 1, this.tsMemoria + 1);
    this.tsMemoria = ts;
    await this.d.almacen.guardar('ultimoTs', ts);
    return ts;
  }

  private async control(tipo: TipoControl, alias: string): Promise<void> {
    const t = await this.datosSeguro();
    const ts = await this.siguienteTs();
    const firma = await firmarP256(t.lecturaP256.privateKey, bytesControl(tipo, alias, ts));
    await this.mandarAlAgente(t, tipo, armarControl(tipo, alias, ts, firma));
  }

  // ---------- panel del dueno (13.3) ----------

  /**
   * Pide una operacion del panel al agente: firma con la llave de lectura (sin huella), sella, deja en el buzon del
   * agente y espera el r-panel con el mismo `ts` (20 s). Devuelve `datos`; si el agente contesta que no, lanza
   * ErrorTelefono con su mensaje. El cuerpo se arma de inmediato: quien llama puede borrar su copia de una clave al volver.
   */
  async pedirPanel(op: string, args: Record<string, unknown> = {}, o: { esperaMs?: number } = {}): Promise<unknown> {
    if (Object.hasOwn(args, 'op')) throw new ErrorTelefono('Pedido inválido');
    const cuerpo = JSON.stringify({ op, ...args });
    if (utf8(cuerpo).length > TOPE_CUERPO_PANEL) throw new ErrorTelefono('Eso es demasiado grande para mandarlo.');
    const t = await this.datosSeguro();
    if (!t.ktel) throw new ErrorTelefono('Este teléfono todavía no terminó de conectarse.');
    const esperaMs = o.esperaMs ?? this.d.esperaPanelMs ?? ESPERA_PANEL_MS;

    // de uno en uno: el agente descarta un `ts` que no supere al ultimo que acepto
    let ts = 0;
    let respuesta!: Promise<RespuestaPanel>;
    const enviar = async (): Promise<void> => {
      ts = await this.siguienteTs();
      const firma = await firmarP256(t.lecturaP256.privateKey, bytesPanel(ts, cuerpo));
      respuesta = new Promise<RespuestaPanel>((ok) => this.esperasPanel.set(ts, ok));
      await this.mandarAlAgente(t, 'panel', JSON.stringify({ t: 'panel', ts, cuerpo, firmaLectura: b64u(firma) }));
    };
    const turno = this.envioPanel.then(enviar, enviar);
    this.envioPanel = turno.catch(() => undefined);
    try {
      await turno;
    } catch (e) {
      this.esperasPanel.delete(ts);
      throw e;
    }

    let res: RespuestaPanel | undefined;
    void respuesta.then((r) => {
      res = r;
    });
    const fin = this.reloj() + esperaMs;
    try {
      // espera la lectura del buzon que este en marcha (la del sondeo) y, si no hay, empieza una; lo demas que caiga en
      // las suyas (solicitud, resuelta, generada, aviso) se reparte a quien pinta la app. Ninguna se corta
      let estuvoOculta = false;
      while (res === undefined) {
        if (!this.lecturas.hayEnMarcha && this.d.aLaVista?.() === false) {
          estuvoOculta = true;
          await esperar(respuesta, PAUSA_OCULTA_MS);
          continue;
        }
        const resto = fin - this.reloj();
        // la respuesta pudo llegar al buzon con la app oculta: al volver se lee una vez aunque el plazo haya pasado
        if (resto <= 0 && !estuvoOculta) break;
        estuvoOculta = false;
        let falla = false;
        if (!this.lecturas.hayEnMarcha) {
          const lectura = this.recibir(Math.min(25, Math.max(1, Math.ceil(resto / 1000)))).then((ev) => {
            if (ev.length > 0) this.emitir(ev);
          });
          this.lecturas.anotar(lectura).catch(() => (falla = true));
        }
        await esperar(Promise.race([respuesta, this.lecturas.libre()]), Math.max(1000, resto) + MARGEN_LECTURA_MS);
        // un fallo de red no aborta un pedido que ya se envio: se reintenta hasta el plazo
        if (falla && res === undefined) await esperar(respuesta, Math.max(0, Math.min(PAUSA_REINTENTO_MS, fin - this.reloj())));
      }
    } finally {
      this.esperasPanel.delete(ts);
    }
    const r = res as RespuestaPanel | undefined;
    if (!r) throw new ErrorTelefono(MENSAJE_SIN_RESPUESTA);
    if (!r.ok) throw new ErrorTelefono(neutralizar(r.mensaje));
    return r.datos;
  }

  /** Quien pinta la app se suscribe aqui para recibir los eventos que `pedirPanel` lee del buzon. Devuelve como darse de baja. */
  alRecibirEventos(f: (ev: Evento[]) => void): () => void {
    this.oyentes.add(f);
    return () => void this.oyentes.delete(f);
  }

  private emitir(ev: Evento[]): void {
    for (const f of this.oyentes) {
      try {
        f(ev);
      } catch {
        // un oyente que falla no debe tumbar el pedido
      }
    }
  }

  /** Avisos de la puerta recibidos (13.3), del mas nuevo al mas viejo. */
  async avisosPuerta(): Promise<AvisoGuardado[]> {
    return [...((await this.d.almacen.leer<AvisoGuardado[]>('avisosPuerta')) ?? [])].reverse();
  }

  async descartarAvisosPuerta(): Promise<void> {
    // en el turno: uno que se este guardando en otra ventana no devuelve los descartados
    await this.enLista(() => this.d.almacen.borrar('avisosPuerta'));
  }

  /** Las personas de la ultima lectura del panel: para cortar aunque la boveda este bloqueada (solo id y nombre). */
  async equipoCache(): Promise<EquipoCache | null> {
    return (await this.d.almacen.leer<EquipoCache>('equipoCache')) ?? null;
  }

  async guardarEquipoCache(c: EquipoCache): Promise<void> {
    await this.d.almacen.guardar('equipoCache', c);
  }

  bloquear(): Promise<void> {
    return this.control('bloquear', '');
  }

  revocar(alias: string): Promise<void> {
    return this.control('revocar', alias);
  }

  async estado(): Promise<(Estado & { recibido: number }) | null> {
    return (await this.d.almacen.leer<Estado & { recibido: number }>('estado')) ?? null;
  }

  // ---------- claves generadas (11.7) ----------

  async generadas(): Promise<Array<{ id: string; recibida: number }>> {
    const lista = (await this.d.almacen.leer<GeneradaGuardada[]>('generadas')) ?? [];
    return lista.map((g) => ({ id: b64u(g.id), recibida: g.recibida })).reverse();
  }

  /** Abre una clave nueva tras una huella (la llave de entrega vive bajo llavePrf). */
  async verGenerada(id: string): Promise<string> {
    const t = await this.datosSeguro();
    const lista = (await this.d.almacen.leer<GeneradaGuardada[]>('generadas')) ?? [];
    const g = lista.find((x) => b64u(x.id) === id);
    if (!g) throw new ErrorTelefono('Esa clave ya no está en este teléfono.');
    const { prf } = await afirmar(this.d.credenciales, t.credId, azar(32));
    if (!prf) throw new ErrorPasskey('sin-prf', AVISO_SIN_PRF);
    const llave = await llavePrfDe(prf);
    prf.fill(0);
    const par = await this.parEntrega(t, llave);
    const clave = await hpkeAbrirAuth(par, t.pkAgente, g.enc, infoRelevo('generada', g.id), new Uint8Array(0), g.ct);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(clave);
    } finally {
      clave.fill(0);
    }
  }

  async olvidarGenerada(id: string): Promise<void> {
    await this.enLista(async () => {
      const lista = (await this.d.almacen.leer<GeneradaGuardada[]>('generadas')) ?? [];
      await this.d.almacen.guardar('generadas', lista.filter((g) => b64u(g.id) !== id));
    });
  }

  // ---------- avisos ----------

  async vapid(): Promise<string | null> {
    return this.relevo(await this.datosSeguro()).vapid();
  }

  async activarAvisos(suscripcion: unknown): Promise<void> {
    await this.relevo(await this.datosSeguro()).fijarPush(suscripcion);
  }
}

