import { createHmac, randomBytes } from 'node:crypto';
import { request, type Dispatcher } from 'undici';
import type { ClaseAviso } from './agente.js';
import type { Entradas, ResultadoEntrada } from './entrada/navegador.js';
import { huellaDeClave, type HuellaClave } from './entrada/fuga.js';
import { repetir as repetirReal, type Receta } from './entrada/receta.js';
import { Frasco, type CookieExportada } from './frasco.js';
import { INCLUIDAS } from './incluidas.js';
import type { LineaRegistro } from './registro.js';
import { salidaPara } from './salida.js';
import type { Clave, FuenteDeClaves, Sistema } from './tipos.js';

export type MotivoEntrada = 'sin-campos' | 'rechazada' | 'tiempo' | 'navegador' | 'claves' | 'cerrada';

const MENSAJES: Record<MotivoEntrada, string> = {
  'sin-campos': 'No se encontró el formulario de entrada del sistema.',
  rechazada: 'El sistema no aceptó la entrada.',
  tiempo: 'El sistema tardó demasiado en responder al entrar.',
  navegador: 'No se pudo abrir el navegador para entrar al sistema.',
  claves: 'No se pudo obtener la clave del sistema.',
  cerrada: 'La sesión se cerró mientras se entraba.',
};

// El mensaje es fijo por motivo: nunca lleva la clave, el usuario ni la direccion con su query.
// Con `claves`, `autoridad` trae el motivo del agente (boveda, jornada, sin-acceso, sin-autoridad) para elegir la pagina.
export class ErrorEntrada extends Error {
  constructor(
    readonly motivo: MotivoEntrada,
    readonly autoridad?: string,
  ) {
    super(MENSAJES[motivo]);
    this.name = 'ErrorEntrada';
  }
}

// Motivo fijo de un fallo de la fuente de claves (el de ErrorAutoridad), sin importar su texto.
function motivoDeFuente(e: unknown): string | undefined {
  if (e instanceof Error && e.name === 'ErrorAutoridad') {
    const m = (e as Error & { motivo?: unknown }).motivo;
    return typeof m === 'string' ? m : undefined;
  }
  return undefined;
}

export interface Sesion {
  frasco: Frasco;
  ua: string;
  llegada: string; // pagina a la que se llego al entrar; el pulso la pide
  entrada: string; // pagina donde estaba el formulario de entrada (origen + ruta, sin query)
  // la llegada comparte ruta con la entrada (Roundcube, phpMyAdmin, paneles index.php): las señales de caida
  // por ruta (Location a la entrada, atajo, campo de clave) no sirven; quedan el 401, el borrado de la cookie y el pulso
  compartida: boolean;
  // reconoce y tacha la clave del sistema (y la semilla TOTP) sin guardarla, solo su huella: una cookie legible que
  // la lleve queda HttpOnly en el frasco, y se tacha de cabeceras y cuerpos que van a la persona
  huella: HuellaClave;
  // escalon 4 (entrada: 'persona'): la sesion nace vacia y la persona llena la pagina de entrada real a traves de la
  // puerta; mientras `porEntrar`, sus paginas HTML traen una ficha (ficha.ts) y el usuario para el calce. `ua` vacio:
  // se usa el del navegador de la persona hasta que entra
  porEntrar?: boolean;
  usuario?: string;
  // escalon 4 (Ruling 48): un envio con ficha ya salio hacia el sistema real. Una sola ficha por sesion: desde aqui no
  // hay mas fichas, y la sesion cuenta como «posiblemente dentro» (al cerrarla siempre se intenta la salida real)
  fichaEnviada?: boolean;
  // escalon 4 (Ruling 54): el sistema contesto el envio con la ficha con una redireccion propia. Todavia no se sabe
  // si entro: lo dice la primera pagina HTML que el navegador pida despues (si es la de entrada y vuelve a pedir la
  // clave, es un rechazo); si nadie la pide antes de `aplazoFicha.ms`, queda como entrada
  aplazada?: { llegada: string; ua: string; envio: string; reloj: NodeJS.Timeout };
  // escalon 4: paginas (sin consulta) que entregaron una ficha a esta sesion; cuentan como paginas de entrada al
  // decidir si la que sigue a la redireccion es un rechazo (el formulario puede no estar en `inicio`)
  paginasFicha?: string[];
}

