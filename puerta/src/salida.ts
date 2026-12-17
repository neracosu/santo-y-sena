import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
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
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

// true si la IP es interna, reservada, de multidifusion o no es una IP valida (falla cerrado).
export function esInterna(ip: string): boolean {
  const tipo = isIP(ip.split('%')[0]!);
  if (tipo === 4) return internaV4(ip.split('.').map(Number));
  const b = bytesV6(ip);
  if (!b) return true;
  const ceros = (desde: number, hasta: number): boolean => b.slice(desde, hasta).every((x) => x === 0);
  if (ceros(0, 10) && b[10] === 0xff && b[11] === 0xff) return internaV4(b.slice(12)); // ::ffff:a.b.c.d
  if (ceros(0, 12)) return true; // ::, ::1 y v4 compatible
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && ceros(4, 12)) return internaV4(b.slice(12)); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return internaV4(b.slice(2, 6)); // 6to4
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true; // fe80::/10
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return true; // fec0::/10 (en desuso)
  if (b[0] === 0xff) return true; // multidifusion
  return false;
}

const normalizarHuella = (h: string): string => h.replace(/:/g, '').toLowerCase();

async function resolverPorDefecto(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((r) => r.address);
}

// Dispatcher para un sistema: resuelve una sola vez, rechaza si CUALQUIER direccion es interna
// y conecta a la IP ya comprobada (el nombre sigue como SNI y para validar el certificado).
export function salidaPara(
  s: Sistema,
  resolver: (host: string) => Promise<string[]> = resolverPorDefecto,
  tiempos: Tiempos = {},
): Dispatcher {
  const conexionMs = tiempos.conexionMs ?? 10_000;
  const huella = s.huellaCert ? normalizarHuella(s.huellaCert) : null;
  const base = buildConnector({
    timeout: conexionMs,
    ...(huella ? { rejectUnauthorized: false } : {}), // el pin reemplaza la validacion por CA
  });

  const connect: buildConnector.connector = (opts, cb) => {
    void (async () => {
      const nombre = opts.hostname.replace(/^\[|\]$/g, '');
      if (!s.permitirInternos && opts.protocol !== 'https:') throw new ErrorDestino();
      const direcciones = isIP(nombre) !== 0 ? [nombre] : await resolver(nombre);
      if (direcciones.length === 0) throw new ErrorDestino();
      if (!s.permitirInternos && direcciones.some(esInterna)) throw new ErrorDestino();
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
