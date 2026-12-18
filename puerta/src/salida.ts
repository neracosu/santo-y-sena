import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { Agent, buildConnector, type Dispatcher } from 'undici';
import type { Sistema } from './tipos.js';

export class ErrorDestino extends Error {
  constructor(mensaje = 'Destino no permitido') {
    super(mensaje);
    this.name = 'ErrorDestino';
  }
}

export interface Tiempos {
  conexionMs?: number; // por defecto 10 s
  cabecerasMs?: number; // por defecto 60 s
  inactivoMs?: number; // por defecto 120 s
}

// Bytes de una IPv6 (acepta '::', v4 incrustada y zona); null si no es valida.
function bytesV6(ip: string): number[] | null {
  const limpia = ip.split('%')[0]!;
  if (isIP(limpia) !== 6) return null;
  let texto = limpia;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(texto);
  if (v4) {
    const p = v4[1]!.split('.').map(Number);
    texto = texto.slice(0, -v4[1]!.length) + ((p[0]! << 8) | p[1]!).toString(16) + ':' + ((p[2]! << 8) | p[3]!).toString(16);
  }
  const [cabeza, cola] = texto.split('::');
  const a = cabeza ? cabeza.split(':') : [];
  const b = cola ? cola.split(':') : [];
  const medio = texto.includes('::') ? Array(8 - a.length - b.length).fill('0') : [];
  const grupos = [...a, ...medio, ...b].map((g) => parseInt(g, 16));
  if (grupos.length !== 8 || grupos.some((g) => Number.isNaN(g))) return null;
  return grupos.flatMap((g) => [g >> 8, g & 255]);
}