/** Escalon 4: cuanto se espera la pagina siguiente a una redireccion tras la ficha antes de dar la entrada por buena. */
export const aplazoFicha = { ms: 30_000 };

const sinConsulta = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

// true si la respuesta indica que el sistema ya no reconoce la sesion.
export function pareceCaida(r: { estado: number; location: string | null; perdioSesion: boolean }, s: Sesion): boolean {
  if (s.porEntrar) return false; // sin entrar todavia no hay sesion que perder
  if (r.estado === 401 || r.perdioSesion) return true;
  if (r.location === null || s.compartida) return false;
  try {
    return sinConsulta(new URL(r.location, s.llegada).href) === sinConsulta(s.entrada);
  } catch {
    return false;
  }
}

interface Casilla {
  sistema: Sistema;
  sesion: Sesion | null;
  caida: boolean;
  receta: Receta | null;
  usadoEn: number;
  entrando: Promise<Sesion> | null;
  creadaEn: number; // cuando se instalo la sesion actual (para el tope de jornada)
  cerrada: boolean; // `cerrar` la saco del mapa: nada de lo que termine despues puede instalarse
  rechazos: number; // rechazos seguidos (para la espera)
  noAntesDe: number; // no se vuelve a intentar antes de este instante
}

const ESPERA_BASE_MS = 60_000;
const ESPERA_TOPE_MS = 900_000;
// una sesion real sin uso se cierra (con su salida) al cumplirse lo que dura un pase; y nunca pasa de la jornada
const INACTIVA_MS = 15 * 60_000;
const JORNADA_MS = 8 * 60 * 60_000;
// salir del sistema real: 5 s como maximo por salida, 8 a la vez; al apagar la puerta se espera 6 s en total
const SALIDA_MS = 5_000;
const SALIDAS_A_LA_VEZ = 8;
export const APAGADO_MS = 6_000;

export class Sesiones {
  private readonly casillas = new Map<string, Casilla>();
  private readonly reloj: () => number;
  private readonly entradas: Pick<Entradas, 'entrar'>;
  private readonly fuente: FuenteDeClaves;
  private readonly repetir: typeof repetirReal;
  private temporizador: NodeJS.Timeout | null;
  private ultimoPulso: number;
  private pulsando = false;
  private readonly viejas = new Map<string, Promise<unknown>>(); // entradas de casillas ya cerradas
  private readonly anotar: (l: LineaRegistro) => void;
  private readonly aviso: (clase: ClaseAviso, idPersona: string, idSistema: string) => void;
  private readonly crearSalida: (s: Sistema) => Dispatcher;
  private readonly inactivaMs: number;
  private readonly jornadaMs: number;
  private readonly salidaMs: number;
  // salidas del sistema real en curso o en cola (ver `salirDelReal`)
  private readonly salidas = new Set<Promise<void>>();
  private readonly colaSalidas: Array<() => void> = [];
  private salidasActivas = 0;
  private readonly apagado = new AbortController();
  // sistemas donde alguna clave sirvio: idSistema -> huella con llave al azar (nunca la clave ni nada que la derive sin esa llave)
  private readonly sirvio = new Map<string, string>();
  private readonly llaveHuella = randomBytes(32);

  constructor(o: {
    entradas: Pick<Entradas, 'entrar'>;
    fuente: FuenteDeClaves;
    reloj?: () => number;
    pulsoMs?: number;
    repetir?: typeof repetirReal; // para pruebas
    anotar?: (l: LineaRegistro) => void; // una linea por entrada al sistema real (ok o motivo fijo)
    aviso?: (clase: ClaseAviso, idPersona: string, idSistema: string) => void; // clave-cambiada y entrada-fallida
    crearSalida?: (s: Sistema) => Dispatcher; // la salida con la guarda de destinos, para salir del sistema real
    inactivaMs?: number; // sin uso, la sesion real se cierra (15 min)
    jornadaMs?: number; // tope de la sesion real (8 h)
    salidaMs?: number; // tope de cada salida del sistema real (5 s)
  }) {
    this.anotar = o.anotar ?? (() => undefined);
    this.aviso = o.aviso ?? (() => undefined);
    this.crearSalida = o.crearSalida ?? ((s) => salidaPara(s));
    this.inactivaMs = o.inactivaMs ?? INACTIVA_MS;
    this.jornadaMs = o.jornadaMs ?? JORNADA_MS;
    this.salidaMs = o.salidaMs ?? SALIDA_MS;
    this.entradas = o.entradas;
    this.fuente = o.fuente;
    this.reloj = o.reloj ?? Date.now;
    this.repetir = o.repetir ?? repetirReal;
    this.ultimoPulso = this.reloj();
    this.temporizador = setInterval(() => void this.pulso(), o.pulsoMs ?? 300_000);
    this.temporizador.unref();
  }

