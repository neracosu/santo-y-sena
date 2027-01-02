// Relevo: transportista de mensajes opacos entre el agente y el telefono. Nunca registra cuerpos.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { abrirRegistro, idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { b64u, deB64u, hpkeNuevo, sha256 } from '@santo-y-sena/nucleo/primitivas';
import { Agentes, MAX_AGENTES, type RegistroAgente } from './agentes.js';
import { buscarAlta, leerQuitados, type Alta } from './altas.js';
import { bytesFirmados, firmaValida, leerCabecera, llaveValida, Usadas, VENTANA_MS } from './auth.js';
import { CABECERA_DE, decidirAltaAgente, decidirAltaTelefono, PROVISIONALES_POR_SESION, puedeDejar } from './autorizar.js';
import { Excede, leerCuerpo, objetoJson, Ritmo } from './comun.js';
import { alArrancar, Buzones, TOPES_BUZONES, type Buzon, type Respaldo, type Suscripcion, type Tipo, type TopesBuzones } from './buzones.js';
import { cspDe, origenPuertaValido, servirEstatico } from './estaticos.js';
import { TOPES_ARCHIVOS, type TopesArchivos } from './enlaces.js';
import { crearExtensiones, esRutaDeExtension, type Extension, type Extensiones } from './extensiones.js';
import { crearRutasEnlaces, type RutasEnlaces, type TopesEnlaces } from './rutas-enlaces.js';
import { CARGA_PUSH, CARGA_PUSH_AVISO, CARGA_PUSH_GENERADA, suscripcionValida, type EnviarPush } from './push.js';

export const PUERTO_DEFECTO = 3050;
export const TOPE_MENSAJE = 65536;
/** Por buzon de destino (los sin firma se cuentan aparte) y, en los depositos firmados, tambien por quien deja. */
export const MENSAJES_POR_MIN = 60;
export { VENCE_MAX_MS } from './buzones.js';

/** Topes del relevo publico (ademas de los del almacen): por IP de origen. */
export interface TopesRelevo extends TopesBuzones {
  /** solo los depositos sin firma y los de quien su agente todavia no respalda, durante la gracia */
  depositosPorIpMin: number;
  creacionesPorIpHora: number;
  /** agentes admitidos */
  agentes: number;
  /** telefonos en la lista de un agente */
  telefonosPorAgente: number;
  /** sesiones de emparejar en la lista de un agente */
  sesionesPorAgente: number;
  /** buzones provisionales vivos a la vez por sesion */
  provisionalesPorSesion: number;
}
export const TOPES_RELEVO: TopesRelevo = {
  ...TOPES_BUZONES,
  depositosPorIpMin: 30,
  creacionesPorIpHora: 10,
  agentes: MAX_AGENTES,
  telefonosPorAgente: 7,
  sesionesPorAgente: 3,
  provisionalesPorSesion: PROVISIONALES_POR_SESION,
};

const ESPERA_MAX_S = 25;
const PURGA_MS = 60_000;
const AVISO_ALTAS_MS = 3_600_000;
/**
 * Lo que se espera a que llegue una peticion entera. Tiene que ser mas que lo que la app espera por cada trozo de un
 * archivo (PLAZO_SUBIDA_MS en pwa/src/subida.ts, 120 s): si no, a una red lenta S la corta antes con un 408.
 */
export const PLAZO_PETICION_MS = 150_000;
const TOPE_CUERPO_PETICION = TOPE_MENSAJE + 1024;
const TOPE_CUERPO_PUSH = 8192;
const TOPE_CUERPO_ACUSE = 256;
const TOPE_CUERPO_RESPALDO = 4096;
/** Lo mas que puede durar una sesion de emparejar (s). */
const DURA_MAX_S = 900;
/** Lo que un buzon provisional sobrevive a su sesion. */
const MARGEN_PROVISIONAL_MS = 300_000;
const ID_AGENTE = /^[A-Za-z0-9_-]{43}$/;
const ID_SESION = /^[A-Za-z0-9_-]{22}$/;
const ID_RE = '[A-Za-z0-9_-]{1,64}';

export interface OpcionesRelevo {
  datos: string;
  puerto: number;
  dirPwa: string;
  /** Codigos de alta, que escribe la orden del operador. Por omision, altas.json junto a `datos`. */
  altas?: string;
  /** Agentes admitidos, que escribe el relevo. Por omision, agentes.json junto a `datos`. */
  agentes?: string;
  /** Agentes que el operador manda sacar, que escribe su orden. Por omision, quitados.json junto a `datos`. */
  quitados?: string;
  reloj?: () => number;
  push?: EnviarPush;
  /** Clave publica VAPID, para que la PWA se suscriba (GET /api/vapid). */
  vapidPublica?: string;
  /** Para las pruebas: otros topes. */
  topes?: Partial<TopesRelevo>;
  /** https://<dominio de la puerta>: la app del miembro habla con ella directo; solo agrega ese origen a connect-src. */
  origenPuerta?: string;
  /**
   * Secreto que solo conocen Apache (en su include, de root) y el relevo. Con el, X-Forwarded-For solo se cree
   * si la peticion trae X-Santo-Proxy con ese valor: otro proceso del servidor que hable directo con el puerto
   * local no elige su IP. Sin el, se cree a cualquier par local (instalaciones viejas y pruebas).
   */
  secretoProxy?: string;
  /**
   * Archivo de los enlaces persona a persona (ESPECIFICACION.md 14). Sin el, el relevo no ofrece
   * /api/enlaces ni la pagina /i/<id>.
   */
  enlaces?: string;
  /** Para las pruebas: otros topes de los enlaces. */
  topesEnlaces?: Partial<TopesEnlaces>;
  /** Carpeta de los trozos de los archivos adjuntos. Sin ella, o sin `enlaces`, el relevo no ofrece archivos. */
  archivos?: string;
  /** Otros topes de los archivos adjuntos (ver leerTopesArchivos). */
  topesArchivos?: Partial<TopesArchivos>;
  /**
   * Modulos aparte que atienden las rutas bajo /api/equipos/ (ver extensiones.ts). El relevo las consulta, en
   * orden, antes de responder 404 a una ruta de esas y a ninguna otra. Sin ellas no cambia nada.
   */
  extensiones?: Extension[];
}

