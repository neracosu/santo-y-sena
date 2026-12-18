// Reenvio en flujo de una peticion autenticada al sistema real y de su respuesta a la persona.
// Los cuerpos nunca se acumulan: pipeline con contrapresion en ambos sentidos.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline, Transform, type Readable } from 'node:stream';
import { Cookie } from 'tough-cookie';
import { request, type Dispatcher } from 'undici';
import { haciaPersona, haciaReal } from './cabeceras.js';
import type { Origenes } from './origenes.js';
import * as paginas from './paginas.js';
import { COOKIE_PASE, type Pases } from './pases.js';
import { rutaParaRegistro, type LineaRegistro } from './registro.js';
import { codificacionConocida, reescritor, TACHADO, type Hallazgos } from './reescribir.js';
import { ErrorEntrada, pareceCaida, type Sesion, type Sesiones } from './sesiones.js';
import { mapaDe } from './traducir.js';
import type { Sistema } from './tipos.js';

export interface Acceso {
  persona: string;
  sistema: Sistema;
  origenReal: string;
  host: string; // subdominio opaco, normalizado
  ip: string;
  pase: string; // valor del pase ya verificado (para reemitir su Set-Cookie)
}

// Respuestas en vuelo (SSE, long-poll, descargas) por persona y sistema: un corte las aborta, no solo los pases.
export class EnVuelo {
  private readonly vivas = new Map<() => void, { persona: string; idSistema: string }>();

  // devuelve la funcion que la saca del registro
  registrar(persona: string, idSistema: string, abortar: () => void): () => void {
    this.vivas.set(abortar, { persona, idSistema });
    return () => void this.vivas.delete(abortar);
  }

  cerrar(f: { persona?: string; idSistema?: string }): number {
    let n = 0;
    for (const [abortar, d] of [...this.vivas]) {
      if (f.persona !== undefined && d.persona !== f.persona) continue;
      if (f.idSistema !== undefined && d.idSistema !== f.idSistema) continue;
      this.vivas.delete(abortar);
      try {
        abortar();
      } catch {
        // se corta igual
      }
      n++;
    }
    return n;
  }

  pares(): Array<[string, string]> {
    return [...this.vivas.values()].map((d) => [d.persona, d.idSistema] as [string, string]);
  }

  total(): number {
    return this.vivas.size;
  }
}

export interface Reenvio {
  enVuelo: EnVuelo;
  origenes: Origenes;
  pases: Pases;
  sesiones: Sesiones;
  esquema: 'https' | 'http';
  salida(s: Sistema): Dispatcher;
  calce: string; // ruta del calce
  alSalir(persona: string, idSistema: string): void;
  puedeReentrar(persona: string, idSistema: string): boolean; // tope de reentradas (cuenta la que autoriza)
  // espera tras una reentrada que no sirvio (Ruling 23): mientras dura, las señales de caida no reentran
  restanteEspera(persona: string, idSistema: string): number; // ms que faltan (0: sin espera)
  reentradaInutil(persona: string, idSistema: string): void;
  reentradaUtil(persona: string, idSistema: string): void;
  anotar(l: LineaRegistro): void;
}

// Peticiones de salida: no se reenvian; cierran la sesion y el pase de la persona en ese sistema.
// Solo navegaciones o envios (Sec-Fetch-Dest document/empty, o sin la cabecera): un icono, script, estilo o
// fuente llamado logout.* no expulsa a nadie. Se mira la ruta y los parametros conocidos de salida
// (`action`, `_task` de Roundcube, `route` de phpMyAdmin), nunca valores cualesquiera de la consulta.
const PALABRA_SALIR = /(^|[\/_.-])(logout|log_out|signout|sign_out|logoff|salir)([\/_.-]|$)/i;
const PARAMETROS_SALIR = ['action', '_task', 'route'];

export function esSalida(ruta: string, cabeceras: IncomingMessage['headers']): boolean {
  const dest = cabeceras['sec-fetch-dest'];
  if (dest !== undefined && dest !== 'document' && dest !== 'empty') return false;
  let u: URL;
  try {
    u = new URL(ruta, 'http://puerta.invalid');
  } catch {
    return false;
  }
  let camino = u.pathname;
  try {
    camino = decodeURIComponent(camino);
  } catch {
    // se mira tal cual
  }
  if (PALABRA_SALIR.test(camino)) return true;
  return PARAMETROS_SALIR.some((p) => u.searchParams.getAll(p).some((v) => PALABRA_SALIR.test(v)));
}