  // Apaga el pulso. Hay que llamarlo al cerrar la puerta (y en las pruebas).
  detener(): void {
    if (this.temporizador) clearInterval(this.temporizador);
    this.temporizador = null;
  }

  private llave(persona: string, idSistema: string): string {
    return `${persona}\u0000${idSistema}`;
  }

  // Un candado por (persona, sistema): quien llega mientras se entra espera la misma entrada.
  de(persona: string, s: Sistema): Promise<Sesion> {
    const k = this.llave(persona, s.id);
    let c = this.casillas.get(k);
    if (!c) {
      // la espera por rechazos sobrevive a la salida de la propia persona (`cerrar` con conservaEspera)
      const e = this.esperas.get(k);
      this.esperas.delete(k);
      c = { sistema: s, sesion: null, caida: false, receta: null, usadoEn: 0, creadaEn: 0, entrando: null, cerrada: false, rechazos: e?.rechazos ?? 0, noAntesDe: e?.noAntesDe ?? 0 };
      this.casillas.set(k, c);
    }
    c.sistema = s;
    c.usadoEn = this.reloj();
    if (c.sesion && !c.caida) return Promise.resolve(c.sesion);
    if (!c.entrando) {
      // tras un rechazo se espera, sin tocar el sistema real
      if (this.reloj() < c.noAntesDe) return Promise.reject(new ErrorEntrada('rechazada'));
      const casilla = c;
      const vieja = this.viejas.get(k); // una entrada de antes de `cerrar` aun corre: no entrar en paralelo
      const inicio = vieja ? vieja.then(() => this.entrarAnotada(persona, casilla, s)) : this.entrarAnotada(persona, casilla, s);
      casilla.entrando = inicio.finally(() => {
        casilla.entrando = null;
      });
    }
    return c.entrando!;
  }

  // La entrada con su linea de registro: ok o el motivo fijo del fallo (nunca la clave ni el error).
  private async entrarAnotada(persona: string, c: Casilla, s: Sistema): Promise<Sesion> {
    const t0 = this.reloj();
    const linea = (motivo: LineaRegistro['motivo']): void => {
      try {
        this.anotar({ t: new Date(t0).toISOString(), persona, sistema: s.id, metodo: '', ruta: '', estado: 0, bytes: 0, ms: this.reloj() - t0, evento: 'entrada', motivo });
      } catch {
        // sin registro antes que sin entrada
      }
    };
    try {
      const sesion = await this.entrar(persona, c, s);
      // la entrada puede durar mas que un pulso: la sesion recien puesta cuenta como usada ahora
      c.usadoEn = this.reloj();
      // con la entrada de la persona, la linea sale cuando el sistema contesta su envio (trasFicha)
      if (!sesion.porEntrar) linea('ok');
      return sesion;
    } catch (e) {
      linea(e instanceof ErrorEntrada ? e.motivo : 'navegador');
      throw e;
    }
  }

