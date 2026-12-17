import type { IncomingHttpHeaders } from 'node:http';
import { traducirTexto, type Mapa } from './traducir.js';

// Cabeceras de ida (persona -> sistema real) y de vuelta (sistema real -> persona). Funciones puras.

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function esHop(k: string): boolean {
  return HOP_BY_HOP.has(k) || k.startsWith('proxy-');
}

function unir(v: string | string[]): string {
  return Array.isArray(v) ? v.join(', ') : v;
}

export function haciaReal(
  cab: IncomingHttpHeaders,
  ctx: { mapa: Mapa; origenReal: string; ua: string; cookie: string },
): Record<string, string | string[]> {
  const sal: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(cab)) {
    if (v === undefined) continue;
    if (esHop(k) || k === 'forwarded' || k === 'via' || k === 'x-real-ip' || k === 'cf-connecting-ip' || k === 'x-client-ip' || k.startsWith('x-forwarded-')) continue;
    if (k === 'host' || k === 'cookie' || k === 'user-agent' || k === 'origin' || k === 'referer' || k === 'accept-encoding') continue;
    sal[k] = v;
  }
  sal.host = new URL(ctx.origenReal).host;
  if (cab.origin !== undefined) {
    const o = unir(cab.origin);
    sal.origin = o === 'null' ? o : originDe(ctx.mapa.aReal(o)) ?? ctx.origenReal;
  }
  if (cab.referer !== undefined) {
    sal.referer = ctx.mapa.aReal(unir(cab.referer)) ?? `${ctx.origenReal}/`;
  }
  if (ctx.cookie !== '') sal.cookie = ctx.cookie;
  sal['user-agent'] = ctx.ua;
  sal['accept-encoding'] = 'gzip, br';
  return sal;
}

function originDe(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

const FUERTE = /'nonce-|'sha(256|384|512)-|'strict-dynamic'/i;

// una politica CSP (sin comas): agrega nonce a script-src / script-src-elem.
// Si la directiva permite 'unsafe-inline' sin nonce, hash ni strict-dynamic, el nonce haria que el navegador
// ignore 'unsafe-inline' y rompa los scripts inline del sistema real: ahi no se agrega nonce y se asegura 'self'.
function conNonce(csp: string, nonce: string): string {
  const directivas = csp.split(';').map((d) => d.trim()).filter((d) => d !== '');
  const marca = `'nonce-${nonce}'`;
  const nombreDe = (d: string): string => d.split(/\s+/)[0]!.toLowerCase();
  const tiene = (d: string, fuente: string): boolean => d.split(/\s+/).slice(1).some((t) => t.toLowerCase() === fuente);
  const ajustar = (d: string): string => {
    if (tiene(d, "'unsafe-inline'") && !FUERTE.test(d)) return tiene(d, "'self'") ? d : `${d} 'self'`;
    return `${d} ${marca}`;
  };
  let hayScript = false;
  const salida = directivas.map((d) => {
    const n = nombreDe(d);
    if (n === 'script-src' || n === 'script-src-elem') {
      hayScript = true;
      return ajustar(d);
    }
    return d;
  });
  if (!hayScript) {
    const def = directivas.find((d) => nombreDe(d) === 'default-src');
    if (def) {
      const copia = def.replace(/^\S+/, 'script-src');
      const aj = ajustar(copia);
      // sin nonce y con 'self' ya presente, la copia no cambia nada: no se agrega
      if (aj !== copia) salida.push(aj);
    }
  }
  return salida.join('; ');
}

// fuentes CSP sin esquema (host o host:puerto, sin comodin) de un origen ya asignado.
// Las fuentes con comodin (*.cliente.com) quedan como estan: no hay un host de la puerta que las cubra.
function traducirFuentesDesnudas(csp: string, mapa: Mapa): string {
  const hosts = new Map<string, string>();
  for (const p of mapa.pares()) hosts.set(new URL(p.real).host.toLowerCase(), p.puerta.replace(/^[a-z]+:\/\//, ''));
  if (hosts.size === 0) return csp;
  return csp.split(/(\s+|;|,)/).map((t) => hosts.get(t.toLowerCase()) ?? t).join('');
}

function politicaCsp(valor: string, mapa: Mapa, nonce: string | null): string {
  return valor
    .split(',')
    .map((p) => {
      const t = traducirFuentesDesnudas(traducirTexto(p, mapa), mapa).trim();
      return nonce === null ? t : conNonce(t, nonce);
    })
    .join(', ');
}

export function haciaPersona(
  cab: IncomingHttpHeaders,
  ctx: { mapa: Mapa; nonceCalce: string; origenReal?: string },
): { cabeceras: Record<string, string | string[]>; setCookie: string[]; fuera: string | null } {
  const cabeceras: Record<string, string | string[]> = {};
  let setCookie: string[] = [];
  let fuera: string | null = null;
  for (const [k, v] of Object.entries(cab)) {
    if (v === undefined) continue;
    if (esHop(k)) continue;
    if (k === 'strict-transport-security' || k === 'service-worker-allowed' || k === 'content-length' || k === 'content-encoding') continue;
    if (k === 'set-cookie') {
      setCookie = Array.isArray(v) ? [...v] : [v];
      continue;
    }
    if (k === 'location') {
      // los navegadores tratan \ como / y ignoran tabuladores y saltos de linea
      const loc = unir(v).replace(/[\t\n\r]/g, '').replace(/\\/g, '/');
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(loc)) {
        const esquema = ctx.origenReal ? new URL(ctx.origenReal).protocol : 'https:';
        const t = ctx.mapa.aPuerta(loc.startsWith('//') ? `${esquema}${loc}` : loc);
        if (t === null) fuera = loc;
        else cabeceras.location = t;
      } else {
        cabeceras.location = loc;
      }
      continue;
    }
    if (k === 'refresh' || k === 'link' || k === 'content-location') {
      cabeceras[k] = Array.isArray(v) ? v.map((x) => traducirTexto(x, ctx.mapa)) : traducirTexto(v, ctx.mapa);
      continue;
    }
    if (k === 'content-security-policy') {
      cabeceras[k] = politicaCsp(unir(v), ctx.mapa, ctx.nonceCalce);
      continue;
    }
    if (k === 'content-security-policy-report-only') {
      cabeceras[k] = politicaCsp(unir(v), ctx.mapa, null);
      continue;
    }
    if (k === 'access-control-allow-origin') {
      const o = unir(v);
      cabeceras[k] = originDe(ctx.mapa.aPuerta(o)) ?? o;
      continue;
    }
    cabeceras[k] = v;
  }
  return { cabeceras, setCookie, fuera };
}
