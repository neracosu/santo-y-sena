import { request } from 'undici';
import type { Entradas, ResultadoEntrada } from './entrada/navegador.js';
import { huellaDeClave, type HuellaClave } from './entrada/fuga.js';
import { repetir as repetirReal, type Receta } from './entrada/receta.js';
import { Frasco } from './frasco.js';
import type { LineaRegistro } from './registro.js';
import { salidaPara } from './salida.js';
import type { FuenteDeClaves, Sistema } from './tipos.js';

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
}

const sinConsulta = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

// true si la respuesta indica que el sistema ya no reconoce la sesion.
export function pareceCaida(r: { estado: number; location: string | null; perdioSesion: boolean }, s: Sesion): boolean {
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
  cerrada: boolean; // `cerrar` la saco del mapa: nada de lo que termine despues puede instalarse
  rechazos: number; // rechazos seguidos (para la espera)
  noAntesDe: number; // no se vuelve a intentar antes de este instante
}

const ESPERA_BASE_MS = 60_000;
const ESPERA_TOPE_MS = 900_000;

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

  constructor(o: {
    entradas: Pick<Entradas, 'entrar'>;
    fuente: FuenteDeClaves;
    reloj?: () => number;
    pulsoMs?: number;
    repetir?: typeof repetirReal; // para pruebas
    anotar?: (l: LineaRegistro) => void; // una linea por entrada al sistema real (ok o motivo fijo)
  }) {
    this.anotar = o.anotar ?? (() => undefined);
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
      c = { sistema: s, sesion: null, caida: false, receta: null, usadoEn: 0, entrando: null, cerrada: false, rechazos: 0, noAntesDe: 0 };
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
      linea('ok');
      return sesion;
    } catch (e) {
      linea(e instanceof ErrorEntrada ? e.motivo : 'navegador');
      throw e;
    }
  }

  private async entrar(persona: string, c: Casilla, s: Sistema): Promise<Sesion> {
    if (c.cerrada) throw new ErrorEntrada('cerrada'); // cerrada mientras esperaba su turno: ni clave ni login
    let r: ResultadoEntrada | null = null;
    let huella: HuellaClave | null = null;
    {
      // la clave vive solo en este bloque: no se guarda en la sesion ni en la receta
      let clave;
      try {
        clave = await this.fuente.obtener(s.alias, { persona, idSistema: s.id });
      } catch (e) {
        throw new ErrorEntrada('claves', motivoDeFuente(e));
      }
      huella = huellaDeClave(clave);
      if (c.receta) {
        r = await this.repetir(c.receta, clave, s, c.sesion?.ua).catch((): ResultadoEntrada => ({ ok: false, motivo: 'rechazada' }));
        if (!r.ok) {
          c.receta = null; // la receta ya no sirve: se descarta y se cae al navegador
          r = null;
        }
      }
      if (!r) r = await this.entradas.entrar(s, clave).catch((): ResultadoEntrada => ({ ok: false, motivo: 'navegador' }));
    }
    if (c.cerrada) throw new ErrorEntrada('cerrada'); // revocada mientras entraba: no se instala nada
    if (!r.ok) {
      if (r.motivo === 'rechazada') {
        c.rechazos++;
        c.noAntesDe = this.reloj() + Math.min(ESPERA_BASE_MS * 2 ** (c.rechazos - 1), ESPERA_TOPE_MS);
      }
      throw new ErrorEntrada(r.motivo);
    }
    c.rechazos = 0;
    c.noAntesDe = 0;
    const frasco = new Frasco();
    frasco.importar(r.cookies, r.llegada);
    if (r.receta) c.receta = r.receta;
    const entrada = r.entrada ?? c.sesion?.entrada ?? sinConsulta(s.inicio);
    const sesion: Sesion = { frasco, ua: r.ua, llegada: r.llegada, entrada, compartida: sinConsulta(r.llegada) === sinConsulta(entrada), huella: huella! };
    c.sesion = sesion;
    c.caida = false;
    return sesion;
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

  cerrar(persona: string, idSistema?: string): void {
    for (const [k, c] of [...this.casillas]) {
      const [p, id] = k.split('\u0000');
      if (p !== persona || (idSistema !== undefined && id !== idSistema)) continue;
      c.cerrada = true;
      c.sesion?.frasco.vaciar();
      this.casillas.delete(k);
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
    for (const k of [...this.casillas.keys()]) {
      const [p, id] = k.split('\u0000');
      if (id === idSistema) this.cerrar(p!, idSistema);
    }
  }

  // Cierra todas las sesiones (al apagar la puerta).
  cerrarTodas(): void {
    for (const k of [...this.casillas.keys()]) this.cerrar(k.split('\u0000')[0]!);
  }

  activas(): number {
    let n = 0;
    for (const c of this.casillas.values()) if (c.sesion && !c.caida) n++;
    return n;
  }

  // Pide `llegada` de las sesiones usadas desde el pulso anterior y marca las que se cayeron.
  async pulso(): Promise<void> {
    if (this.pulsando) return;
    this.pulsando = true;
    const desde = this.ultimoPulso;
    this.ultimoPulso = this.reloj();
    try {
      for (const c of [...this.casillas.values()]) {
        if (!c.sesion || c.caida || c.usadoEn < desde) continue;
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
