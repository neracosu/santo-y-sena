// Sirve pwa/dist/ bajo /app/ sin salirse del directorio.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';

export const CSP =
  "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'";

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

export function servirEstatico(dirPwa: string, rutaCruda: string, res: ServerResponse, soloCabeza: boolean): void {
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
    'content-security-policy': CSP,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(soloCabeza ? undefined : datos);
}
