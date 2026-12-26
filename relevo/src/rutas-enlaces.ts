// Rutas HTTP de S para los enlaces (ESPECIFICACION.md 14). E firma cada peticion con IK_E (x-santo-firma);
// R no se autentica: usa el testigo al azar que S le dio al aceptar su solicitud. Nunca registra cuerpos.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import {
  ErrorMensaje, leerAcuse, leerAprobacion, leerRechazo, leerRegistro, leerReto, leerRevelacion, leerSolicitud, type CableRegistro,
} from '@santo-y-sena/nucleo/enlaces';
import { ETIQUETA_DELEGACION, leerAprobacionRespaldo, leerDelegacion } from '@santo-y-sena/nucleo/equipos';
import { b64u, concatenar, deB64u, sha256, verificar } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmados, firmaValida, leerCabecera, Usadas, VENTANA_MS } from './auth.js';
import { Excede, leerCuerpo, objetoJson, Ritmo } from './comun.js';
import {
  Enlaces, ErrorEnlaces, TOPES_ARCHIVOS, TOPES_ENLACES, type CodigoEnlace, type PlanArchivos, type TopesArchivos, type TopesEnlaces,
} from './enlaces.js';
import type { EnlacesParaExtensiones } from './extensiones.js';
import { CARGA_PUSH_ENLACE, suscripcionValida, type EnviarPush } from './push.js';
import { crearRutasArchivos, type FirmaDeE } from './rutas-archivos.js';
import { Trozos } from './trozos.js';

export { TOPES_ENLACES, type TopesEnlaces } from './enlaces.js';

const ESPERA_MAX_S = 25;
/** El registro con un secreto de 64 KiB mide unos 87,7 KiB en base64url; lo demas son mensajes chicos. */
const TOPE_REGISTRO = 90_000;
const TOPE_MENSAJE = 2048;
const TOPE_PUSH = 8192;
/** Esperas largas abiertas a la vez, por clave y en total: pasado el tope se responde sin esperar. */
const ESPERAS_POR_CLAVE = 16;
const ESPERAS_TOTAL = 4096;

const RE_ID = /^[A-Za-z0-9_-]{22}$/;

export type Codigo = CodigoEnlace | 'firma' | 'grande';
const ERRORES: Record<Codigo, [number, string]> = {
  vencida: [404, 'Este enlace ya no está disponible.'],
  ocupada: [409, 'Ya hay una solicitud abierta para este enlace.'],
  invalido: [400, 'Los datos no son válidos.'],
  firma: [401, 'Firma no válida.'],
  limite: [429, 'Se alcanzó un límite; vuelve a intentar más tarde.'],
  orden: [409, 'El mensaje llegó fuera de orden.'],
  grande: [413, 'El mensaje es demasiado grande.'],
  existe: [409, 'Ese enlace ya está registrado.'],
  lleno: [507, 'El servidor no tiene espacio para más archivos por ahora.'],
  vetado: [403, 'Desde esta cuenta no se pueden adjuntar archivos.'],
};

export function responder(res: ServerResponse, estado: number, obj?: unknown, cerrarConexion = false): void {
  if (res.headersSent || res.writableEnded) return;
  const cab: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  if (cerrarConexion) cab.connection = 'close';
  if (obj === undefined) {
    res.writeHead(estado, cab);
    res.end();
    return;
  }
  cab['content-type'] = 'application/json; charset=utf-8';
  res.writeHead(estado, cab);
  res.end(JSON.stringify(obj));
}

/** Un error con la forma de 14.1. */
export function fallo(res: ServerResponse, codigo: Codigo, texto?: string): void {
  const [estado, porDefecto] = ERRORES[codigo];
  responder(res, estado, { error: texto ?? porDefecto, codigo }, codigo === 'grande');
}

/**
 * Familia y sistema del navegador a partir del User-Agent, en un texto corto y fijo («Chrome en Android»).
 * Es un dato que dice quien pide: S no lo puede comprobar. El User-Agent crudo no se guarda ni se reenvia.
 */
