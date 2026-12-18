// Reglas dentro del sistema (plan, Task 9; 13.1 Reglas y plantilla; 13.2 ruta-web): rutas sensibles que esperan la
// aprobacion del dueño, descargas permitidas, pedidas o bloqueadas, la clave en la consulta y el ritmo por persona y
// sistema. Solo para los sistemas que vinieron del agente (`Sistema.guardado`). El campo de clave en el cuerpo lo
// mira cuerpo.ts; aqui todo es sobre la ruta y las cabeceras.
import type { IncomingHttpHeaders } from 'node:http';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import { consultaConClave, decodificarPorciento } from './cuerpo.js';
import { INCLUIDAS } from './incluidas.js';
import * as paginas from './paginas.js';
import type { Pagina } from './paginas.js';

export type Regla = 'clave' | 'sensible' | 'descarga' | 'ritmo' | 'ruta';
export type Clase = 'sensible' | 'descarga';

/** `ruta` en `pide`: la ruta canonica, la que se manda a aprobar y la que se reenvia (sin la consulta). */
export type Veredicto =
  | { que: 'pasa' }
  | { que: 'bloquea'; pagina: Pagina; regla: Regla }
  | { que: 'pide'; clase: Clase; regla: Regla; ruta: string };

/** Palabras sensibles genericas (sobre la ruta, sin consulta, en minusculas). */
export const SENSIBLES_GENERICAS = ['password', 'passwd', 'security', '2fa', 'twofactor', 'email', 'api-token', 'api_token', 'users/new', 'user-new'];

/** Una aprobacion de ruta vale 10 minutos (13.2) y la peticion la espera hasta 60 s. */
export const VIGENCIA_APROBACION_MS = 10 * 60_000;
export const ESPERA_APROBACION_MS = 60_000;
/** Ventana del ritmo y separacion entre avisos `ritmo` de una misma persona y sistema (como el agente, 13.3). */
const VENTANA_RITMO_MS = 60_000;
const ENTRE_AVISOS_MS = 10 * 60_000;
/** Aprobaciones distintas en espera a la vez por persona; las demas reciben 429. */
export const ESPERAS_POR_PERSONA = 8;

// ---------- la ruta canonica ----------

export interface RutaCanonica {
  /** forma para aprobar y reenviar: segmentos sin `;parametros`, sin `.` ni `..` ni vacios, %XX normalizado */
  ruta: string;
  /** formas en minusculas donde se buscan las palabras (decodificada, con parametros y decodificada dos veces) */
  formas: string[];
}