export const CABECERA_PROXY = 'x-santo-proxy';

/** 32 a 128 caracteres de base64url: va tal cual en una cabecera y en el include de Apache. */
export function secretoProxyValido(s: string): string {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(s)) throw new Error('secretoProxy no es valido (32 a 128 caracteres base64url)');
  return s;
}

/**
 * Los topes de archivos de un JSON del operador: un objeto con claves de TopesArchivos y enteros de 0 en adelante.
 * Lanza si no, y dice cual: un tope mal escrito no se ignora en silencio.
 */
export function leerTopesArchivos(ruta: string): Partial<TopesArchivos> {
  let j: Record<string, unknown>;
  try {
    j = objetoJson(readFileSync(ruta));
  } catch (e) {
    throw new Error(`no se pudieron leer los topes de archivos de ${ruta}: ${(e as Error).message}`);
  }
  const topes: Partial<TopesArchivos> = {};
  for (const [k, v] of Object.entries(j)) {
    if (!Object.hasOwn(TOPES_ARCHIVOS, k)) throw new Error(`topes de archivos: no existe la clave «${k}» (${ruta})`);
    if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Error(`topes de archivos: «${k}» debe ser un entero de 0 en adelante (${ruta})`);
    topes[k as keyof TopesArchivos] = v as number;
  }
  return topes;
}