  private async entrar(persona: string, c: Casilla, s: Sistema): Promise<Sesion> {
    if (c.cerrada) throw new ErrorEntrada('cerrada'); // cerrada mientras esperaba su turno: ni clave ni login
    if (s.guardado?.entrada === 'persona') return this.sesionVacia(c, s, await this.clave(persona, s));
    let r: ResultadoEntrada | null = null;
    let huella: HuellaClave | null = null;
    let huellaDe: string | null = null;
    {
      // la clave vive solo en este bloque: no se guarda en la sesion ni en la receta
      let clave;
      try {
        clave = await this.fuente.obtener(s.alias, { persona, idSistema: s.id });
      } catch (e) {
        throw new ErrorEntrada('claves', motivoDeFuente(e));
      }
      huella = huellaDeClave(clave);
      huellaDe = this.huellaPropia(clave);
      if (c.receta) {
        r = await this.repetir(c.receta, clave, s, c.sesion?.ua).catch((): ResultadoEntrada => ({ ok: false, motivo: 'rechazada' }));
        if (!r.ok) {
          c.receta = null; // la receta ya no sirve: se descarta y se cae al navegador
          r = null;
        }
      }
      if (!r) r = await this.entradas.entrar(s, clave).catch((): ResultadoEntrada => ({ ok: false, motivo: 'navegador' }));
    }
    if (c.cerrada) {
      // revocada mientras entraba: no se instala nada, y la sesion que acaba de nacer en el sistema real se cierra
      if (r.ok) {
        const huerfano = new Frasco();
        huerfano.importar(r.cookies, r.llegada);
        this.salirDelReal(s, huerfano, r.ua);
        huerfano.vaciar();
      }
      throw new ErrorEntrada('cerrada');
    }
    if (!r.ok) {
      if (r.motivo === 'rechazada') {
        c.rechazos++;
        c.noAntesDe = this.reloj() + Math.min(ESPERA_BASE_MS * 2 ** (c.rechazos - 1), ESPERA_TOPE_MS);
      }
      // un aviso por entrada fallida: la clave que servia y ahora el sistema rechaza es otra cosa que un fallo cualquiera
      if (r.motivo === 'rechazada' && this.sirvio.get(s.id) === huellaDe) {
        this.sirvio.delete(s.id);
        this.avisar('clave-cambiada', persona, s.id);
      } else {
        this.avisar('entrada-fallida', persona, s.id);
      }
      throw new ErrorEntrada(r.motivo);
    }
    this.sirvio.set(s.id, huellaDe!);
    c.rechazos = 0;
    c.noAntesDe = 0;
    const frasco = new Frasco();
    frasco.importar(r.cookies, r.llegada);
    if (r.receta) c.receta = r.receta;
    const entrada = r.entrada ?? c.sesion?.entrada ?? sinConsulta(s.inicio);
    const sesion: Sesion = { frasco, ua: r.ua, llegada: r.llegada, entrada, compartida: sinConsulta(r.llegada) === sinConsulta(entrada), huella: huella! };
    c.sesion = sesion;
    c.caida = false;
    c.creadaEn = this.reloj();
    return sesion;
  }

  // La clave para una persona en un sistema; un fallo de la fuente es ErrorEntrada('claves') con el motivo del agente.
  private async clave(persona: string, s: Sistema): Promise<Clave> {
    try {
      return await this.fuente.obtener(s.alias, { persona, idSistema: s.id });
    } catch (e) {
      throw new ErrorEntrada('claves', motivoDeFuente(e));
    }
  }

  // Escalon 4: sin Chromium. La clave se pidio solo para saber que la persona puede entrar hoy (jornada), para el
  // usuario que el calce escribe y para la huella con que se tacha; no se guarda.
  private sesionVacia(c: Casilla, s: Sistema, clave: Clave): Sesion {
    if (c.cerrada) throw new ErrorEntrada('cerrada');
    // la sesion que reemplaza pudo quedar dentro del sistema real (Ruling 48): se intenta su salida
    if (c.sesion?.fichaEnviada) this.soltarPosible(c);
    const entrada = sinConsulta(s.inicio);
    const sesion: Sesion = {
      frasco: new Frasco(), ua: '', llegada: s.inicio, entrada, compartida: true, huella: huellaDeClave(clave), porEntrar: true, usuario: clave.usuario,
    };
    c.sesion = sesion;
    c.caida = false;
    c.creadaEn = this.reloj();
    return sesion;
  }

  /** Ms que faltan de la espera tras un rechazo (0: sin espera). */
  restanteRechazo(persona: string, idSistema: string): number {
    const k = this.llave(persona, idSistema);
    const c = this.casillas.get(k) ?? this.esperas.get(k);
    return c ? Math.max(0, c.noAntesDe - this.reloj()) : 0;
  }

  /**
   * La clave para poner en el lugar de una ficha: solo con la sesion `porEntrar` instalada de esa persona en ese
   * sistema, y con el permiso del agente de ahora (sin jornada: ErrorEntrada('claves', 'jornada')). La huella de la
   * sesion se rehace con ella (por si la clave cambio desde que la sesion nacio).
   */
  async claveParaFicha(persona: string, s: Sistema, sesion: Sesion): Promise<Clave> {
    const c = this.casillas.get(this.llave(persona, s.id));
    if (!c || c.cerrada || c.sesion !== sesion || !sesion.porEntrar) throw new ErrorEntrada('cerrada');
    const clave = await this.clave(persona, s);
    if (c.cerrada || c.sesion !== sesion) throw new ErrorEntrada('cerrada');
    sesion.huella = huellaDeClave(clave);
    return clave;
  }

