// Relevo: transportista de mensajes opacos entre el agente y el telefono. Nunca registra cuerpos.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { b64u, sha256 } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmados, firmaValida, leerCabecera, llaveValida, Usadas, VENTANA_MS } from './auth.js';
import { Buzones, type Suscripcion, type Tipo } from './buzones.js';
import { servirEstatico } from './estaticos.js';
import { CARGA_PUSH, suscripcionValida, type EnviarPush } from './push.js';

export const PUERTO_DEFECTO = 3050;
export const TOPE_MENSAJE = 65536;
export const MENSAJES_POR_MIN = 60;
export { VENCE_MAX_MS } from './buzones.js';

const ESPERA_MAX_S = 25;
const TOPE_CUERPO_PETICION = TOPE_MENSAJE + 1024;
const TOPE_CUERPO_PUSH = 8192;
const ID_RE = '[A-Za-z0-9_-]{1,64}';

export interface OpcionesRelevo {
  datos: string;
  puerto: number;
  dirPwa: string;
  reloj?: () => number;
  push?: EnviarPush;
  /** Clave publica VAPID, para que la PWA se suscriba (GET /api/vapid). */
  vapidPublica?: string;
}

class Excede extends Error {}

function leerCuerpo(req: IncomingMessage, tope: number): Promise<Buffer> {
  return new Promise((ok, mal) => {
    const trozos: Buffer[] = [];
    let n = 0;
    let excedido = false;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (excedido) {
        if (n > 1_048_576) req.destroy();
        return;
      }
      if (n > tope) {
        excedido = true;
        mal(new Excede());
        return;
      }
      trozos.push(c);
    });
    req.on('end', () => {
      if (!excedido) ok(Buffer.concat(trozos));
    });
    req.on('error', (e) => mal(e));
    req.on('aborted', () => mal(new Error('abortado')));
  });
}

