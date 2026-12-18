import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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

// Lo mas largo que se revisa (una cookie no pasa de 4 KiB en un navegador).
const TOPE_DETECTOR = 4096;

/**
 * Detector de la clave para despues de la entrada, cuando la clave ya no esta: guarda solo HMAC (con una llave al
 * azar de esta sesion) de cada forma de la clave y su largo, y busca en el texto cada subcadena de esos largos.
 * Asi una cookie legible que el sistema pone despues con la clave adentro se puede reconocer sin guardar la clave.
 */
export function detectorDeClave(c: Clave): (texto: string) => boolean {
  const llave = randomBytes(32);
  const mac = (t: string): Buffer => createHmac('sha256', llave).update(t, 'utf8').digest();
  const porLargo = new Map<number, Buffer[]>();
  for (const f of formas(c)) {
    const l = porLargo.get(f.length) ?? [];
    l.push(mac(f));
    porLargo.set(f.length, l);
  }
  const en = (t: string): boolean => {
    for (const [largo, macs] of porLargo) {
      for (let i = 0; i + largo <= t.length; i++) {
        const m = mac(t.slice(i, i + largo));
        if (macs.some((x) => timingSafeEqual(x, m))) return true;
      }
    }
    return false;
  };
  return (texto: string): boolean => {
    if (porLargo.size === 0 || texto.length === 0) return false;
    // lo que no se puede revisar entero cuenta como que la lleva (falla cerrado)
    if (texto.length > TOPE_DETECTOR) return true;
    const d = decodificado(texto);
    return en(texto) || (d !== texto && en(d));
  };
}
