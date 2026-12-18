import type { CookieExportada } from '../frasco.js';
import type { Clave } from '../tipos.js';

// La clave no debe salir de la entrada por la direccion de llegada ni por una cookie legible
// (formularios GET, routers viejos que guardan `Authorization=Basic ...` en una cookie sin HttpOnly).

// Formas en que la clave puede aparecer: literal, codificada (encodeURIComponent o de formulario) y en base64
// (sola o como `usuario:clave`, con y sin relleno, normal o para URL).
function formas(c: Clave): string[] {
  if (c.clave === '') return [];
  const f = new Set<string>([c.clave, encodeURIComponent(c.clave), new URLSearchParams({ x: c.clave }).toString().slice(2)]);
  for (const t of [c.clave, `${c.usuario}:${c.clave}`]) {
    const b = Buffer.from(t, 'utf8');
    f.add(b.toString('base64'));
    f.add(b.toString('base64').replace(/=+$/, ''));
    f.add(b.toString('base64url'));
  }
  f.delete('');
  return [...f];
}

function decodificado(t: string): string {
  try {
    return decodeURIComponent(t.replace(/\+/g, ' '));
  } catch {
    return t;
  }
}

export function contieneClave(texto: string, c: Clave): boolean {
  const d = decodificado(texto);
  return formas(c).some((x) => texto.includes(x) || d.includes(x));
}

// Direccion de llegada sin la clave: si va en la consulta o el fragmento (formulario GET), se quitan;
// si va en la ruta, null (no hay forma segura de mandarla al navegador).
export function llegadaSinClave(llegada: string, c: Clave): string | null {
  if (!contieneClave(llegada, c)) return llegada;
  let u: URL;
  try {
    u = new URL(llegada);
  } catch {
    return null;
  }
  const limpia = u.origin + u.pathname;
  return contieneClave(limpia, c) ? null : limpia;
}

// Una cookie legible que lleva la clave se queda en el frasco como HttpOnly: el sistema la sigue recibiendo,
// el navegador nunca.
export function cookiesSinClave(cookies: CookieExportada[], c: Clave): CookieExportada[] {
  return cookies.map((k) => (!k.httpOnly && contieneClave(k.value, c) ? { ...k, httpOnly: true } : k));
}
