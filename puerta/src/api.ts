// La API HTTPS que llama la app del miembro (PWA en https://santoysena.app) en `https://<dominio>/__puerta/api/...`
// (13.4, 13.5). Sin cookies: la app habla con `fetch` sin credenciales. Los errores son `{ok:false, motivo}` con un motivo
// fijo; nunca un texto del agente. El cuerpo de un pedido no se registra ni se guarda: pasa al agente y se olvida.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ErrorAutoridad, type AsercionPuerta } from './agente.js';
import { etiquetaNavegador } from './navegadores.js';
import { ligarValeDeEntrada, Limitador, type ContextoPortal, type Espera } from './portal.js';

export const ORIGEN_APP = 'https://santoysena.app';
export const TOPE_CUERPO = 8 * 1024;
export const PEDIDOS_POR_MINUTO = 20;

// los unicos motivos que salen de la puerta: los de 13.5 y los propios de la API
const MOTIVOS = new Set([
  'desconocida', 'cortada', 'fuera-de-horario', 'boveda', 'sin-acceso', 'vencida', 'numero', 'firma', 'resuelta',
  'forma', 'origen', 'limite', 'invalido', 'sin-autoridad',
]);
const ESTADO_DE_MOTIVO: Record<string, number> = {
  desconocida: 404, vencida: 410, resuelta: 409, boveda: 503, 'sin-autoridad': 503, forma: 400, origen: 403, limite: 429,
};

const B64U = /^[A-Za-z0-9_-]+$/;
const ID_ENTRADA = /^[A-Za-z0-9_-]{22}$/;
const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const cadena = (x: unknown, max: number, min = 1): x is string => typeof x === 'string' && x.length >= min && x.length <= max && B64U.test(x);

function cabecerasCors(): Record<string, string> {
  return { 'access-control-allow-origin': ORIGEN_APP, vary: 'Origin' };
}

