import { request } from 'undici';
import type { Entradas, ResultadoEntrada } from './entrada/navegador.js';
import { repetir as repetirReal, type Receta } from './entrada/receta.js';
import { Frasco } from './frasco.js';
import { salidaPara } from './salida.js';
import type { FuenteDeClaves, Sistema } from './tipos.js';

export type MotivoEntrada = 'sin-campos' | 'rechazada' | 'tiempo' | 'navegador' | 'claves';

const MENSAJES: Record<MotivoEntrada, string> = {
  'sin-campos': 'No se encontró el formulario de entrada del sistema.',
  rechazada: 'El sistema no aceptó la entrada.',
  tiempo: 'El sistema tardó demasiado en responder al entrar.',
  navegador: 'No se pudo abrir el navegador para entrar al sistema.',
  claves: 'No se pudo obtener la clave del sistema.',
};

// El mensaje es fijo por motivo: nunca lleva la clave, el usuario ni la direccion con su query.
export class ErrorEntrada extends Error {
  constructor(readonly motivo: MotivoEntrada) {
    super(MENSAJES[motivo]);
    this.name = 'ErrorEntrada';
  }
}

export interface Sesion {
  frasco: Frasco;
  ua: string;
  llegada: string; // pagina a la que se llego al entrar; el pulso la pide
  entrada: string; // pagina donde estaba el formulario de entrada (origen + ruta, sin query)
}

const sinConsulta = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

// true si la respuesta indica que el sistema ya no reconoce la sesion.
export function pareceCaida(r: { estado: number; location: string | null; perdioSesion: boolean }, s: Sesion): boolean {
  if (r.estado === 401 || r.perdioSesion) return true;
  if (r.location === null) return false;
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
}

export class Sesiones {
  private readonly casillas = new Map<string, Casilla>();
  private readonly reloj: () => number;
  private readonly entradas: Pick<Entradas, 'entrar'>;
  private readonly fuente: FuenteDeClaves;
  private readonly repetir: typeof repetirReal;
  private temporizador: NodeJS.Timeout | null;
  private ultimoPulso: number;
  private pulsando = false;

  constructor(o: {
    entradas: Pick<Entradas, 'entrar'>;
    fuente: FuenteDeClaves;
    reloj?: () => number;
    pulsoMs?: number;
    repetir?: typeof repetirReal; // para pruebas
  }) {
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
      c = { sistema: s, sesion: null, caida: false, receta: null, usadoEn: 0, entrando: null };
      this.casillas.set(k, c);
    }
    c.sistema = s;
    c.usadoEn = this.reloj();
    if (c.sesion && !c.caida) return Promise.resolve(c.sesion);
    if (!c.entrando) {
      const casilla = c;
      casilla.entrando = this.entrar(casilla, s).finally(() => {
        casilla.entrando = null;
      });
    }
    return c.entrando!;
  }

  private async entrar(c: Casilla, s: Sistema): Promise<Sesion> {
    let r: ResultadoEntrada | null = null;
    {
      // la clave vive solo en este bloque: no se guarda en la sesion ni en la receta
      let clave;
      try {
        clave = await this.fuente.obtener(s.alias);
      } catch {
        throw new ErrorEntrada('claves');
      }
      if (c.receta) {
        r = await this.repetir(c.receta, clave, s, c.sesion?.ua).catch((): ResultadoEntrada => ({ ok: false, motivo: 'rechazada' }));
        if (!r.ok) {
          c.receta = null; // la receta ya no sirve: se descarta y se cae al navegador
          r = null;
        }
      }
      if (!r) r = await this.entradas.entrar(s, clave).catch((): ResultadoEntrada => ({ ok: false, motivo: 'navegador' }));
    }
    if (!r.ok) throw new ErrorEntrada(r.motivo);
    const frasco = new Frasco();
    frasco.importar(r.cookies);
    if (r.receta) c.receta = r.receta;
    const sesion: Sesion = { frasco, ua: r.ua, llegada: r.llegada, entrada: r.entrada ?? c.sesion?.entrada ?? sinConsulta(s.inicio) };
    c.sesion = sesion;
    c.caida = false;
    return sesion;
  }

  marcarCaida(persona: string, idSistema: string): void {
    const c = this.casillas.get(this.llave(persona, idSistema));
    if (c?.sesion) c.caida = true;
  }

  cerrar(persona: string, idSistema?: string): void {
    for (const [k, c] of [...this.casillas]) {
      const [p, id] = k.split('\u0000');
      if (p !== persona || (idSistema !== undefined && id !== idSistema)) continue;
      c.sesion?.frasco.vaciar();
      this.casillas.delete(k);
    }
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
      sesion.frasco.guardar(lineas, sesion.llegada);
      const loc = res.headers['location'];
      if (pareceCaida({ estado: res.statusCode, location: typeof loc === 'string' ? loc : null, perdioSesion: perdio }, sesion)) {
        c.caida = true;
      }
    } catch {
      /* un fallo de red no prueba que la sesion se cayo */
    } finally {
      await dispatcher.close().catch(() => undefined);
    }
  }
}