// true si `o` es el origen de un host de la puerta (sin puerto) que atiende al sistema `idSistema`.
export function origenDelSistema(r: Pick<Reenvio, 'origenes' | 'esquema'>, o: string, idSistema: string): boolean {
  try {
    const u = new URL(o);
    if (u.protocol !== `${r.esquema}:` || u.port !== '') return false;
    return r.origenes.resolver(u.hostname)?.sistema.id === idSistema;
  } catch {
    return false;
  }
}

// Proteccion contra CSRF entre sistemas: todos los subdominios de la puerta son el mismo «site», asi que
// SameSite no separa un sistema de otro. Para lo que no es GET/HEAD/OPTIONS y para las salidas: si viene
// Origin, debe ser un host de la puerta del MISMO sistema; si no viene, Sec-Fetch-Site debe ser
// same-origin o none (o no venir).
export function mismoSistema(
  r: Pick<Reenvio, 'origenes' | 'esquema'>,
  req: Pick<IncomingMessage, 'headers'>,
  idSistema: string,
): boolean {
  const o = req.headers.origin;
  // con Referrer-Policy no-referrer el navegador manda «Origin: null» aun al mismo origen (Ruling 25)
  if (o === 'null') return req.headers['sec-fetch-site'] === 'same-origin';
  if (typeof o === 'string') return origenDelSistema(r, o, idSistema);
  const sitio = req.headers['sec-fetch-site'];
  return sitio === undefined || sitio === 'same-origin' || sitio === 'none';
}

// Entre sistemas (I5): todos los subdominios de la puerta son el mismo «site», asi que una pagina del sistema A
// puede pedir con <img>, <script>, un iframe o fetch sin CORS al host de B y el navegador manda el pase de B.
// Con Sec-Fetch-Site same-site o cross-site solo pasa lo que trae un Origin (si viene, manda el) o un Referer
// de un host del MISMO sistema, o la navegacion de primer nivel (GET, navigate, document). Sin excepciones
// por tipo de recurso. Sin Sec-Fetch-Site (navegadores viejos) no se decide aqui.
export function entreSitiosPermitido(
  r: Pick<Reenvio, 'origenes' | 'esquema'>,
  req: Pick<IncomingMessage, 'headers' | 'method'>,
  idSistema: string,
): boolean {
  const sitio = req.headers['sec-fetch-site'];
  if (sitio !== 'same-site' && sitio !== 'cross-site') return true;
  const o = req.headers.origin;
  if (typeof o === 'string' && o !== 'null') return origenDelSistema(r, o, idSistema);
  const ref = req.headers.referer;
  if (typeof o !== 'string' && typeof ref === 'string') {
    try {
      if (origenDelSistema(r, new URL(ref).origin, idSistema)) return true;
    } catch {
      // un Referer que no se entiende no cuenta
    }
  }
  return req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
}

// Pagina para una entrada al sistema real que fallo: con la autoridad del agente, el motivo de la clave decide
// (boveda cerrada, falta la jornada, agente caido); cualquier otro fallo es el texto fijo de siempre.
export function paginaDeFallo(e: unknown, nombre: string): paginas.Pagina {
  if (e instanceof ErrorEntrada && e.motivo === 'claves') {
    if (e.autoridad === 'boveda') return paginas.bovedaCerrada(nombre);
    if (e.autoridad === 'jornada') return paginas.faltaJornada(nombre);
    if (e.autoridad === 'sin-autoridad') return paginas.sinAutoridad();
  }
  return paginas.entradaFallida(nombre);
}

const sinConsulta = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

function lineas(v: string | string[] | undefined): string[] {
  return Array.isArray(v) ? v : v ? [v] : [];
}

function tieneCuerpo(req: IncomingMessage): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const n = Number(req.headers['content-length'] ?? '0');
  return Number.isFinite(n) && n > 0;
}

const TIEMPO = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
function esTiempo(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { code?: string }).code;
  return (code !== undefined && TIEMPO.has(code)) || e.name === 'TimeoutError' || /tiempo permitido/.test(e.message);
}

const esPase = (nombre: string): boolean => nombre.toLowerCase() === COOKIE_PASE.toLowerCase();