  /**
   * El envio con ficha de esta sesion sale ahora hacia el sistema real (Ruling 48): true solo para el primero, con la
   * sesion `porEntrar` instalada; desde aqui la sesion no recibe mas fichas y ningun otro envio con ficha sale.
   */
  fichaSale(persona: string, idSistema: string, sesion: Sesion): boolean {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (!c || c.cerrada || c.sesion !== sesion || !sesion.porEntrar || sesion.fichaEnviada) return false;
    sesion.fichaEnviada = true;
    return true;
  }

  /**
   * La persona volvio a entrar desde el portal (un vale firmado canjeado): si su sesion del escalon 4 ya gasto su
   * ficha, se suelta (con su intento de salida real) y la proxima peticion arma una nueva. La espera por rechazos de
   * la casilla sigue contando.
   */
  nuevaEntrada(persona: string, idSistema: string): void {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (!c || c.cerrada || c.entrando || !c.sesion?.fichaEnviada) return;
    this.soltarPosible(c);
    c.sesion = null;
    c.caida = false;
  }

  // Sale del sistema real con todo lo que la puerta sabe de una sesion que pudo quedar dentro, y vacia su frasco.
  // Una sesion que se suelta con la conclusion aun aplazada (no se llego a ver la pagina siguiente) cuenta como un
  // rechazo, sin aviso: si no, mandar la ficha y volver a entrar sin mirar la respuesta saltaria la espera.
  private soltarAplazada(c: Casilla): void {
    const a = c.sesion?.aplazada;
    if (!a) return;
    clearTimeout(a.reloj);
    delete c.sesion!.aplazada;
    c.rechazos++;
    c.noAntesDe = this.reloj() + Math.min(ESPERA_BASE_MS * 2 ** (c.rechazos - 1), ESPERA_TOPE_MS);
  }

  private soltarPosible(c: Casilla): void {
    this.soltarAplazada(c);
    const vieja = c.sesion;
    if (!vieja) return;
    this.salirDelReal(c.sistema, vieja.frasco, vieja.ua);
    vieja.frasco.vaciar();
  }

  // Rechazos seguidos y espera de las casillas ya cerradas, para que cerrar la sesion no las borre.
  private readonly esperas = new Map<string, { rechazos: number; noAntesDe: number }>();

  private guardarEspera(k: string, c: Casilla): void {
    const t = this.reloj();
    // lo vencido hace mas que la espera maxima ya no cuenta
    for (const [q, e] of this.esperas) if (e.noAntesDe + ESPERA_TOPE_MS < t) this.esperas.delete(q);
    if (c.rechazos > 0 && c.noAntesDe + ESPERA_TOPE_MS >= t) this.esperas.set(k, { rechazos: c.rechazos, noAntesDe: c.noAntesDe });
  }

  /**
   * Escalon 4 (Ruling 54): el envio con la ficha recibio una redireccion propia del sistema. No se concluye nada: se
   * espera la primera pagina HTML que el navegador pida despues (`concluirAplazada`), como mucho `aplazoFicha.ms`.
   */
  aplazarFicha(persona: string, idSistema: string, sesion: Sesion, r: { llegada: string; ua: string; envio: string }): void {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (!c || c.cerrada || c.sesion !== sesion || !sesion.porEntrar || sesion.aplazada) return;
    const reloj = setTimeout(() => this.concluirAplazada(persona, idSistema, sesion, null), aplazoFicha.ms);
    reloj.unref();
    sesion.aplazada = { ...r, reloj };
  }

  /**
   * La pagina que siguio a la redireccion: `pideClave` true es un rechazo; false, la entrada (con esa pagina como
   * llegada); null, nadie la pidio a tiempo: no se sabe y queda como entrada, con la llegada de la redireccion, pero
   * sin borrar los rechazos acumulados y con la espera base antes de otra entrada (lo que no se sabe no es un exito).
   */
  concluirAplazada(persona: string, idSistema: string, sesion: Sesion, pideClave: boolean | null, llegada?: string): void {
    const a = sesion.aplazada;
    if (!a) return;
    clearTimeout(a.reloj);
    delete sesion.aplazada;
    this.trasFicha(persona, idSistema, sesion, pideClave ? { ok: false } : { ok: true, llegada: llegada ?? a.llegada, ua: a.ua, ...(pideClave === null ? { sinSaber: true } : {}) });
  }

