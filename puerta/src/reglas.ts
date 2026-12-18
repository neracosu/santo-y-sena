// Reglas dentro del sistema (plan, Task 9; 13.1 Reglas y plantilla; 13.2 ruta-web): rutas sensibles que esperan la
// aprobacion del dueño, descargas permitidas, pedidas o bloqueadas, el campo de clave (en el cuerpo, que lee
// cuerpo.ts, y en la consulta) y el ritmo por persona y sistema. Solo para los sistemas que vinieron del agente
// (`Sistema.guardado`). La decision se toma con lo MAS RESTRICTIVO del metodo real y el efectivo (`_method`): la puerta
// no sabe si el sistema hace caso a `_method`, asi que ninguno de los dos afloja una regla. La ruta canonica (el camino
// normalizado mas los parametros de enrutamiento de la plantilla, y `_method` si cambia el metodo) es lo que se decide,
// se pide y se le muestra al dueño.
import type { IncomingHttpHeaders } from 'node:http';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import {
  consultaConClave, consultaDe, decodificarPorciento, hayNombreDeClave, leerCampos, leerUrlencoded, nombrePhp, type Campos, type Par, type Tipo,
} from './cuerpo.js';
import { INCLUIDAS } from './incluidas.js';
import * as paginas from './paginas.js';
import type { Pagina } from './paginas.js';

export type Regla = 'clave' | 'sensible' | 'descarga' | 'ritmo' | 'ruta' | 'metodo';
export type Clase = 'sensible' | 'descarga';

/**
 * En `pide`: `ruta` es la ruta canonica (camino normalizado, parametros de enrutamiento y `_method` si difiere del
 * metodo real), la que se manda a aprobar, la llave de la aprobacion y lo que ve el dueño; `camino` es el camino
 * normalizado que se reenvia (con la consulta original); `metodo` es el metodo real.
 */
export type Veredicto =
  | { que: 'pasa' }
  | { que: 'bloquea'; pagina: Pagina; regla: Regla }
  | { que: 'pide'; clase: Clase; regla: Regla; ruta: string; camino: string; metodo: string };

/** Palabras sensibles genericas (sobre la ruta, sin consulta, en minusculas). */
export const SENSIBLES_GENERICAS = ['password', 'passwd', 'security', '2fa', 'twofactor', 'email', 'api-token', 'api_token', 'users/new', 'user-new'];

/** Una aprobacion de ruta vale 10 minutos (13.2) y la peticion la espera hasta 60 s. */
export const VIGENCIA_APROBACION_MS = 10 * 60_000;
export const ESPERA_APROBACION_MS = 60_000;
/** Ventana del ritmo y separacion entre avisos `ritmo` de una misma persona y sistema (como el agente, 13.3). */
const VENTANA_RITMO_MS = 60_000;
const ENTRE_AVISOS_MS = 10 * 60_000;
/** Peticiones esperando una aprobacion: por persona (la siguiente, 429) y en toda la puerta (la siguiente, 503). */
export const ESPERAS_POR_PERSONA = 8;
export const ESPERAS_TOTALES = 64;
/** Bytes de cuerpo retenidos a la vez para la inspeccion, en toda la puerta (pasado el tope, 503). */
export const TOPE_RETENIDO = 16 * 1024 * 1024;
/** Cada cuanto una espera mira si la puerta quedo suspendida (sin sincronizar con el agente). */
export const VIGILANCIA_MS = 1000;
/** Cabeceras que cambian el metodo en el sistema real: se quitan siempre en un sistema con reglas. */
export const CABECERAS_DE_METODO = ['x-http-method-override', 'x-http-method', 'x-method-override'];
/** Los valores admitidos de `_method`. */
export const METODOS_EFECTIVOS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** Largo maximo del valor de un parametro de enrutamiento dentro de la ruta canonica. */
const TOPE_PARAMETRO = 200;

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