function internaV4(p: number[]): boolean {
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 y 192.0.2.0/24
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

// true si la IP es interna, reservada, de multidifusion o no es una IP valida (falla cerrado).
export function esInterna(ip: string): boolean {
  const limpia = ip.split('%')[0]!;
  if (isIP(limpia) === 4) return internaV4(limpia.split('.').map(Number));
  const b = bytesV6(limpia);
  if (!b) return true;
  const ceros = (desde: number, hasta: number): boolean => b.slice(desde, hasta).every((x) => x === 0);
  if (ceros(0, 10) && b[10] === 0xff && b[11] === 0xff) return internaV4(b.slice(12)); // ::ffff:a.b.c.d
  if (ceros(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return internaV4(b.slice(12)); // SIIT
  if (ceros(0, 12)) return true; // ::, ::1 y v4 compatible
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) return true; // NAT64 local 64:ff9b:1::/48
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true; // Teredo 2001::/32
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentacion 2001:db8::/32
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && ceros(4, 12)) return internaV4(b.slice(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return internaV4(b.slice(2, 6)); // 6to4
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true; // fe80::/10
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return true; // fec0::/10 (en desuso)
  if (b[0] === 0xff) return true; // multidifusion
  return false;
}

// Forma canonica para comparar direcciones (v4 en mapeada pasa a v4).
export function canonica(ip: string): string {
  const limpia = ip.split('%')[0]!;
  if (isIP(limpia) === 4) return limpia;
  const b = bytesV6(limpia);
  if (!b) return limpia.toLowerCase();
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return b.slice(12).join('.');
  return b.map((x) => x.toString(16).padStart(2, '0')).join('');
}

// Puertos de cPanel, WHM y webmail. Un sistema ajeno en ellos se admite (las plantillas cpanel y whm existen para
// eso, Ruling 28): lo que se rechaza es apuntar a ESTE servidor, en cualquier puerto. Solo con `permitirInternos`
// (pruebas o un sistema interno), donde el destino si puede ser esta maquina, esos puertos se rechazan siempre: ahi
// estan el cPanel, el WHM y el webmail reales de este servidor.
export const PUERTOS_PROHIBIDOS = new Set(['2083', '2087', '2096']);

export function puertoProhibido(puerto: string | number): boolean {
  return PUERTOS_PROHIBIDOS.has(String(puerto));
}

// Puerto efectivo de lo que pide undici (443 u 80 si no lo dice).
function puertoEfectivo(protocolo: string, puerto: string | number | undefined): string {
  const p = puerto === undefined || puerto === '' ? '' : String(puerto);
  return p !== '' ? p : protocolo === 'https:' || protocolo === 'wss:' ? '443' : '80';
}

/**
 * ¿Se puede registrar este sistema? Lo mismo para los de la configuracion fija y para los que manda el agente:
 * `inicio` https sin usuario y que no apunte a este servidor (localhost, una IP interna o una de sus direcciones), en
 * cualquier puerto; con `permitirInternos`, sin los puertos prohibidos. Los nombres se revisan otra vez al conectar
 * (salidaPara y la ruta vigilada de Chromium), con la IP ya resuelta. null si sirve; si no, el motivo (sin datos del
 * sistema).
 */
export function inicioInadmisible(s: Sistema, propias: Set<string>): string | null {
  let u: URL;
  try {
    u = new URL(s.inicio);
  } catch {
    return 'inicio ilegible';
  }
  if (u.protocol !== 'https:' && !(s.permitirInternos && u.protocol === 'http:')) return 'debe empezar en https';
  if (u.username !== '' || u.password !== '') return 'inicio con usuario';
  if (s.permitirInternos) return puertoProhibido(puertoEfectivo(u.protocol, u.port)) ? 'puerto prohibido' : null;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === '' || h === 'localhost' || h.endsWith('.localhost')) return 'apunta a este servidor';
  if (isIP(h) !== 0 && (esInterna(h) || propias.has(canonica(h)))) return 'apunta a este servidor';
  for (const p of s.permitidos ?? []) {
    const d = p.toLowerCase().replace(/^\[|\]$/g, '');
    if (d === 'localhost' || d.endsWith('.localhost') || (isIP(d) !== 0 && (esInterna(d) || propias.has(canonica(d))))) return 'apunta a este servidor';
  }
  return null;
}

export function direccionesPropias(): string[] {
  return Object.values(networkInterfaces()).flatMap((l) => (l ?? []).map((i) => i.address));
}

// Lanza ErrorDestino si alguna direccion es interna o es de una interfaz de esta maquina.
export function verificarDestinos(direcciones: string[], propias: Set<string>): void {
  if (direcciones.length === 0) throw new ErrorDestino();
  for (const d of direcciones) if (esInterna(d) || propias.has(canonica(d))) throw new ErrorDestino();
}

const normalizarHuella = (h: string): string => h.replace(/:/g, '').toLowerCase();

async function resolverPorDefecto(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((r) => r.address);
}

// La resolucion DNS cuenta para el tope de conexion.
function resolverConTope(resolver: (host: string) => Promise<string[]>, host: string, ms: number): Promise<string[]> {
  let reloj: NodeJS.Timeout;
  const tope = new Promise<never>((_, rej) => {
    reloj = setTimeout(() => rej(new Error('La resolución DNS del destino excedió el tiempo permitido')), ms);
  });
  return Promise.race([resolver(host), tope]).finally(() => clearTimeout(reloj));
}

// Dispatcher para un sistema: resuelve una sola vez, rechaza si CUALQUIER direccion es interna
// y conecta a la IP ya comprobada (el nombre sigue como SNI y para validar el certificado).
export function salidaPara(
  s: Sistema,
  resolver: (host: string) => Promise<string[]> = resolverPorDefecto,
  tiempos: Tiempos = {},
  propias: string[] = direccionesPropias(),
): Dispatcher {
  const conexionMs = tiempos.conexionMs ?? 10_000;
  const propiasCanonicas = new Set(propias.map(canonica));
  const huella = s.huellaCert ? normalizarHuella(s.huellaCert) : null;
  const base = buildConnector({
    timeout: conexionMs,
    ...(huella ? { rejectUnauthorized: false } : {}), // el pin reemplaza la validacion por CA
  });

  const connect: buildConnector.connector = (opts, cb) => {
    void (async () => {
      const nombre = opts.hostname.replace(/^\[|\]$/g, '');
      if (!s.permitirInternos && opts.protocol !== 'https:') throw new ErrorDestino();
      // con permitirInternos el destino puede ser esta maquina: nunca sus puertos de cPanel, WHM y webmail
      if (s.permitirInternos && puertoProhibido(puertoEfectivo(opts.protocol, opts.port))) throw new ErrorDestino();
      const direcciones = isIP(nombre) !== 0 ? [nombre] : await resolverConTope(resolver, nombre, conexionMs);
      if (!s.permitirInternos) verificarDestinos(direcciones, propiasCanonicas);
      else if (direcciones.length === 0) throw new ErrorDestino();
      const ip = direcciones[0]!;
      base(
        { ...opts, hostname: ip, servername: opts.servername ?? (isIP(nombre) === 0 ? nombre : undefined) },
        (err, socket) => {
          if (err || !socket) return cb(err, null);
          if (huella) {
            const cert = (socket as TLSSocket).getPeerCertificate?.();
            const real = cert?.raw ? createHash('sha256').update(cert.raw).digest('hex') : '';
            if (real !== huella) {
              socket.destroy();
              return cb(new Error('El certificado del sistema no coincide con la huella configurada'), null);
            }
          }
          cb(null, socket);
        },
      );
    })().catch((e: unknown) => cb(e instanceof Error ? e : new ErrorDestino(), null));
  };

  return new Agent({
    connect,
    headersTimeout: tiempos.cabecerasMs ?? 60_000,
    bodyTimeout: tiempos.inactivoMs ?? 120_000,
  });
}