function cookiesDelNavegador(cookie: string | undefined): Map<string, string> {
  const m = new Map<string, string>();
  for (const par of (cookie ?? '').split(';')) {
    const i = par.indexOf('=');
    if (i <= 0) continue;
    const k = par.slice(0, i).trim();
    if (!m.has(k)) m.set(k, par.slice(i + 1).trim());
  }
  return m;
}

// Set-Cookie para el navegador: solo cookies legibles del frasco cuyo valor el navegador aun no tiene,
// mas el borrado de las legibles que el sistema real borro. Las HttpOnly nunca salen.
function cookiesParaNavegador(sesion: Sesion, urlReal: string, cookieNavegador: string | undefined, setCookie: string[]): string[] {
  const tiene = cookiesDelNavegador(cookieNavegador);
  const salida: string[] = [];
  const presentes = new Set<string>();
  for (const linea of sesion.frasco.paraNavegador(urlReal)) {
    const par = linea.split(';', 1)[0]!;
    const i = par.indexOf('=');
    const nombre = par.slice(0, i);
    if (esPase(nombre)) continue; // una cookie del sistema con el nombre del pase nunca lo pisa
    presentes.add(nombre);
    if (tiene.get(nombre) !== par.slice(i + 1)) salida.push(linea);
  }
  const ahora = Date.now();
  for (const linea of setCookie) {
    const c = Cookie.parse(linea, { loose: true });
    if (!c || !c.key || c.httpOnly || esPase(c.key) || presentes.has(c.key) || !tiene.has(c.key)) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(c.key)) continue;
    const borra = (typeof c.maxAge === 'number' && c.maxAge <= 0) || (c.expires instanceof Date && c.expires.getTime() <= ahora);
    if (borra) salida.push(`${c.key}=; Path=${c.path ?? '/'}; Max-Age=0; Secure`);
  }
  return salida;
}