function vieneDelProxy(req: IncomingMessage, secreto: string | undefined): boolean {
  if (secreto === undefined) return true;
  const c = req.headers[CABECERA_PROXY];
  if (typeof c !== 'string') return false;
  const a = Buffer.from(c, 'utf8');
  const b = Buffer.from(secreto, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * IP de quien pide. Detras de Apache el par del socket es 127.0.0.1 y la IP real es la ultima de
 * X-Forwarded-For (la que agrego Apache; las anteriores las pudo poner el cliente). Si el par no es
 * 127.0.0.1, la cabecera no se cree; con `secretoProxy`, tampoco si no viene de Apache (X-Santo-Proxy).
 */
export function ipDe(req: IncomingMessage, secretoProxy?: string): string {
  const par = req.socket.remoteAddress ?? '';
  const local = par === '127.0.0.1' || par === '::ffff:127.0.0.1';
  const xff = req.headers['x-forwarded-for'];
  if (local && typeof xff === 'string' && xff.trim() !== '' && vieneDelProxy(req, secretoProxy)) {
    const ultima = xff.split(',').at(-1)!.trim();
    if (ultima !== '' && ultima.length <= 64) return ultima;
  }
  return par;
}

/**
 * Clave de los limites por IP: una IPv4 entera, o la red /64 de una IPv6 (quien tiene una /64 tiene 2^64
 * direcciones; contarlas una por una no limita nada).
 */
export function claveDeIp(ip: string): string {
  const a = ip.toLowerCase().replace(/%.*$/, '');
  if (!a.includes(':')) return a;
  const v4 = /^(?:::ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (v4) return v4[1]!;
  const [izq, der, ...mas] = a.split('::');
  if (mas.length > 0) return a;
  const i = izq === '' ? [] : izq!.split(':');
  const d = der === undefined || der === '' ? [] : der.split(':');
  if (der === undefined ? i.length !== 8 : i.length + d.length > 7) return a;
  const todo = der === undefined ? i : [...i, ...Array<string>(8 - i.length - d.length).fill('0'), ...d];
  if (!todo.every((h) => /^[0-9a-f]{1,4}$/.test(h))) return a;
  return todo.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/** Una lectura en espera de mensajes. */
interface Espera {
  conAcuse: boolean;
  despertar: () => void;
}

function json(res: ServerResponse, estado: number, obj?: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  if (obj === undefined) {
    res.writeHead(estado, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end();
    return;
  }
  res.writeHead(estado, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

/** La prueba de alta con su forma; null si no la tiene. Lo que lleve dentro se comprueba al abrirla. */
function leerPrueba(x: unknown): { enc: string; ct: string } | null {
  if (typeof x !== 'object' || x === null) return null;
  const { enc, ct } = x as { enc?: unknown; ct?: unknown };
  return typeof enc === 'string' && typeof ct === 'string' ? { enc, ct } : null;
}

/** La lista de telefonos y sesiones de un agente; null si algo no tiene su forma o pasa de su tope: nada se recorta. */
function leerRespaldo(j: Record<string, unknown>, topes: TopesRelevo): { telefonos: string[]; sesiones: Array<{ id: string; dura: number }> } | null {
  const { telefonos, sesiones } = j;
  if (Object.keys(j).length !== 2 || !Array.isArray(telefonos) || !Array.isArray(sesiones)) return null;
  if (telefonos.length > topes.telefonosPorAgente || sesiones.length > topes.sesionesPorAgente) return null;
  if (!telefonos.every((t): t is string => typeof t === 'string' && llaveValida('p256', t))) return null;
  const leidas: Array<{ id: string; dura: number }> = [];
  for (const s of sesiones as unknown[]) {
    const { id, dura } = (s ?? {}) as { id?: unknown; dura?: unknown };
    if (typeof id !== 'string' || !ID_SESION.test(id)) return null;
    if (typeof dura !== 'number' || !Number.isSafeInteger(dura) || dura < 1 || dura > DURA_MAX_S) return null;
    leidas.push({ id, dura });
  }
  if (new Set(telefonos).size !== telefonos.length || new Set(leidas.map((s) => s.id)).size !== leidas.length) return null;
  return { telefonos, sesiones: leidas };
}

/** Lo que recibe un cliente de antes cuando ya no se le acepta (426). */
const actualizar = { error: 'Cierra la app y vuelve a abrirla.', codigo: 'actualizar' };

function tamano(cuerpo: unknown): number {
  return Buffer.byteLength(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo));
}

export function crearRelevo(o: OpcionesRelevo): { escuchar(): Promise<void>; cerrar(): Promise<void> } {
  const csp = cspDe(o.origenPuerta === undefined ? undefined : origenPuertaValido(o.origenPuerta));
  const secretoProxy = o.secretoProxy === undefined ? undefined : secretoProxyValido(o.secretoProxy);
  const reloj = o.reloj ?? (() => Date.now());
  const topes: TopesRelevo = { ...TOPES_RELEVO, ...o.topes };
  const buzones = new Buzones(o.datos, reloj, topes);
  const agentes = new Agentes(o.agentes ?? join(dirname(o.datos), 'agentes.json'), reloj, topes.agentes);
  // quien probo su llave manda: con el relevo viejo otro pudo tomar su id, y su buzon lo dejaria fuera para siempre
  const ajenos = buzones.agentes().filter(({ id, publica }) => {
    const reg = agentes.obtener(id);
    return reg?.probado && reg.ed25519 !== publica;
  });
  if (ajenos.length > 0) {
    alArrancar('guardar el archivo de buzones', o.datos, () => ajenos.forEach(({ id }) => buzones.borrar(id)));
    console.error(`relevo: se borro ${ajenos.length} buzon(es) de agente que tenia otra llave; el agente admitido lo crea de nuevo solo`);
  }
  // una linea de registro por hora como mucho, aunque el fallo se repita
  const avisador = () => {
    let ultimo = -Infinity;
    return (texto: string) => {
      const ahora = reloj();
      if (ahora - ultimo < AVISO_ALTAS_MS) return;
      ultimo = ahora;
      console.error(texto);
    };
  };
  const rutaQuitados = o.quitados ?? join(dirname(o.datos), 'quitados.json');
  const avisarQuitados = avisador();
  /**
   * Saca a los agentes que marco el operador (altas.ts). La marca se anota al final: un corte en el medio lo repite. Si no se
   * puede, se reintenta en la purga siguiente. Uno ya sacado que reaparece sin registro (se restauro un archivo de antes)
   * sale otra vez en lugar de adoptarse.
   */
  const aplicarQuitados = () => {
    try {
      for (const [id, marca] of leerQuitados(rutaQuitados)) {
        if (agentes.quitadoCon(id) === marca && (agentes.obtener(id) || !buzones.obtener(id))) continue;
        buzones.quitarAgente(id);
        agentes.quitar(id, marca);
        console.error(`relevo: se saco al servidor ${id.slice(0, 8)}, por orden del operador`);
      }
    } catch (e) {
      avisarQuitados(`relevo: no se pudo aplicar quitados.json (${(e as NodeJS.ErrnoException).code ?? 'dañado'}); se reintenta cada minuto`);
    }
  };
  aplicarQuitados();
  // un buzon de agente que no este en la lista es de antes de ella, o la lista se perdio
  alArrancar('guardar el archivo de agentes', agentes.ruta, () => agentes.adoptarTodos(buzones.agentes(), buzones.migrado));
  alArrancar('guardar el archivo de buzones', o.datos, () => buzones.aplicarRespaldos(agentes.conLista()));
  const rutaAltas = o.altas ?? join(dirname(o.datos), 'altas.json');
  const avisarAltas = avisador();
  // contra ella sellan los agentes su prueba de alta. Nunca se guarda: al reiniciar es otra
  const llave = hpkeNuevo();
  llave.catch(() => {
    // quien la espere recibe el error
  });
  const usadas = new Usadas();
  const ritmo = new Ritmo(MENSAJES_POR_MIN, 60_000);
  /** los de la gracia, aparte: desde dos IP, un extraño dejaria sin minuto a los telefonos que firman */
  const ritmoGracia = new Ritmo(MENSAJES_POR_MIN, 60_000);
  /** por la llave de quien deja, no por su id: borrar el buzon y crearlo de nuevo no da otro minuto */
  const ritmoDe = new Ritmo(MENSAJES_POR_MIN, 60_000);
  const porIp = new Ritmo(topes.depositosPorIpMin, 60_000);
  /** lo que dejo cada provisional, por buzon y sesion: tampoco empieza de cero si borra su buzon */
  const dejadosProvisional = new Map<string, { veces: number; vence: number }>();
  const creacionesPorIp = new Ritmo(topes.creacionesPorIpHora, 3_600_000);
  const esperas = new Map<string, Set<Espera>>();
  const enlaces: RutasEnlaces | undefined =
    o.enlaces === undefined
      ? undefined
      : crearRutasEnlaces({
          archivo: o.enlaces,
          reloj,
          claveIp: (req) => claveDeIp(ipDe(req, secretoProxy)),
          ...(o.push ? { push: o.push } : {}),
          ...(o.topesEnlaces ? { topes: o.topesEnlaces } : {}),
          ...(o.archivos === undefined
            ? {}
            : {
                archivos: {
                  dir: o.archivos,
                  ...(o.topesArchivos ? { topes: o.topesArchivos } : {}),
                  // las extensiones se crean despues (necesitan los enlaces): se miran en cada peticion
                  plan: (ikE, usado) => extensiones?.planArchivos(ikE, usado) ?? null,
                },
              }),
        });
  const extensiones: Extensiones | undefined =
    o.extensiones === undefined || o.extensiones.length === 0
      ? undefined
      : crearExtensiones(o.extensiones, { reloj, ...(enlaces ? { enlaces: enlaces.paraExtensiones() } : {}) });
  let ultimaPurga = reloj();

  // borra lo vencido y los buzones abandonados (30 dias sin lectura del dueno)
  const purgar = () => {
    const ahora = reloj();
    ultimaPurga = ahora;
    ritmo.limpiar(ahora);
    ritmoGracia.limpiar(ahora);
    ritmoDe.limpiar(ahora);
    porIp.limpiar(ahora);
    for (const [k, d] of dejadosProvisional) if (ahora >= d.vence) dejadosProvisional.delete(k);
    creacionesPorIp.limpiar(ahora);
    usadas.limpiar(ahora);
    try {
      enlaces?.purgar();
    } catch {
      // disco lleno o similar: se reintenta en la siguiente vuelta
    }
    extensiones?.purgar();
    aplicarQuitados();
    const borrados: string[] = [];
    try {
      borrados.push(...buzones.purgar());
    } catch {
      // disco lleno o similar: se reintenta en la siguiente vuelta
    }
    try {
      agentes.purgar((id) => {
        buzones.borrar(id);
        borrados.push(id);
      });
    } catch {
      // igual
    }
    for (const id of borrados) {
      ritmo.olvidar(id);
      ritmoGracia.olvidar(id);
      despertar(id);
    }
    soltarBorrados();
  };

  function despertar(id: string): void {
    // primero quienes leen con acuse: un lector de antes borra al leer y los dejaria sin el mensaje
    const todas = [...(esperas.get(id) ?? [])];
    for (const e of todas) if (e.conAcuse) e.despertar();
    for (const e of todas) if (!e.conAcuse) e.despertar();
  }

  /** Tras desalojar buzones quitados: quien esperaba en uno no se queda colgado. */
  const soltarBorrados = () => {
    for (const id of [...esperas.keys()]) if (!buzones.obtener(id)) despertar(id);
  };

  const avisarPush = (id: string, sub: Suscripcion, carga: string) => {
    if (!o.push) return;
    let p: Promise<void>;
    try {
      p = Promise.resolve(o.push(sub, carga));
    } catch {
      return;
    }
    p.catch((e: unknown) => {
      const st = (e as { statusCode?: number } | null)?.statusCode;
      if ((st === 404 || st === 410) && buzones.obtener(id)?.push?.endpoint === sub.endpoint) buzones.fijarPush(id, null);
    }).catch(() => {
      // guardar fallo: la suscripcion sigue en memoria y se reintenta con el siguiente 404/410
    });
  };

  /**
   * Autentica al dueno del buzon; responde 401 y devuelve false si falla. La firma usada se recuerda por el id enviado (el
   * que firma la ruta), no por el resuelto: un alias se borra con su buzon, y la misma firma volveria a servir.
   */
  const autenticar = (req: IncomingMessage, res: ServerResponse, id: string, enviado: string, metodo: string, ruta: string, cuerpo: Buffer): boolean => {
    const b = buzones.obtener(id);
    const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
    const ahora = reloj();
    if (!b || !f || Math.abs(ahora - f.ts) > VENTANA_MS || !firmaValida(b.tipo as Tipo, b.publica, f, metodo, ruta, cuerpo) || !usadas.usar(enviado, b64u(sha256(bytesFirmados(metodo, ruta, f.ts, cuerpo))), ahora)) {
      json(res, 401, { error: 'Firma no válida.', codigo: 'firma' });
      return false;
    }
    buzones.leido(id);
    return true;
  };

  /** El buzon, salvo que su plazo ya se haya cumplido aunque falte la purga de este minuto. */
  const vigente = (id: string): Buzon | undefined => {
    if (buzones.vencido(id)) purgar();
    return buzones.obtener(id);
  };

  /** Los telefonos que respalda un agente; ninguno si su buzon quedo con otra llave. */
  const listaDe = (idAgente: string): string[] => {
    const reg = agentes.obtener(idAgente);
    return reg && reg.ed25519 === buzones.obtener(idAgente)?.publica ? reg.telefonos : [];
  };

  /** Si `prueba` demuestra que quien registra `publica` tiene la X25519 de la que esta hecho `id`. */
  const probarAlta = async (id: string, publica: string, prueba: { enc: string; ct: string }): Promise<'buena' | 'mala'> => {
    const { par } = await llave;
    try {
      return b64u(await abrirRegistro(par, deB64u(id), { enc: deB64u(prueba.enc), ct: deB64u(prueba.ct) })) === publica ? 'buena' : 'mala';
    } catch {
      return 'mala';
    }
  };

  const manejar = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const metodo = req.method ?? '';
    const cruda = req.url ?? '';
    const q = cruda.indexOf('?');
    const ruta = q < 0 ? cruda : cruda.slice(0, q);
    const query = q < 0 ? '' : cruda.slice(q + 1);

    // la app vive en su propio origen: la raiz no tiene nada mas que mandar a ella
    if (ruta === '/' && (metodo === 'GET' || metodo === 'HEAD')) {
      res.writeHead(302, { location: '/app/', 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (ruta === '/app' || ruta.startsWith('/app/')) {
      if (metodo !== 'GET' && metodo !== 'HEAD') return json(res, 405, { error: 'Método no permitido.' });
      return servirEstatico(o.dirPwa, ruta, res, metodo === 'HEAD', csp);
    }

    // la pagina de quien recibe un enlace: siempre la misma, exista o no la invitacion (el fragmento no llega aqui)
    if (enlaces && ruta.startsWith('/i/')) {
      if (!/^\/i\/[A-Za-z0-9_-]{22}$/.test(ruta)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('No encontrado');
        return;
      }
      if (metodo !== 'GET' && metodo !== 'HEAD') return json(res, 405, { error: 'Método no permitido.' });
      return servirEstatico(o.dirPwa, '/app/recibir.html', res, metodo === 'HEAD', csp, 'no-store');
    }

    // con extensiones cargadas (el servidor de equipos) se dice, para que la app sepa si ofrecer equipos; igual los archivos
    if (ruta === '/api/salud' && metodo === 'GET') {
      return json(res, 200, { ok: true, ...(extensiones ? { equipos: true } : {}), ...(enlaces && o.archivos !== undefined ? { archivos: true } : {}) });
    }
    if (ruta === '/api/vapid' && metodo === 'GET') {
      return o.vapidPublica ? json(res, 200, { publica: o.vapidPublica }) : json(res, 404, { error: 'No encontrado.' });
    }

    if (ruta === '/api/relevo' && metodo === 'GET') return json(res, 200, { v: 2, pk: b64u((await llave).publica) });

    if (reloj() - ultimaPurga >= PURGA_MS) purgar();

    if (enlaces && (ruta === '/api/enlaces' || ruta.startsWith('/api/enlaces/'))) return enlaces.manejar(req, res, metodo, ruta, query);

    if (extensiones && esRutaDeExtension(ruta)) {
      const ip = ipDe(req, secretoProxy);
      if (await extensiones.manejar(req, res, { metodo, ruta, query, ip, claveIp: claveDeIp(ip) })) return;
      return json(res, 404, { error: 'No encontrado.' });
    }

    if (ruta === '/api/buzon' && metodo === 'POST') {
      const cuerpo = await leerCuerpo(req, 1024);
      let j: { id?: unknown; tipo?: unknown; publica?: unknown; prueba?: unknown; alta?: unknown; agente?: unknown; sesion?: unknown };
      try {
        j = objetoJson(cuerpo);
      } catch {
        return json(res, 400, { error: 'Cuerpo no válido.', codigo: 'invalido' });
      }
      const { tipo, publica } = j;
      const esAgente = tipo === 'ed25519';
      // la prueba y el codigo son cosa de agentes: de un telefono no se miran
      const sobre = esAgente && j.prueba !== undefined ? leerPrueba(j.prueba) : undefined;
      const codigo = esAgente ? j.alta : undefined;
      // y el respaldo, de telefonos
      const agente = esAgente ? undefined : j.agente;
      const sesion = esAgente ? undefined : j.sesion;
      if (
        typeof j.id !== 'string' || !new RegExp(`^${ID_RE}$`).test(j.id) ||
        (tipo !== 'ed25519' && tipo !== 'p256') ||
        typeof publica !== 'string' || !llaveValida(tipo, publica) ||
        sobre === null || (codigo !== undefined && typeof codigo !== 'string') ||
        (agente !== undefined && (typeof agente !== 'string' || !ID_AGENTE.test(agente))) ||
        (sesion !== undefined && (typeof sesion !== 'string' || !ID_SESION.test(sesion)))
      ) return json(res, 400, { error: 'Datos del buzón no válidos.', codigo: 'invalido' });
      // solo quien tiene la privada registra un buzon: firma de la llave que se registra (11.8)
      const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
      if (!f || Math.abs(reloj() - f.ts) > VENTANA_MS || !firmaValida(tipo, publica, f, 'POST', ruta, cuerpo)) {
        return json(res, 401, { error: 'Firma no válida.', codigo: 'firma' });
      }
      const idEnviado = j.id;
      const otraLlave = { error: 'El buzón ya existe con otra llave.', codigo: 'otra-llave' };
      const cerrada = { error: 'Este servidor necesita un código de alta que sirva.', codigo: 'alta-cerrada' };
      const sinSitio = { error: 'Hay demasiados buzones.', codigo: 'cupo' };
      const sinSitioAgentes = { error: 'Este relevo ya no recibe más servidores.', codigo: 'cupo' };
      const sinSitioTelefonos = { error: 'Hay demasiados teléfonos conectándose a tu servidor. Espera unos minutos y vuelve a intentar.', codigo: 'cupo' };
      type Mirada = {
        ahora: number;
        id: string;
        existe: boolean;
        registro?: RegistroAgente | undefined;
        alta?: Alta | null;
        /** estado y cuerpo de la respuesta, si no puede entrar */
        no?: [number, { error: string; codigo: string }];
      };
      const mirar = (prueba: 'buena' | 'mala' | 'falta'): Mirada => {
        const ahora = reloj();
        // el id de antes de un telefono lleva a su buzon; la firma ya se comprobo sobre el cuerpo enviado
        const id = buzones.resolver(idEnviado);
        // con el plazo cumplido ya no es suyo, aunque falte la purga de este minuto
        if (buzones.vencido(id)) purgar();
        const previo = buzones.obtener(id);
        const existe = previo !== undefined;
        // de otro dueño: se rechaza antes de recordar la firma (nadie llena la memoria de un buzon ajeno)
        if (previo && (previo.tipo !== tipo || previo.publica !== publica)) return { ahora, id, existe, no: [409, otraLlave] };
        if (!esAgente) return { ahora, id, existe };
        const registro = agentes.obtener(id);
        // el codigo solo se mira si hace falta: a quien ya se probo, o solo reconfirma su buzon, no se le gasta
        const trae = codigo !== undefined && !existe && !registro?.probado;
        let alta = trae ? buscarAlta(rutaAltas, codigo, ahora, avisarAltas) : null;
        if (alta && !agentes.sirve(alta)) alta = null;
        const conAlta = alta ? 'buena' : trae ? 'mala' : 'falta';
        const d = decidirAltaAgente({ registro, existe, ed25519: publica, prueba, alta: conAlta });
        const base = { ahora, id, existe, registro, alta };
        if (d === 'otra-llave') return { ...base, no: [409, otraLlave] };
        if (d === 'prueba') return { ...base, no: [403, { error: 'No se pudo comprobar la identidad de este servidor.', codigo: 'prueba' }] };
        if (d === 'alta-cerrada') return { ...base, no: [403, cerrada] };
        return base;
      };
      // abrir la prueba es lo caro: antes se descarta a quien no entraria ni con una buena. Los fallos no cuentan por IP,
      // porque las demas cuentas del servidor comparten la del agente local y lo dejarian fuera
      let prueba: 'buena' | 'mala' | 'falta' = sobre ? 'buena' : 'falta';
      let m = mirar(prueba);
      if (sobre && !m.no) {
        prueba = await probarAlta(idEnviado, publica, sobre);
        // otra vez, que es lo que decide: desde aqui hasta `crear` no hay ningun await, asi que dos altas a la vez no
        // gastan el mismo codigo ni pasan un tope
        m = mirar(prueba);
      }
      if (m.no) return json(res, ...m.no);
      const { ahora, id, existe, registro, alta = null } = m;
      const suAgente = agente === undefined ? undefined : agentes.obtener(agente);
      // estar en la lista vale para el buzon de esa llave y ninguno mas: si no, con ella se crearian otros y se desalojaria a los que emparejan
      const idDerivado = !esAgente && id === idBuzonTelefono(deB64u(publica));
      const enLista = idDerivado && (suAgente?.telefonos.includes(publica) ?? false);
      let respaldo: Respaldo = {};
      if (!esAgente) {
        const viva = suAgente?.sesiones.find((s) => s.id === sesion && ahora < s.vence);
        const d = decidirAltaTelefono({
          existeConEsaLlave: existe,
          idDerivado,
          enLista,
          sesionViva: viva !== undefined,
          provisionalesVivos: agente !== undefined && viva ? buzones.provisionalesVivos(agente, viva.id) : 0,
        }, topes.provisionalesPorSesion);
        if (d === 'actualizar') return json(res, 426, actualizar);
        if (d === 'sin-respaldo') return json(res, 403, { error: 'Tu servidor todavía no reconoce este teléfono.', codigo: 'sin-respaldo' });
        if (d === 'cupo') return json(res, 429, sinSitioTelefonos);
        if (agente !== undefined) respaldo = { agente };
        if (d === 'provisional' && viva) respaldo = { ...respaldo, sesion: viva.id, vence: viva.vence + MARGEN_PROVISIONAL_MS };
      }
      const admite = alta !== null && prueba === 'buena';
      const ip = claveDeIp(ipDe(req, secretoProxy));
      // los topes van antes de recordar la firma: un alta rechazada no deja nada en memoria ni gasta su codigo
      if (!existe && !creacionesPorIp.puede(ip, ahora)) {
        return json(res, 429, { error: 'Demasiados buzones nuevos desde tu conexión; espera una hora.', codigo: 'ritmo' });
      }
      if (!existe && !buzones.hayLugar()) return json(res, 429, sinSitio);
      if (agente !== undefined && !buzones.hayLugarDe(agente, id, enLista)) return json(res, 429, sinSitioTelefonos);
      if (admite && !registro && !agentes.hayLugar()) return json(res, 429, sinSitioAgentes);
      // por el id enviado, como en `autenticar`
      if (!usadas.usar(j.id, b64u(sha256(bytesFirmados('POST', ruta, f.ts, cuerpo))), ahora)) {
        return json(res, 401, { error: 'Firma no válida.', codigo: 'firma' });
      }
      // primero la admision: si el corte cae antes de crear el buzon, el agente ya esta admitido y repite sin codigo
      if (admite) {
        const a = agentes.admitir(id, publica, alta);
        if (a === 'otra-llave') return json(res, 409, otraLlave);
        if (a === 'gastada') return json(res, 403, cerrada);
        if (a === 'tope') return json(res, 429, sinSitioAgentes);
      } else if (esAgente) {
        if (!registro) agentes.adoptar(id, publica);
        if (prueba === 'buena') agentes.probar(id);
      }
      const r = buzones.crear(id, tipo, publica, true, respaldo, enLista);
      if (r === 'conflicto') return json(res, 409, otraLlave);
      if (r === 'tope') return json(res, 429, sinSitio);
      if (prueba === 'buena') buzones.cerrarLecturaVieja(id);
      if (existe && agente !== undefined && buzones.nombrarAgente(id, agente, suAgente) === 'cupo') return json(res, 429, sinSitioTelefonos);
      soltarBorrados();
      if (!existe) creacionesPorIp.contar(ip, ahora);
      return json(res, 201, { ok: true, v: 2 });
    }

    const m = new RegExp(`^/api/buzon/(${ID_RE})(?:/(mensajes|push|acuse|telefonos))?$`).exec(ruta);
    if (!m) return json(res, 404, { error: 'No encontrado.' });
    // una sola vez: buzon, ritmo y esperas van por el id resuelto; la firma y su memoria, por el enviado
    const enviado = m[1]!;
    const id = buzones.resolver(enviado);
    const ruido = { error: 'No existe ese buzón.', codigo: 'no-existe' };
    const sub = m[2];

    if (sub === 'mensajes' && metodo === 'POST') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_PETICION);
      // con una de las dos cabeceras es un deposito firmado: si la firma no vale, no pasa por uno de los de antes
      const cabFirma = req.headers['x-santo-firma'] as string | undefined;
      const cabDe = req.headers[CABECERA_DE] as string | undefined;
      const firmado = cabFirma !== undefined || cabDe !== undefined;
      // sin firma: solo durante la gracia de un buzon migrado
      if (!firmado && !vigente(id)) return json(res, 404, ruido);
      if (!firmado && !buzones.aceptaSinFirma(id)) return json(res, 426, actualizar);
      let j: { cuerpo?: unknown };
      try {
        j = objetoJson(cuerpo);
      } catch {
        return json(res, 400, { error: 'Cuerpo no válido.', codigo: 'invalido' });
      }
      const c = j.cuerpo;
      if (typeof c !== 'string' && (typeof c !== 'object' || c === null)) return json(res, 400, { error: 'Cuerpo no válido.', codigo: 'invalido' });
      if (tamano(c) > TOPE_MENSAJE) return json(res, 413, { error: 'El mensaje es demasiado grande.', codigo: 'grande' });
      // el `t` va en claro, por fuera de lo sellado
      const t = typeof c === 'object' ? (c as { t?: unknown }).t : undefined;
      const ahora = reloj();
      const demasiados = { error: 'Demasiados mensajes por minuto.', codigo: 'ritmo' };
      const noVale = { error: 'Firma no válida.', codigo: 'firma' };
      // lo que solo entra por la gracia tiene sus propios limites. Sin firma avisa como siempre: el agente de antes tiene que
      // poder avisar a su telefono mientras se actualiza
      let porGracia = !firmado;
      let avisa = true;
      let marcar = () => true;
      let contar = () => {};
      if (firmado) {
        const f = leerCabecera(cabFirma);
        const idDe = cabDe !== undefined && new RegExp(`^${ID_RE}$`).test(cabDe) ? buzones.resolver(cabDe) : undefined;
        const de = idDe === undefined ? undefined : vigente(idDe);
        if (!f || idDe === undefined || !de || Math.abs(ahora - f.ts) > VENTANA_MS || !firmaValida(de.tipo, de.publica, f, 'POST', ruta, cuerpo)) {
          return json(res, 401, noVale);
        }
        const destino = vigente(id);
        if (!destino) return json(res, 404, ruido);
        const provisional = de.sesion === undefined ? undefined : `${idDe} ${de.sesion}`;
        const yaDejo = provisional === undefined ? 0 : (dejadosProvisional.get(provisional)?.veces ?? 0);
        const permiso = puedeDejar({ de, idDe, destino, idDestino: id, listaDe, t, bytes: tamano(c), yaDejo });
        if (permiso === 'cupo') return json(res, 429, { error: 'Demasiados intentos de conectar este teléfono. Empieza de nuevo con otro código.', codigo: 'cupo' });
        if (permiso === 'sin-respaldo') {
          // un agente que aun recibe sin firma recibe tambien esto, que entraria igual sin ella: su telefono ya es el nuevo y su
          // lista todavia no llego
          if (destino.tipo !== 'ed25519' || !buzones.aceptaSinFirma(id)) return json(res, 403, { error: 'Tu servidor no reconoce este teléfono.', codigo: 'sin-respaldo' });
          porGracia = true;
          avisa = false;
        }
        if (!ritmoDe.puede(de.publica, ahora)) return json(res, 429, demasiados);
        // por la llave y no por el id de la cabecera, que no va firmado: con el de antes y el derivado la misma firma valdria
        // dos veces. El prefijo lleva un caracter que ningun id tiene: nadie gasta la memoria de otro
        marcar = () => usadas.usar(`de:${de.publica}`, b64u(sha256(bytesFirmados('POST', ruta, f.ts, cuerpo))), ahora);
        contar = () => {
          ritmoDe.contar(de.publica, ahora);
          if (permiso === 'ok' && provisional !== undefined) dejadosProvisional.set(provisional, { veces: yaDejo + 1, vence: de.vence ?? ahora });
        };
      }
      const ip = claveDeIp(ipDe(req, secretoProxy));
      if (porGracia && !porIp.puede(ip, ahora)) return json(res, 429, { error: 'Demasiados mensajes desde tu conexión; espera un minuto.', codigo: 'ritmo' });
      const delDestino = porGracia ? ritmoGracia : ritmo;
      if (!delDestino.puede(id, ahora)) return json(res, 429, demasiados);
      // la firma se recuerda cuando ya se sabe que cabe: un deposito rechazado no la gasta
      let r = buzones.cabe(id, c);
      if (r === 'ok') {
        if (!marcar()) return json(res, 401, noVale);
        r = buzones.dejar(id, c);
      }
      if (r === 'lleno') return json(res, 429, { error: 'El buzón está lleno.', codigo: 'lleno' });
      if (r === 'cupo') return json(res, 429, { error: 'Tu servidor tiene demasiados mensajes sin leer. Espera unos minutos y vuelve a intentar.', codigo: 'cupo' });
      if (r === 'lleno-total') return json(res, 503, { error: 'El relevo está lleno; vuelve a intentar más tarde.', codigo: 'lleno-total' });
      if (r === 'nada') return json(res, 404, ruido);
      contar();
      if (porGracia) porIp.contar(ip, ahora);
      delDestino.contar(id, ahora);
      json(res, 202, { ok: true });
      despertar(id);
      // el aviso push sale solo por lo que pide atencion: una solicitud, una clave generada o un aviso de la puerta
      // (un r-panel, la respuesta del panel, no avisa), y nunca por quien su agente no respalda
      const carga = t === 'solicitud' ? CARGA_PUSH : t === 'generada' ? CARGA_PUSH_GENERADA : t === 'aviso' ? CARGA_PUSH_AVISO : null;
      const sus = buzones.obtener(id)?.push;
      if (avisa && sus && carga) avisarPush(id, sus, carga);
      return;
    }

    if (sub === 'mensajes' && metodo === 'GET') {
      if (!autenticar(req, res, id, enviado, 'GET', ruta, Buffer.alloc(0))) return;
      const pe = /(?:^|&)espera=([0-9]{1,3})(?:&|$)/.exec(query);
      const espera = Math.min(pe ? Number(pe[1]) : 0, ESPERA_MAX_S);
      // con acuse=1 se entrega sin borrar (una lectura cortada se repite); sin el, como los clientes de antes y solo en la gracia
      const conAcuse = /(?:^|&)acuse=1(?:&|$)/.test(query);
      if (conAcuse) buzones.leidoConAcuse(id, agentes.conLista());
      else if (!buzones.aceptaLecturaVieja(id)) return json(res, 426, actualizar);
      const entregar = () => (conAcuse ? buzones.pendientes(id) : { mensajes: buzones.tomar(id) });
      const ya = entregar();
      if (ya.mensajes.length > 0 || espera <= 0) return json(res, 200, ya);
      await new Promise<void>((fin) => {
        const set = esperas.get(id) ?? new Set<Espera>();
        esperas.set(id, set);
        let cerrada = false;
        const terminar = (responder: boolean) => {
          if (cerrada) return;
          cerrada = true;
          clearTimeout(timer);
          set.delete(esta);
          if (set.size === 0) esperas.delete(id);
          if (responder) {
            try {
              // la gracia pudo acabarse mientras esperaba: entregar borraria lo que le toca al cliente nuevo
              if (!conAcuse && buzones.obtener(id) && !buzones.aceptaLecturaVieja(id)) json(res, 426, actualizar);
              else json(res, 200, entregar());
            } catch {
              json(res, 500, { error: 'Error interno.' });
            }
          }
          fin();
        };
        const esta: Espera = {
          conAcuse,
          despertar: () => {
            try {
              if (buzones.hayPendientes(id) || !buzones.obtener(id)) terminar(true);
            } catch {
              terminar(true);
            }
          },
        };
        const timer = setTimeout(() => terminar(true), espera * 1000);
        set.add(esta);
        res.on('close', () => terminar(false));
      });
      return;
    }

    // no despierta a quien espera: un acuse solo quita mensajes
    if (sub === 'acuse' && metodo === 'POST') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_ACUSE);
      if (!autenticar(req, res, id, enviado, 'POST', ruta, cuerpo)) return;
      const malo = { error: 'Acuse no válido.', codigo: 'invalido' };
      let j: Record<string, unknown>;
      try {
        j = objetoJson(cuerpo);
      } catch {
        return json(res, 400, malo);
      }
      const { epoca, hasta } = j;
      if (Object.keys(j).length !== 2 || typeof epoca !== 'string' || typeof hasta !== 'number') return json(res, 400, malo);
      const r = buzones.acusar(id, epoca, hasta);
      if (r === 'epoca') return json(res, 409, { error: 'El buzón cambió; hay que leerlo de nuevo.', codigo: 'epoca' });
      if (r === 'invalido') return json(res, 400, malo);
      return json(res, 204);
    }

    // la lista completa de los telefonos de un agente y de sus sesiones de emparejar
    if (sub === 'telefonos' && metodo === 'PUT') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_RESPALDO);
      if (!autenticar(req, res, id, enviado, 'PUT', ruta, cuerpo)) return;
      // solo el agente de la lista de admitidos: ni un telefono, ni un buzon que quedo con otra llave
      const registro = agentes.obtener(id);
      const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
      if (!f || !registro || registro.ed25519 !== buzones.obtener(id)?.publica) return json(res, 401, { error: 'Firma no válida.', codigo: 'firma' });
      let lista: ReturnType<typeof leerRespaldo> = null;
      try {
        lista = leerRespaldo(objetoJson(cuerpo), topes);
      } catch {
        // no es un objeto JSON
      }
      if (!lista) return json(res, 400, { error: 'Lista de teléfonos no válida.', codigo: 'invalido' });
      // primero la lista: si el corte cae antes de tocar los buzones, al arrancar se ponen de acuerdo con ella
      if (agentes.respaldar(id, lista.telefonos, lista.sesiones, f.ts) === 'viejo') {
        return json(res, 409, { error: 'Ya hay una lista de teléfonos más nueva.', codigo: 'viejo' });
      }
      buzones.aplicarRespaldo(id, agentes.obtener(id)!);
      soltarBorrados();
      return json(res, 204);
    }

    if (sub === 'push' && metodo === 'PUT') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_PUSH);
      if (!autenticar(req, res, id, enviado, 'PUT', ruta, cuerpo)) return;
      let j: { suscripcion?: unknown };
      try {
        j = objetoJson(cuerpo);
      } catch {
        return json(res, 400, { error: 'Cuerpo no válido.', codigo: 'invalido' });
      }
      if (!suscripcionValida(j.suscripcion)) return json(res, 400, { error: 'Suscripción no válida.', codigo: 'invalido' });
      const s = j.suscripcion;
      buzones.fijarPush(id, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
      return json(res, 204);
    }

    if (sub === undefined && metodo === 'DELETE') {
      if (!autenticar(req, res, id, enviado, 'DELETE', ruta, Buffer.alloc(0))) return;
      buzones.borrar(id);
      ritmo.olvidar(id);
      ritmoGracia.olvidar(id);
      json(res, 204);
      despertar(id);
      return;
    }

    return json(res, 405, { error: 'Método no permitido.' });
  };

  const servidor: Server = createServer((req, res) => {
    manejar(req, res).catch((e: unknown) => {
      if (e instanceof Excede) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
          res.end(JSON.stringify({ error: 'El mensaje es demasiado grande.', codigo: 'grande' }));
        }
        return;
      }
      // sin detalle: un error podria llevar fragmentos del cuerpo
      if (!res.headersSent) json(res, 500, { error: 'Error interno.' });
      else res.destroy();
    });
  });
  servidor.requestTimeout = PLAZO_PETICION_MS;
  servidor.headersTimeout = 15_000;

  let purga: NodeJS.Timeout | undefined;

  return {
    escuchar: () =>
      new Promise((ok, mal) => {
        servidor.once('error', mal);
        servidor.listen(o.puerto, '127.0.0.1', () => {
          servidor.off('error', mal);
          purga = setInterval(purgar, PURGA_MS);
          purga.unref();
          ok();
        });
      }),
    cerrar: () =>
      new Promise((ok) => {
        if (purga) clearInterval(purga);
        for (const id of [...esperas.keys()]) despertar(id);
        enlaces?.cerrar();
        extensiones?.cerrar();
        servidor.close(() => ok());
        servidor.closeAllConnections();
      }),
  };
}
