// La puerta: proxy inverso que atiende los subdominios opacos de cada sistema.
// El navegador solo tiene el pase; la sesion del sistema real vive en el frasco de la puerta.
// Escucha solo en 127.0.0.1, detras de Apache.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Dispatcher } from 'undici';
import { abrirVale, type SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import { ErrorAutoridad, type Autoridad, type EventoPuerta } from './agente.js';
import { Entradas } from './entrada/navegador.js';
import { Origenes } from './origenes.js';
import * as paginas from './paginas.js';
import { COOKIE_PASE, Pases } from './pases.js';
import { entreSitiosPermitido, mismoSistema, reenviar, type Acceso } from './reenvio.js';
import { Registro, type LineaRegistro } from './registro.js';
import { canonica, direccionesPropias, inicioInadmisible, salidaPara, type Tiempos } from './salida.js';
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
  propias?: string[]; // direcciones de este servidor; por defecto, las de sus interfaces al arrancar
  chromium: string;
  dirCalce: string;
  registro: string; // ruta del JSONL
  esquema?: 'https' | 'http';
  reloj?: () => number;
  resolver?: (host: string) => Promise<string[]>;
  tiempos?: Tiempos; // hacia el sistema real: 10 s / 60 s / 120 s por defecto
  entradas?: Pick<Entradas, 'entrar' | 'cerrar'>; // solo para pruebas: otra forma de entrar
  reverificarMs?: number; // cada cuanto un WebSocket vivo revisa su pase y su sesion (60 s por defecto)
  // SOLO PARA PRUEBAS: los sistemas del agente se registran con permitirInternos (sistemas de mentira en 127.0.0.1)
  // y otra espera para volver a pedir los sistemas con la boveda bloqueada (30 s)
  soloPruebas?: { permitirInternos?: boolean; reintentoBovedaMs?: number };
}

const REINTENTO_BOVEDA_MS = 30_000;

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
  opciones: OpcionesPuerta;
  ws: ConexionesWs; // WebSockets vivos (tope por persona y cierre al apagar)
  salida(s: Sistema): Dispatcher; // salida hacia el sistema real (con sus reglas de SSRF y certificado)
  anotar(l: LineaRegistro): void; // una linea en el registro (peticiones, WebSocket, canjes, entradas, salidas)
  puedeReentrar(persona: string, idSistema: string): boolean; // techo de reentradas (cuenta la que autoriza)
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

