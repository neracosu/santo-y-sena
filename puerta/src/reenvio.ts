// Reenvio en flujo de una peticion autenticada al sistema real y de su respuesta a la persona.
// Los cuerpos nunca se acumulan: pipeline con contrapresion en ambos sentidos.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline, Transform, type Readable } from 'node:stream';
import { Cookie } from 'tough-cookie';
import { request, type Dispatcher } from 'undici';
import type { ClaseAviso } from './agente.js';
import type { Ajustes } from './ajustes.js';
import { haciaPersona, haciaReal } from './cabeceras.js';
import { hayNombreDeClave, seInspecciona, tipoAdmisible, TOPE_INSPECCION } from './cuerpo.js';
import { campoDeFicha, fichasEnCuerpo, fichasEnTexto, ponerClave, vigiaDeFicha, type Fichas } from './ficha.js';
import { INCLUIDAS } from './incluidas.js';
import { origenConClave, type Origenes } from './origenes.js';
import * as paginas from './paginas.js';
import { COOKIE_PASE, type Pases } from './pases.js';
import { rutaParaRegistro, type LineaRegistro, type ReglaRegistro } from './registro.js';
import {
  alResponder, aprobarRuta, CABECERAS_DE_METODO, caminoConPuntos, decidirPeticion, paginaDeRuta, porRitmo, type Analisis, type Aprobaciones, type Clase,
  type Retenido, type Ritmo, type Veredicto,
} from './reglas.js';
import { codificacionConocida, formasDeSecreto, reescritor, TACHADO, type Hallazgos } from './reescribir.js';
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
  ajustes: Ajustes; // ajustes automaticos por sistema (sin compresion tras dos fallos seguidos)
  origenes: Origenes;
  pases: Pases;
  sesiones: Sesiones;
  fichas: Fichas; // escalon 4 (entrada: 'persona'): fichas de un solo uso en el campo de clave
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
  // reglas dentro del sistema (solo los sistemas con `guardado`, reglas.ts)
  ritmo: Ritmo;
  aprobaciones: Aprobaciones;
  retenido: Retenido; // bytes de cuerpo retenidos para la inspeccion, en toda la puerta
  pedirRuta(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase): Promise<true | string>;
  aviso(clase: ClaseAviso, idPersona?: string, idSistema?: string): void;
  esperaAprobacionMs?: number; // 60 s
  suspendida(nombre: string): paginas.Pagina | null;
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

// Inactividad maxima mientras se leen los primeros bytes del cuerpo para la regla del campo de clave.
const ESPERA_CUERPO_MS = 60_000;

// Lee hasta `tope` bytes del cuerpo sin abrir nada hacia el sistema real. `completo`: el cuerpo termino ahi. Si no,
// lo leido vuelve al flujo (unshift) y el resto sigue en el con contrapresion. null si la persona se fue o se corto.
// `tomar` descuenta cada trozo del tope de bytes retenidos de la puerta: si no cabe, 'lleno'.
function leerPrimeros(
  req: IncomingMessage, tope: number, senal: AbortSignal, tomar: (n: number) => boolean,
): Promise<{ primeros: Buffer; completo: boolean } | 'tiempo' | 'lleno' | null> {
  return new Promise((resolver) => {
    const trozos: Buffer[] = [];
    let n = 0;
    let listo = false;
    let reloj: NodeJS.Timeout;
    const armar = (): void => {
      clearTimeout(reloj);
      reloj = setTimeout(() => terminar('tiempo'), ESPERA_CUERPO_MS);
    };
    const terminar = (v: { primeros: Buffer; completo: boolean } | 'tiempo' | 'lleno' | null): void => {
      if (listo) return;
      listo = true;
      clearTimeout(reloj);
      req.off('readable', leer);
      req.off('end', alFin);
      req.off('error', alError);
      senal.removeEventListener('abort', alError);
      if (v !== null && typeof v !== 'string' && !v.completo) req.unshift(v.primeros);
      resolver(v);
    };
    const leer = (): void => {
      armar();
      let t: Buffer | null;
      while (n < tope && (t = req.read() as Buffer | null) !== null) {
        if (!tomar(t.length)) return terminar('lleno');
        trozos.push(t);
        n += t.length;
      }
      if (n >= tope) terminar({ primeros: Buffer.concat(trozos), completo: false });
    };
    const alFin = (): void => terminar({ primeros: Buffer.concat(trozos), completo: true });
    const alError = (): void => terminar(null);
    if (senal.aborted) return resolver(null);
    req.on('readable', leer);
    req.once('end', alFin);
    req.once('error', alError);
    senal.addEventListener('abort', alError, { once: true });
    leer();
  });
}