export async function reenviar(r: Reenvio, acceso: Acceso, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const inicio = Date.now();
  const { persona, sistema, origenReal } = acceso;
  const metodo = req.method ?? 'GET';
  const ruta = req.url ?? '/';
  const urlReal = origenReal + ruta;
  let bytes = 0;
  const paseRenovado = r.pases.cabeceraSetCookie(acceso.pase);

  res.once('close', () => {
    r.anotar({
      t: new Date(inicio).toISOString(),
      persona,
      sistema: sistema.id,
      metodo,
      ruta: rutaParaRegistro(ruta),
      estado: res.statusCode,
      bytes,
      ms: Date.now() - inicio,
    });
  });

  const pagina = (p: paginas.Pagina, cookies: string[] = [paseRenovado], extra: Record<string, string> = {}): void => {
    req.resume();
    bytes = Buffer.byteLength(p.html);
    paginas.enviarPagina(res, p, { 'set-cookie': cookies, ...extra });
  };

  if (!entreSitiosPermitido(r, req, sistema.id)) return pagina(paginas.prohibido(sistema.nombre));

  const salir = esSalida(ruta, req.headers);
  const inseguro = metodo !== 'GET' && metodo !== 'HEAD' && metodo !== 'OPTIONS';
  if ((inseguro || salir) && !mismoSistema(r, req, sistema.id)) return pagina(paginas.prohibido(sistema.nombre));

  if (salir) {
    r.alSalir(persona, sistema.id);
    // borra tambien lo que el calce recordo en sessionStorage (saltos a hermanos)
    return pagina(paginas.salida(sistema.nombre), [r.pases.cabeceraBorrar()], { 'clear-site-data': '"storage"' });
  }

  // si la persona se va, se aborta lo que este pendiente hacia el sistema real
  const corte = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) corte.abort();
  });
  // y si cortan a la persona (o quitan el sistema) mientras la respuesta sigue abierta, se corta todo
  const soltarVuelo = r.enVuelo.registrar(persona, sistema.id, () => {
    corte.abort();
    res.destroy();
  });
  res.once('close', soltarVuelo);

  // una sesion marcada caida por una señal (campo de clave, pulso) vuelve a entrar aqui: pasa por el techo
  if (r.sesiones.porReentrar(persona, sistema.id) && !r.puedeReentrar(persona, sistema.id)) return pagina(paginas.entradaFallida(sistema.nombre));

  let sesion: Sesion;
  try {
    sesion = await r.sesiones.de(persona, sistema);
  } catch (e) {
    // ErrorEntrada u otro: la persona solo ve una pagina fija, nunca el motivo ni la pila
    if (res.destroyed) return;
    return pagina(paginaDeFallo(e, sistema.nombre));
  }
  if (res.destroyed) return;

  const mapa = mapaDe(r.origenes, sistema.id, r.esquema);
  const conCuerpo = tieneCuerpo(req);
  const repetible = !conCuerpo && (metodo === 'GET' || metodo === 'HEAD');
  const dispatcher = r.salida(sistema);

  const redirigir = (destino: string): void => {
    req.resume();
    res.writeHead(302, { location: destino, 'set-cookie': [paseRenovado], 'cache-control': 'no-store', 'content-length': '0' });
    res.end();
  };

  const vencida = (ms: number): void => {
    pagina(paginas.sesionVencida(sistema.nombre), [paseRenovado], { 'retry-after': String(Math.min(900, Math.max(1, Math.ceil(ms / 1000)))) });
  };

  // durante una espera, la pagina de entrada no se ataja hacia la llegada (seria un bucle de
  // redirecciones si la sesion se cayo de verdad) ni se reenvia: pagina 503 propia (Ruling 26)
  const espera = r.restanteEspera(persona, sistema.id);
  // (si la llegada comparte ruta con la entrada, esa ruta es toda la aplicacion: ni 503 ni atajo)
  if (espera > 0 && repetible && !sesion.compartida && sinConsulta(urlReal) === sesion.entrada) return vencida(espera);

  // la pagina de entrada con una sesion viva no se muestra: se va directo a la pagina de llegada
  if (repetible && !sesion.compartida && sinConsulta(urlReal) === sesion.entrada) {
    const destino = mapa.aPuerta(sesion.llegada);
    if (destino) return redirigir(destino);
  }

  const pedir = (s: Sesion): Promise<Dispatcher.ResponseData> => {
    s.frasco.sincronizar(req.headers.cookie, urlReal);
    const cabeceras = haciaReal(req.headers, { mapa, origenReal, ua: s.ua, cookie: s.frasco.cabecera(urlReal) });
    delete cabeceras.expect; // Node ya respondio el 100-continue; undici no lo acepta
    // un 206 sale sin tachar (es un trozo): con la sesion real en el frasco, nada de rangos; el sistema da el 200 entero
    if (s.frasco.tieneHttpOnly()) {
      delete cabeceras.range;
      delete cabeceras['if-range'];
    }
    // un flujo de eventos se pide sin compresion: el sistema no debe acumular trozos para comprimirlos
    if (/text\/event-stream/i.test(String(req.headers.accept ?? ''))) cabeceras['accept-encoding'] = 'identity';
    return request(urlReal, {
      method: metodo as Dispatcher.HttpMethod,
      headers: cabeceras,
      dispatcher,
      signal: corte.signal,
      ...(conCuerpo ? { body: req as Readable } : {}),
    });
  };

  // guarda las cookies de la respuesta y dice si la sesion parece caida
  const leer = (s: Sesion, resp: Dispatcher.ResponseData): { setCookie: string[]; caida: boolean } => {
    const setCookie = lineas(resp.headers['set-cookie']);
    const perdio = s.frasco.perdioSesion(setCookie); // antes de guardar
    s.frasco.guardar(setCookie, urlReal, (v) => s.huella.lleva(v));
    const loc = resp.headers.location;
    const caida = pareceCaida({ estado: resp.statusCode, location: typeof loc === 'string' ? loc : null, perdioSesion: perdio }, s);
    return { setCookie, caida };
  };

  const caido = (e: unknown): void => {
    if (res.destroyed || corte.signal.aborted) return;
    pagina(paginas.sistemaCaido(sistema.nombre, esTiempo(e) ? 504 : 502));
  };

  let resp: Dispatcher.ResponseData;
  try {
    resp = await pedir(sesion);
  } catch (e) {
    return caido(e);
  }
  let leido = leer(sesion, resp);

  // durante la espera tras una reentrada inutil no se reentra: un GET recibe la respuesta tal cual;
  // lo que no se puede repetir recibe la pagina 503, para que la persona sepa que no entro
  const enEspera = leido.caida ? r.restanteEspera(persona, sistema.id) : 0;
  if (enEspera > 0 && !repetible) {
    descartar(resp.body);
    return vencida(enEspera);
  }
  if (leido.caida && enEspera === 0) {
    descartar(resp.body);
    const vieja = sesion;
    // solo la primera peticion que ve caer ESTA sesion lanza la entrada (y cuenta para el tope);
    // las demas se suman a la entrada en curso o usan la sesion que ya la reemplazo
    const lanza = r.sesiones.vigente(persona, sistema.id, vieja);
    if (lanza) {
      // techo: un sistema que parece caido tras cada entrada no provoca una tormenta de entradas
      if (!r.puedeReentrar(persona, sistema.id)) return pagina(paginas.entradaFallida(sistema.nombre));
      r.sesiones.marcarCaida(persona, sistema.id, vieja);
    }
    try {
      sesion = await r.sesiones.de(persona, sistema);
    } catch (e) {
      if (res.destroyed) return;
      return pagina(paginaDeFallo(e, sistema.nombre));
    }
    if (res.destroyed) return;
    // lo que no se puede repetir (POST, PUT, ... o con cuerpo) no se manda dos veces
    if (!repetible) return pagina(paginas.reentrada(sistema.nombre));
    // una ruta con el token de la sesion vieja no se repite (algunos sistemas cierran la sesion nueva al verla)
    const trasladada = trasladar(ruta, vieja, sesion);
    if (trasladada !== null) {
      const destino = mapa.aPuerta(origenReal + trasladada);
      if (destino) return redirigir(destino);
    }
    try {
      resp = await pedir(sesion);
    } catch (e) {
      return caido(e);
    }
    leido = leer(sesion, resp);
    // si la repeticion sigue pareciendo caida no era perdida de sesion (un 401 legitimo, por ejemplo):
    // se entrega tal cual y se abre la espera; si ya no, la reentrada sirvio
    if (lanza) {
      if (leido.caida) r.reentradaInutil(persona, sistema.id);
      else r.reentradaUtil(persona, sistema.id);
    }
  }

  const nonce = randomBytes(16).toString('base64');
  // ninguna cabecera lleva a la persona la sesion real ni la clave (un eco en una cabecera, una Location o un
  // Refresh con la clave): se tachan ANTES de derivar nada de ellas, asi la pagina de «quiere llevarte» tambien
  // ve el valor tachado. Set-Cookie no: ya se guardo en el frasco y no sale a la persona.
  const secretos = sesion.frasco.secretos();
  const tachadas: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(resp.headers)) if (v !== undefined && k !== 'set-cookie') tachadas[k] = v;
  tacharCabeceras(tachadas, secretos, sesion);
  const { cabeceras, fuera } = haciaPersona(tachadas, { mapa, nonceCalce: nonce, origenReal });
  // y otra vez lo que sale, por si la traduccion arma una forma nueva
  tacharCabeceras(cabeceras, secretos, sesion);
  const cookies = [paseRenovado, ...cookiesParaNavegador(sesion, urlReal, req.headers.cookie, leido.setCookie)];

  // la pagina de «quiere llevarte» reemplaza una redireccion o una recarga hacia fuera; en otra respuesta
  // (201 con Location, por ejemplo) solo se quita la cabecera
  const redirige = resp.statusCode >= 300 && resp.statusCode < 400;
  const recargaFuera = resp.headers.refresh !== undefined && cabeceras.refresh === undefined;
  if (fuera !== null && (redirige || recargaFuera)) {
    descartar(resp.body);
    return pagina(paginas.destinoDeFuera(sistema.nombre, fuera), cookies);
  }

  const sinCuerpo = metodo === 'HEAD' || resp.statusCode === 204 || resp.statusCode === 304;
  const hallazgos: Hallazgos = { campoDeClave: false };
  // la salida HTML pasa despues por la sustitucion de origenes: con '/' como \u002f ninguna forma de un
  // origen (literal, escapada, codificada ni //host) aparece en el config y los `real` llegan intactos al calce
  const config = JSON.stringify({ pares: mapa.pares() }).replace(/\//g, '\\u002f');
  // un 206 es un trozo: reescribirlo romperia su content-range; solo se tacha
  // un flujo de eventos (SSE) nunca se reescribe: solo se tacha, y lo de antes de cada salto de linea sale en el acto
  const eventos = /^\s*text\/event-stream\s*(;|$)/i.test(str(resp.headers['content-type']) ?? '');
  const codificacion = str(resp.headers['content-encoding']);
  const hayQueTachar = secretos.length > 0 || !sesion.huella.bytes.vacia();
  // con algo que tachar, un cuerpo que la puerta no sabe descomprimir no sale (no se puede revisar)
  if (hayQueTachar && !sinCuerpo && !codificacionConocida(codificacion)) {
    descartar(resp.body);
    return pagina(paginas.sistemaCaido(sistema.nombre, 502));
  }
  const rw = reescritor({
    tipo: str(resp.headers['content-type']),
    codificacion,
    mapa,
    calce: { src: r.calce, nonce, config },
    hallazgos,
    origenReal,
    // una pagina del sistema que repita la peticion (phpinfo, depuracion) o la clave no muestra ni una ni otra
    tachar: secretos,
    huella: sesion.huella.bytes,
    ...(resp.statusCode === 206 || eventos ? { soloTachar: true } : {}),
  });
  if (rw === null) {
    // cuerpo intacto: se conservan su codificacion y su largo
    for (const k of ['content-encoding', 'content-length'] as const) {
      const v = resp.headers[k];
      if (v !== undefined) cabeceras[k] = v;
    }
  } else if (sinCuerpo) {
    rw.destroy();
  }

  if (eventos) {
    if (cabeceras['cache-control'] === undefined) cabeceras['cache-control'] = 'no-cache';
    cabeceras['x-accel-buffering'] = 'no';
  }
  try {
    res.writeHead(resp.statusCode, { ...cabeceras, 'set-cookie': cookies });
    if (eventos) res.flushHeaders(); // las cabeceras salen ya, aunque el primer evento tarde
  } catch {
    descartar(resp.body);
    rw?.destroy();
    return caido(new Error('cabeceras invalidas'));
  }

  if (sinCuerpo) {
    descartar(resp.body);
    res.end();
    return;
  }

  const contador = new Transform({
    transform(t: Buffer, _enc, cb) {
      bytes += t.length;
      cb(null, t);
    },
  });
  const alTerminar = (err: NodeJS.ErrnoException | null): void => {
    if (err) {
      // el sistema se corto a medio cuerpo, o la persona se fue: nada de un final limpio
      res.destroy();
      descartar(resp.body);
      return;
    }
    if (hallazgos.campoDeClave && !sesion.compartida && sinConsulta(urlReal) === sesion.entrada) r.sesiones.marcarCaida(persona, sistema.id, sesion);
  };
  if (rw) pipeline(resp.body, rw, contador, res, alTerminar);
  else pipeline(resp.body, contador, res, alTerminar);
}

