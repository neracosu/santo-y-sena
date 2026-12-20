// El portal del dominio raiz (13.5, 13.6): la computadora crea una entrada `qr`, muestra el QR y luego el numero que
// el telefono debe tocar, y canjea el vale firmado por un pase de portal; el pase lista los sistemas de la persona.
// Paginas sin JavaScript: la espera es una recarga cada 2 s. El numero y el canje solo salen para quien trae la
// cookie `__Host-sys-espera` (y la IP con que se creo la entrada): quien solo conoce el `idEntrada` (un QR reenviado)
// no ve ninguno de los dos.
import type { IncomingMessage, ServerResponse } from 'node:http';
import QRCode from 'qrcode';
import { abrirVale } from '@santo-y-sena/nucleo/puerta';
import { ErrorAutoridad, type Autoridad } from './agente.js';
import { etiquetaNavegador } from './navegadores.js';
import type { Origenes } from './origenes.js';
import * as paginas from './paginas.js';
import { COOKIE_PASE, type Pases } from './pases.js';

export const COOKIE_ESPERA = '__Host-sys-espera';
const ESPERA_S = 120;
/** Lo que abre la app del miembro desde el QR (13.5). */
export const ENLACE_APP = 'https://app.santoysena.app/app/#e=';
const FORMA_ID = /^[A-Za-z0-9_-]{22}$/;
/** Entradas nuevas por minuto y por IP (el portal y la API del telefono). */
export const CREACIONES_POR_MINUTO = 20;
const TOPE_ESPERAS = 5_000;
const TOPE_VALES_LIGADOS = 10_000;
const GRACIA_MS = 60_000;

/** Una entrada que la puerta sigue (la crea el portal en modo `qr` o la app en modo `telefono`). */
export interface Espera {
  id: string;
  modo: 'qr' | 'telefono';
  ip: string; // la de la computadora (qr) o la del telefono (telefono): a ella se atan los vales
  host: string; // donde se canjea el vale: el del sistema (qr con `?s=`) o el dominio raiz
  idSistema: string; // '' = portal
  creada: number;
  vence: number;
  estado: 'esperando' | 'abierta' | 'aprobada' | 'fallida';
  numero: number | null; // solo lo lee la computadora que trae la cookie
  vf: string | null; // vale por entregar a la computadora (qr); se toma una sola vez
  motivo: string | null; // del rechazo, si fallo
  sistemas: Array<{ id: string; nombre: string }>;
  tope: number;
  svg: string | null;
}

export class Esperas {
  private readonly porId = new Map<string, Espera>();
  private readonly vales = new Map<string, { id: string; hasta: number }>();

  constructor(private readonly reloj: () => number) {}

  crear(e: Omit<Espera, 'estado' | 'numero' | 'vf' | 'motivo' | 'sistemas' | 'tope'>): Espera {
    this.podar();
    if (this.porId.size >= TOPE_ESPERAS) throw new Error('Demasiadas entradas');
    const r: Espera = { ...e, estado: 'esperando', numero: null, vf: null, motivo: null, sistemas: [], tope: 0 };
    this.porId.set(e.id, r);
    return r;
  }

  obtener(id: string | undefined): Espera | null {
    return id !== undefined ? (this.porId.get(id) ?? null) : null;
  }

  /** El vale firmado `idVale` (hex) pertenece a esa entrada; sirve para atar el pase de portal a ella. */
  ligarVale(idVale: string, id: string, hasta: number): void {
    if (this.vales.size >= TOPE_VALES_LIGADOS) this.podar();
    if (this.vales.size >= TOPE_VALES_LIGADOS) return; // falla cerrado: el canje no encontrara la entrada
    this.vales.set(idVale, { id, hasta });
  }

  tomarVale(idVale: string): string | null {
    const v = this.vales.get(idVale);
    this.vales.delete(idVale);
    return v && this.reloj() <= v.hasta ? v.id : null;
  }

  podar(): void {
    const t = this.reloj();
    for (const [k, e] of this.porId) {
      const fin = e.estado === 'aprobada' ? e.tope : e.vence + GRACIA_MS;
      if (t > fin) this.porId.delete(k);
    }
    for (const [k, v] of this.vales) if (t > v.hasta) this.vales.delete(k);
  }
}

/** N pedidos por ventana y por clave (la IP). */
export class Limitador {
  private readonly vistos = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly ventanaMs: number, private readonly reloj: () => number) {}

  permite(clave: string): boolean {
    const t = this.reloj();
    const recientes = (this.vistos.get(clave) ?? []).filter((x) => t - x < this.ventanaMs);
    if (recientes.length >= this.max) {
      this.vistos.set(clave, recientes);
      return false;
    }
    recientes.push(t);
    this.vistos.set(clave, recientes);
    if (this.vistos.size > 10_000) for (const [k, v] of this.vistos) if (v.every((x) => t - x >= this.ventanaMs)) this.vistos.delete(k);
    return true;
  }
}