function json(res: ServerResponse, estado: number, obj?: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  if (obj === undefined) {
    res.writeHead(estado, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  res.writeHead(estado, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function tamano(cuerpo: unknown): number {
  return Buffer.byteLength(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo));
}

export function crearRelevo(o: OpcionesRelevo): { escuchar(): Promise<void>; cerrar(): Promise<void> } {
  const reloj = o.reloj ?? (() => Date.now());
  const buzones = new Buzones(o.datos, reloj);
  const usadas = new Usadas();
  const ritmo = new Map<string, number[]>();
  const esperas = new Map<string, Set<() => void>>();

  const despertar = (id: string) => {
    for (const f of [...(esperas.get(id) ?? [])]) f();
  };

  const avisarPush = (id: string, sub: Suscripcion) => {
    if (!o.push) return;
    let p: Promise<void>;
    try {
      p = Promise.resolve(o.push(sub, CARGA_PUSH));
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

  /** Autentica al dueno del buzon; responde 401 y devuelve false si falla. */
  const autenticar = (req: IncomingMessage, res: ServerResponse, id: string, metodo: string, ruta: string, cuerpo: Buffer): boolean => {
    const b = buzones.obtener(id);
    const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
    const ahora = reloj();
    if (!b || !f || Math.abs(ahora - f.ts) > VENTANA_MS || !firmaValida(b.tipo as Tipo, b.publica, f, metodo, ruta, cuerpo) || !usadas.usar(id, b64u(sha256(bytesFirmados(metodo, ruta, f.ts, cuerpo))), ahora)) {
      json(res, 401, { error: 'Firma no valida.' });
      return false;
    }
    return true;
  };

  const manejar = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const metodo = req.method ?? '';
    const cruda = req.url ?? '';
    const q = cruda.indexOf('?');
    const ruta = q < 0 ? cruda : cruda.slice(0, q);
    const query = q < 0 ? '' : cruda.slice(q + 1);

    if (ruta === '/app' || ruta.startsWith('/app/')) {
      if (metodo !== 'GET' && metodo !== 'HEAD') return json(res, 405, { error: 'Metodo no permitido.' });
      return servirEstatico(o.dirPwa, ruta, res, metodo === 'HEAD');
    }

    if (ruta === '/api/salud' && metodo === 'GET') return json(res, 200, { ok: true });
    if (ruta === '/api/vapid' && metodo === 'GET') {
      return o.vapidPublica ? json(res, 200, { publica: o.vapidPublica }) : json(res, 404, { error: 'No encontrado.' });
    }

    if (ruta === '/api/buzon' && metodo === 'POST') {
      const cuerpo = await leerCuerpo(req, 1024);
      let j: { id?: unknown; tipo?: unknown; publica?: unknown };
      try {
        j = JSON.parse(cuerpo.toString('utf8'));
      } catch {
        return json(res, 400, { error: 'Cuerpo no valido.' });
      }
      if (
        typeof j.id !== 'string' || !new RegExp(`^${ID_RE}$`).test(j.id) ||
        (j.tipo !== 'ed25519' && j.tipo !== 'p256') ||
        typeof j.publica !== 'string' || !llaveValida(j.tipo, j.publica)
      ) return json(res, 400, { error: 'Datos del buzon no validos.' });
      const r = buzones.crear(j.id, j.tipo, j.publica);
      if (r === 'conflicto') return json(res, 409, { error: 'El buzon ya existe con otra llave.' });
      if (r === 'tope') return json(res, 429, { error: 'Hay demasiados buzones.' });
      return json(res, 201, { ok: true });
    }

    const m = new RegExp(`^/api/buzon/(${ID_RE})(?:/(mensajes|push))?$`).exec(ruta);
    if (!m) return json(res, 404, { error: 'No encontrado.' });
    const id = m[1]!;
    const sub = m[2];

    if (sub === 'mensajes' && metodo === 'POST') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_PETICION);
      if (!buzones.obtener(id)) return json(res, 404, { error: 'No existe ese buzon.' });
      let j: { cuerpo?: unknown };
      try {
        j = JSON.parse(cuerpo.toString('utf8'));
      } catch {
        return json(res, 400, { error: 'Cuerpo no valido.' });
      }
      const c = j.cuerpo;
      if (typeof c !== 'string' && (typeof c !== 'object' || c === null)) return json(res, 400, { error: 'Cuerpo no valido.' });
      if (tamano(c) > TOPE_MENSAJE) return json(res, 413, { error: 'El mensaje es demasiado grande.' });
      const ahora = reloj();
      const marcas = (ritmo.get(id) ?? []).filter((t) => t > ahora - 60_000);
      if (marcas.length >= MENSAJES_POR_MIN) {
        ritmo.set(id, marcas);
        return json(res, 429, { error: 'Demasiados mensajes por minuto.' });
      }
      const r = buzones.dejar(id, c);
      if (r === 'lleno') return json(res, 429, { error: 'El buzon esta lleno.' });
      if (r === 'nada') return json(res, 404, { error: 'No existe ese buzon.' });
      marcas.push(ahora);
      ritmo.set(id, marcas);
      json(res, 202, { ok: true });
      despertar(id);
      const sus = buzones.obtener(id)?.push;
      if (sus) avisarPush(id, sus);
      return;
    }

    if (sub === 'mensajes' && metodo === 'GET') {
      if (!autenticar(req, res, id, 'GET', ruta, Buffer.alloc(0))) return;
      const pe = /(?:^|&)espera=([0-9]{1,3})(?:&|$)/.exec(query);
      const espera = Math.min(pe ? Number(pe[1]) : 0, ESPERA_MAX_S);
      const hay = buzones.tomar(id);
      if (hay.length > 0 || espera <= 0) return json(res, 200, { mensajes: hay });
      await new Promise<void>((fin) => {
        const set = esperas.get(id) ?? new Set<() => void>();
        esperas.set(id, set);
        let cerrada = false;
        const terminar = (responder: boolean) => {
          if (cerrada) return;
          cerrada = true;
          clearTimeout(timer);
          set.delete(despertarEste);
          if (set.size === 0) esperas.delete(id);
          if (responder) {
            try {
              json(res, 200, { mensajes: buzones.tomar(id) });
            } catch {
              json(res, 500, { error: 'Error interno.' });
            }
          }
          fin();
        };
        const despertarEste = () => {
          try {
            if (buzones.hayPendientes(id) || !buzones.obtener(id)) terminar(true);
          } catch {
            terminar(true);
          }
        };
        const timer = setTimeout(() => terminar(true), espera * 1000);
        set.add(despertarEste);
        res.on('close', () => terminar(false));
      });
      return;
    }

    if (sub === 'push' && metodo === 'PUT') {
      const cuerpo = await leerCuerpo(req, TOPE_CUERPO_PUSH);
      if (!autenticar(req, res, id, 'PUT', ruta, cuerpo)) return;
      let j: { suscripcion?: unknown };
      try {
        j = JSON.parse(cuerpo.toString('utf8'));
      } catch {
        return json(res, 400, { error: 'Cuerpo no valido.' });
      }
      if (!suscripcionValida(j.suscripcion)) return json(res, 400, { error: 'Suscripcion no valida.' });
      const s = j.suscripcion;
      buzones.fijarPush(id, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } });
      return json(res, 204);
    }

    if (sub === undefined && metodo === 'DELETE') {
      if (!autenticar(req, res, id, 'DELETE', ruta, Buffer.alloc(0))) return;
      buzones.borrar(id);
      usadas.olvidar(id);
      ritmo.delete(id);
      json(res, 204);
      despertar(id);
      return;
    }

    return json(res, 405, { error: 'Metodo no permitido.' });
  };

  const servidor: Server = createServer((req, res) => {
    manejar(req, res).catch((e: unknown) => {
      if (e instanceof Excede) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
          res.end(JSON.stringify({ error: 'El mensaje es demasiado grande.' }));
        }
        return;
      }
      // sin detalle: un error podria llevar fragmentos del cuerpo
      if (!res.headersSent) json(res, 500, { error: 'Error interno.' });
      else res.destroy();
    });
  });
  servidor.requestTimeout = 60_000;
  servidor.headersTimeout = 15_000;

  let purga: NodeJS.Timeout | undefined;

  return {
    escuchar: () =>
      new Promise((ok, mal) => {
        servidor.once('error', mal);
        servidor.listen(o.puerto, '127.0.0.1', () => {
          servidor.off('error', mal);
          purga = setInterval(() => {
            try {
              buzones.purgar();
            } catch {
              // disco lleno o similar: se reintenta en la siguiente vuelta
            }
          }, 60_000);
          purga.unref();
          ok();
        });
      }),
    cerrar: () =>
      new Promise((ok) => {
        if (purga) clearInterval(purga);
        for (const set of esperas.values()) for (const f of [...set]) f();
        servidor.close(() => ok());
        servidor.closeAllConnections();
      }),
  };
}