// IP de quien pide. Detras de Apache el par del socket es local y la IP real es la ULTIMA de
// X-Forwarded-For (la que agrego Apache). Si el par no es local, la cabecera no cuenta: la controla el cliente.
export function ipDe(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  const par = req.socket.remoteAddress ?? '';
  const xff = req.headers['x-forwarded-for'];
  if (LOCALES.has(par) && typeof xff === 'string') {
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
export function autenticar(ctx: Pick<ContextoPuerta, 'origenes' | 'pases'>, req: Pick<IncomingMessage, 'headers' | 'socket'>): Acceso | null {
  const host = hostDe(req);
  const destino = ctx.origenes.resolver(host);
  if (!destino) return null;
  const pase = paseDeCookie(req.headers.cookie);
  const ip = ipDe(req);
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
  const entradas = o.entradas ?? new Entradas({ chromium: o.chromium, propias: delServidor, ...(o.resolver ? { resolver: o.resolver } : {}) });
  const registro = new Registro(o.registro);
  const anotar = (l: LineaRegistro): void => registro.anotar(l);
  // con la autoridad, la clave es de una persona en un sistema y la da el agente (puerta.clave)
  const fuente: FuenteDeClaves = autoridad
    ? {
        obtener: (_alias, c) => (c ? autoridad.clave(c.idSistema, c.persona) : Promise.reject(new ErrorAutoridad('sin-acceso'))),
      }
    : o.fuente!;
  const sesiones = new Sesiones({ entradas, fuente, reloj, anotar });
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

  const contexto: ContextoPuerta = { origenes, pases, sesiones, opciones: o, ws: new ConexionesWs(), salida, anotar, puedeReentrar };

  // ---- la autoridad del agente (13.7) ----
  let pkVales: Uint8Array | null = null;
  let apagada = false;
  let reintento: NodeJS.Timeout | null = null;

  // Corta a una persona (en un sistema o en todos): pases, vales, sesiones reales y WebSocket.
  const cortar = (persona: string, idSistema?: string): void => {
    pases.revocar(persona, idSistema);
    sesiones.cerrar(persona, idSistema);
    contexto.ws.cerrar({ persona, ...(idSistema !== undefined ? { idSistema } : {}) });
    evento('corte', persona, idSistema ?? '');
  };

  // La lista nueva de sistemas: los quitados cierran sus pases y sesiones; un cambio de inicio o alias cierra
  // las sesiones (siguen con el login viejo) y toda salida de un sistema cambiado se rehace.
  const aplicarSistemas = (lista: Sistema[]): void => {
    const antes = new Map(origenes.ids().map((id) => [id, origenes.sistema(id)!]));
    origenes.reemplazar(lista);
    const ahora = new Map(lista.map((s) => [s.id, s]));
    for (const [id, viejo] of antes) {
      const nuevo = ahora.get(id);
      if (!nuevo) {
        pases.revocarSistema(id);
        sesiones.cerrarSistema(id);
        contexto.ws.cerrar({ idSistema: id });
        soltarSalida(id);
        evento('corte', '', id);
        continue;
      }
      if (JSON.stringify(viejo) !== JSON.stringify(nuevo)) soltarSalida(id, true);
      if (viejo.inicio !== nuevo.inicio || viejo.alias !== nuevo.alias) sesiones.cerrarSistema(id);
    }
  };

  // Una pasada: hola (pkVales) y sistemas. Con la boveda bloqueada se queda con lo que tenia y vuelve a pedir;
  // sin agente se queda con lo que tenia (escuchar vuelve a llamar al reconectar).
  const unaSincronizacion = async (a: Autoridad): Promise<void> => {
    try {
      pkVales = (await a.hola(dominio)).pkVales;
    } catch {
      // sin hola se conserva la pkVales de antes
    }
    let guardados: SistemaGuardado[];
    try {
      guardados = await a.sistemas();
    } catch (e) {
      if (e instanceof ErrorAutoridad && e.motivo === 'boveda' && !apagada && !reintento) {
        reintento = setTimeout(() => {
          reintento = null;
          void sincronizar();
        }, o.soloPruebas?.reintentoBovedaMs ?? REINTENTO_BOVEDA_MS);
        reintento.unref();
      }
      return;
    }
    if (apagada) return;
    const lista: Sistema[] = [];
    const vistos = new Set<string>();
    for (const g of guardados) {
      if (typeof g !== 'object' || g === null || typeof g.id !== 'string' || vistos.has(g.id)) continue;
      const s = sistemaDeGuardado(g, o.soloPruebas?.permitirInternos === true);
      // un sistema que apunta a este servidor no se registra aunque lo mande el agente
      if (typeof s.inicio !== 'string' || typeof s.alias !== 'string' || !Array.isArray(s.permitidos) || inicioInadmisible(s, propiasCanonicas) !== null) {
        console.error(`puerta: el sistema «${/^[a-z0-9-]{1,32}$/.test(g.id) ? g.id : '?'}» del agente no se registra (destino no permitido)`);
        continue;
      }
      if (!/^[a-z0-9-]{1,32}$/.test(s.id)) continue;
      vistos.add(s.id);
      lista.push(s);
    }
    aplicarSistemas(lista);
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
        await unaSincronizacion(autoridad).catch(() => undefined);
      } while (otraVez && !apagada);
    })().finally(() => {
      sincronizando = null;
    });
    return sincronizando;
  };

  const alEvento = (e: EventoPuerta): void => {
    switch (e.t) {
      case 'config':
        void sincronizar();
        return;
      case 'cortar':
        cortar(e.idPersona, e.idSistema);
        return;
      case 'bloqueada':
        // con la boveda bloqueada nadie entra a un sistema nuevo; las sesiones vivas siguen hasta vencer
        return;
      default:
        // registro, campos y probar los atienden tareas posteriores; sin respuesta, el agente da «no respondio»
        return;
    }
  };

  let escucha: { cerrar(): void } | null = null;
  if (autoridad) {
    await sincronizar();
    escucha = autoridad.escuchar(alEvento, () => void sincronizar());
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
      const ip = ipDe(req);
      // `vf`: el vale firmado del agente (13.6), solo con la autoridad; `vale`: el aleatorio de la entrega 1 y del salto
      const vf = url.searchParams.get('vf');
      let pase: string | null;
      if (vf !== null) {
        const v = autoridad && pkVales ? abrirVale(pkVales, vf) : null;
        pase = v ? pases.canjearFirmado(v, host, ip, sistema.id) : null;
      } else {
        pase = pases.canjear(url.searchParams.get('vale') ?? '', host, ip);
      }
      const v = pase ? pases.verificar(pase, host, ip) : null;
      if (!pase || !v) {
        evento('canje', '', sistema.id, 401, 'vale-invalido');
        return enviar(res, paginas.sinPase(sistema.nombre));
      }
      evento('canje', v.persona, v.idSistema, volver === null ? 204 : 302, 'ok');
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
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, sesiones: sesiones.activas(), rss: process.memoryUsage().rss }));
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
      return enviar(res, paginas.sinPase(destino.sistema.nombre));
    }
    void reenviar(
      {
        ...contexto,
        esquema,
        salida,
        calce: calce.ruta,
        alSalir: (persona, idSistema) => {
          sesiones.cerrar(persona, idSistema);
          pases.revocar(persona, idSistema);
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
        if (reintento) clearTimeout(reintento);
        await sincronizando?.catch(() => undefined);
        contexto.ws.destruirTodas();
        await new Promise<void>((res) => {
          servidor.close(() => res());
          servidor.closeAllConnections();
        });
        sesiones.detener();
        sesiones.cerrarTodas();
        await entradas.cerrar();
        await Promise.all([...salidas.values()].map((d) => d.destroy().catch(() => undefined)));
        await registro.cerrar();
      })();
      return cerrada;
    },
  };
}
