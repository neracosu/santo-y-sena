// WebSocket por la puerta: el navegador solo tiene el pase; la sesion real vive en el frasco.
// Aqui se autentica el `upgrade`, se abre la conexion al sistema real (por la salida con sus reglas de
// SSRF y certificado) y despues los bytes van y vienen tal cual, con contrapresion y sin interpretar marcos.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream';
import type { Dispatcher } from 'undici';
import { haciaReal } from './cabeceras.js';
import { fichasEnTexto } from './ficha.js';
import { origenDelSistema, paginaDeFallo } from './reenvio.js';
import { rutaParaRegistro, type ReglaRegistro } from './registro.js';
import { aprobarRuta, CABECERAS_DE_METODO, caminoConPuntos, decidirPeticion, paginaDeRuta, porRitmo } from './reglas.js';
import { autenticar, hostDe, prefijoReservado, type ContextoPuerta } from './servidor.js';
import { mapaDe } from './traducir.js';

export const TOPE_POR_PERSONA = 32;
export const REVISION_DEFECTO_MS = 60_000;

const TEXTOS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

// Respuesta minima y cierre. Si la persona no cierra por su lado, se destruye a los 2 s.
function rechazar(socket: Duplex, estado: number): void {
  if (socket.destroyed) return;
  const texto = TEXTOS[estado] ?? 'Error';
  socket.end(`HTTP/1.1 ${estado} ${texto}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  const t = setTimeout(() => socket.destroy(), 2000);
  t.unref();
  socket.once('close', () => clearTimeout(t));
}

// Cuenta y guarda los sockets de WebSocket vivos: tope por persona y cierre ordenado al apagar.
export class ConexionesWs {
  private readonly porPersona = new Map<string, number>();
  // cada socket vivo con su persona y su sistema (para cortar a una persona o quitar un sistema)
  private readonly vivas = new Map<Duplex, { persona: string; idSistema: string }>();
  private cerrada = false;

  // null si la persona ya tiene el tope o la puerta se esta cerrando; si no, la funcion que libera el cupo.
  reservar(persona: string, socket: Duplex, idSistema = ''): (() => void) | null {
    if (this.cerrada) return null;
    const n = this.porPersona.get(persona) ?? 0;
    if (n >= TOPE_POR_PERSONA) return null;
    this.porPersona.set(persona, n + 1);
    this.vivas.set(socket, { persona, idSistema });
    let libre = false;
    return () => {
      if (libre) return;
      libre = true;
      this.vivas.delete(socket);
      const k = (this.porPersona.get(persona) ?? 1) - 1;
      if (k <= 0) this.porPersona.delete(persona);
      else this.porPersona.set(persona, k);
    };
  }

  destruirTodas(): void {
    this.cerrada = true;
    for (const s of [...this.vivas.keys()]) s.destroy();
  }

  // (persona, sistema) de cada WebSocket vivo
  pares(): Array<[string, string]> {
    return [...this.vivas.values()].map((d) => [d.persona, d.idSistema] as [string, string]);
  }

  // Cierra los WebSocket de una persona (todos o solo los de un sistema); sin persona, los de un sistema.
  cerrar(f: { persona?: string; idSistema?: string }): number {
    let n = 0;
    for (const [s, d] of [...this.vivas]) {
      if (f.persona !== undefined && d.persona !== f.persona) continue;
      if (f.idSistema !== undefined && d.idSistema !== f.idSistema) continue;
      s.destroy();
      n++;
    }
    return n;
  }

  total(): number {
    return this.vivas.size;
  }
}

const COPIADAS = new Set(['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']);

function paresDe(crudo: ArrayLike<Buffer | string> | null | undefined): Array<[string, string]> {
  const pares: Array<[string, string]> = [];
  if (!crudo) return pares;
  for (let i = 0; i + 1 < crudo.length; i += 2) pares.push([String(crudo[i]).toLowerCase(), String(crudo[i + 1])]);
  return pares;
}

type Respuesta101 = { sock: Duplex; pares: Array<[string, string]> };

// Abre el upgrade hacia el sistema real. Resuelve con el socket (101) o con el estado que dio (otro).
function abrirReal(
  dispatcher: Dispatcher,
  origen: string,
  ruta: string,
  headers: Record<string, string | string[]>,
  persona: Duplex,
): Promise<Respuesta101 | { estado: number }> {
  return new Promise((resolver, rechazarP) => {
    let abortar: ((e?: Error) => void) | null = null;
    const alCerrar = (): void => abortar?.(new Error('la persona se fue'));
    persona.once('close', alCerrar);
    const fin = <T>(f: (v: T) => void) => (v: T): void => {
      persona.off('close', alCerrar);
      f(v);
    };
    const ok = fin(resolver);
    const mal = fin(rechazarP);
    dispatcher.dispatch(
      { origin: origen, path: ruta, method: 'GET', headers, upgrade: 'websocket' },
      {
        onConnect: (abort: (e?: Error) => void) => {
          abortar = abort;
          if (persona.destroyed) abort(new Error('la persona se fue'));
        },
        onError: (e: Error) => mal(e),
        onUpgrade: (_estado: number, crudo: Array<Buffer | string> | null, sock: Duplex) => {
          if (persona.destroyed) {
            sock.destroy();
            return mal(new Error('la persona se fue'));
          }
          ok({ sock, pares: paresDe(crudo) });
        },
        onHeaders: (estado: number) => {
          ok({ estado });
          abortar?.(new Error('sin upgrade'));
          return false;
        },
        onData: () => true,
        onComplete: () => undefined,
      } as unknown as Dispatcher.DispatchHandler,
    );
  });
}

export async function atenderUpgrade(req: IncomingMessage, socket: Duplex, cabeza: Buffer, ctx: ContextoPuerta): Promise<void> {
  socket.on('error', () => undefined);
  // el servidor http deja los sockets de upgrade en media apertura: si la persona se va antes de que
  // arranque la tuberia (que ya propaga el fin), se destruye para no dejar cupo ni conexion colgados
  const siSeVa = (): void => void socket.destroy();
  socket.once('end', siSeVa);
  let liberar: (() => void) | null = null;
  try {
    const crudo = req.url ?? '';
    if (!crudo.startsWith('/') || crudo.startsWith('//') || crudo.includes('\\')) return rechazar(socket, 400);
    let url: URL;
    try {
      url = new URL(crudo, 'http://puerta.invalid');
    } catch {
      return rechazar(socket, 400);
    }
    const host = hostDe(req);
    const destino = ctx.origenes.resolver(host);
    if (!destino) return rechazar(socket, 404);
    if (prefijoReservado(url.pathname)) return rechazar(socket, 404);
    if (req.method !== 'GET' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return rechazar(socket, 400);
    const acceso = autenticar(ctx, req);
    if (!acceso) return rechazar(socket, 401);
    // sin saber hace rato quien sigue adentro, no se abre nada (503)
    if (ctx.suspendida(acceso.sistema.nombre)) return rechazar(socket, 503);
    const { persona, sistema, origenReal } = acceso;

    // registro: una linea al abrir (o al rechazar un upgrade ya autenticado) y otra al cerrar
    const abierto = Date.now();
    const rutaReg = rutaParaRegistro(crudo);
    let regla: ReglaRegistro | undefined; // la regla que intervino (reglas.ts)
    const linea = (evento: 'ws-abre' | 'ws-cierra', estado: number, bytes = 0): void => {
      try {
        ctx.anotar({
          t: new Date(abierto).toISOString(), persona, sistema: sistema.id, metodo: 'GET', ruta: rutaReg, estado, bytes, ms: Date.now() - abierto, evento,
          ...(regla !== undefined ? { regla } : {}),
        });
      } catch {
        // sin registro antes que sin servicio
      }
    };
    const negar = (estado: number): void => {
      linea('ws-abre', estado);
      rechazar(socket, estado);
    };

    // la ficha del escalon 4 nunca va en la direccion ni en una cabecera (ficha.ts): no se abre y queda gastada
    const fichas = fichasEnTexto(`${crudo}\n${req.rawHeaders.join('\n')}`);
    if (fichas.length > 0) {
      for (const f of fichas) ctx.fichas.usar(f, persona, sistema.id);
      regla = 'ficha';
      return negar(403);
    }

    // un segmento de punto no se reescribe ni se reenvia (Ruling 47, como en HTTP)
    if (caminoConPuntos(crudo)) {
      regla = 'ruta';
      return negar(400);
    }

    const esquema = ctx.opciones.esquema ?? 'https';
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !origenDelSistema({ origenes: ctx.origenes, esquema }, origin, sistema.id)) return negar(403);

    liberar = ctx.ws.reservar(persona, socket, sistema.id);
    if (!liberar) return negar(429);
    const soltar = liberar;
    socket.once('close', soltar);

    // reglas dentro del sistema, como en HTTP: ritmo, clave en la consulta y rutas sensibles (la apertura espera la
    // aprobacion del dueño; un corte, la suspension o la persona que se va la abortan y no se abre nada)
    let rutaReal = crudo;
    const g = sistema.guardado;
    if (g) {
      // sin metodo efectivo (un WebSocket es un GET), pero con la ruta canonica y sus parametros de enrutamiento
      const v = porRitmo(g, persona, ctx.ritmo) ?? decidirPeticion(g, 'GET', crudo, null, false).veredicto;
      if (v.que === 'bloquea') {
        regla = v.regla;
        if (v.regla === 'ritmo' && ctx.ritmo.avisar(persona, sistema.id)) ctx.aviso('ritmo', persona, sistema.id);
        return negar(v.pagina.estado);
      }
      if (v.que === 'pide') {
        regla = v.regla;
        const corte = new AbortController();
        const abortar = (): void => corte.abort();
        socket.once('close', abortar);
        const x = await aprobarRuta(ctx, persona, sistema.id, v, corte.signal);
        socket.off('close', abortar);
        if (x === null || socket.destroyed) return;
        if (x !== true) return negar(paginaDeRuta(x, sistema.nombre, ctx.suspendida).estado);
        const q = crudo.indexOf('?');
        rutaReal = v.camino + (q < 0 ? '' : crudo.slice(q));
      }
    }

    // una sesion marcada caida (por una señal o por el pulso) vuelve a entrar aqui: pasa por el techo
    if (ctx.sesiones.porReentrar(persona, sistema.id) && !ctx.puedeReentrar(persona, sistema.id)) return negar(502);
    let sesion;
    try {
      sesion = await ctx.sesiones.de(persona, sistema);
    } catch (e) {
      // la boveda cerrada, la jornada que falta o el agente caido dan 503, como su pagina en HTTP
      return negar(paginaDeFallo(e, sistema.nombre).estado === 503 ? 503 : 502);
    }
    if (socket.destroyed) return;

    const urlReal = origenReal + rutaReal;
    sesion.frasco.sincronizar(req.headers.cookie, urlReal);
    const cabeceras = haciaReal(req.headers, { mapa: mapaDe(ctx.origenes, sistema.id, esquema), origenReal, ua: sesion.ua !== '' ? sesion.ua : String(req.headers['user-agent'] ?? 'Mozilla/5.0'), cookie: sesion.frasco.cabecera(urlReal) });
    delete cabeceras['accept-encoding'];
    delete cabeceras.expect;
    if (g) for (const h of CABECERAS_DE_METODO) delete cabeceras[h];

    let real: Respuesta101 | { estado: number };
    try {
      real = await abrirReal(ctx.salida(sistema), origenReal, rutaReal, cabeceras, socket);
    } catch {
      return negar(502);
    }
    if ('estado' in real) {
      const e = real.estado;
      return negar(e >= 200 && e <= 599 ? e : 502);
    }
    const { sock, pares } = real;
    sock.on('error', () => undefined);
    if (socket.destroyed) return void sock.destroy();

    // las cookies del 101 van al frasco, nunca a la persona
    sesion.frasco.guardar(pares.filter(([k]) => k === 'set-cookie').map(([, v]) => v), urlReal, (v) => sesion.huella.lleva(v));
    const respuesta = ['HTTP/1.1 101 Switching Protocols', 'upgrade: websocket', 'connection: Upgrade'];
    for (const [k, v] of pares) if (COPIADAS.has(k) && !/[\r\n]/.test(v)) respuesta.push(`${k}: ${v}`);

    let revision: NodeJS.Timeout | null = null;
    let bytesDelSistema = 0;
    let anotado = false;
    const cierra = (): void => {
      if (revision) clearInterval(revision);
      revision = null;
      socket.destroy();
      sock.destroy();
      soltar();
      if (!anotado) {
        anotado = true;
        linea('ws-cierra', 101, bytes + bytesDelSistema);
      }
    };
    socket.once('close', cierra);
    sock.once('close', cierra);

    // bytes que manda la persona (conteo pasivo, sin tocar el flujo): solo ellos renuevan el pase
    let bytes = 0;
    let renovadoEn = 0;
    socket.on('data', (t: Buffer) => {
      bytes += t.length;
    });
    sock.on('data', (t: Buffer) => {
      bytesDelSistema += t.length; // solo para el registro: no renueva el pase
    });
    revision = setInterval(() => {
      try {
        // sin efectos: un socket ocioso no da vida al pase; vence a los 15 min y entonces se cierra
        if (!ctx.pases.vigente(acceso.pase, acceso.host, acceso.ip) || !ctx.sesiones.vigente(persona, sistema.id, sesion)) return cierra();
        if (ctx.suspendida(sistema.nombre)) return cierra();
        if (bytes !== renovadoEn) {
          renovadoEn = bytes;
          if (!ctx.pases.verificar(acceso.pase, acceso.host, acceso.ip)) cierra();
        }
      } catch {
        cierra();
      }
    }, ctx.opciones.reverificarMs ?? REVISION_DEFECTO_MS);
    revision.unref();

    const red = socket as Duplex & { setKeepAlive?: (a: boolean) => void; setNoDelay?: (a: boolean) => void };
    red.setKeepAlive?.(true);
    red.setNoDelay?.(true);
    const redReal = sock as Duplex & { setKeepAlive?: (a: boolean) => void; setNoDelay?: (a: boolean) => void; setTimeout?: (n: number) => void };
    redReal.setKeepAlive?.(true);
    redReal.setNoDelay?.(true);
    redReal.setTimeout?.(0); // un WebSocket callado es legitimo: sin tope de inactividad

    socket.write(respuesta.join('\r\n') + '\r\n\r\n');
    linea('ws-abre', 101);
    if (cabeza.length > 0) sock.write(cabeza);
    socket.off('end', siSeVa);
    pipeline(socket, sock, () => cierra());
    pipeline(sock, socket, () => cierra());
  } catch {
    liberar?.();
    rechazar(socket, 500);
  }
}