/**
 * Ruling 47: el camino crudo trae un segmento `.` o `..`, o uno que empieza por `.;` o `..;` (parametros de matriz
 * sobre un segmento de punto), tambien codificados (%2e, en mayusculas o minusculas, una o dos veces). La puerta no
 * reescribe la ruta: la rechaza (400, regla `ruta`), asi lo que se decide es siempre lo que se reenvia. Falla cerrada:
 * tambien la barra invertida y la barra codificada parten segmentos aqui.
 */
export function caminoConPuntos(crudo: string): boolean {
  const camino = crudo.split(/[?#]/, 1)[0]!;
  const una = bytesDe(camino).toString('latin1');
  for (const t of [camino, una, bytesDe(una).toString('latin1')]) {
    for (const seg of t.split(/[/\\]/)) {
      const base = seg.split(';', 1)[0];
      if (base === '.' || base === '..') return true;
    }
  }
  return false;
}

function contiene(r: { formas: string[] }, palabras: string[]): boolean {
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

// ---------- metodo efectivo y parametros de enrutamiento ----------

// un parametro de enrutamiento: su nombre como lo registra PHP (cuerpo.ts, nombrePhp), en minusculas (mas estricto:
// la ruta canonica toma tambien `REST_ROUTE`, que PHP no enruta, y nunca pierde uno que si)
const nombreNormal = (n: string): { base: string; arreglo: boolean } | null => {
  const r = nombrePhp(n);
  return r && { base: r.base.toLowerCase(), arreglo: r.arreglo };
};
// `_method` con su capitalizacion exacta, como PHP (`_METHOD` es otro parametro): el metodo efectivo es el que veria
const esMetodo = (n: string): boolean => nombrePhp(n)?.base === '_method';

/**
 * El metodo efectivo: el de `_method` (en la consulta o en un campo del cuerpo inspeccionado) si viene, o el real.
 * null si `_method` no se puede tomar por bueno: un valor fuera de GET/HEAD/POST/PUT/PATCH/DELETE, varios distintos,
 * un `_method[...]`, o un campo `_method` cuyo valor no se pudo leer.
 */
export function metodoEfectivo(metodo: string, ruta: string, campos: Campos | null): string | null {
  const consulta = leerUrlencoded(consultaDe(ruta));
  const pares: Par[] = [...consulta.pares, ...(campos?.pares ?? [])];
  const valores: string[] = [];
  for (const p of pares) {
    if (!esMetodo(p.nombre)) continue;
    if (nombrePhp(p.nombre)!.arreglo || p.valor === null) return null;
    valores.push(p.valor.toUpperCase());
  }
  // un nombre `_method` que solo se vio sin valor (una cabecera de parte suelta, por ejemplo)
  if (valores.length === 0 && (campos?.nombres ?? []).some((n) => esMetodo(decodificarPorciento(n)))) return null;
  if (valores.length === 0) return metodo.toUpperCase();
  const distintos = new Set(valores);
  const m = [...distintos][0]!;
  return distintos.size === 1 && METODOS_EFECTIVOS.has(m) ? m : null;
}

// lo que queda literal en el valor de un parametro canonico (la `/` si, para que se lea; `&`, `=`, `;`, `?`, `#` no)
const LITERAL_VALOR = /^[A-Za-z0-9\-._~!$'()*+,:@/]$/;

// null si el valor pasa del tope (no se recorta: una palabra despues del tope no se veria)
function codificarValor(v: string): string | null {
  const b = Buffer.from(v, 'utf8');
  if (b.length > TOPE_PARAMETRO) return null;
  let s = '';
  for (const x of b) {
    const c = String.fromCharCode(x);
    s += x < 0x80 && LITERAL_VALOR.test(c) ? c : `%${x.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return s;
}

/**
 * Los parametros de enrutamiento de la plantilla presentes en la consulta o en un cuerpo de formulario (urlencoded o
 * multipart), ordenados (nombre, valor). Las claves de un JSON no cuentan: PHP no enruta por ellas (`rest_route` sale
 * de $_GET, `action` de $_REQUEST, `cpanel_jsonapi_*` de la consulta o el formulario). null si la ruta es ambigua: uno
 * repetido con valores distintos (PHP toma el ultimo y el dueño no debe aprobar una ruta ambigua), uno en forma de
 * arreglo, uno sin valor legible o un valor de mas de 200 bytes.
 */
export function parametrosDeRuta(s: SistemaGuardado, ruta: string, campos: Campos | null): Array<[string, string]> | null {
  const lista = s.plantilla ? INCLUIDAS[s.plantilla].parametrosDeRuta : [];
  if (lista.length === 0) return [];
  const porNombre = new Map(lista.map((x) => [nombreNormal(x)!.base, x]));
  const valores = new Map<string, string>();
  for (const p of [...leerUrlencoded(consultaDe(ruta)).pares, ...(campos?.pares ?? [])]) {
    if (p.json) continue;
    const n = nombreNormal(p.nombre);
    const k = n && porNombre.get(n.base);
    if (!k) continue;
    if (n.arreglo || p.valor === null) return null;
    const v = codificarValor(p.valor);
    if (v === null) return null;
    const ya = valores.get(k);
    if (ya !== undefined && ya !== v) return null;
    valores.set(k, v);
  }
  return [...valores].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Lo que las reglas leen de una peticion: el metodo real, el efectivo (el de `_method`, o el real), el camino a
 * reenviar y la ruta canonica (con `_method=efectivo` si difiere del real: la llave y lo que ve el dueño).
 */
export interface Analisis {
  metodo: string;
  efectivo: string;
  camino: string;
  ruta: string;
  formas: string[];
}

/** 'ruta': la ruta es ilegible; 'metodo': `_method` no sirve. */
export function analizar(s: SistemaGuardado, metodo: string, ruta: string, campos: Campos | null, efectivo = true): Analisis | 'ruta' | 'metodo' {
  if (caminoConPuntos(ruta)) return 'ruta';
  const r = rutaCanonica(ruta);
  if (r === null) return 'ruta';
  const real = metodo.toUpperCase();
  const m = efectivo ? metodoEfectivo(metodo, ruta, campos) : real;
  if (m === null) return 'metodo';
  const params = parametrosDeRuta(s, ruta, campos);
  if (params === null) return 'ruta';
  const formas = [...r.formas];
  for (const [k, v] of params) {
    const dec = decodificarPorciento(v);
    // el valor tambien con sus `//`, `/./` y `/../` resueltos (por si el sistema lo trata como una ruta)
    const resuelto = dec.startsWith('/') ? (rutaCanonica(dec.replace(/%/g, '%25'))?.formas[0] ?? dec) : dec;
    for (const f of [`${k}=${v}`, `${k}=${dec}`, `${k}=${resuelto}`, `${k}=${decodificarPorciento(dec)}`]) formas.push(f.toLowerCase());
  }
  // los dos metodos en la ruta cuando difieren: una aprobacion de GET no sirve para un POST con `_method=GET`
  const enRuta = m === real ? params : [...params, ['_method', m] as [string, string]].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sufijo = enRuta.length > 0 ? '?' + enRuta.map(([k, v]) => `${k}=${v}`).join('&') : '';
  return { metodo: real, efectivo: m, camino: r.ruta, ruta: r.ruta + sufijo, formas: [...new Set(formas)] };
}

// ---------- los veredictos ----------

// una exencion por metodo (HEAD en descargas, OPTIONS en todo) solo si los dos metodos la cumplen
const soloCon = (a: Analisis, m: string): boolean => a.metodo === m && a.efectivo === m;

/** Un cuerpo inspeccionado: su Content-Type (uno o varios) y sus primeros bytes. */
export interface Cuerpo {
  tipo: Tipo;
  primeros: Buffer;
}

/** El ritmo: cuenta la peticion; un bloqueo si se pasa del tope del sistema, o null. */
export function porRitmo(s: SistemaGuardado, persona: string, ritmo: Ritmo): Veredicto | null {
  return ritmo.cuenta(persona, s.id, s.reglas.ritmoPorMin) ? null : { que: 'bloquea', pagina: paginas.demasiadoRapido(s.nombre), regla: 'ritmo' };
}

/**
 * Todo menos el ritmo: ruta ilegible, `_method` malo, campo de clave (consulta y cuerpo), descargas por ruta y rutas
 * sensibles, cada regla con los dos metodos (la exencion de un metodo vale solo si ambos la cumplen). `efectivo`
 * false (WebSocket): no hay metodo efectivo, es GET. `exento`: el nombre del campo (como lo lista leerCampos) que
 * lleva una ficha valida del escalon 4 (ficha.ts): solo ese campo deja de contar para la regla del campo de clave.
 */
export function decidirPeticion(
  s: SistemaGuardado, metodo: string, ruta: string, cuerpo: Cuerpo | null, efectivo = true, exento?: string,
): { veredicto: Veredicto; analisis: Analisis | null } {
  const campos = cuerpo ? leerCampos(cuerpo.tipo, cuerpo.primeros) : null;
  const bloquea = (pagina: Pagina, regla: Regla): { veredicto: Veredicto; analisis: null } => ({ veredicto: { que: 'bloquea', pagina, regla }, analisis: null });
  const a = analizar(s, metodo, ruta, campos, efectivo);
  if (a === 'ruta') return bloquea(paginas.peticionMala(400), 'ruta');
  if (a === 'metodo') return bloquea(paginas.peticionMala(400), 'metodo');
  const nombres = campos === null ? [] : exento === undefined ? campos.nombres : campos.nombres.filter((n) => n !== exento);
  if (consultaConClave(ruta) || hayNombreDeClave(nombres)) return bloquea(paginas.noCambiarClave(s.nombre), 'clave');
  const conAnalisis = (veredicto: Veredicto): { veredicto: Veredicto; analisis: Analisis } => ({ veredicto, analisis: a });
  // un OPTIONS sin `_method` (la consulta previa de CORS) no hace nada en el sistema: no se le pregunta al dueño
  if (soloCon(a, 'OPTIONS')) return conAnalisis({ que: 'pasa' });
  const descarga = !soloCon(a, 'HEAD') && contiene(a, palabrasDeDescarga(s));
  if (descarga && s.reglas.descargas === 'bloquear') return conAnalisis({ que: 'bloquea', pagina: paginas.descargaBloqueada(s.nombre), regla: 'descarga' });
  const pide = (clase: Clase): Veredicto => ({ que: 'pide', clase, regla: clase, ruta: a.ruta, camino: a.camino, metodo: a.metodo });
  if (contiene(a, palabrasSensibles(s))) return conAnalisis(pide('sensible'));
  if (descarga && s.reglas.descargas === 'pedir') return conAnalisis(pide('descarga'));
  return conAnalisis({ que: 'pasa' });
}

/** Antes de reenviar (despues del CSRF y antes de `sesiones.de`): el ritmo y despues decidirPeticion. */
export function antesDeReenviar(s: SistemaGuardado, persona: string, metodo: string, ruta: string, ritmo: Ritmo, cuerpo: Cuerpo | null = null): Veredicto {
  return porRitmo(s, persona, ritmo) ?? decidirPeticion(s, metodo, ruta, cuerpo).veredicto;
}

/** ¿La respuesta es una descarga? `Content-Disposition: attachment` (sin importar mayusculas). */
export function esDescarga(cabeceras: IncomingHttpHeaders): boolean {
  const v = cabeceras['content-disposition'];
  const valor = Array.isArray(v) ? v.join(',') : (v ?? '');
  return /^\s*attachment\s*(;|$)/i.test(valor);
}

/**
 * Con la respuesta del sistema real en la mano (sus cabeceras; el cuerpo aun no se leyo): la regla de descargas.
 * `analisis`: el de la peticion (sus dos metodos y su ruta canonica); sin el, se analiza la ruta sola.
 */
export function alResponder(s: SistemaGuardado, metodo: string, ruta: string, cabeceras: IncomingHttpHeaders, analisis?: Analisis): Veredicto {
  const a = analisis ?? analizar(s, metodo, ruta, null);
  if (a === 'ruta' || a === 'metodo') return { que: 'bloquea', pagina: paginas.peticionMala(400), regla: a };
  if (soloCon(a, 'HEAD') || !esDescarga(cabeceras) || s.reglas.descargas === 'permitir') return { que: 'pasa' };
  if (s.reglas.descargas === 'bloquear') return { que: 'bloquea', pagina: paginas.descargaBloqueada(s.nombre), regla: 'descarga' };
  return { que: 'pide', clase: 'descarga', regla: 'descarga', ruta: a.ruta, camino: a.camino, metodo: a.metodo };
}

// ---------- las aprobaciones ----------

/** Motivos de la espera que no vienen del agente. */
export const DEMASIADAS = 'demasiadas'; // la persona ya tiene ESPERAS_POR_PERSONA peticiones esperando
export const OCUPADA = 'ocupada'; // la puerta ya tiene ESPERAS_TOTALES peticiones esperando, o el tope de bytes
export const SUSPENDIDA = 'suspendida'; // la puerta quedo sin sincronizar con el agente mientras se esperaba

/**
 * Aprobaciones vigentes (10 min por persona, sistema, metodo, ruta canonica y clase), los pedidos en curso al agente
 * (dos peticiones iguales a la vez comparten uno) y la cuenta de PETICIONES que esperan (por persona y en total).
 */
export class Aprobaciones {
  private readonly vigentes = new Map<string, number>();
  private readonly enEspera = new Map<string, { persona: string; idSistema: string; promesa: Promise<true | string> }>();
  private readonly esperando = new Map<string, number>();
  private totalEsperando = 0;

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

  /** Una peticion mas que espera: true, o DEMASIADAS / OCUPADA si no cabe. Quien entra debe llamar a `salir`. */
  entrar(persona: string): true | string {
    if ((this.esperando.get(persona) ?? 0) >= ESPERAS_POR_PERSONA) return DEMASIADAS;
    if (this.totalEsperando >= ESPERAS_TOTALES) return OCUPADA;
    this.esperando.set(persona, (this.esperando.get(persona) ?? 0) + 1);
    this.totalEsperando++;
    return true;
  }

  salir(persona: string): void {
    const n = (this.esperando.get(persona) ?? 1) - 1;
    if (n <= 0) this.esperando.delete(persona);
    else this.esperando.set(persona, n);
    this.totalEsperando = Math.max(0, this.totalEsperando - 1);
  }

  /** Peticiones esperando (de una persona, o en total). */
  enCola(persona?: string): number {
    return persona === undefined ? this.totalEsperando : (this.esperando.get(persona) ?? 0);
  }

  /** Pide la aprobacion al agente (o se suma al pedido igual en curso). Un `true` queda vigente 10 minutos. */
  pedir(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase, pedir: () => Promise<true | string>): Promise<true | string> {
    const k = Aprobaciones.llave(persona, idSistema, metodo, ruta, clase);
    const ya = this.enEspera.get(k);
    if (ya) return ya.promesa;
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

  /** Un corte (de una persona, de un sistema o de ambos) borra sus aprobaciones vigentes y en curso. */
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
 * Espera una aprobacion hasta `ms` (60 s): true, el motivo, o null si `senal` aborto antes (corte o la persona se
 * fue). `vigilar` se mira cada VIGILANCIA_MS: si devuelve un motivo, la espera termina con el (la suspension).
 */
export function esperarAprobacion(promesa: Promise<true | string>, ms: number, senal: AbortSignal, vigilar?: () => string | null): Promise<true | string | null> {
  if (senal.aborted) return Promise.resolve(null);
  return new Promise((resolver) => {
    let listo = false;
    const fin = (v: true | string | null): void => {
      if (listo) return;
      listo = true;
      clearTimeout(reloj);
      if (guardia) clearInterval(guardia);
      senal.removeEventListener('abort', alAbortar);
      resolver(senal.aborted ? null : v);
    };
    const alAbortar = (): void => fin(null);
    const reloj = setTimeout(() => fin('sin-respuesta'), ms);
    const guardia = vigilar
      ? setInterval(() => {
          const m = vigilar();
          if (m !== null) fin(m);
        }, VIGILANCIA_MS)
      : null;
    senal.addEventListener('abort', alAbortar, { once: true });
    promesa.then(fin, () => fin('sin-autoridad'));
  });
}

/** Lo que una espera necesita de la puerta (el contexto de servidor.ts lo cumple). */
export interface ParaAprobar {
  aprobaciones: Aprobaciones;
  pedirRuta(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase): Promise<true | string>;
  suspendida(nombre: string): Pagina | null;
  esperaAprobacionMs?: number;
}

/**
 * La aprobacion del dueño para (persona, sistema, metodo real, ruta canonica, clase), para HTTP y WebSocket:
 * vigente, o se pide y se espera (hasta 60 s, contando la peticion para los topes). true, el motivo (del agente,
 * DEMASIADAS, OCUPADA o SUSPENDIDA), o null si `senal` aborto (un corte o la persona que se fue): tras null no se
 * reenvia nada.
 */
export async function aprobarRuta(
  ctx: ParaAprobar, persona: string, idSistema: string, v: { metodo: string; ruta: string; clase: Clase }, senal: AbortSignal,
): Promise<true | string | null> {
  if (ctx.aprobaciones.vigente(persona, idSistema, v.metodo, v.ruta, v.clase)) return true;
  const turno = ctx.aprobaciones.entrar(persona);
  if (turno !== true) return turno;
  try {
    const espera = ctx.aprobaciones.pedir(persona, idSistema, v.metodo, v.ruta, v.clase, () => ctx.pedirRuta(persona, idSistema, v.metodo, v.ruta, v.clase));
    const x = await esperarAprobacion(espera, ctx.esperaAprobacionMs ?? ESPERA_APROBACION_MS, senal, () => (ctx.suspendida('') !== null ? SUSPENDIDA : null));
    if (x === null || senal.aborted) return null;
    // la suspension tambien se mira al terminar (pudo empezar entre dos vigilancias)
    if (x === true && ctx.suspendida('') !== null) return SUSPENDIDA;
    return x;
  } finally {
    ctx.aprobaciones.salir(persona);
  }
}

/** La pagina de una aprobacion que no llego (el motivo de aprobarRuta). La suspension da la pagina de la puerta. */
export function paginaDeRuta(motivo: string, nombre: string, suspendida: (nombre: string) => Pagina | null = () => null): Pagina {
  if (motivo === SUSPENDIDA) return suspendida(nombre) ?? paginas.sinAutoridad();
  if (motivo === 'boveda') return paginas.bovedaCerrada(nombre);
  if (motivo === DEMASIADAS) return paginas.demasiadoRapido(nombre);
  if (motivo === OCUPADA) return paginas.puertaOcupada();
  if (motivo === 'rechazada' || motivo === 'sin-respuesta') return paginas.noAprobada(nombre);
  return paginas.sinAutoridad();
}

/** Bytes de cuerpo retenidos para la inspeccion en toda la puerta. */
export class Retenido {
  private usados = 0;

  constructor(readonly tope = TOPE_RETENIDO) {}

  /** Toma `n` bytes del tope; false si no caben (no toma nada). */
  tomar(n: number): boolean {
    if (this.usados + n > this.tope) return false;
    this.usados += n;
    return true;
  }

  soltar(n: number): void {
    this.usados = Math.max(0, this.usados - n);
  }

  get total(): number {
    return this.usados;
  }
}