export function navegadorDe(ua: string | undefined): string {
  const u = typeof ua === 'string' ? ua.slice(0, 512) : '';
  const familia =
    /\bEdg(?:e|A|iOS)?\//.test(u) ? 'Edge'
    : /\bOPR\/|\bOpera\b/.test(u) ? 'Opera'
    : /\bSamsungBrowser\//.test(u) ? 'Samsung Internet'
    : /\b(?:Firefox|FxiOS)\//.test(u) ? 'Firefox'
    : /\b(?:Chrome|CriOS|Chromium)\//.test(u) ? 'Chrome'
    : /\bVersion\/[\d.]+.*\bSafari\//.test(u) ? 'Safari'
    : '';
  const sistema =
    /\bAndroid\b/.test(u) ? 'Android'
    : /\biPhone\b/.test(u) ? 'iPhone'
    : /\biPad\b/.test(u) ? 'iPad'
    : /\bWindows\b/.test(u) ? 'Windows'
    : /\bCrOS\b/.test(u) ? 'ChromeOS'
    : /\bMacintosh\b|\bMac OS X\b/.test(u) ? 'macOS'
    : /\bLinux\b/.test(u) ? 'Linux'
    : '';
  if (familia === '') return 'Navegador desconocido';
  return sistema === '' ? familia : `${familia} en ${sistema}`;
}

/** Quien espera un cambio, por clave. */
export class Esperas {
  private readonly m = new Map<string, Set<() => void>>();
  private total = 0;

  despertar(k: string): void {
    for (const f of [...(this.m.get(k) ?? [])]) f();
  }

  despertarTodas(): void {
    for (const set of [...this.m.values()]) for (const f of [...set]) f();
  }

  /**
   * Espera hasta que `listo()` sea cierto al despertar, pase el plazo o se cierre la conexion.
   * Devuelve false si la conexion se cerro (ya no hay a quien responder).
   */
  esperar(k: string, ms: number, res: ServerResponse, listo: () => boolean): Promise<boolean> {
    const set = this.m.get(k) ?? new Set<() => void>();
    if (set.size >= ESPERAS_POR_CLAVE || this.total >= ESPERAS_TOTAL) return Promise.resolve(true);
    this.m.set(k, set);
    this.total++;
    return new Promise((fin) => {
      let cerrada = false;
      const terminar = (responder: boolean) => {
        if (cerrada) return;
        cerrada = true;
        clearTimeout(timer);
        set.delete(alDespertar);
        this.total--;
        if (set.size === 0 && this.m.get(k) === set) this.m.delete(k);
        fin(responder);
      };
      const alDespertar = () => {
        let ya = true;
        try {
          ya = listo();
        } catch {
          ya = true;
        }
        if (ya) terminar(true);
      };
      const timer = setTimeout(() => terminar(true), ms);
      set.add(alDespertar);
      res.on('close', () => terminar(false));
    });
  }
}

export interface OpcionesRutasEnlaces {
  archivo: string;
  reloj: () => number;
  /** Clave de los limites por IP de quien pide. */
  claveIp: (req: IncomingMessage) => string;
  push?: EnviarPush;
  topes?: Partial<TopesEnlaces>;
  /** Archivos adjuntos: la carpeta de los trozos. Sin esto no hay archivos y sus rutas no existen. */
  archivos?: {
    dir: string;
    topes?: Partial<TopesArchivos>;
    /** Lo que una extension le concede a ese emisor; `usado` dice los bytes vivos a cargo de una cuenta. */
    plan?: (ikE: string, usado: (cuenta: string) => number) => PlanArchivos | null;
  };
}

export interface RutasEnlaces {
  manejar(req: IncomingMessage, res: ServerResponse, metodo: string, ruta: string, query: string): Promise<void>;
  /** La puerta al almacen para las extensiones (aprobadores de respaldo). */
  paraExtensiones(): EnlacesParaExtensiones;
  purgar(): void;
  cerrar(): void;
}

