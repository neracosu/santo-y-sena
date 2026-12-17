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
    if (esHop(k) || k === 'forwarded' || k === 'via' || k.startsWith('x-forwarded-')) continue;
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

function conNonce(csp: string, nonce: string): string {
  const directivas = csp.split(';').map((d) => d.trim()).filter((d) => d !== '');
  const marca = `'nonce-${nonce}'`;
  let hayScript = false;
  const salida = directivas.map((d) => {
    const nombre = d.split(/\s+/)[0]!.toLowerCase();
    if (nombre === 'script-src' || nombre === 'script-src-elem') {
      hayScript = true;
      return `${d} ${marca}`;
    }
    return d;
  });
  if (!hayScript) {
    const def = directivas.find((d) => d.split(/\s+/)[0]!.toLowerCase() === 'default-src');
    if (def) salida.push(`${def.replace(/^\S+/, 'script-src')} ${marca}`);
  }
  return salida.join('; ');
}

export function haciaPersona(
  cab: IncomingHttpHeaders,
  ctx: { mapa: Mapa; nonceCalce: string },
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
      const loc = unir(v);
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(loc)) {
        const t = ctx.mapa.aPuerta(loc.startsWith('//') ? `https:${loc}` : loc);
        if (t === null) fuera = loc;
        else cabeceras.location = t;
      } else {
        cabeceras.location = loc;
      }
      continue;
    }
    if (k === 'content-security-policy') {
      cabeceras[k] = conNonce(traducirTexto(unir(v), ctx.mapa), ctx.nonceCalce);
      continue;
    }
    if (k === 'content-security-policy-report-only') {
      cabeceras[k] = traducirTexto(unir(v), ctx.mapa);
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