// Si la llegada cambio entre sesiones en algunos segmentos (un token de sesion en la ruta, como el cpsess
// de cPanel), la misma ruta con esos segmentos cambiados por los nuevos; null si no aplica.
export function trasladar(ruta: string, vieja: Sesion, nueva: Sesion): string | null {
  const a = new URL(vieja.llegada).pathname.split('/');
  const b = new URL(nueva.llegada).pathname.split('/');
  if (a.length !== b.length) return null;
  const q = ruta.indexOf('?');
  const segs = (q < 0 ? ruta : ruta.slice(0, q)).split('/');
  let cambio = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] === '' || b[i] === '') return null;
    // solo el segmento que ocupa la MISMA posicion que en la llegada vieja
    if (segs[i] === a[i]) {
      segs[i] = b[i]!;
      cambio = true;
    }
  }
  return cambio ? segs.join('/') + (q < 0 ? '' : ruta.slice(q)) : null;
}

// Cambia por [oculto] los valores de las cookies HttpOnly y las formas de la clave en las cabeceras que salen.
function tacharCabeceras(cab: Record<string, string | string[]>, secretos: string[], sesion: Sesion): void {
  const largos = secretos.filter((x) => x.length >= 16);
  const uno = (v: string): string => {
    let t = sesion.huella.tachar(v, TACHADO);
    for (const x of largos) {
      for (const f of [x, encodeURIComponent(x)]) t = t.split(f).join(TACHADO).split(Buffer.from(f, 'utf8').toString('latin1')).join(TACHADO);
    }
    return t;
  };
  for (const [k, v] of Object.entries(cab)) cab[k] = Array.isArray(v) ? v.map(uno) : uno(v);
}

// Descarta un cuerpo sin leerlo (undici emite RequestAbortedError al destruirlo a medias).
function descartar(cuerpo: Readable): void {
  cuerpo.on('error', () => undefined);
  cuerpo.destroy();
}

function str(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