export function crearRutasEnlaces(o: OpcionesRutasEnlaces): RutasEnlaces {
  const reloj = o.reloj;
  const topes: TopesEnlaces = { ...TOPES_ENLACES, ...o.topes };
  const esperas = new Esperas();
  let cerrado = false;
  const oyentes: Array<(ikE: string, id: string) => void> = [];
  const almacen = new Enlaces(o.archivo, reloj, topes, (ikE, id) => {
    esperas.despertar(`e:${ikE}`);
    esperas.despertar(`r:${id}`);
    for (const f of oyentes) {
      try {
        f(ikE, id);
      } catch {
        // el cambio ya esta guardado: lo que falle en una extension no lo deshace
      }
    }
  }, o.archivos && { trozos: new Trozos(o.archivos.dir), ...(o.archivos.topes ? { topes: o.archivos.topes } : {}) });
  const usadas = new Usadas(topes.firmasPorLlave);
  const creaciones = new Ritmo(topes.creacionesPorIpHora, 3_600_000);
  const solicitudes = new Ritmo(topes.solicitudesPorIpMin, 60_000);
  const cambiosPush = new Ritmo(topes.cambiosPushPorHora, 3_600_000);

  /**
   * Firma de E valida, dentro de la ventana y no usada antes. `recordar: false` solo la verifica. Los trozos de un
   * archivo son muchos y se recuerdan aparte: si llenan su memoria, E todavia puede aprobar o cancelar.
   */
  const firmaDeE: FirmaDeE = (req, ikE, metodo, ruta, cuerpo, recordar = true, memoria = 'e') => {
    const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
    const ahora = reloj();
    if (!f || Math.abs(ahora - f.ts) > VENTANA_MS || !firmaValida('ed25519', ikE, f, metodo, ruta, cuerpo)) return false;
    return !recordar || usadas.usar(`${memoria}:${ikE}`, b64u(sha256(bytesFirmados(metodo, ruta, f.ts, cuerpo))), ahora);
  };

  const archivos = o.archivos && crearRutasArchivos({
    almacen, dir: dirname(o.archivo), firmaDeE, claveIp: o.claveIp, reloj,
    topes: { ...TOPES_ARCHIVOS, ...o.archivos.topes },
    plan: (ikE) => o.archivos?.plan?.(ikE, (cuenta) => almacen.usoDeCuenta(cuenta)) ?? null,
  });

  /** Lee un mensaje del nucleo y exige que su id sea el de la ruta; lo invalido es `invalido`. */
  const mensajeDe = <T extends { id: string }>(j: () => unknown, leer: (x: unknown) => T, id: string): T => {
    let m: T;
    try {
      m = leer(j());
    } catch {
      throw new ErrorEnlaces('invalido');
    }
    if (m.id !== id) throw new ErrorEnlaces('invalido');
    return m;
  };
  const mensaje = <T extends { id: string }>(cuerpo: Buffer, leer: (x: unknown) => T, id: string): T => mensajeDe(() => objetoJson(cuerpo), leer, id);

  const segundos = (query: string, nombre: string): number | undefined => {
    const v = new URLSearchParams(query).get(nombre);
    return v !== null && /^[0-9]{1,15}$/.test(v) ? Number(v) : undefined;
  };
  const plazoDe = (query: string): number => Math.min(segundos(query, 'espera') ?? 0, ESPERA_MAX_S) * 1000;

  const avisar = (ikE: string): void => {
    const sub = almacen.pushDe(ikE);
    if (!o.push || !sub) return;
    let p: Promise<void>;
    try {
      p = Promise.resolve(o.push(sub, CARGA_PUSH_ENLACE));
    } catch {
      return;
    }
    p.catch((e: unknown) => {
      const st = (e as { statusCode?: number } | null)?.statusCode;
      if ((st === 404 || st === 410) && almacen.pushDe(ikE)?.endpoint === sub.endpoint) almacen.fijarPush(ikE, null);
    }).catch(() => {
      // guardar fallo o el emisor ya no existe: se reintenta con el siguiente 404/410
    });
  };

  // ---------- de E ----------

  const registrar = async (req: IncomingMessage, res: ServerResponse, ruta: string): Promise<void> => {
    const cuerpo = await leerCuerpo(req, TOPE_REGISTRO);
    let r: CableRegistro;
    try {
      const j = objetoJson(cuerpo);
      leerRegistro(j);
      r = { version: 1, id: j.id as string, c: j.c as string, nonce: j.nonce as string, ik_e: j.ik_e as string, creada: j.creada as number, vence: j.vence as number };
    } catch {
      return fallo(res, 'invalido');
    }
    // solo quien tiene la privada de ik_e registra con ella
    if (!firmaDeE(req, r.ik_e, 'POST', ruta, cuerpo, false)) return fallo(res, 'firma');
    // los topes van antes de recordar la firma: un alta rechazada no deja nada en memoria
    const ip = o.claveIp(req);
    almacen.comprobarRegistro(r, ip);
    const ahora = reloj();
    if (!creaciones.puede(ip, ahora)) return fallo(res, 'limite', 'Demasiados enlaces nuevos desde tu conexión; espera una hora.');
    if (!firmaDeE(req, r.ik_e, 'POST', ruta, cuerpo)) return fallo(res, 'firma');
    almacen.registrar(r, ip);
    creaciones.contar(ip, ahora);
    responder(res, 201, {});
  };

  const esB64De32 = (ik: string): boolean => {
    try {
      return ik.length === 43 && deB64u(ik).length === 32;
    } catch {
      return false;
    }
  };

  /** El reto nombra la solicitud que contesta (14.3): el C que quien aprueba vio en el estado. */
  const aplicarReto = (id: string, j: Record<string, unknown>, respaldo?: string): void => {
    const m = mensajeDe(() => j, leerReto, id);
    const c = j.compromiso;
    if (typeof c !== 'string' || !esB64De32(c)) throw new ErrorEnlaces('invalido');
    almacen.reto(id, b64u(m.nE), c, respaldo);
  };

  /**
   * Aprobacion de un respaldo («Aprobadores de respaldo»). S solo la guarda si la delegacion que trae nombra esa
   * invitacion, su IK_E, su vencimiento y ese IK_B, y la firmo ese IK_E. Es defensa contra abuso: R lo verifica todo.
   */
  const aplicarAprobacionRespaldo = (id: string, ikB: string, j: Record<string, unknown>): void => {
    const e = mensajeDe(() => j, leerAprobacionRespaldo, id).entrega;
    const ikE = almacen.emisorDe(id);
    const item = almacen.item(id);
    if (ikE === undefined || item === undefined) throw new ErrorEnlaces('vencida');
    let vale = false;
    try {
      const d = leerDelegacion(e.delegacion);
      vale =
        d.id === id && b64u(d.emisorPublica) === ikE && b64u(d.respaldoPublica) === ikB && d.vence === item.vence &&
        verificar(d.emisorPublica, concatenar(new TextEncoder().encode(ETIQUETA_DELEGACION), e.delegacion), e.firmaDelegacion);
    } catch {
      // delegacion mal formada
    }
    if (!vale) throw new ErrorEnlaces('invalido');
    almacen.aprobar(
      id,
      { aprobado: b64u(e.aprobado), firma: b64u(e.firma), enc: b64u(e.enc), ct: b64u(e.ct), delegacion: b64u(e.delegacion), firma_delegacion: b64u(e.firmaDelegacion) },
      ikB,
    );
  };

  const estadoEmisor = async (req: IncomingMessage, res: ServerResponse, ruta: string, query: string, ikE: string): Promise<void> => {
    if (!firmaDeE(req, ikE, 'GET', ruta, Buffer.alloc(0), false)) return fallo(res, 'firma');
    // de un emisor que S no conoce no se guarda nada (tampoco su firma) ni se espera: no tiene invitaciones
    if (!almacen.conoce(ikE)) return responder(res, 200, almacen.estadoEmisor(ikE));
    if (!firmaDeE(req, ikE, 'GET', ruta, Buffer.alloc(0))) return fallo(res, 'firma');
    const v = segundos(query, 'v');
    const plazo = plazoDe(query);
    if (v !== undefined && v === almacen.version(ikE) && plazo > 0 && !cerrado) {
      if (!(await esperas.esperar(`e:${ikE}`, plazo, res, () => almacen.version(ikE) !== v))) return;
    }
    responder(res, 200, almacen.estadoEmisor(ikE));
  };

  const fijarPush = async (req: IncomingMessage, res: ServerResponse, ruta: string, ikE: string): Promise<void> => {
    const cuerpo = await leerCuerpo(req, TOPE_PUSH);
    if (!firmaDeE(req, ikE, 'PUT', ruta, cuerpo, false)) return fallo(res, 'firma');
    if (!almacen.conoce(ikE)) return fallo(res, 'vencida');
    if (!firmaDeE(req, ikE, 'PUT', ruta, cuerpo)) return fallo(res, 'firma');
    let j: Record<string, unknown>;
    try {
      j = objetoJson(cuerpo);
    } catch {
      return fallo(res, 'invalido');
    }
    const s = j.suscripcion;
    if (j.version !== 1 || (s !== null && !suscripcionValida(s))) return fallo(res, 'invalido');
    const nueva = s === null ? null : { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } };
    // la app la manda cada vez que abre: si es la que ya esta, no se toca el disco ni se gasta el cupo
    if (almacen.pushIgual(ikE, nueva)) return responder(res, 204);
    // cada cambio reescribe el archivo entero: tiene tope por IP y por emisor
    const ahora = reloj();
    const claves = [`ip:${o.claveIp(req)}`, `e:${ikE}`];
    if (!claves.every((k) => cambiosPush.puede(k, ahora))) return fallo(res, 'limite', 'Demasiados cambios de los avisos; vuelve a intentar más tarde.');
    almacen.fijarPush(ikE, nueva);
    for (const k of claves) cambiosPush.contar(k, ahora);
    responder(res, 204);
  };

  /**
   * Rutas de E sobre una invitacion: se verifican con el ik_e guardado. Inexistente o vencida: `vencida`. Sin una
   * firma valida de ese ik_e la respuesta es la misma `vencida`, byte a byte: quien no es el dueno no distingue un
   * id que existe (vivo, usado o destruido) de uno que no.
   */
  const deEmisor = async (req: IncomingMessage, res: ServerResponse, metodo: string, ruta: string, id: string, accion: string | undefined): Promise<void> => {
    const cuerpo = metodo === 'DELETE' ? Buffer.alloc(0) : await leerCuerpo(req, TOPE_MENSAJE);
    const ikE = almacen.emisorDe(id);
    if (ikE === undefined || !firmaDeE(req, ikE, metodo, ruta, cuerpo)) return fallo(res, 'vencida');
    if (accion === undefined) {
      almacen.cancelar(id);
      return responder(res, 204);
    }
    if (accion === 'reto') {
      let j: Record<string, unknown>;
      try {
        j = objetoJson(cuerpo);
      } catch {
        return fallo(res, 'invalido');
      }
      aplicarReto(id, j);
      return responder(res, 204);
    }
    if (accion === 'aprobacion') {
      const e = mensaje(cuerpo, leerAprobacion, id).entrega;
      almacen.aprobar(id, { aprobado: b64u(e.aprobado), firma: b64u(e.firma), enc: b64u(e.enc), ct: b64u(e.ct) });
      return responder(res, 204);
    }
    if (accion === 'rechazo') {
      const m = mensaje(cuerpo, leerRechazo, id);
      return responder(res, 200, { version: 1, id, fallos: almacen.rechazar(id, m.motivo) });
    }
    // liberar: {version, id}, la misma forma que el acuse
    mensaje(cuerpo, leerAcuse, id);
    almacen.liberar(id);
    responder(res, 204);
  };

  // ---------- de R ----------

  const solicitar = async (req: IncomingMessage, res: ServerResponse, id: string): Promise<void> => {
    const cuerpo = await leerCuerpo(req, TOPE_MENSAJE);
    const m = mensaje(cuerpo, leerSolicitud, id);
    const ahora = reloj();
    const ip = o.claveIp(req);
    if (!solicitudes.puede(ip, ahora)) return fallo(res, 'limite', 'Demasiados intentos desde tu conexión; espera un minuto.');
    // cuenta todo intento bien formado, tambien los que no abren nada (id inexistente, ocupada)
    solicitudes.contar(ip, ahora);
    const { testigo, ikE } = almacen.solicitar(id, b64u(m.compromiso), navegadorDe(req.headers['user-agent']));
    responder(res, 201, { version: 1, id, solicitud: testigo });
    avisar(ikE);
  };

  const estadoSolicitud = async (res: ServerResponse, query: string, id: string, testigo: string): Promise<void> => {
    const actual = almacen.estadoSolicitud(id, testigo);
    const pedido = segundos(query, 'paso');
    const plazo = plazoDe(query);
    // un testigo ya cerrado (paso 9) no espera nunca, pida el paso que pida: su estado ya no cambia
    if (pedido !== undefined && actual.paso !== 9 && actual.paso <= pedido && plazo > 0 && !cerrado) {
      const sigue = await esperas.esperar(`r:${id}`, plazo, res, () => {
        const p = almacen.estadoSolicitud(id, testigo).paso;
        return p === 9 || p > pedido;
      });
      if (!sigue) return;
    }
    responder(res, 200, { version: 1, id, ...almacen.estadoSolicitud(id, testigo) });
  };

  const despachar = async (req: IncomingMessage, res: ServerResponse, metodo: string, ruta: string, query: string): Promise<void> => {
    const noPermitido = () => responder(res, 405, { error: 'Método no permitido.' });
    if (ruta === '/api/enlaces') return metodo === 'POST' ? registrar(req, res, ruta) : noPermitido();

    const em = /^\/api\/enlaces\/emisor\/([^/]+)(\/push)?$/.exec(ruta);
    if (em) {
      const ikE = em[1]!;
      if (em[2] === undefined ? metodo !== 'GET' : metodo !== 'PUT') return noPermitido();
      if (!esB64De32(ikE)) return fallo(res, 'invalido');
      return em[2] === undefined ? estadoEmisor(req, res, ruta, query, ikE) : fijarPush(req, res, ruta, ikE);
    }

    const partes = ruta.slice('/api/enlaces/'.length).split('/');
    const id = partes[0]!;
    // un id con otra forma no existe: igual que uno vencido
    if (partes.length === 1) {
      if (metodo !== 'GET' && metodo !== 'DELETE') return noPermitido();
      if (!RE_ID.test(id)) return fallo(res, 'vencida');
      return metodo === 'GET' ? responder(res, 200, almacen.registro(id)) : deEmisor(req, res, metodo, ruta, id, undefined);
    }
    const accion = partes[1]!;
    if (archivos && id === 'emisor' && partes.length === 3 && partes[2] === 'archivos') {
      if (metodo !== 'GET') return noPermitido();
      return esB64De32(accion) ? archivos.topeVigente(req, res, ruta, accion) : fallo(res, 'invalido');
    }
    if (archivos && accion === 'archivo') return archivos.manejar(req, res, metodo, ruta, id, partes.slice(2));
    if (partes.length === 2 && ['reto', 'aprobacion', 'rechazo', 'liberar', 'solicitud'].includes(accion)) {
      if (metodo !== 'POST') return noPermitido();
      if (!RE_ID.test(id)) {
        await leerCuerpo(req, TOPE_MENSAJE);
        return fallo(res, 'vencida');
      }
      return accion === 'solicitud' ? solicitar(req, res, id) : deEmisor(req, res, metodo, ruta, id, accion);
    }
    if (archivos && accion === 'solicitud' && partes.length === 5 && partes[3] === 'archivo') {
      if (metodo !== 'GET') return noPermitido();
      if (!RE_ID.test(id) || !RE_ID.test(partes[2]!)) return fallo(res, 'vencida');
      return archivos.bajar(res, id, partes[2]!, partes[4]!);
    }
    if (archivos && accion === 'solicitud' && partes.length === 4 && partes[3] === 'denuncia') {
      if (metodo !== 'POST') return noPermitido();
      if (!RE_ID.test(id) || !RE_ID.test(partes[2]!)) return fallo(res, 'vencida');
      return archivos.denunciar(req, res, id, partes[2]!);
    }
    if (accion === 'solicitud' && (partes.length === 3 || (partes.length === 4 && ['revelacion', 'acuse', 'soltar'].includes(partes[3]!)))) {
      const testigo = partes[2]!;
      if (partes.length === 3) {
        if (metodo !== 'GET') return noPermitido();
        if (!RE_ID.test(id) || !RE_ID.test(testigo)) return fallo(res, 'vencida');
        return estadoSolicitud(res, query, id, testigo);
      }
      if (metodo !== 'POST') return noPermitido();
      const cuerpo = await leerCuerpo(req, TOPE_MENSAJE);
      if (!RE_ID.test(id) || !RE_ID.test(testigo)) return fallo(res, 'vencida');
      if (partes[3] === 'revelacion') {
        const m = mensaje(cuerpo, leerRevelacion, id);
        almacen.revelar(id, testigo, b64u(m.publicaR), b64u(m.nR));
      } else if (partes[3] === 'acuse') {
        mensaje(cuerpo, leerAcuse, id);
        almacen.acusar(id, testigo);
      } else {
        // soltar: {version, id}, la misma forma que el acuse. Puede llegar por sendBeacon (text/plain): el tipo no se mira.
        mensaje(cuerpo, leerAcuse, id);
        almacen.soltar(id, testigo);
      }
      return responder(res, 204);
    }
    responder(res, 404, { error: 'No encontrado.' });
  };

  return {
    async manejar(req, res, metodo, ruta, query) {
      try {
        await despachar(req, res, metodo, ruta, query);
      } catch (e) {
        if (e instanceof ErrorEnlaces) return fallo(res, e.codigo);
        if (e instanceof ErrorMensaje) return fallo(res, 'invalido');
        if (e instanceof Excede) return fallo(res, 'grande');
        throw e;
      }
    },
    paraExtensiones() {
      return {
        emisorDe: (id) => almacen.emisorDe(id),
        item: (id) => almacen.item(id),
        registro: (id) => almacen.registro(id),
        reto: (id, ikB, cuerpo) => aplicarReto(id, cuerpo, ikB),
        aprobacion: (id, ikB, cuerpo) => aplicarAprobacionRespaldo(id, ikB, cuerpo),
        rechazo: (id, ikB, cuerpo) => almacen.rechazar(id, mensajeDe(() => cuerpo, leerRechazo, id).motivo, ikB),
        alCambiar: (f) => {
          oyentes.push(f);
        },
      };
    },
    purgar() {
      const ahora = reloj();
      creaciones.limpiar(ahora);
      solicitudes.limpiar(ahora);
      cambiosPush.limpiar(ahora);
      usadas.limpiar(ahora);
      archivos?.purgar();
      almacen.purgar();
    },
    cerrar() {
      cerrado = true;
      esperas.despertarTodas();
    },
  };
}
