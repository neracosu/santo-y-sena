// La puerta: proxy inverso que atiende los subdominios opacos de cada sistema.
// El navegador solo tiene el pase; la sesion del sistema real vive en el frasco de la puerta.
// Escucha solo en 127.0.0.1, detras de Apache.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Dispatcher } from 'undici';
import { Ajustes } from './ajustes.js';
import { abrirVale, type SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import { ErrorAutoridad, SIN_AUTORIDAD, type Autoridad, type ClaseAviso, type EventoPuerta, type Vigentes } from './agente.js';
import { atenderApi, falloApi, nuevoLimitadorApi } from './api.js';
import { resultadoDeCampos, MENSAJES_CAMPOS } from './entrada/detectar.js';
import { Entradas } from './entrada/navegador.js';
import { Fichas } from './ficha.js';
import { Origenes } from './origenes.js';
import * as paginas from './paginas.js';
import { atenderRaiz, CREACIONES_POR_MINUTO, Esperas, Limitador, type ContextoPortal } from './portal.js';
import { COOKIE_PASE, Pases } from './pases.js';
import { EnVuelo, entreSitiosPermitido, mismoSistema, reenviar, type Acceso } from './reenvio.js';
import { leerFilasDeRegistro, Registro, TOPE_FILAS_PANEL, type LineaRegistro } from './registro.js';
import { Aprobaciones, Retenido, Ritmo, type Clase } from './reglas.js';
import { canonica, direccionesPropias, inicioInadmisible, salidaPara, type Tiempos } from './salida.js';
import { probarEntrada, Vigia } from './salud.js';
import { Sesiones } from './sesiones.js';
import { atenderUpgrade, ConexionesWs } from './ws.js';
import type { FuenteDeClaves, Sistema } from './tipos.js';

export const PUERTO_DEFECTO = 3060;

export interface OpcionesPuerta {
  dominio: string;
  puerto: number;
  secreto: Uint8Array;
  // sin `autoridad`: los sistemas y la fuente de claves fijos de la entrega 1 (obligatorios)
  sistemas?: Sistema[];
  fuente?: FuenteDeClaves;
  // con ella (13.7): los sistemas, las claves y los vales firmados salen del agente
  autoridad?: Autoridad;
  // secreto que Apache manda en X-Santo-Proxy (32 a 128 caracteres base64url); sin el se cree a cualquier par local
  secretoProxy?: string;
  propias?: string[]; // direcciones de este servidor; por defecto, las de sus interfaces al arrancar
  chromium: string;
  // false (por defecto) lanza Chromium con --no-sandbox; true lo deja con su sandbox (el arranque del servicio lo pide)
  sandbox?: boolean;
  // al arrancar, lanzar Chromium una vez con esta configuracion (el arranque del servicio lo pide): su resultado es el
  // campo `chromium` de /__puerta/salud. Sin comprobar, `chromium` es false (no se sabe) y la salud no dice `ok`
  comprobarChromium?: boolean;
  dirCalce: string;
  registro: string; // ruta del JSONL
  esquema?: 'https' | 'http';
  reloj?: () => number;
  resolver?: (host: string) => Promise<string[]>;
  tiempos?: Tiempos; // hacia el sistema real: 10 s / 60 s / 120 s por defecto
  entradas?: Pick<Entradas, 'entrar' | 'cerrar'> & Partial<Pick<Entradas, 'sondear' | 'entrarDePrueba'>>; // solo para pruebas: otra forma de entrar
  reverificarMs?: number; // cada cuanto un WebSocket vivo revisa su pase y su sesion (60 s por defecto)
  // SOLO PARA PRUEBAS: los sistemas del agente se registran con permitirInternos (sistemas de mentira en 127.0.0.1)
  // y otra espera entre sincronizaciones periodicas con el agente (30 s)
  // y la espera de una aprobacion de ruta del dueño (60 s)
  soloPruebas?: { permitirInternos?: boolean; resincronizarMs?: number; esperaCuerpoMs?: number; esperaAprobacionMs?: number; topeRetenido?: number; plazoCamposMs?: number };
}

const RESINCRONIZAR_MS = 30_000;
// los `datos` de la respuesta a `registro`: el r-panel entero mide a lo sumo 48 000 bytes y el sobre ocupa unos 60
export const TOPE_DATOS_REGISTRO = 47_000;
const MENSAJE_REGISTRO_ILEGIBLE = 'No se pudo leer el registro de la puerta.';
const MENSAJE_REGISTRO_OCUPADO = 'La puerta está ocupada leyendo el registro; intenta de nuevo en un momento.';
// sin una sincronizacion buena en este tiempo, nada con pase se sirve (falla cerrado)
const SIN_SINCRONIZAR_MS = 90_000;
// un corte por evento vale hasta el proximo vigentes, y al menos lo que vive un vale
const CORTE_RECORDADO_MS = 120_000;

/** El Sistema de la entrega 1 a partir del registro del agente; `permitirInternos` solo lo pone una prueba. */
export function sistemaDeGuardado(g: SistemaGuardado, permitirInternos = false): Sistema {
  return {
    id: g.id,
    nombre: g.nombre,
    inicio: g.inicio,
    alias: g.alias,
    permitidos: [...g.permitidos],
    ...(permitirInternos ? { permitirInternos: true } : {}),
    guardado: g,
  };
}

export interface ContextoPuerta {
  origenes: Origenes;
  pases: Pases;
  sesiones: Sesiones;
  fichas: Fichas; // escalon 4: fichas de un solo uso para el campo de clave (ficha.ts)
  opciones: OpcionesPuerta;
  ajustes: Ajustes; // ajustes automaticos por sistema (sin compresion tras dos fallos seguidos)
  ws: ConexionesWs; // WebSockets vivos (tope por persona y cierre al apagar)
  enVuelo: EnVuelo; // respuestas HTTP abiertas por persona y sistema (un corte las aborta)
  suspendida(nombre: string): paginas.Pagina | null; // 503 si la autoridad lleva mas de 90 s sin sincronizar
  salida(s: Sistema): Dispatcher; // salida hacia el sistema real (con sus reglas de SSRF y certificado)
  anotar(l: LineaRegistro): void; // una linea en el registro (peticiones, WebSocket, canjes, entradas, salidas)
  puedeReentrar(persona: string, idSistema: string): boolean; // techo de reentradas (cuenta la que autoriza)
  // reglas dentro del sistema (reglas.ts): ritmo, aprobaciones de ruta vigentes y en espera, y los pedidos al agente
  ritmo: Ritmo;
  aprobaciones: Aprobaciones;
  retenido: Retenido; // bytes de cuerpo retenidos para la inspeccion (16 MiB en toda la puerta)
  pedirRuta(persona: string, idSistema: string, metodo: string, ruta: string, clase: Clase): Promise<true | string>;
  aviso(clase: ClaseAviso, idPersona?: string, idSistema?: string): void;
  esperaAprobacionMs?: number;
}

export type { Acceso } from './reenvio.js';

// Host de la peticion, en minusculas y sin puerto.
export function hostDe(req: Pick<IncomingMessage, 'headers'>): string {
  const h = req.headers.host;
  if (typeof h !== 'string') return '';
  const s = h.trim().toLowerCase();
  if (s.startsWith('[')) {
    const fin = s.indexOf(']');
    return fin < 0 ? '' : s.slice(0, fin + 1);
  }
  return s.replace(/:\d*$/, '');
}

const LOCALES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1']);

function vieneDelProxy(req: Pick<IncomingMessage, 'headers'>, secreto: string | undefined): boolean {
  if (secreto === undefined) return true;
  const c = req.headers['x-santo-proxy'];
  if (typeof c !== 'string') return false;
  const a = Buffer.from(c, 'utf8');
  const b = Buffer.from(secreto, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// IP de quien pide. Detras de Apache el par del socket es local y la IP real es la ULTIMA de
// X-Forwarded-For (la que agrego Apache). Si el par no es local, la cabecera no cuenta: la controla el cliente.
// Con `secretoProxy` tampoco cuenta si la peticion no trae X-Santo-Proxy con ese valor: otro proceso del servidor
// que hable directo con el puerto local no elige su IP (ni se salta la atadura del pase a la IP).
export function ipDe(req: Pick<IncomingMessage, 'headers' | 'socket'>, secretoProxy?: string): string {
  const par = req.socket.remoteAddress ?? '';
  const xff = req.headers['x-forwarded-for'];
  if (LOCALES.has(par) && typeof xff === 'string' && vieneDelProxy(req, secretoProxy)) {
    const ultima = xff.split(',').at(-1)!.trim();
    if (ultima !== '' && ultima.length <= 64) return ultima;
  }
  return par;
}

// Valor de la cookie del pase (la primera, si viniera repetida).
export function paseDeCookie(cookie: string | undefined): string | undefined {
  if (!cookie) return undefined;
  for (const par of cookie.split(';')) {
    const i = par.indexOf('=');
    if (i > 0 && par.slice(0, i).trim() === COOKIE_PASE) return par.slice(i + 1).trim();
  }
  return undefined;
}

// Autentica una peticion por su host, su pase y su IP (tambien lo usa el upgrade de WebSocket).
// Renueva el pase: quien responda debe reemitir su Set-Cookie (`pases.cabeceraSetCookie(acceso.pase)`).
export function autenticar(ctx: Pick<ContextoPuerta, 'origenes' | 'pases'> & { opciones?: Pick<OpcionesPuerta, 'secretoProxy'> }, req: Pick<IncomingMessage, 'headers' | 'socket'>): Acceso | null {
  const host = hostDe(req);
  const destino = ctx.origenes.resolver(host);
  if (!destino) return null;
  const pase = paseDeCookie(req.headers.cookie);
  const ip = ipDe(req, ctx.opciones?.secretoProxy);
  const v = ctx.pases.verificar(pase, host, ip);
  if (!v || v.idSistema !== destino.sistema.id) return null;
  return { persona: v.persona, sistema: destino.sistema, origenReal: destino.origenReal, host, ip, pase: pase! };
}

// Enlace de entrada (canje de un vale nuevo, 60 s) para una persona en el origen de inicio de un sistema.
export function enlaceDeEntrada(ctx: Pick<ContextoPuerta, 'origenes' | 'pases'>, s: Sistema, persona: string, esquema: 'https' | 'http' = 'https'): string {
  const host = ctx.origenes.hostDe(s.id, new URL(s.inicio).origin);
  if (!host) throw new Error(`El sistema «${s.id}» no tiene subdominio`);
  const vale = ctx.pases.crearVale(persona, s.id, host);
  return `${esquema}://${host}/__puerta/canjear?vale=${vale}&volver=%2F`;
}

// Ruta local para `volver`: una sola barra al inicio, sin controles ni barras invertidas, y que
// no salga del origen al interpretarla. Devuelve su forma serializada (solo ASCII, apta para Location).
function volverLocal(v: string): string | null {
  if (v.length === 0 || v.length > 2048 || v[0] !== '/' || v[1] === '/' || v[1] === '\\') return null;
  if (/[\x00-\x20\x7f\\]/.test(v)) return null;
  try {
    const u = new URL(v, 'https://base.invalid');
    return u.origin === 'https://base.invalid' ? u.pathname + u.search + u.hash : null;
  } catch {
    return null;
  }
}

export function prefijoReservado(pathname: string): boolean {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    // se mira tal cual
  }
  p = p.toLowerCase();
  return p === '/__puerta' || p.startsWith('/__puerta/');
}

interface Calce {
  ruta: string;
  js: Buffer;
}

function leerCalce(dir: string): Calce {
  const hash = readFileSync(join(dir, 'HASH'), 'utf8').trim();
  const js = readFileSync(join(dir, 'calce.js'));
  if (!/^[0-9a-f]{64}$/.test(hash) || createHash('sha256').update(js).digest('hex') !== hash) {
    throw new Error('El calce no coincide con su HASH: vuelve a construirlo');
  }
  return { ruta: `/__puerta/calce.${hash}.js`, js };
}

const TOPE_REPORTE = 4096;
const TOPE_REENTRADAS = 3;
const ESPERA_BASE_MS = 60_000;
const ESPERA_TOPE_MS = 15 * 60_000;

export async function crearPuerta(o: OpcionesPuerta): Promise<{
  puerto: number;
  pases: Pases;
  sesiones: Sesiones;
  origenes: Origenes;
  contexto: ContextoPuerta;
  reportes(): Map<string, number>;
  cerrar(): Promise<void>;
}> {
  const esquema = o.esquema ?? 'https';
  const reloj = o.reloj ?? Date.now;
  const dominio = o.dominio.toLowerCase();
  const autoridad = o.autoridad;
  if (autoridad && o.sistemas && o.sistemas.length > 0) throw new Error('Con la autoridad del agente, los sistemas salen del agente');
  if (!autoridad && (!o.sistemas || !o.fuente)) throw new Error('Sin la autoridad del agente hacen falta los sistemas y la fuente de claves');
  // las direcciones de este servidor se toman al arrancar: ningun sistema puede apuntar a ellas
  const delServidor = o.propias ?? direccionesPropias();
  const propiasCanonicas = new Set(delServidor.map(canonica));
  // el mismo control para los sistemas fijos y los del agente: https (la clave nunca viaja en claro,
  // ESPECIFICACION 12.7.2), sin los puertos de cPanel/WHM/webmail y sin apuntar a este servidor
  for (const s of o.sistemas ?? []) {
    const mal = inicioInadmisible(s, propiasCanonicas);
    if (mal !== null) throw new Error(`El sistema «${s.id}» ${mal}`);
  }
  const calce = leerCalce(o.dirCalce);
  const origenes = new Origenes(dominio, o.secreto, o.sistemas ?? []);
  const pases = new Pases({ reloj });
  const entradas = o.entradas ?? new Entradas({
    chromium: o.chromium,
    ...(o.sandbox === true ? { sandbox: true } : {}),
    propias: delServidor,
    ...(o.resolver ? { resolver: o.resolver } : {}),
    ...(o.soloPruebas?.permitirInternos === true ? { internosDePrueba: true } : {}),
  });
  const ajustes = new Ajustes(reloj);
  let chromiumListo = false; // la comprobacion de Chromium al arrancar (antes de escuchar)
  const registro = new Registro(o.registro);
  const anotar = (l: LineaRegistro): void => registro.anotar(l);
  // con la autoridad, la clave es de una persona en un sistema y la da el agente (puerta.clave)
  const fuente: FuenteDeClaves = autoridad
    ? {
        obtener: (_alias, c) => (c ? autoridad.clave(c.idSistema, c.persona) : Promise.reject(new ErrorAutoridad('sin-acceso'))),
      }
    : o.fuente!;
  const sesiones = new Sesiones({
    entradas,
    fuente,
    reloj,
    anotar,
    // la salida del sistema real pasa por la misma guarda de destinos que todo lo demas
    crearSalida: (s) => salidaPara(s, o.resolver, o.tiempos, delServidor),
    aviso: (clase, idPersona, idSistema) => autoridad?.aviso(clase, idPersona, idSistema),
  });
  const reportes = new Map<string, number>();

  const salidas = new Map<string, Dispatcher>();
  const salida = (s: Sistema): Dispatcher => {
    let d = salidas.get(s.id);
    if (!d) salidas.set(s.id, (d = salidaPara(s, o.resolver, o.tiempos, delServidor)));
    return d;
  };
  // `suave`: lo que esta en vuelo termina (un sistema cambiado); si no, se corta (un sistema quitado)
  const soltarSalida = (id: string, suave = false): void => {
    const d = salidas.get(id);
    salidas.delete(id);
    void (suave ? d?.close() : d?.destroy())?.catch(() => undefined);
  };
  const evento = (e: NonNullable<LineaRegistro['evento']>, persona: string, idSistema: string, estado = 0, motivo?: LineaRegistro['motivo']): void =>
    anotar({ t: new Date(reloj()).toISOString(), persona, sistema: idSistema, metodo: '', ruta: '', estado, bytes: 0, ms: 0, evento: e, ...(motivo ? { motivo } : {}) });

  // reentradas por (persona, sistema): a lo sumo TOPE_REENTRADAS por minuto
  const reentradas = new Map<string, number[]>();
  const puedeReentrar = (persona: string, idSistema: string): boolean => {
    const ahora = reloj();
    const k = `${persona}\u0000${idSistema}`;
    const recientes = (reentradas.get(k) ?? []).filter((t) => ahora - t < 60_000);
    if (recientes.length >= TOPE_REENTRADAS) {
      reentradas.set(k, recientes);
      return false;
    }
    recientes.push(ahora);
    reentradas.set(k, recientes);
    if (reentradas.size > 10_000) for (const [x, v] of reentradas) if (v.every((t) => ahora - t >= 60_000)) reentradas.delete(x);
    return true;
  };

  // ---- la autoridad del agente (13.7) ----
  let pkVales: Uint8Array | null = null;
  let apagada = false;
  let periodico: NodeJS.Timeout | null = null;
  // la ultima sincronizacion buena (hola, sistemas cuando se puede y vigentes) y por que fallo la ultima
  let ultimaBuena = reloj();
  let ultimoFallo: 'boveda' | 'sin-autoridad' = 'sin-autoridad';
  // quien sigue adentro, segun el ultimo puerta.vigentes (null: todavia no se sabe)
  let vigentes: { personas: Map<string, { sistemas: Set<string>; cortada: boolean }> | null; cortadas: Set<string>; todas: boolean } | null = null;
  // cortes recibidos por evento, hasta que un vigentes posterior los confirme: «persona\0» o «persona\0sistema»
  const cortesRecientes = new Map<string, { hasta: number; n: number }>();
  let nCorte = 0;

  // Sin una sincronizacion buena en los ultimos 90 s no se sirve nada con pase (las sesiones se guardan).
  const suspendida = (nombre: string): paginas.Pagina | null => {
    if (!autoridad || reloj() - ultimaBuena <= SIN_SINCRONIZAR_MS) return null;
    return ultimoFallo === 'boveda' ? paginas.bovedaCerrada(nombre) : paginas.sinAutoridad();
  };

  // ¿se sabe que esa persona esta cortada (en todo o en ese sistema)? Un vale firmado de ella no se canjea.
  const sabidaCortada = (persona: string, idSistema: string): boolean => {
    const t = reloj();
    for (const k of [`${persona}\u0000`, `${persona}\u0000${idSistema}`]) {
      const c = cortesRecientes.get(k);
      if (c !== undefined && t <= c.hasta) return true;
    }
    if (!vigentes) return false;
    return vigentes.todas || vigentes.cortadas.has(persona) || vigentes.personas?.get(persona)?.cortada === true;
  };

  // ¿sigue esa persona adentro de ese sistema ('' = portal), segun el ultimo vigentes?
  const admitida = (persona: string, idSistema: string): boolean => {
    if (sabidaCortada(persona, idSistema)) return false;
    if (!vigentes || vigentes.personas === null) return true; // boveda bloqueada: solo se saben las cortadas
    const p = vigentes.personas.get(persona);
    return !!p && (idSistema === '' || p.sistemas.has(idSistema));
  };

  // (persona, sistema) de todo lo abierto: pases, sesiones, WebSocket y respuestas en vuelo
  const abiertos = (): Set<string> => {
    const r = new Set<string>();
    for (const [p, id] of [...pases.pares(), ...sesiones.pares(), ...contexto.ws.pares(), ...contexto.enVuelo.pares()]) r.add(`${p}\u0000${id}`);
    return r;
  };

  const aprobaciones = new Aprobaciones(reloj);
  const contexto: ContextoPuerta = {
    origenes, pases, sesiones, fichas: new Fichas(reloj), opciones: o, ajustes, ws: new ConexionesWs(), enVuelo: new EnVuelo(), salida, anotar, puedeReentrar, suspendida,
    ritmo: new Ritmo(reloj),
    aprobaciones,
    retenido: new Retenido(o.soloPruebas?.topeRetenido),
    pedirRuta: (persona, idSistema, metodo, ruta, clase) =>
      autoridad ? autoridad.ruta(persona, idSistema, metodo, ruta, clase) : Promise.resolve(SIN_AUTORIDAD),
    aviso: (clase, idPersona, idSistema) => autoridad?.aviso(clase, idPersona, idSistema),
    ...(o.soloPruebas?.esperaAprobacionMs !== undefined ? { esperaAprobacionMs: o.soloPruebas.esperaAprobacionMs } : {}),
  };

  // el portal del dominio raiz y la API del telefono del miembro (13.5): solo con la autoridad del agente
  const portal: ContextoPortal | null = autoridad
    ? {
        dominio, esquema, autoridad, pases, origenes, esperas: new Esperas(reloj), limite: new Limitador(CREACIONES_POR_MINUTO, 60_000, reloj), reloj,
        ...(o.soloPruebas?.esperaCuerpoMs !== undefined ? { esperaCuerpoMs: o.soloPruebas.esperaCuerpoMs } : {}),
        pkVales: () => pkVales,
        suspension: () => (reloj() - ultimaBuena <= SIN_SINCRONIZAR_MS ? null : ultimoFallo),
        admitida, sabidaCortada, ipDe: (req) => ipDe(req, o.secretoProxy), paseDe: paseDeCookie,
      }
    : null;
  const limiteApi = nuevoLimitadorApi(reloj);

  // Corta a una persona (en un sistema o en todos): pases, vales, sesiones reales, WebSocket y respuestas en vuelo.
  const cortar = (persona: string, idSistema?: string): void => {
    pases.revocar(persona, idSistema);
    sesiones.cerrar(persona, idSistema);
    const f = { persona, ...(idSistema !== undefined ? { idSistema } : {}) };
    contexto.ws.cerrar(f);
    contexto.enVuelo.cerrar(f);
    aprobaciones.olvidar(f);
    evento('corte', persona, idSistema ?? '');
  };

  // Todo lo que esta abierto por un sistema: pases, sesiones, WebSocket y respuestas en vuelo.
  const cerrarSistema = (id: string): void => {
    pases.revocarSistema(id);
    sesiones.cerrarSistema(id);
    contexto.ws.cerrar({ idSistema: id });
    contexto.enVuelo.cerrar({ idSistema: id });
    aprobaciones.olvidar({ idSistema: id });
  };

  // La lista nueva de sistemas: los quitados cierran todo lo suyo; un cambio de inicio o alias cierra las sesiones
  // (siguen con el login viejo) y lo que esta en vuelo, y toda salida de un sistema cambiado se rehace.
  const aplicarSistemas = (lista: Sistema[]): void => {
    const antes = new Map(origenes.ids().map((id) => [id, origenes.sistema(id)!]));
    origenes.reemplazar(lista);
    const ahora = new Map(lista.map((s) => [s.id, s]));
    for (const [id, viejo] of antes) {
      const nuevo = ahora.get(id);
      if (!nuevo) {
        cerrarSistema(id);
        ajustes.olvidar(id);
        soltarSalida(id);
        evento('corte', '', id);
        continue;
      }
      if (JSON.stringify(viejo) !== JSON.stringify(nuevo)) {
        soltarSalida(id, true);
        // las aprobaciones de ruta eran para el sistema como estaba (sus reglas, su inicio)
        aprobaciones.olvidar({ idSistema: id });
      }
      if (viejo.inicio !== nuevo.inicio || viejo.alias !== nuevo.alias) {
        sesiones.cerrarSistema(id);
        contexto.ws.cerrar({ idSistema: id });
        contexto.enVuelo.cerrar({ idSistema: id });
      }
    }
  };

  // Lo que dice puerta.vigentes: se corta todo (persona, sistema) abierto que ya no esta admitido. Una persona
  // cortada se corta siempre; una que falta (o le falta el sistema) solo si ya estaba abierta antes de pedir
  // vigentes (`previos`): una entrada que llego mientras tanto puede ser mas nueva que la respuesta.
  const aplicarVigentes = (v: Vigentes, previos: Set<string>, nAntes: number): void => {
    vigentes = {
      personas: v.personas === null ? null : new Map(v.personas.map((p) => [p.id, { sistemas: new Set(p.sistemas), cortada: p.cortada }])),
      cortadas: new Set(v.cortadas),
      todas: v.todas,
    };
    // un vigentes ya refleja los cortes que llegaron antes de pedirlo (no los que llegaron mientras tanto)
    for (const [k, c] of [...cortesRecientes]) if (c.n <= nAntes || reloj() > c.hasta) cortesRecientes.delete(k);
    for (const k of abiertos()) {
      const [p, id] = k.split('\u0000') as [string, string];
      if (sabidaCortada(p, id) || (previos.has(k) && !admitida(p, id))) cortar(p, id);
    }
  };

  // Un SistemaGuardado con la forma minima para convertirlo; si no, se salta solo ese.
  const conForma = (g: unknown): g is SistemaGuardado => {
    if (typeof g !== 'object' || g === null) return false;
    const x = g as Record<string, unknown>;
    return (
      typeof x.id === 'string' && /^[a-z0-9-]{1,32}$/.test(x.id) && typeof x.nombre === 'string' && typeof x.inicio === 'string' &&
      typeof x.alias === 'string' && Array.isArray(x.permitidos) && x.permitidos.every((p: unknown) => typeof p === 'string')
    );
  };

  // Una pasada: hola (pkVales), sistemas (con la boveda bloqueada se queda la lista de antes) y vigentes. Buena si
  // vigentes respondio; si no, se queda con lo que tenia (escuchar y el reloj de 30 s vuelven a llamar).
  const unaSincronizacion = async (a: Autoridad): Promise<void> => {
    try {
      pkVales = (await a.hola(dominio)).pkVales;
    } catch {
      // sin hola se conserva la pkVales de antes
    }
    let guardados: unknown[] | null = null;
    try {
      guardados = await a.sistemas();
    } catch (e) {
      if (!(e instanceof ErrorAutoridad && e.motivo === 'boveda')) {
        ultimoFallo = 'sin-autoridad';
        return;
      }
    }
    if (apagada) return;
    if (guardados !== null) {
      const lista: Sistema[] = [];
      const vistos = new Set<string>();
      for (const g of guardados) {
        if (!conForma(g)) {
          console.error('puerta: un sistema del agente no tiene la forma esperada; se salta');
          continue;
        }
        if (vistos.has(g.id)) continue;
        const s = sistemaDeGuardado(g, o.soloPruebas?.permitirInternos === true);
        // un sistema que apunta a este servidor no se registra aunque lo mande el agente
        if (inicioInadmisible(s, propiasCanonicas) !== null) {
          console.error(`puerta: el sistema «${g.id}» del agente no se registra (destino no permitido)`);
          continue;
        }
        vistos.add(s.id);
        lista.push(s);
      }
      aplicarSistemas(lista);
      // la boveda esta abierta (el agente dio la lista): es cuando la prueba diaria puede correr
      vigia.alTenerJornada(lista.flatMap((x) => (x.guardado ? [x.guardado] : [])));
    }
    let v: Vigentes;
    const previos = abiertos();
    const nAntes = nCorte;
    try {
      v = await a.vigentes();
    } catch (e) {
      ultimoFallo = e instanceof ErrorAutoridad && e.motivo === 'boveda' ? 'boveda' : 'sin-autoridad';
      return;
    }
    if (apagada) return;
    aplicarVigentes(v, previos, nAntes);
    ultimaBuena = reloj();
  };

  // de a una; lo que llega mientras corre una pasada pide otra al terminar
  let sincronizando: Promise<void> | null = null;
  let otraVez = false;
  const sincronizar = (): Promise<void> => {
    if (!autoridad || apagada) return Promise.resolve();
    if (sincronizando) {
      otraVez = true;
      return sincronizando;
    }
    sincronizando = (async () => {
      do {
        otraVez = false;
        await unaSincronizacion(autoridad).catch(() => {
          ultimoFallo = 'sin-autoridad';
        });
      } while (otraVez && !apagada);
    })().finally(() => {
      sincronizando = null;
    });
    return sincronizando;
  };

  // `campos` (13.3): los campos de la pagina de inicio que pide el panel. El `inicio` pasa por la misma guarda de
  // destinos que el de un sistema (en `sondear`), con plazo total de 30 s y la cola de Chromium. Hasta 4 a la vez; la
  // respuesta lleva solo selectores, clase y etiqueta, o un mensaje fijo.
  let camposEnCurso = 0;
  const atenderCampos = (n: unknown, inicio: unknown): void => {
    if (!autoridad || typeof n !== 'string' || n === '' || n.length > 64 || typeof inicio !== 'string') return;
    const contestar = (datos: unknown): Promise<void> => autoridad.resultado(n, datos).catch(() => undefined);
    if (camposEnCurso >= 4) {
      void contestar({ ok: false, mensaje: MENSAJES_CAMPOS.ocupada });
      return;
    }
    camposEnCurso++;
    void (async () => {
      try {
        await contestar(
          entradas.sondear
            ? await resultadoDeCampos({ sondear: entradas.sondear.bind(entradas) }, inicio, o.soloPruebas?.plazoCamposMs)
            : { ok: false, mensaje: MENSAJES_CAMPOS.navegador },
        );
      } finally {
        camposEnCurso--;
      }
    })();
  };

  // `registro` (13.3, 13.7): las ultimas filas del registro de la puerta (hasta 50), de una persona o de un sistema,
  // las mas nuevas primero. Se contesta siempre (un archivo ilegible da una lista vacia con un mensaje fijo): el agente
  // no se queda esperando. La respuesta cabe en el tope del `r-panel` del agente (48 000 bytes con su sobre): se
  // quitan filas, las mas viejas primero. Las filas ya no llevan secretos y aqui no se les agrega ningun campo.
  let registrosEnCurso = 0;
  const atenderRegistro = (n: unknown, filtro: unknown): void => {
    if (!autoridad || typeof n !== 'string' || n === '' || n.length > 64) return;
    const contestar = (datos: unknown): Promise<void> => autoridad.resultado(n, datos).catch(() => undefined);
    if (registrosEnCurso >= 2) {
      void contestar({ ok: false, mensaje: MENSAJE_REGISTRO_OCUPADO, filas: [] });
      return;
    }
    registrosEnCurso++;
    void (async () => {
      try {
        const r = await leerFilasDeRegistro(o.registro, filtro);
        if (!r.ok) return void (await contestar({ ok: false, mensaje: MENSAJE_REGISTRO_ILEGIBLE, filas: [] }));
        const todas = r.filas.slice(0, TOPE_FILAS_PANEL);
        const armar = (k: number): { ok: true; filas: LineaRegistro[] } => ({ ok: true, filas: todas.slice(0, k) });
        const cabe = (k: number): boolean => Buffer.byteLength(JSON.stringify(armar(k))) <= TOPE_DATOS_REGISTRO;
        // la mayor cantidad de filas (de las mas nuevas) que cabe
        let lo = 0;
        let hi = todas.length;
        while (lo < hi) {
          const m = Math.ceil((lo + hi) / 2);
          if (cabe(m)) lo = m;
          else hi = m - 1;
        }
        await contestar(armar(lo));
      } finally {
        registrosEnCurso--;
      }
    })();
  };

  // `probar` (13.3, 13.7): entra sola a un sistema con la clave de prueba y abre 3 pantallas. La clave sale solo con
  // el `n` de este evento (un solo uso, 5 minutos): la puerta nunca la pide por su cuenta. La prueba toma un cupo de
  // sondeo, asi que las entradas de personas no esperan por ella.
  const nDePrueba = new Map<string, string>();
  const vigia = new Vigia({
    reloj,
    probar: async (g) => {
      const n = nDePrueba.get(g.id);
      nDePrueba.delete(g.id);
      const sistema = origenes.sistema(g.id);
      if (!autoridad || n === undefined || !sistema) throw new Error('sin-n');
      // el escalon 4 lo abre la persona: no hay entrada sola que probar
      if (sistema.guardado?.entrada === 'persona') return { ok: true, hora: new Date(reloj()).toISOString(), nota: 'No se prueba sola: la entrada la hace la persona.' };
      const clave = await autoridad.claveDePrueba(g.id, n);
      return probarEntrada(
        {
          entrar: (s, c) => (entradas.entrarDePrueba ? entradas.entrarDePrueba(s, c) : entradas.entrar(s, c)),
          salida,
          salir: (s, r) => sesiones.salirDePrueba(s, r),
          reloj,
        },
        sistema,
        clave,
      );
    },
    // un solo aviso por paso de bien a mal; de mal a mal el Vigia no vuelve a llamar
    alCambiar: (idSistema, s) => {
      if (!s.ok) autoridad?.aviso('salud', undefined, idSistema);
    },
  });
  let pruebasEnCurso = 0;
  const atenderProbar = (n: unknown, idSistema: unknown): void => {
    if (!autoridad || typeof n !== 'string' || n === '' || n.length > 64 || typeof idSistema !== 'string') return;
    // a lo sumo 4 pruebas a la vez; el agente ya limita las suyas
    if (pruebasEnCurso >= 4) return;
    pruebasEnCurso++;
    nDePrueba.set(idSistema, n);
    void (async () => {
      try {
        const r = await vigia.ahora(idSistema);
        await autoridad.resultado(n, { ok: r.ok, nota: r.nota }).catch(() => undefined);
      } finally {
        nDePrueba.delete(idSistema);
        pruebasEnCurso--;
      }
    })();
  };

  const alEvento = (e: EventoPuerta): void => {
    switch (e.t) {
      case 'config':
        void sincronizar();
        return;
      case 'cortar':
        // recordado hasta el proximo vigentes: un vale firmado antes del corte ya no se canjea
        cortesRecientes.set(`${e.idPersona}\u0000${e.idSistema ?? ''}`, { hasta: reloj() + CORTE_RECORDADO_MS, n: ++nCorte });
        cortar(e.idPersona, e.idSistema);
        return;
      case 'bloqueada':
        // con la boveda bloqueada nadie entra a un sistema nuevo; las sesiones vivas siguen hasta vencer
        return;
      case 'campos':
        atenderCampos(e.n, e.inicio);
        return;
      case 'probar':
        atenderProbar(e.n, e.idSistema);
        return;
      case 'registro':
        atenderRegistro(e.n, e.filtro);
        return;
      default:
        return;
    }
  };

  let escucha: { cerrar(): void } | null = null;
  if (autoridad) {
    await sincronizar();
    escucha = autoridad.escuchar(alEvento, () => void sincronizar());
    // cada 30 s: los sistemas (si la boveda estaba bloqueada) y vigentes (los cortes que se perdieron)
    // y si ya pasaron 90 s sin sincronizar, lo que esta en vuelo (SSE, long-poll) se corta como un WebSocket en su
    // revision: no se sirve nada mas sin saber quien sigue adentro (las sesiones se guardan)
    periodico = setInterval(() => {
      if (suspendida('') !== null) {
        contexto.enVuelo.cerrar({});
        contexto.ws.cerrar({});
      }
      void sincronizar();
    }, o.soloPruebas?.resincronizarMs ?? RESINCRONIZAR_MS);
    periodico.unref();
  }

  // espera tras una reentrada inutil: 60 s, se duplica hasta 15 min; se borra con una reentrada util
  const esperas = new Map<string, { hasta: number; ms: number }>();
  const llave = (persona: string, idSistema: string): string => `${persona}\u0000${idSistema}`;
  const restanteEspera = (persona: string, idSistema: string): number =>
    Math.max(0, (esperas.get(llave(persona, idSistema))?.hasta ?? 0) - reloj());
  const reentradaInutil = (persona: string, idSistema: string): void => {
    const previa = esperas.get(llave(persona, idSistema));
    const ms = previa ? Math.min(previa.ms * 2, ESPERA_TOPE_MS) : ESPERA_BASE_MS;
    if (esperas.size > 10_000) for (const [k, v] of esperas) if (v.hasta + ESPERA_TOPE_MS < reloj()) esperas.delete(k);
    esperas.set(llave(persona, idSistema), { hasta: reloj() + ms, ms });
  };
  const reentradaUtil = (persona: string, idSistema: string): void => {
    esperas.delete(llave(persona, idSistema));
  };

  const enviar = (res: ServerResponse, p: paginas.Pagina, extra: Record<string, string | string[]> = {}): void =>
    paginas.enviarPagina(res, p, extra);

  const propias = (req: IncomingMessage, res: ServerResponse, host: string, sistema: Sistema, url: URL): void => {
    const metodo = req.method ?? 'GET';
    const ruta = url.pathname;
    const lectura = metodo === 'GET' || metodo === 'HEAD';

    if (ruta === calce.ruta) {
      if (!lectura) return enviar(res, paginas.peticionMala(405));
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-length': String(calce.js.length),
      });
      res.end(calce.js);
      return;
    }

    if (ruta === '/__puerta/canjear') {
      if (!lectura) return enviar(res, paginas.peticionMala(405));
      const crudoVolver = url.searchParams.get('volver');
      const volver = crudoVolver === null ? null : volverLocal(crudoVolver);
      if (crudoVolver !== null && volver === null) return enviar(res, paginas.peticionMala());
      const ip = ipDe(req, o.secretoProxy);
      // `vf`: el vale firmado del agente (13.6), solo con la autoridad; `vale`: el aleatorio de la entrega 1 y del salto
      const vf = url.searchParams.get('vf');
      let pase: string | null;
      if (vf !== null) {
        const v = autoridad && pkVales ? abrirVale(pkVales, vf) : null;
        pase = v ? pases.canjearFirmado(v, host, ip, sistema.id, (p, id) => !sabidaCortada(p, id)) : null;
      } else {
        pase = pases.canjear(url.searchParams.get('vale') ?? '', host, ip);
      }
      const v = pase ? pases.verificar(pase, host, ip) : null;
      if (!pase || !v) {
        evento('canje', '', sistema.id, 401, 'vale-invalido');
        return enviar(res, paginas.sinPase(sistema.nombre));
      }
      evento('canje', v.persona, v.idSistema, volver === null ? 204 : 302, 'ok');
      // escalon 4 (Ruling 48): volver a entrar desde el portal es el otro intento; la sesion que gasto su ficha se suelta
      if (vf !== null) sesiones.nuevaEntrada(v.persona, v.idSistema);
      const cab = { 'set-cookie': pases.cabeceraSetCookie(pase), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
      if (volver === null) res.writeHead(204, cab);
      else res.writeHead(302, { ...cab, location: volver, 'content-length': '0' });
      res.end();
      return;
    }

    if (ruta === '/__puerta/salto' || ruta === '/__puerta/reporte') {
      const acceso = autenticar(contexto, req);
      if (!acceso) return enviar(res, paginas.sinPase(sistema.nombre));
      const renovado = pases.cabeceraSetCookie(acceso.pase);
      const ajeno =
        ruta === '/__puerta/salto'
          ? req.headers['sec-fetch-site'] === 'cross-site' || !entreSitiosPermitido({ origenes, esquema }, req, acceso.sistema.id)
          : !mismoSistema({ origenes, esquema }, req, acceso.sistema.id);
      if (ajeno) {
        req.resume();
        return enviar(res, paginas.prohibido(sistema.nombre), { 'set-cookie': renovado });
      }

      if (ruta === '/__puerta/salto') {
        if (!lectura) return enviar(res, paginas.peticionMala(405));
        const a = (url.searchParams.get('a') ?? '').toLowerCase();
        const destino = /^[a-z0-9.-]{1,253}$/.test(a) ? origenes.resolver(a) : null;
        if (!destino || destino.sistema.id !== acceso.sistema.id || a === host) {
          return enviar(res, paginas.peticionMala(), { 'set-cookie': renovado });
        }
        // el vale del salto hereda la IP y el tope de jornada de este pase
        let vale: string | null;
        try {
          vale = pases.valeDeSalto(acceso.pase, host, acceso.ip, a);
        } catch {
          return enviar(res, paginas.peticionMala(503), { 'set-cookie': renovado });
        }
        if (vale === null) return enviar(res, paginas.sinPase(sistema.nombre));
        res.writeHead(302, {
          location: `${esquema}://${a}/__puerta/canjear?vale=${vale}`,
          'set-cookie': renovado,
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-length': '0',
        });
        res.end();
        return;
      }

      // reporte del calce: solo se cuenta; el cuerpo no se guarda ni se registra
      if (metodo !== 'POST') return enviar(res, paginas.peticionMala(405));
      const declarado = Number(req.headers['content-length'] ?? '0');
      // 413 y se deja de leer; el socket se cierra cuando la respuesta ya salio
      const demasiado = (): void => {
        req.pause();
        res.once('finish', () => req.destroy());
        enviar(res, paginas.peticionMala(413), { connection: 'close' });
      };
      if (declarado > TOPE_REPORTE) return demasiado();
      let n = 0;
      // los oyentes corren fuera del try de `atender`: cada uno contiene sus propios fallos
      req.on('data', (t: Buffer) => {
        try {
          n += t.length;
          if (n > TOPE_REPORTE && !res.headersSent) demasiado();
        } catch {
          fallo(res);
        }
      });
      req.on('end', () => {
        try {
          if (res.headersSent) return;
          reportes.set(acceso.sistema.id, (reportes.get(acceso.sistema.id) ?? 0) + 1);
          res.writeHead(204, { 'set-cookie': renovado, 'cache-control': 'no-store' });
          res.end();
        } catch {
          fallo(res);
        }
      });
      req.on('error', () => res.destroy());
      return;
    }

    enviar(res, paginas.noEncontrado());
  };

  // ningun fallo (sincrono o de una promesa) tumba el proceso: 500 fijo, o se corta la conexion
  const fallo = (res: ServerResponse): void => {
    try {
      if (!res.headersSent) enviar(res, paginas.errorInterno());
      else res.destroy();
    } catch {
      res.destroy();
    }
  };
  const redirigirAlPortal = (res: ServerResponse, host: string): void => {
    res.writeHead(302, {
      location: `${esquema}://${dominio}/?s=${encodeURIComponent(host)}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-length': '0',
    });
    res.end();
  };
  const atenderSeguro = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      atender(req, res);
    } catch {
      req.resume();
      fallo(res);
    }
  };

  const atender = (req: IncomingMessage, res: ServerResponse): void => {
    const metodo = req.method ?? 'GET';
    // CONNECT no llega aqui: sin oyente `connect`, Node cierra la conexion
    if (metodo === 'TRACE' || metodo === 'TRACK') {
      req.resume();
      return enviar(res, paginas.peticionMala(405));
    }
    const host = hostDe(req);
    const crudo = req.url ?? '';
    // una sola forma de leer la ruta: nada de //autoridad ni barras invertidas
    if (!crudo.startsWith('/') || crudo.startsWith('//') || crudo.includes('\\')) {
      req.resume();
      return enviar(res, paginas.peticionMala());
    }
    let url: URL;
    try {
      url = new URL(crudo, 'http://puerta.invalid');
    } catch {
      req.resume();
      return enviar(res, paginas.peticionMala());
    }

    if (host === `salud.${dominio}`) {
      req.resume();
      if (url.pathname !== '/__puerta/salud' || metodo !== 'GET') return enviar(res, paginas.noEncontrado());
      // sin un Chromium que se pudo lanzar al arrancar, la puerta no puede entrar a nada: no esta bien (503)
      res.writeHead(chromiumListo ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: chromiumListo, chromium: chromiumListo, sesiones: sesiones.activas(), rss: process.memoryUsage().rss }));
      return;
    }

    if (portal && host === dominio) {
      if (url.pathname.startsWith('/__puerta/api/')) {
        void atenderApi(portal, limiteApi, req, res, url).catch(() => falloApi(req, res));
      } else {
        void atenderRaiz(portal, req, res, url).catch(() => fallo(res));
      }
      return;
    }
    const destino = origenes.resolver(host);
    if (!destino) {
      req.resume();
      return enviar(res, paginas.noEncontrado());
    }
    if (prefijoReservado(url.pathname)) {
      if (url.pathname !== '/__puerta/reporte') req.resume();
      return propias(req, res, host, destino.sistema, url);
    }
    // el WebSocket lo atiende el manejador de `upgrade`; nunca se reenvia como HTTP plano
    if (String(req.headers.upgrade ?? '').toLowerCase().includes('websocket')) {
      req.resume();
      return enviar(res, { estado: 426, html: paginas.peticionMala().html });
    }
    const acceso = autenticar(contexto, req);
    if (!acceso) {
      req.resume();
      // con el portal, quien no trae pase va a pedirlo al dominio raiz y vuelve a este sistema
      if (portal) return redirigirAlPortal(res, host);
      return enviar(res, paginas.sinPase(destino.sistema.nombre));
    }
    // sin saber hace rato quien sigue adentro, no se sirve (la sesion queda guardada)
    const pausa = suspendida(destino.sistema.nombre);
    if (pausa) {
      req.resume();
      return enviar(res, pausa);
    }
    void reenviar(
      {
        ...contexto,
        esquema,
        salida,
        calce: calce.ruta,
        alSalir: (persona, idSistema) => {
          // el pase muere primero; la salida del sistema real corre aparte y no frena nada
          pases.revocar(persona, idSistema);
          sesiones.cerrar(persona, idSistema, { conservaEspera: true });
          evento('salida', persona, idSistema);
        },
        restanteEspera,
        reentradaInutil,
        reentradaUtil,
      },
      acceso,
      req,
      res,
    ).catch(() => fallo(res));
  };

  // ¿Chromium se lanza con la configuracion real (sandbox incluido)? Una vez, antes de escuchar (A5)
  const comprobar = (entradas as Partial<Entradas>).comprobarNavegador;
  chromiumListo = o.comprobarChromium === true && typeof comprobar === 'function' ? await comprobar.call(entradas) : false;

  // requestTimeout 0: una subida grande y lenta no se corta a los 300 s; headersTimeout sigue en 60 s
  const servidor = createServer({ requestTimeout: 0, headersTimeout: 60_000 }, atenderSeguro);
  servidor.on('clientError', (_e, socket) => socket.destroy());
  servidor.on('upgrade', (req, socket, cabeza) => {
    atenderUpgrade(req, socket, cabeza, contexto).catch(() => socket.destroy());
  });
  await new Promise<void>((res, rej) => {
    servidor.once('error', rej);
    servidor.listen(o.puerto, '127.0.0.1', () => res());
  });
  const puerto = (servidor.address() as AddressInfo).port;

  let cerrada: Promise<void> | null = null;
  return {
    puerto,
    pases,
    sesiones,
    origenes,
    contexto,
    reportes: () => new Map(reportes),
    cerrar() {
      cerrada ??= (async () => {
        apagada = true;
        escucha?.cerrar();
        if (periodico) clearInterval(periodico);
        await sincronizando?.catch(() => undefined);
        contexto.ws.destruirTodas();
        await new Promise<void>((res) => {
          servidor.close(() => res());
          servidor.closeAllConnections();
        });
        sesiones.detener();
        // sale de los sistemas reales (6 s como maximo en total) antes de cerrar Chromium y las salidas
        await sesiones.cerrarTodasYSalir();
        await entradas.cerrar();
        await Promise.all([...salidas.values()].map((d) => d.destroy().catch(() => undefined)));
        await registro.cerrar();
      })();
      return cerrada;
    },
  };
}