export interface ContextoPortal {
  dominio: string;
  esquema: 'https' | 'http';
  autoridad: Autoridad;
  pases: Pases;
  origenes: Origenes;
  esperas: Esperas;
  limite: Limitador; // creaciones de entradas por IP
  reloj: () => number;
  pkVales(): Uint8Array | null;
  /** el motivo por el que la puerta no sirve (sin sincronizar hace mas de 90 s), o null */
  suspension(): 'boveda' | 'sin-autoridad' | null;
  admitida(persona: string, idSistema: string): boolean;
  sabidaCortada(persona: string, idSistema: string): boolean;
  ipDe(req: IncomingMessage): string;
  paseDe(cookie: string | undefined): string | undefined;
  esperaCuerpoMs?: number; // solo pruebas: plazo para leer el cuerpo de la API
}

function cookieDe(cookie: string | undefined, nombre: string): string | undefined {
  if (!cookie) return undefined;
  for (const par of cookie.split(';')) {
    const i = par.indexOf('=');
    if (i > 0 && par.slice(0, i).trim() === nombre) return par.slice(i + 1).trim();
  }
  return undefined;
}

const cookieEspera = (id: string): string => `${COOKIE_ESPERA}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ESPERA_S}`;
const borrarEspera = `${COOKIE_ESPERA}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
const borrarPase = `${COOKIE_PASE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

const idValeHex = (id: Uint8Array): string => Buffer.from(id).toString('hex');
/** Registra el vale que el agente dio para una entrada y devuelve su vence, o null si no verifica. */
export function ligarValeDeEntrada(c: ContextoPortal, vf: string, id: string): boolean {
  const pk = c.pkVales();
  const v = pk ? abrirVale(pk, vf) : null;
  if (!v) return false;
  c.esperas.ligarVale(idValeHex(v.id), id, v.vence);
  return true;
}

const SIN_CACHE = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
const redirigir = (res: ServerResponse, destino: string, extra: Record<string, string | string[]> = {}): void => {
  res.writeHead(302, { ...SIN_CACHE, location: destino, 'content-length': '0', ...extra });
  res.end();
};

// La sesion de portal: un pase del dominio raiz de una persona que sigue admitida, con su entrada.
function sesion(c: ContextoPortal, req: IncomingMessage): { pase: string; ip: string; persona: string; espera: Espera } | null {
  const pase = c.paseDe(req.headers.cookie);
  const ip = c.ipDe(req);
  const v = c.pases.verificar(pase, c.dominio, ip);
  if (!v || v.idSistema !== '' || !c.admitida(v.persona, '')) return null;
  const espera = c.esperas.obtener(c.pases.entradaDe(pase, c.dominio, ip) ?? undefined);
  if (!espera || espera.estado !== 'aprobada') return null;
  return { pase: pase!, ip, persona: v.persona, espera };
}

const sinPortal = (c: ContextoPortal): paginas.Pagina | null => (c.suspension() === null ? null : paginas.sinAutoridad());

export async function atenderRaiz(c: ContextoPortal, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const metodo = req.method ?? 'GET';
  // HEAD no crea entradas ni gasta cupo: 405
  const lectura = metodo === 'GET';
  const ruta = url.pathname;
  const enviar = paginas.enviarPagina;

  if (ruta === '/__puerta/salir') {
    req.resume();
    if (metodo !== 'POST') return enviar(res, paginas.peticionMala(405));
    c.pases.cerrar(c.paseDe(req.headers.cookie));
    return redirigir(res, '/', { 'set-cookie': borrarPase });
  }

  req.resume();
  if (ruta !== '/' && ruta !== '/__puerta/canjear' && ruta !== '/__puerta/ir') return enviar(res, paginas.noEncontrado());
  if (!lectura) return enviar(res, paginas.peticionMala(405));
  const pausa = sinPortal(c);
  if (pausa) return enviar(res, pausa);
  const ip = c.ipDe(req);

  if (ruta === '/__puerta/canjear') {
    const pk = c.pkVales();
    const vf = url.searchParams.get('vf');
    const v = pk && vf !== null ? abrirVale(pk, vf) : null;
    const id = v ? c.esperas.tomarVale(idValeHex(v.id)) : null;
    const pase = v && id ? c.pases.canjearFirmado(v, c.dominio, ip, '', (p, s) => !c.sabidaCortada(p, s), id) : null;
    if (!pase || !c.pases.verificar(pase, c.dominio, ip)) return enviar(res, paginas.valeInvalido());
    return redirigir(res, '/', { 'set-cookie': c.pases.cabeceraSetCookie(pase) });
  }

  if (ruta === '/__puerta/ir') {
    const s = sesion(c, req);
    if (!s) return redirigir(res, '/');
    const renovado = c.pases.cabeceraSetCookie(s.pase);
    const idSistema = url.searchParams.get('s') ?? '';
    const sistema = /^[a-z0-9-]{1,32}$/.test(idSistema) ? c.origenes.sistema(idSistema) : undefined;
    if (!sistema || !s.espera.sistemas.some((x) => x.id === idSistema)) return enviar(res, paginas.sinAccesoASistema(), { 'set-cookie': renovado });
    const host = c.origenes.hostDe(idSistema, new URL(sistema.inicio).origin);
    if (!host) return enviar(res, paginas.sistemaNoAbrio(), { 'set-cookie': renovado });
    let vf: string;
    try {
      vf = await c.autoridad.vale(s.espera.id, idSistema, host, s.ip);
    } catch (e) {
      const m = e instanceof ErrorAutoridad ? e.motivo : '';
      const p = m === 'sin-acceso' || m === 'cortada' || m === 'vencida' ? paginas.sinAccesoASistema() : m === 'boveda' ? paginas.portalBovedaCerrada() : paginas.sistemaNoAbrio();
      return enviar(res, p, { 'set-cookie': renovado });
    }
    // el vale del agente se abre y se compara antes de ponerlo en un Location
    const pk = c.pkVales();
    const v = pk ? abrirVale(pk, vf) : null;
    if (!v || v.host !== host || v.idPersona !== s.persona || v.idSistema !== idSistema) return enviar(res, paginas.sistemaNoAbrio(), { 'set-cookie': renovado });
    return redirigir(res, `${c.esquema}://${host}/__puerta/canjear?vf=${vf}&volver=%2F`, { 'set-cookie': renovado });
  }

  // GET /: con pase, sus sistemas; sin pase, la entrada de la computadora (QR, numero, canje)
  const s = sesion(c, req);
  if (s) {
    const lista = s.espera.sistemas.filter((x) => c.origenes.sistema(x.id) !== undefined);
    return enviar(res, paginas.tusSistemas(lista), { 'set-cookie': c.pases.cabeceraSetCookie(s.pase) });
  }

  const previa = c.esperas.obtener(cookieDe(req.headers.cookie, COOKIE_ESPERA));
  if (previa && previa.modo === 'qr' && previa.ip === ip && (previa.estado !== 'aprobada' || previa.vf !== null)) {
    if (previa.estado === 'fallida') {
      const p = previa.motivo === 'numero' ? paginas.numeroNoCoincidio() : previa.motivo === 'vencida' ? paginas.codigoVencido() : paginas.noSePudoEntrar();
      return enviar(res, p, { 'set-cookie': borrarEspera });
    }
    if (previa.estado === 'aprobada') {
      const vf = previa.vf!;
      previa.vf = null; // un solo uso
      return redirigir(res, `${c.esquema}://${previa.host}/__puerta/canjear?vf=${vf}&volver=%2F`, { 'set-cookie': borrarEspera });
    }
    if (c.reloj() > previa.vence) return enviar(res, paginas.codigoVencido(), { 'set-cookie': borrarEspera });
    if (previa.estado === 'abierta' && previa.numero !== null) return enviar(res, paginas.portalConNumero(previa.numero));
    return enviar(res, paginas.portalConQr(previa.svg ?? ''));
  }

  // entrada nueva
  if (!c.limite.permite(ip)) return enviar(res, paginas.demasiadasEntradas());
  const pedido = (url.searchParams.get('s') ?? '').toLowerCase();
  const destino = /^[a-z0-9.-]{1,253}$/.test(pedido) ? c.origenes.resolver(pedido) : null;
  let nueva: { id: string; creada: number; vence: number };
  try {
    nueva = await c.autoridad.entrada.crear({
      modo: 'qr', idSistema: destino ? destino.sistema.id : null, ip, navegador: etiquetaNavegador(req.headers['user-agent']),
    });
  } catch (e) {
    return enviar(res, e instanceof ErrorAutoridad && e.motivo === 'boveda' ? paginas.portalBovedaCerrada() : paginas.sinAutoridad());
  }
  if (!FORMA_ID.test(nueva.id)) return enviar(res, paginas.sinAutoridad());
  const svg = await QRCode.toString(`${ENLACE_APP}${nueva.id}`, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
  let espera: Espera;
  try {
    espera = c.esperas.crear({
      id: nueva.id, modo: 'qr', ip, host: destino ? pedido : c.dominio, idSistema: destino ? destino.sistema.id : '',
      creada: nueva.creada, vence: nueva.vence, svg,
    });
  } catch {
    return enviar(res, paginas.demasiadasEntradas());
  }
  return enviar(res, paginas.portalConQr(espera.svg!), { 'set-cookie': cookieEspera(espera.id) });
}