// lo que queda literal en un segmento canonico; todo lo demas va como %XX (el `;` tambien: ya no es separador)
const LITERAL = /^[A-Za-z0-9\-._~!$&'()*+,=:@]$/;

function bytesDe(segmento: string): Buffer {
  const crudo = Buffer.from(segmento, 'utf8');
  const sal: number[] = [];
  for (let i = 0; i < crudo.length; i++) {
    if (crudo[i] === 0x25 && i + 2 < crudo.length) {
      sal.push(parseInt(String.fromCharCode(crudo[i + 1]!, crudo[i + 2]!), 16));
      i += 2;
    } else sal.push(crudo[i]!);
  }
  return Buffer.from(sal);
}

function codificar(b: Buffer): string {
  let s = '';
  for (const x of b) {
    const c = String.fromCharCode(x);
    s += x < 0x80 && LITERAL.test(c) ? c : `%${x.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return s;
}

const texto = (b: Buffer): string => {
  const u = b.toString('utf8');
  return u.includes('\ufffd') ? b.toString('latin1') : u;
};

/**
 * La unica forma de leer una ruta para las reglas: la misma para decidir, pedir la aprobacion y reenviar. null si
 * es ilegible o ambigua: un %XX mal formado, una barra o barra invertida codificada (%2F, %5C), un byte nulo, o
 * controles. Apache, delante de la puerta y de casi todo sistema real, tambien rechaza %2F por defecto.
 */
export function rutaCanonica(crudo: string): RutaCanonica | null {
  const camino = crudo.split(/[?#]/, 1)[0]!;
  if (!camino.startsWith('/') || /[\x00-\x20\x7f\\]/.test(camino)) return null;
  if (/%(?![0-9a-fA-F]{2})/.test(camino) || /%(2f|5c|00)/i.test(camino)) return null;
  // cada segmento: sus bytes sin `;parametros` y su texto con ellos (para buscar palabras tambien ahi)
  const segmentos: Array<{ b: Buffer; conParametros: string }> = [];
  const partes = camino.split('/').slice(1);
  for (const seg of partes) {
    const i = seg.indexOf(';');
    const b = bytesDe(i < 0 ? seg : seg.slice(0, i));
    const t = b.toString('latin1');
    if (t === '' || t === '.') continue;
    if (t === '..') {
      segmentos.pop();
      continue;
    }
    segmentos.push({ b, conParametros: texto(bytesDe(seg)) });
  }
  const final = partes.at(-1) ?? '';
  const barraFinal = segmentos.length > 0 && (final === '' || final.split(';', 1)[0] === '');
  const ruta = '/' + segmentos.map((x) => codificar(x.b)).join('/') + (barraFinal ? '/' : '');
  const decodificada = ('/' + segmentos.map((x) => texto(x.b)).join('/')).toLowerCase();
  const conParametros = ('/' + segmentos.map((x) => x.conParametros).join('/')).toLowerCase();
  const dosVeces = decodificarPorciento(decodificada).toLowerCase();
  return { ruta, formas: [...new Set([decodificada, conParametros, dosVeces])] };
}

function contiene(r: RutaCanonica, palabras: string[]): boolean {
  return palabras.some((p) => p !== '' && r.formas.some((f) => f.includes(p)));
}

const minusculas = (l: string[]): string[] => l.map((x) => x.toLowerCase());

export function palabrasSensibles(s: SistemaGuardado): string[] {
  const incluidas = s.plantilla ? INCLUIDAS[s.plantilla].sensibles : [];
  return minusculas([...SENSIBLES_GENERICAS, ...incluidas, ...s.reglas.sensibles]);
}

function palabrasDeDescarga(s: SistemaGuardado): string[] {
  return minusculas(s.plantilla ? INCLUIDAS[s.plantilla].descargas : []);
}

// ---------- el ritmo ----------

/** Peticiones por (persona, sistema) en el ultimo minuto (ventana deslizante); las rechazadas no cuentan. */
export class Ritmo {
  private readonly cuentas = new Map<string, { marcas: number[]; avisoEn: number }>();

  constructor(private readonly reloj: () => number) {}

  /** true si la peticion entra en el tope (y la cuenta); false si se pasa. */
  cuenta(persona: string, idSistema: string, tope: number): boolean {
    const t = this.reloj();
    const k = `${persona}\u0000${idSistema}`;
    let e = this.cuentas.get(k);
    if (!e) {
      if (this.cuentas.size >= 10_000) this.podar(t);
      this.cuentas.set(k, (e = { marcas: [], avisoEn: -Infinity }));
    }
    const viejas = e.marcas.findIndex((m) => t - m < VENTANA_RITMO_MS);
    if (viejas < 0) e.marcas.length = 0;
    else if (viejas > 0) e.marcas.splice(0, viejas);
    if (e.marcas.length >= tope) return false;
    e.marcas.push(t);
    return true;
  }

  /** ¿Hay que avisar al dueño de este rechazo? Uno por (persona, sistema) cada 10 minutos. */
  avisar(persona: string, idSistema: string): boolean {
    const e = this.cuentas.get(`${persona}\u0000${idSistema}`);
    if (!e) return false;
    const t = this.reloj();
    if (t - e.avisoEn < ENTRE_AVISOS_MS) return false;
    e.avisoEn = t;
    return true;
  }

  private podar(t: number): void {
    for (const [k, e] of this.cuentas) if (e.marcas.every((m) => t - m >= VENTANA_RITMO_MS) && t - e.avisoEn >= ENTRE_AVISOS_MS) this.cuentas.delete(k);
  }
}

// ---------- los veredictos ----------

/**
 * Antes de reenviar (despues del CSRF y antes de `sesiones.de`): ruta ilegible, ritmo, clave en la consulta, descargas
 * por ruta (las de la plantilla) y rutas sensibles. El cuerpo lo mira quien llama (campoDeClaveEn).
 */
export function antesDeReenviar(s: SistemaGuardado, persona: string, metodo: string, ruta: string, ritmo: Ritmo): Veredicto {
  if (!ritmo.cuenta(persona, s.id, s.reglas.ritmoPorMin)) return { que: 'bloquea', pagina: paginas.demasiadoRapido(s.nombre), regla: 'ritmo' };
  const r = rutaCanonica(ruta);
  if (r === null) return { que: 'bloquea', pagina: paginas.peticionMala(400), regla: 'ruta' };
  if (consultaConClave(ruta)) return { que: 'bloquea', pagina: paginas.noCambiarClave(s.nombre), regla: 'clave' };
  // un OPTIONS (la consulta previa de CORS) no hace nada en el sistema: no se le pregunta al dueño por el
  const m = metodo.toUpperCase();
  if (m === 'OPTIONS') return { que: 'pasa' };
  const descarga = m !== 'HEAD' && contiene(r, palabrasDeDescarga(s));
  if (descarga && s.reglas.descargas === 'bloquear') return { que: 'bloquea', pagina: paginas.descargaBloqueada(s.nombre), regla: 'descarga' };
  if (contiene(r, palabrasSensibles(s))) return { que: 'pide', clase: 'sensible', regla: 'sensible', ruta: r.ruta };
  if (descarga && s.reglas.descargas === 'pedir') return { que: 'pide', clase: 'descarga', regla: 'descarga', ruta: r.ruta };
  return { que: 'pasa' };
}

/** ¿La respuesta es una descarga? `Content-Disposition: attachment` (sin importar mayusculas). */
export function esDescarga(cabeceras: IncomingHttpHeaders): boolean {
  const v = cabeceras['content-disposition'];
  const valor = Array.isArray(v) ? v.join(',') : (v ?? '');
  return /^\s*attachment\s*(;|$)/i.test(valor);
}

/** Con la respuesta del sistema real en la mano (sus cabeceras; el cuerpo aun no se leyo): la regla de descargas. */
export function alResponder(s: SistemaGuardado, metodo: string, ruta: string, cabeceras: IncomingHttpHeaders): Veredicto {
  if (metodo.toUpperCase() === 'HEAD' || !esDescarga(cabeceras) || s.reglas.descargas === 'permitir') return { que: 'pasa' };
  if (s.reglas.descargas === 'bloquear') return { que: 'bloquea', pagina: paginas.descargaBloqueada(s.nombre), regla: 'descarga' };
  const r = rutaCanonica(ruta);
  if (r === null) return { que: 'bloquea', pagina: paginas.peticionMala(400), regla: 'ruta' };
  return { que: 'pide', clase: 'descarga', regla: 'descarga', ruta: r.ruta };
}

// ---------- las aprobaciones ----------

/** El motivo que da la espera cuando la persona ya tiene demasiadas aprobaciones pendientes. */
export const DEMASIADAS = 'demasiadas';

/**
 * Aprobaciones vigentes (10 min por persona, sistema, metodo, ruta canonica y clase) y las que estan en espera. Dos
 * peticiones iguales a la vez comparten un solo pedido al agente.
 */
export class Aprobaciones {
  private readonly vigentes = new Map<string, number>();
  private readonly enEspera = new Map<string, { persona: string; idSistema: string; promesa: Promise<true | string> }>();

  constructor(private readonly reloj: () => number) {}

  private static llave(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase): string {
    return [persona, idSistema, metodo.toUpperCase(), ruta, clase].join('\u0000');
  }

  vigente(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase): boolean {
    const k = Aprobaciones.llave(persona, idSistema, metodo, ruta, clase);
    const hasta = this.vigentes.get(k);
    if (hasta === undefined) return false;
    if (this.reloj() > hasta) {
      this.vigentes.delete(k);
      return false;
    }
    return true;
  }

  /**
   * Pide la aprobacion (o se suma a la que esta en espera). `pedir` habla con el agente; un `true` queda vigente
   * 10 minutos. Si la persona ya tiene ESPERAS_POR_PERSONA esperas distintas, DEMASIADAS sin preguntar.
   */
  pedir(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase, pedir: () => Promise<true | string>): Promise<true | string> {
    const k = Aprobaciones.llave(persona, idSistema, metodo, ruta, clase);
    const ya = this.enEspera.get(k);
    if (ya) return ya.promesa;
    if ([...this.enEspera.values()].filter((e) => e.persona === persona).length >= ESPERAS_POR_PERSONA) return Promise.resolve(DEMASIADAS);
    const promesa = pedir()
      .catch(() => 'sin-autoridad')
      .then((r) => {
        // un corte mientras se esperaba borra la espera: su aprobacion ya no vale
        if (r === true && this.enEspera.get(k)?.promesa === promesa) {
          if (this.vigentes.size >= 10_000) this.podar();
          this.vigentes.set(k, this.reloj() + VIGENCIA_APROBACION_MS);
        }
        if (this.enEspera.get(k)?.promesa === promesa) this.enEspera.delete(k);
        return r;
      });
    this.enEspera.set(k, { persona, idSistema, promesa });
    return promesa;
  }

  /** Un corte (de una persona, de un sistema o de ambos) borra sus aprobaciones vigentes y en espera. */
  olvidar(f: { persona?: string; idSistema?: string }): void {
    const cuadra = (persona: string, idSistema: string): boolean =>
      (f.persona === undefined || persona === f.persona) && (f.idSistema === undefined || idSistema === f.idSistema);
    for (const k of [...this.vigentes.keys()]) {
      const [p, id] = k.split('\u0000') as [string, string];
      if (cuadra(p, id)) this.vigentes.delete(k);
    }
    for (const [k, e] of [...this.enEspera]) if (cuadra(e.persona, e.idSistema)) this.enEspera.delete(k);
  }

  private podar(): void {
    const t = this.reloj();
    for (const [k, hasta] of this.vigentes) if (t > hasta) this.vigentes.delete(k);
  }
}

/**
 * Espera una aprobacion hasta `ms` (60 s): true, el motivo, o null si `senal` aborto antes (corte, suspension o la
 * persona se fue). Tras null no se reenvia nada.
 */
export function esperarAprobacion(promesa: Promise<true | string>, ms: number, senal: AbortSignal): Promise<true | string | null> {
  if (senal.aborted) return Promise.resolve(null);
  return new Promise((resolver) => {
    const fin = (v: true | string | null): void => {
      clearTimeout(reloj);
      senal.removeEventListener('abort', alAbortar);
      resolver(senal.aborted ? null : v);
    };
    const alAbortar = (): void => fin(null);
    const reloj = setTimeout(() => fin('sin-respuesta'), ms);
    senal.addEventListener('abort', alAbortar, { once: true });
    promesa.then(fin, () => fin('sin-autoridad'));
  });
}

/** La pagina de una aprobacion que no llego (el motivo de Autoridad.ruta o de la espera). */
export function paginaDeRuta(motivo: string, nombre: string): Pagina {
  if (motivo === 'boveda') return paginas.bovedaCerrada(nombre);
  if (motivo === DEMASIADAS) return paginas.demasiadoRapido(nombre);
  if (motivo === 'rechazada' || motivo === 'sin-respuesta') return paginas.noAprobada(nombre);
  return paginas.sinAutoridad();
}