export async function reenviar(r: Reenvio, acceso: Acceso, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const inicio = Date.now();
  const { persona, sistema, origenReal } = acceso;
  const metodo = req.method ?? 'GET';
  const ruta = req.url ?? '/';
  // lo que se pide al sistema real: la ruta tal cual llego, o la canonica si el dueño la aprobo (reglas.ts)
  let urlReal = origenReal + ruta;
  let bytes = 0;
  let regla: ReglaRegistro | undefined; // la regla que intervino, para el registro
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
      ...(regla !== undefined ? { regla } : {}),
    });
  });

  const pagina = (p: paginas.Pagina, cookies: string[] = [paseRenovado], extra: Record<string, string> = {}): void => {
    req.resume();
    bytes = Buffer.byteLength(p.html);
    paginas.enviarPagina(res, p, { 'set-cookie': cookies, ...extra });
  };

  // la ficha del escalon 4 nunca va en la direccion ni en una cabecera: la peticion muere aqui y la ficha queda gastada
  const fichasFuera = fichasEnTexto(`${ruta}\n${req.rawHeaders.join('\n')}`);
  if (fichasFuera.length > 0) {
    for (const f of fichasFuera) r.fichas.usar(f, persona, sistema.id);
    regla = 'ficha';
    return pagina(paginas.fichaInvalida(sistema.nombre));
  }

  // un segmento de punto (`.`, `..`, `..;x`, %2e) no se reescribe ni se reenvia: lo decidido es lo que se manda (Ruling 47)
  if (caminoConPuntos(ruta)) {
    regla = 'ruta';
    return pagina(paginas.peticionMala(400));
  }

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

  // ---- reglas dentro del sistema: despues del CSRF y antes de sesiones.de (solo sistemas del agente) ----
  const g = sistema.guardado;
  let cuerpo: Readable | Buffer | null = tieneCuerpo(req) ? req : null;
  // bytes de este cuerpo descontados del tope de la puerta: se devuelven al tener la respuesta, al bloquear o al cerrar
  let retenidos = 0;
  const soltarRetenidos = (): void => {
    r.retenido.soltar(retenidos);
    retenidos = 0;
  };
  res.once('close', soltarRetenidos);
  // con un cuerpo a medio leer, la pagina de bloqueo cierra la conexion (lo que falta no se lee)
  let aMedias = false;
  // una pagina propia nunca retiene el cuerpo: lo leido se suelta antes de responder
  const bloquear = (p: paginas.Pagina, x?: ReglaRegistro): void => {
    soltarRetenidos();
    if (x !== undefined) regla = x;
    if (!aMedias) return pagina(p);
    req.pause();
    res.once('finish', () => req.destroy());
    pagina(p, [paseRenovado], { connection: 'close' });
  };
  // la aprobacion del dueño (reglas.ts: vigente, o se pide y se espera); null: la cortaron o la persona se fue
  const aprobar = async (v: Extract<Veredicto, { que: 'pide' }>): Promise<true | string | null> => {
    const x = await aprobarRuta(r, persona, sistema.id, v, corte.signal);
    return x === null || res.destroyed || corte.signal.aborted ? null : x;
  };
  let analisis: Analisis | null = null;
  // escalon 4: la ficha valida que vino en el cuerpo (ya gastada) y el Content-Type unico con que se leyo
  let ficha: string | null = null;
  let tipoFicha: string | undefined;
  if (g) {
    const rapido = porRitmo(g, persona, r.ritmo);
    if (rapido !== null && rapido.que === 'bloquea') {
      if (r.ritmo.avisar(persona, sistema.id)) r.aviso('ritmo', persona, sistema.id);
      return bloquear(rapido.pagina, rapido.regla);
    }
    // el cuerpo: se miran los primeros 256 KiB antes de abrir nada hacia el sistema real (campo de clave, `_method`
    // y parametros de enrutamiento); todo Content-Type que no sea un binario conocido se inspecciona
    const tipo = req.headersDistinct['content-type'];
    let primeros: Buffer | null = null;
    // un Content-Type demasiado largo o con demasiadas fronteras haria la inspeccion cara (bucle de eventos): no pasa
    if (cuerpo !== null && !tipoAdmisible(tipo)) return bloquear(paginas.peticionMala(400), 'clave');
    if (cuerpo !== null && seInspecciona(tipo)) {
      const codificado = str(req.headers['content-encoding']);
      // un cuerpo comprimido no se puede revisar: no pasa
      if (codificado !== undefined && codificado.trim().toLowerCase() !== 'identity') return bloquear(paginas.peticionMala(415), 'clave');
      const leido = await leerPrimeros(req, TOPE_INSPECCION, corte.signal, (n) => {
        if (!r.retenido.tomar(n)) return false;
        retenidos += n;
        return true;
      });
      if (leido === null || res.destroyed) return void res.destroy();
      aMedias = typeof leido === 'string' || !leido.completo;
      if (leido === 'lleno') return bloquear(paginas.puertaOcupada(), 'clave');
      if (leido === 'tiempo') return bloquear(paginas.peticionMala(408), 'clave');
      primeros = leido.primeros;
      cuerpo = leido.completo ? leido.primeros : req;
    }
    // una ficha en el cuerpo: solo sirve completa, como valor entero de un solo campo de clave, en un sistema con la
    // entrada de la persona y hacia el origen exacto de `inicio` (o un `permitidos` https); toda ficha que vino queda
    // gastada, sirva o no
    let exento: string | undefined;
    if (primeros !== null) {
      const halladas = fichasEnCuerpo(tipo, primeros);
      if (halladas.length > 0) {
        const f = halladas.length === 1 ? halladas[0]! : null;
        const unico = tipo === undefined ? undefined : tipo.length === 1 ? tipo[0] : null;
        const nombre = f !== null && unico !== null && cuerpo === primeros ? campoDeFicha(unico, primeros, f) : null;
        let valida = f !== null && nombre !== null && g.entrada === 'persona' && inseguro && hayNombreDeClave([nombre]) && origenConClave(sistema, new URL(origenReal));
        for (const x of halladas) {
          const propia = r.fichas.usar(x, persona, sistema.id);
          if (x === f) valida = valida && propia;
        }
        if (!valida) return bloquear(paginas.fichaInvalida(sistema.nombre), 'ficha');
        ficha = f;
        tipoFicha = unico ?? undefined;
        exento = nombre!;
      }
    }
    const d = decidirPeticion(g, metodo, ruta, primeros !== null ? { tipo, primeros } : null, true, exento);
    analisis = d.analisis;
    const v = d.veredicto;
    if (v.que === 'bloquea') return bloquear(v.pagina, v.regla);
    if (v.que === 'pide') {
      regla = v.regla;
      // mientras se espera, el cuerpo no va al sistema real: queda lo leido (hasta 256 KiB) y el resto en el socket
      const x = await aprobar(v);
      if (x === null) return;
      if (x !== true) return bloquear(paginaDeRuta(x, sistema.nombre, r.suspendida), v.regla);
      // se reenvia exactamente el camino aprobado (con la consulta de la peticion)
      const q = ruta.indexOf('?');
      urlReal = origenReal + v.camino + (q < 0 ? '' : ruta.slice(q));
    }
  }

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
  const conCuerpo = cuerpo !== null;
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

  // escalon 4: hasta entrar se usa el agente de usuario del navegador de la persona (el que resolvio el CAPTCHA)
  const uaPersona = String(req.headers['user-agent'] ?? 'Mozilla/5.0');
  // el envio con la ficha: la clave (con el permiso del agente de ahora) en el lugar de la ficha, en el cuerpo entero
  let conFicha = false;
  if (ficha !== null) {
    // una sola ficha por sesion (Ruling 48): tras el primer envio con ficha, ninguno otro sale
    if (!sesion.porEntrar || sesion.fichaEnviada) return bloquear(paginas.fichaInvalida(sistema.nombre), 'ficha');
    // tras un rechazo se espera, sin tocar el sistema real (como la entrada con Chromium)
    const falta = r.sesiones.restanteRechazo(persona, sistema.id);
    if (falta > 0) {
      soltarRetenidos();
      return vencida(falta);
    }
    let puesto: Buffer | null;
    try {
      puesto = ponerClave(tipoFicha, cuerpo as Buffer, ficha, await r.sesiones.claveParaFicha(persona, sistema, sesion));
    } catch (e) {
      if (res.destroyed) return;
      soltarRetenidos();
      return pagina(paginaDeFallo(e, sistema.nombre));
    }
    if (res.destroyed) return;
    if (puesto === null) return bloquear(paginas.fichaInvalida(sistema.nombre), 'ficha');
    // desde aqui la sesion pudo quedar dentro del sistema real; otro envio con ficha que llego a la vez no sale
    if (!r.sesiones.fichaSale(persona, sistema.id, sesion)) return bloquear(paginas.fichaInvalida(sistema.nombre), 'ficha');
    cuerpo = puesto;
    conFicha = true;
  }

  // lo que pasa en flujo hacia el sistema real (sin inspeccionar, o despues de los primeros 256 KiB) se vigila: una
  // ficha no sale ni a medias; si aparece, la peticion se corta y la ficha queda gastada
  let fichaEnFlujo = false;
  if (cuerpo !== null && !Buffer.isBuffer(cuerpo)) {
    const origen = cuerpo;
    const vigia = vigiaDeFicha((f) => {
      fichaEnFlujo = true;
      r.fichas.usar(f, persona, sistema.id);
    });
    origen.on('error', (e) => vigia.destroy(e));
    origen.pipe(vigia);
    cuerpo = vigia;
  }

  const pedir = (s: Sesion): Promise<Dispatcher.ResponseData> => {
    s.frasco.sincronizar(req.headers.cookie, urlReal);
    const cabeceras = haciaReal(req.headers, { mapa, origenReal, ua: s.ua !== '' ? s.ua : uaPersona, cookie: s.frasco.cabecera(urlReal) });
    if (conFicha && Buffer.isBuffer(cuerpo)) cabeceras['content-length'] = String(cuerpo.length);
    // escalon 4, por entrar: la pagina de entrada se pide entera (un 304 dejaria en el navegador una ficha vieja)
    if (g?.entrada === 'persona' && s.porEntrar) {
      delete cabeceras['if-none-match'];
      delete cabeceras['if-modified-since'];
    }
    delete cabeceras.expect; // Node ya respondio el 100-continue; undici no lo acepta
    // un 206 sale sin tachar (es un trozo): con la sesion real en el frasco, nada de rangos; el sistema da el 200 entero
    if (s.frasco.tieneHttpOnly()) {
      delete cabeceras.range;
      delete cabeceras['if-range'];
    }
    // un flujo de eventos se pide sin compresion: el sistema no debe acumular trozos para comprimirlos
    if (/text\/event-stream/i.test(String(req.headers.accept ?? '')) || r.ajustes.sinComprimir(sistema.id)) cabeceras['accept-encoding'] = 'identity';
    // con reglas se decidio con el metodo real y el de `_method`: ninguna cabecera cambia el metodo en el sistema real
    if (g) for (const h of CABECERAS_DE_METODO) delete cabeceras[h];
    return request(urlReal, {
      method: metodo as Dispatcher.HttpMethod,
      headers: cabeceras,
      dispatcher,
      signal: corte.signal,
      ...(cuerpo !== null ? { body: cuerpo } : {}),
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

  const aplazadaAntes = sesion.aplazada;
  let resp: Dispatcher.ResponseData;
  try {
    resp = await pedir(sesion);
  } catch (e) {
    soltarRetenidos();
    if (fichaEnFlujo) {
      aMedias = true;
      return bloquear(paginas.fichaInvalida(sistema.nombre), 'ficha');
    }
    return caido(e);
  }
  // con la respuesta en la mano, lo leido del cuerpo ya salio hacia el sistema real
  soltarRetenidos();
  let leido = leer(sesion, resp);

  // escalon 4: el sistema contesto el envio con la ficha (Ruling 48). Solo es un rechazo si la respuesta vuelve a pedir
  // la clave (se decide al terminar de leerla); si no, o si no se puede saber, la sesion queda como entrada, haya o no
  // una cookie HttpOnly nueva (un sistema PHP o una entrada en dos pasos no la ponen)
  let concluida = !conFicha;
  // una redireccion hacia un origen de este mismo sistema (el del envio u otro de los suyos)
  const redireccionPropia = (x: Dispatcher.ResponseData): boolean => {
    const loc = x.headers.location;
    if (x.statusCode < 300 || x.statusCode >= 400 || typeof loc !== 'string') return false;
    try {
      return mapa.aPuerta(new URL(loc, urlReal).href) !== null;
    } catch {
      return false;
    }
  };
  // esta peticion es la pagina que sigue a esa redireccion (si es HTML y no otra redireccion, concluye al terminar)
  // (la que ya estaba aplazada ANTES de pedir: una respuesta que salio antes del envio con ficha no decide nada)
  const sigueAFicha = !conFicha && metodo === 'GET' && aplazadaAntes !== undefined;
  const llegadaTrasFicha = (): string => {
    let l = urlReal;
    const loc = resp.headers.location;
    if (resp.statusCode >= 300 && resp.statusCode < 400 && typeof loc === 'string') {
      try {
        const u = new URL(loc, urlReal);
        if (u.origin === new URL(urlReal).origin) l = u.href;
      } catch {
        // la llegada es la pagina del envio
      }
    }
    // la llegada termina en el navegador: nunca con la clave
    if (sesion.huella.lleva(l)) l = sinConsulta(l);
    return sesion.huella.lleva(l) ? sistema.inicio : l;
  };
  const concluir = (pideClave: boolean): void => {
    if (concluida) return;
    concluida = true;
    r.sesiones.trasFicha(persona, sistema.id, sesion, pideClave ? { ok: false } : { ok: true, llegada: llegadaTrasFicha(), ua: uaPersona });
  };

  // una redireccion propia no dice si entro (Ruling 54): lo dira la pagina que el navegador pida despues. Se aplaza al
  // ver las cabeceras, antes de que el navegador pueda seguirla
  if (conFicha && redireccionPropia(resp)) {
    concluida = true;
    r.sesiones.aplazarFicha(persona, sistema.id, sesion, { llegada: llegadaTrasFicha(), ua: uaPersona, envio: sinConsulta(urlReal) });
  }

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

  // las descargas (Content-Disposition: attachment): permitidas, bloqueadas (ni un byte del archivo sale) o pedidas
  // al dueño (la respuesta espera sin leerse)
  if (g) {
    const v = alResponder(g, metodo, urlReal.slice(origenReal.length), resp.headers, analisis ?? undefined);
    if (v.que === 'bloquea') {
      descartar(resp.body);
      concluir(false);
      return bloquear(v.pagina, v.regla);
    }
    if (v.que === 'pide') {
      regla = v.regla;
      concluir(false);
      const x = await aprobar(v);
      if (x !== true) descartar(resp.body);
      if (x === null) return;
      if (x !== true) return bloquear(paginaDeRuta(x, sistema.nombre, r.suspendida), v.regla);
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
    concluir(false);
    return pagina(paginas.destinoDeFuera(sistema.nombre, fuera), cookies);
  }

  const sinCuerpo = metodo === 'HEAD' || resp.statusCode === 204 || resp.statusCode === 304;
  const hallazgos: Hallazgos = { campoDeClave: false };
  // la salida HTML pasa despues por la sustitucion de origenes: con '/' como \u002f ninguna forma de un
  // origen (literal, escapada, codificada ni //host) aparece en el config y los `real` llegan intactos al calce
  // escalon 4: mientras la persona no entro ni gasto su ficha, cada pagina HTML trae una ficha nueva y el usuario para el calce (que los
  // escribe en los campos de la receta, o en los que encuentre); nunca la clave
  const datosCalce: Record<string, unknown> = { pares: mapa.pares() };
  const fichaNueva = (): string => {
    const u = sinConsulta(urlReal);
    const vistas = (sesion.paginasFicha ??= []);
    if (!vistas.includes(u) && vistas.length < 8) vistas.push(u);
    return r.fichas.nueva(persona, sistema.id);
  };
  const esHtml = /^\s*text\/html\s*(;|$)/i.test(str(resp.headers['content-type']) ?? '');
  if (g?.entrada === 'persona' && sesion.porEntrar && !sesion.fichaEnviada && esHtml && !sinCuerpo && resp.statusCode !== 206) {
    const receta = g.receta ?? (g.plantilla ? INCLUIDAS[g.plantilla].receta : null);
    datosCalce.entrada = {
      ficha: fichaNueva(), usuario: sesion.usuario ?? '', ...(receta ? { selUsuario: receta.usuario, selClave: receta.clave } : {}),
    };
    // una pagina con ficha nunca se guarda en cache (la ficha es de un solo uso)
    cabeceras['cache-control'] = 'no-store';
    for (const h of ['etag', 'last-modified', 'expires']) delete cabeceras[h];
  }
  const config = JSON.stringify(datosCalce).replace(/\//g, '\\u002f');
  // un 206 es un trozo: reescribirlo romperia su content-range; solo se tacha
  // un flujo de eventos (SSE) nunca se reescribe: solo se tacha, y lo de antes de cada salto de linea sale en el acto
  const eventos = /^\s*text\/event-stream\s*(;|$)/i.test(str(resp.headers['content-type']) ?? '');
  const codificacion = str(resp.headers['content-encoding']);
  const hayQueTachar = secretos.length > 0 || !sesion.huella.bytes.vacia();
  // con algo que tachar, un cuerpo que la puerta no sabe descomprimir no sale (no se puede revisar)
  if (hayQueTachar && !sinCuerpo && !codificacionConocida(codificacion)) {
    descartar(resp.body);
    concluir(false);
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
    concluir(false);
    return caido(new Error('cabeceras invalidas'));
  }

  if (sinCuerpo) {
    descartar(resp.body);
    concluir(false);
    res.end();
    return;
  }

  const contador = new Transform({
    transform(t: Buffer, _enc, cb) {
      bytes += t.length;
      cb(null, t);
    },
  });
  // solo cuenta si la puerta tuvo que descomprimir (rw) y lo que fallo fue el descompresor, no la persona ni la red
  const comprimida = rw !== null && !['', 'identity'].includes((codificacion ?? '').trim().toLowerCase());
  const alTerminar = (err: NodeJS.ErrnoException | null): void => {
    // la respuesta al envio con la ficha volvio a mostrar un campo de clave: el sistema no acepto la entrada
    concluir(hallazgos.campoDeClave);
    // escalon 4 (Ruling 54): la pagina que siguio a la redireccion tras la ficha dice si la entrada sirvio; una
    // respuesta cortada solo cuenta si ya mostro el campo de clave
    if (sigueAFicha && sesion.aplazada === aplazadaAntes && esHtml && !redireccionPropia(resp) && (!err || hallazgos.campoDeClave)) {
      let llegada = sesion.huella.lleva(urlReal) ? sinConsulta(urlReal) : urlReal;
      if (sesion.huella.lleva(llegada)) llegada = sistema.inicio;
      // rechazo solo si es una pagina de entrada la que vuelve a pedir la clave (la de inicio, una que entrego ficha
      // o la del envio): otra pagina con un campo de clave (un «confirma con tu clave» ya adentro) no lo es
      const u = sinConsulta(urlReal);
      const enEntrada = u === sesion.entrada || u === aplazadaAntes!.envio || (sesion.paginasFicha ?? []).includes(u);
      const rechazo = hallazgos.campoDeClave && enEntrada;
      // una pagina de error (4xx, 5xx) sin campo de clave no dice nada: decide el plazo
      if (rechazo || (resp.statusCode >= 200 && resp.statusCode < 300)) r.sesiones.concluirAplazada(persona, sistema.id, sesion, rechazo, llegada);
    }
    if (comprimida) {
      if (!err) r.ajustes.anotarBien(sistema.id, 'descompresion');
      else if (typeof err.code === 'string' && /^(Z_|ERR_BROTLI)/.test(err.code)) r.ajustes.anotarFallo(sistema.id, 'descompresion');
    }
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
      for (const f of formasDeSecreto(x)) t = t.split(f).join(TACHADO).split(Buffer.from(f, 'utf8').toString('latin1')).join(TACHADO);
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