function responder(res: ServerResponse, estado: number, cuerpo: unknown, extra: Record<string, string> = {}): void {
  if (res.headersSent) return void res.destroy();
  const datos = Buffer.from(JSON.stringify(cuerpo), 'utf8');
  res.writeHead(estado, {
    ...cabecerasCors(),
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(datos.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(datos);
}

function error(res: ServerResponse, motivo: string, extra: Record<string, string> = {}): void {
  const m = MOTIVOS.has(motivo) ? motivo : 'sin-autoridad';
  responder(res, ESTADO_DE_MOTIVO[m] ?? 403, { ok: false, motivo: m }, extra);
}

// el motivo de un fallo al hablar con el agente: solo uno de los fijos
const motivoDe = (e: unknown): string => (e instanceof ErrorAutoridad && MOTIVOS.has(e.motivo) ? e.motivo : 'sin-autoridad');

// El cuerpo JSON de un pedido: hasta TOPE_CUERPO bytes. null = ya se respondio (413 o 400).
function leerJson(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  return new Promise((resolver) => {
    const demasiado = (): void => {
      req.pause();
      res.once('finish', () => req.destroy());
      responder(res, 413, { ok: false, motivo: 'forma' }, { connection: 'close' });
      resolver(null);
    };
    if (Number(req.headers['content-length'] ?? '0') > TOPE_CUERPO) return demasiado();
    const trozos: Buffer[] = [];
    let n = 0;
    let listo = false;
    req.on('data', (t: Buffer) => {
      if (listo) return;
      n += t.length;
      if (n > TOPE_CUERPO) {
        listo = true;
        return demasiado();
      }
      trozos.push(t);
    });
    req.on('end', () => {
      if (listo) return;
      listo = true;
      try {
        const j: unknown = JSON.parse(Buffer.concat(trozos).toString('utf8'));
        if (esObjeto(j)) return resolver(j);
      } catch {
        // cae abajo
      }
      error(res, 'forma');
      resolver(null);
    });
    req.on('error', () => {
      if (!listo) {
        listo = true;
        res.destroy();
        resolver(null);
      }
    });
  });
}

function asercionDe(x: unknown): AsercionPuerta | null {
  if (!esObjeto(x)) return null;
  const { credId, authenticatorData, clientDataJSON, firma } = x;
  if (!cadena(credId, 1400) || !cadena(authenticatorData, 1400) || !cadena(clientDataJSON, 2000) || !cadena(firma, 400)) return null;
  return { credId, authenticatorData, clientDataJSON, firma };
}

export function nuevoLimitadorApi(reloj: () => number): Limitador {
  return new Limitador(PEDIDOS_POR_MINUTO, 60_000, reloj);
}

/** Atiende `/__puerta/api/...` del dominio raiz. `limiteApi` cuenta los pedidos por IP. */
export async function atenderApi(c: ContextoPortal, limiteApi: Limitador, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const metodo = req.method ?? 'GET';
  const resto = url.pathname.slice('/__puerta/api/'.length);
  const partes = resto.split('/');

  // solo la app: sin Origin o con otro, nada (ni siquiera una cabecera de CORS)
  if (req.headers.origin !== ORIGEN_APP) {
    req.resume();
    const datos = Buffer.from(JSON.stringify({ ok: false, motivo: 'origen' }), 'utf8');
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(datos.length), 'cache-control': 'no-store' });
    return void res.end(datos);
  }
  if (metodo === 'OPTIONS') {
    req.resume();
    res.writeHead(204, {
      ...cabecerasCors(),
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'access-control-max-age': '600',
      'cache-control': 'no-store',
      'content-length': '0',
    });
    return void res.end();
  }
  const ip = c.ipDe(req);
  if (!limiteApi.permite(ip)) {
    req.resume();
    return error(res, 'limite', { 'retry-after': '60' });
  }

  const alta = partes[0] === 'alta';
  const rutaEntrada = partes[0] === 'entrada';
  const conocida =
    (metodo === 'POST' && ((alta && partes.length === 1) || (rutaEntrada && partes.length === 1) ||
      (rutaEntrada && partes.length === 3 && (partes[2] === 'abrir' || partes[2] === 'aprobar')))) ||
    (metodo === 'GET' && alta && partes.length === 2);
  if (!conocida) {
    req.resume();
    return responder(res, 404, { ok: false, motivo: 'desconocida' });
  }

  // sin hablar con el agente hace mas de 90 s: error fijo, sin intentar
  const suspension = c.suspension();
  if (suspension) {
    req.resume();
    return error(res, suspension);
  }

  if (metodo === 'GET') {
    req.resume();
    const inv = partes[1]!;
    if (!cadena(inv, 22, 22)) return error(res, 'forma');
    try {
      const estado = await c.autoridad.altaEstado(inv);
      if (estado !== 'esperando' && estado !== 'lista' && estado !== 'vencida') return error(res, 'sin-autoridad');
      return responder(res, 200, { ok: true, estado });
    } catch (e) {
      return error(res, motivoDe(e));
    }
  }

  const cuerpo = await leerJson(req, res);
  if (cuerpo === null) return;

  try {
    if (alta) {
      const { inv, enc, ct } = cuerpo;
      if (!cadena(inv, 22, 22) || !cadena(enc, 43, 43) || !cadena(ct, 2400, 16)) return error(res, 'forma');
      const r = await c.autoridad.alta({ inv, enc, ct });
      return r === true ? responder(res, 200, { ok: true }) : error(res, r);
    }

    if (partes.length === 1) {
      // POST /entrada: solo el modo `telefono`; las entradas `qr` las crea el portal
      if (cuerpo.modo !== 'telefono') return error(res, 'forma');
      if (!c.limite.permite(ip)) return error(res, 'limite', { 'retry-after': '60' });
      const nueva = await c.autoridad.entrada.crear({ modo: 'telefono', idSistema: null, ip, navegador: etiquetaNavegador(req.headers['user-agent']) });
      if (!ID_ENTRADA.test(nueva.id)) return error(res, 'sin-autoridad');
      try {
        c.esperas.crear({ id: nueva.id, modo: 'telefono', ip, host: c.dominio, idSistema: '', creada: nueva.creada, vence: nueva.vence, svg: null });
      } catch {
        return error(res, 'limite');
      }
      return responder(res, 200, { ok: true, id: nueva.id });
    }

    const id = partes[1]!;
    if (!ID_ENTRADA.test(id)) return error(res, 'forma');
    const e = c.esperas.obtener(id);
    if (!e) return error(res, 'desconocida');

    if (partes[2] === 'abrir') {
      if (!cadena(cuerpo.credId, 1400)) return error(res, 'forma');
      const r = await c.autoridad.entrada.abrir(id, cuerpo.credId);
      const p = r.paraTelefono;
      if (e.estado === 'esperando') {
        // el numero se queda en la puerta: solo lo ve la computadora que trae la cookie de espera
        e.estado = 'abierta';
        if (e.modo === 'qr' && typeof r.numero === 'number') e.numero = r.numero;
      }
      return responder(res, 200, {
        ok: true,
        paraTelefono: {
          persona: p.persona, sistema: p.sistema, idSistema: p.idSistema, desde: p.desde, creada: p.creada, vence: p.vence, opciones: p.opciones,
        },
      });
    }

    // aprobar
    const asercion = asercionDe(cuerpo.asercion);
    const elegido = cuerpo.elegido === undefined ? null : cuerpo.elegido;
    if (!asercion || (elegido !== null && (typeof elegido !== 'number' || !Number.isInteger(elegido) || elegido < 10 || elegido > 99))) return error(res, 'forma');
    if (e.modo === 'qr' && elegido === null) return error(res, 'forma');
    if (e.estado === 'aprobada' || e.estado === 'fallida') return error(res, 'resuelta');
    // en `qr` el vale es para la computadora que creo la entrada; en `telefono`, para esta peticion
    const host = e.modo === 'qr' ? e.host : c.dominio;
    const ipVale = e.modo === 'qr' ? e.ip : ip;
    let r;
    try {
      r = await c.autoridad.entrada.aprobar(id, asercion, elegido, host, ipVale);
    } catch (x) {
      const m = motivoDe(x);
      // `firma` deja la entrada abierta; un fallo de transporte tambien (el agente la resolvera o vencera)
      if (m !== 'firma' && m !== 'sin-autoridad') resolverFallida(e, m);
      return error(res, m);
    }
    if (!ligarValeDeEntrada(c, r.vf, id)) return error(res, 'sin-autoridad');
    e.estado = 'aprobada';
    e.tope = r.tope;
    e.sistemas = r.sistemas.map((s) => ({ id: s.id, nombre: s.nombre }));
    if (e.modo === 'qr') {
      e.vf = r.vf;
      return responder(res, 200, { ok: true });
    }
    // telefono: el vale es del portal y sale solo en esta respuesta
    return responder(res, 200, { ok: true, url: `${c.esquema}://${c.dominio}/__puerta/canjear?vf=${r.vf}&volver=%2F` });
  } catch (e) {
    return error(res, motivoDe(e));
  }
}

function resolverFallida(e: Espera, motivo: string): void {
  e.estado = 'fallida';
  e.motivo = motivo;
}