  /**
   * El sistema contesto el envio con la ficha. `ok`: la sesion queda como cualquier otra (adentro, con `llegada` y el
   * `ua` del navegador); si no (la respuesta volvio a pedir la clave), es un rechazo como el de la entrada con
   * Chromium: espera creciente y aviso. La sesion rechazada no recibe otra ficha: se vuelve a entrar desde el portal.
   */
  trasFicha(persona: string, idSistema: string, sesion: Sesion, r: { ok: true; llegada: string; ua: string; sinSaber?: true } | { ok: false }): void {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (!c || c.cerrada || c.sesion !== sesion || !sesion.porEntrar) return;
    const t = this.reloj();
    try {
      this.anotar({ t: new Date(t).toISOString(), persona, sistema: idSistema, metodo: '', ruta: '', estado: 0, bytes: 0, ms: 0, evento: 'entrada', motivo: r.ok ? 'ok' : 'rechazada' });
    } catch {
      // sin registro antes que sin entrada
    }
    if (!r.ok) {
      c.rechazos++;
      c.noAntesDe = t + Math.min(ESPERA_BASE_MS * 2 ** (c.rechazos - 1), ESPERA_TOPE_MS);
      // la puerta no sabe si fallo la clave o el CAPTCHA que resolvio la persona: nunca «clave cambiada»
      this.avisar('entrada-fallida', persona, idSistema);
      return;
    }
    if (r.sinSaber) c.noAntesDe = Math.max(c.noAntesDe, t + ESPERA_BASE_MS);
    else {
      c.rechazos = 0;
      c.noAntesDe = 0;
    }
    sesion.porEntrar = false;
    delete sesion.usuario;
    sesion.ua = r.ua;
    sesion.llegada = r.llegada;
    sesion.compartida = sinConsulta(r.llegada) === sesion.entrada;
    c.caida = false;
    c.creadaEn = t;
    c.usadoEn = t;
  }

  // Con `vista`, solo marca si la sesion instalada es esa: una peticion en vuelo con una sesion vieja
  // no tumba la que ya la reemplazo.
  marcarCaida(persona: string, idSistema: string, vista?: Sesion): void {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (c?.sesion && (vista === undefined || c.sesion === vista)) c.caida = true;
  }

  // true si hay una sesion instalada marcada como caida (por una señal o por el pulso) y nadie esta entrando:
  // la proxima `de` volvera a entrar. Quien la llame decide antes si esa reentrada cabe en el techo.
  porReentrar(persona: string, idSistema: string): boolean {
    const c = this.casillas.get(this.llave(persona, idSistema));
    return !!c && !!c.sesion && c.caida && !c.entrando;
  }

  // true si `s` es la sesion instalada y no esta marcada como caida.
  vigente(persona: string, idSistema: string, s: Sesion): boolean {
    const c = this.casillas.get(this.llave(persona, idSistema));
    return !!c && c.sesion === s && !c.caida;
  }

  // `conservaEspera`: la salida que pide la propia persona no borra su espera por rechazos (si no, salir la saltaria);
  // un corte u otro cierre del lado del dueño si la reinicia, como siempre.
  cerrar(persona: string, idSistema?: string, o: { conservaEspera?: boolean } = {}): void {
    for (const [k, c] of [...this.casillas]) {
      const [p, id] = k.split('\u0000');
      if (p !== persona || (idSistema !== undefined && id !== idSistema)) continue;
      c.cerrada = true;
      // primero se toma lo que la salida necesita; despues el frasco se vacia (el pase ya murio: esto no frena nada).
      // Escalon 4: sin ficha enviada no hay sesion real que cerrar; con ella, siempre se intenta (Ruling 48)
      if (c.sesion && (c.sesion.fichaEnviada || (!c.caida && !c.sesion.porEntrar))) this.salirDelReal(c.sistema, c.sesion.frasco, c.sesion.ua);
      this.soltarAplazada(c);
      c.sesion?.frasco.vaciar();
      this.casillas.delete(k);
      if (o.conservaEspera) this.guardarEspera(k, c);
      if (c.entrando) {
        const pendiente = c.entrando.then(() => undefined, () => undefined);
        this.viejas.set(k, pendiente);
        void pendiente.then(() => {
          if (this.viejas.get(k) === pendiente) this.viejas.delete(k);
        });
      }
    }
  }

