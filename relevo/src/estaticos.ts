// Sirve pwa/dist/ bajo /app/ sin salirse del directorio.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

export const CSP =
  "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'";

/**
 * Origen https de la puerta (sin ruta, sin comodines, host en minusculas, puerto opcional distinto del 443).
 * Lanza si no lo es: el relevo no arranca con una CSP dudosa.
 */
export function origenPuertaValido(o: string): string {
  const m = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::([1-9][0-9]{0,4}))?$/.exec(
    typeof o === 'string' ? o : '',
  );
  const puerto = m?.[2] === undefined ? 0 : Number(m[2]);
  if (!m || o.length > 280 || puerto > 65535 || puerto === 443) throw new Error('origenPuerta no es un origen https valido');
  return o;
}

/** La CSP de la app; con `origenPuerta`, connect-src deja hablar tambien con la puerta. */
export function cspDe(origenPuerta?: string): string {
  return origenPuerta === undefined ? CSP : CSP.replace("connect-src 'self';", `connect-src 'self' ${origenPuerta};`);
}

const TIPOS: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** `cache` es el cache-control de lo servido: la app revalida (`no-cache`); la pagina de un enlace no se guarda (`no-store`). */
export function servirEstatico(
  dirPwa: string, rutaCruda: string, res: ServerResponse, soloCabeza: boolean, csp: string = CSP, cache: 'no-cache' | 'no-store' = 'no-cache',
): void {
  const noEncontrado = () => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    res.end('No encontrado');
  };
  if (rutaCruda === '/app') {
    res.writeHead(301, { location: '/app/' });
    res.end();
    return;
  }
  let rel: string;
  try {
    rel = decodeURIComponent(rutaCruda.slice('/app/'.length));
  } catch {
    return noEncontrado();
  }
  if (rel === '') rel = 'index.html';
  if (rel.includes('\0') || rel.includes('\\')) return noEncontrado();
  if (rel.split('/').some((p) => p === '..' || p === '.' || p.startsWith('.'))) return noEncontrado();
  const raiz = resolve(dirPwa);
  const archivo = resolve(join(raiz, rel));
  if (!archivo.startsWith(raiz + sep)) return noEncontrado();
  let datos: Buffer;
  try {
    const real = realpathSync(archivo);
    if (!real.startsWith(realpathSync(raiz) + sep)) return noEncontrado();
    if (!statSync(real).isFile()) return noEncontrado();
    datos = readFileSync(real);
  } catch {
    return noEncontrado();
  }
  res.writeHead(200, {
    'content-type': TIPOS[extname(archivo)] ?? 'application/octet-stream',
    'content-security-policy': csp,
    'cache-control': cache,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    // la app solo existe por https; lo dice ella misma, no solo quien la publica
    'strict-transport-security': 'max-age=31536000',
  });
  res.end(soloCabeza ? undefined : datos);
}