  // (persona, sistema) de cada casilla viva
  pares(): Array<[string, string]> {
    return [...this.casillas.keys()].map((k) => k.split('\u0000') as [string, string]);
  }

  // Cierra las sesiones de todas las personas en un sistema (el sistema se quito).
  cerrarSistema(idSistema: string): void {
    this.sirvio.delete(idSistema);
    for (const k of [...this.casillas.keys()]) {
      const [p, id] = k.split('\u0000');
      if (id === idSistema) this.cerrar(p!, idSistema);
    }
  }

  // Cierra todas las sesiones (al apagar la puerta).
  cerrarTodas(): void {
    for (const k of [...this.casillas.keys()]) this.cerrar(k.split('\u0000')[0]!);
  }

  // Al apagar: cierra todo y espera las salidas del sistema real, `topeMs` como maximo EN TOTAL (6 s); lo que no
  // alcanzo se corta.
  async cerrarTodasYSalir(topeMs = APAGADO_MS): Promise<void> {
    this.cerrarTodas();
    let reloj: NodeJS.Timeout | undefined;
    const tope = new Promise<void>((res) => {
      reloj = setTimeout(res, topeMs);
    });
    await Promise.race([Promise.allSettled([...this.salidas]).then(() => undefined), tope]);
    clearTimeout(reloj);
    this.apagado.abort();
    this.colaSalidas.length = 0;
  }

  private huellaPropia(c: Clave): string {
    return createHmac('sha256', this.llaveHuella).update(`${c.usuario}\u0000${c.clave}`).digest('hex');
  }

  private avisar(clase: ClaseAviso, persona: string, idSistema: string): void {
    try {
      this.aviso(clase, persona, idSistema);
    } catch {
      /* un aviso perdido no frena nada */
    }
  }

  // La ruta de salida de un sistema: la de sus reglas (la que puso el dueño) o la de su plantilla.
  private rutaDeSalida(s: Sistema): string | null {
    const g = s.guardado;
    if (!g) return null;
    const propia = g.reglas?.salir;
    if (typeof propia === 'string' && propia !== '') return propia;
    return g.plantilla ? INCLUIDAS[g.plantilla].salir : null;
  }

  /**
   * Sale de verdad del sistema real: un GET a la ruta de salida con las cookies del frasco (que despues se vacia).
   * Va por la salida con la guarda de destinos, sin seguir redirecciones, con 5 s como maximo. Nunca frena a quien
   * llama: el trabajo corre aparte y su fallo solo deja una linea fija en el registro del servidor.
   */
  private salirDelReal(s: Sistema, frasco: Frasco, ua: string): void {
    // nada de aqui puede lanzar hacia `cerrar()`: la persona cortada tiene que quedar fuera pase lo que pase
    try {
      this.salirDelRealSinGuarda(s, frasco, ua);
    } catch {
      /* la salida es de mejor esfuerzo */
    }
  }

  /** Cierra la sesion real que abrio una prueba de salud: sale del sistema como cualquier otra sesion. */
  salirDePrueba(s: Sistema, r: { cookies: CookieExportada[]; llegada: string; ua: string }): void {
    const frasco = new Frasco();
    frasco.importar(r.cookies, r.llegada);
    this.salirDelReal(s, frasco, r.ua);
    frasco.vaciar();
  }

  private salirDelRealSinGuarda(s: Sistema, frasco: Frasco, ua: string): void {
    const ruta = this.rutaDeSalida(s);
    if (ruta === null || this.apagado.signal.aborted) return;
    let url: URL;
    try {
      const inicio = new URL(s.inicio);
      url = new URL(ruta, inicio);
      if (url.origin !== inicio.origin) return; // la salida es del sistema, nunca de otro origen
    } catch {
      return;
    }
    const cookie = frasco.cabecera(url.href);
    if (cookie === '') return; // sin cookies no hay sesion que cerrar
    const trabajo = (): Promise<void> => this.pedirSalida(s, url, cookie, ua);
    const p: Promise<void> = new Promise<void>((fin) => {
      const correr = (): void => {
        this.salidasActivas++;
        trabajo().finally(() => {
          this.salidasActivas--;
          fin();
          this.siguienteSalida();
        });
      };
      if (this.salidasActivas < SALIDAS_A_LA_VEZ) correr();
      else this.colaSalidas.push(correr);
    });
    this.salidas.add(p);
    void p.finally(() => this.salidas.delete(p));
  }

  private siguienteSalida(): void {
    if (this.apagado.signal.aborted) return;
    this.colaSalidas.shift()?.();
  }

  private async pedirSalida(s: Sistema, url: URL, cookie: string, ua: string): Promise<void> {
    let dispatcher: Dispatcher | null = null;
    const corte = new AbortController();
    const reloj = setTimeout(() => {
      corte.abort();
      void dispatcher?.destroy().catch(() => undefined);
    }, this.salidaMs);
    const alApagar = (): void => corte.abort();
    this.apagado.signal.addEventListener('abort', alApagar, { once: true });
    try {
      if (this.apagado.signal.aborted) return;
      dispatcher = this.crearSalida(s);
      // `request` de undici no sigue redirecciones: la respuesta de la salida se lee tal cual
      const res = await request(url, {
        method: 'GET',
        dispatcher,
        headers: { 'user-agent': ua !== '' ? ua : 'Mozilla/5.0', cookie, accept: '*/*' }, // (sin ua: la persona aun no entraba)
        signal: corte.signal,
      });
      await res.body.dump({ limit: 65_536, signal: corte.signal });
      if (res.statusCode >= 500) throw new Error('salida');
    } catch {
      // mensaje fijo: nunca la direccion, las cookies ni el texto del error
      console.error('puerta: no se pudo cerrar la sesión en el sistema real');
    } finally {
      clearTimeout(reloj);
      this.apagado.signal.removeEventListener('abort', alApagar);
      await dispatcher?.destroy().catch(() => undefined);
    }
  }

  // Sesiones sin uso o pasadas de la jornada: se cierran, y con ellas se sale del sistema real.
  vencer(): void {
    const t = this.reloj();
    for (const [k, c] of [...this.casillas]) {
      if (!c.sesion || c.entrando) continue;
      if (t - c.usadoEn > this.inactivaMs || t - c.creadaEn > this.jornadaMs) {
        const [p, id] = k.split('\u0000') as [string, string];
        this.cerrar(p, id);
      }
    }
  }

  activas(): number {
    let n = 0;
    for (const c of this.casillas.values()) if (c.sesion && !c.caida) n++;
    return n;
  }

  // Pide `llegada` de las sesiones usadas desde el pulso anterior y marca las que se cayeron.
  async pulso(): Promise<void> {
    this.vencer();
    if (this.pulsando) return;
    this.pulsando = true;
    const desde = this.ultimoPulso;
    this.ultimoPulso = this.reloj();
    try {
      for (const c of [...this.casillas.values()]) {
        if (!c.sesion || c.caida || c.sesion.porEntrar || c.usadoEn < desde) continue;
        await this.comprobar(c, c.sesion);
      }
    } finally {
      this.pulsando = false;
    }
  }

  private async comprobar(c: Casilla, sesion: Sesion): Promise<void> {
    const dispatcher = salidaPara(c.sistema);
    try {
      const cookie = sesion.frasco.cabecera(sesion.llegada);
      const res = await request(sesion.llegada, {
        method: 'GET',
        dispatcher,
        headers: { 'user-agent': sesion.ua, ...(cookie ? { cookie } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      await res.body.dump();
      const sc = res.headers['set-cookie'];
      const lineas = Array.isArray(sc) ? sc : sc ? [sc] : [];
      const perdio = sesion.frasco.perdioSesion(lineas); // antes de guardar
      sesion.frasco.guardar(lineas, sesion.llegada, (v) => sesion.huella.lleva(v));
      const loc = res.headers['location'];
      if (c.sesion === sesion && pareceCaida({ estado: res.statusCode, location: typeof loc === 'string' ? loc : null, perdioSesion: perdio }, sesion)) {
        c.caida = true;
      }
    } catch {
      /* un fallo de red no prueba que la sesion se cayo */
    } finally {
      await dispatcher.close().catch(() => undefined);
    }
  }
}
