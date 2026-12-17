import { Cookie, CookieJar } from 'tough-cookie';

// Forma de Playwright (context.cookies()).
export interface CookieExportada {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
}

// Nombre del pase propio de la puerta: jamas entra, sale ni se reenvia desde el frasco.
const PASE = '__Host-sys-pase';

const CAPITAL: Record<string, string> = { lax: 'Lax', strict: 'Strict', none: 'None' };

// Rechaza lo que inyectaria pares o atributos al reenviar (; , espacios, controles).
const PELIGRO = /[;,\s\x00-\x1F\x7F]/;
function valida(x: CookieExportada): boolean {
  const path = x.path || '/';
  return (
    x.name !== '' &&
    !PELIGRO.test(x.name) &&
    !PELIGRO.test(x.value) &&
    path.startsWith('/') &&
    !/[;\x00-\x1F\x7F]/.test(path)
  );
}

// Frasco: todas las cookies del sistema real de UNA sesion, solo en memoria.
// Regla central: una cookie HttpOnly del sistema real nunca llega al navegador.
export class Frasco {
  private jar = this.nuevo();

  private nuevo(): CookieJar {
    return new CookieJar(undefined, { rejectPublicSuffixes: true, looseMode: true });
  }

  private aplican(urlReal: string): Cookie[] {
    return this.jar.getCookiesSync(urlReal).filter((c) => c.key !== PASE);
  }

  guardar(setCookie: string[], urlReal: string): void {
    for (const linea of setCookie) {
      const c = Cookie.parse(linea, { loose: true });
      if (!c || !c.key || c.key === PASE) continue;
      this.jar.setCookieSync(c, urlReal, { ignoreError: true });
    }
  }

  importar(cookies: CookieExportada[]): void {
    for (const x of cookies) {
      if (x.name === PASE || !valida(x)) continue;
      const host = x.domain.replace(/^\./, '');
      const c = new Cookie({
        key: x.name,
        value: x.value,
        domain: host,
        path: x.path || '/',
        httpOnly: x.httpOnly,
        secure: x.secure,
        hostOnly: !x.domain.startsWith('.'),
        expires: x.expires > 0 ? new Date(x.expires * 1000) : 'Infinity',
        sameSite: x.sameSite ? x.sameSite.toLowerCase() : undefined,
      });
      this.jar.setCookieSync(c, `https://${host}${c.path}`, { ignoreError: true });
    }
  }

  cabecera(urlReal: string): string {
    return this.aplican(urlReal).map((c) => `${c.key}=${c.value}`).join('; ');
  }

  paraNavegador(urlReal: string): string[] {
    const ahora = Date.now();
    return this.aplican(urlReal)
      .filter((c) => !c.httpOnly)
      .map((c) => {
        const partes = [`${c.key}=${c.value}`, `Path=${c.path ?? '/'}`];
        const fin = c.expiryTime();
        if (fin !== undefined && Number.isFinite(fin)) {
          partes.push(`Expires=${new Date(fin).toUTCString()}`);
          partes.push(`Max-Age=${Math.max(0, Math.round((fin - ahora) / 1000))}`);
        }
        partes.push('Secure');
        const ss = c.sameSite ? CAPITAL[c.sameSite.toLowerCase()] : undefined;
        if (ss) partes.push(`SameSite=${ss}`);
        return partes.join('; ');
      });
  }

  sincronizar(cookieDelNavegador: string | undefined, urlReal: string): void {
    if (!cookieDelNavegador) return;
    // Limitacion conocida: una sola cookie legible por nombre; con homonimas en rutas
    // distintas solo se actualiza una. Las HttpOnly homonimas nunca se tocan.
    const conocidas = new Map<string, Cookie>();
    for (const c of this.aplican(urlReal)) if (!c.httpOnly) conocidas.set(c.key, c);
    for (const par of cookieDelNavegador.split(';')) {
      const i = par.indexOf('=');
      if (i < 0) continue;
      const nombre = par.slice(0, i).trim();
      const valor = par.slice(i + 1).trim();
      const actual = conocidas.get(nombre);
      if (!actual || nombre === PASE) continue;
      const copia = actual.clone();
      if (!copia) continue;
      copia.value = valor;
      this.jar.setCookieSync(copia, urlReal, { ignoreError: true });
    }
  }

  // Llamar ANTES de guardar con los mismos Set-Cookie: despues, la cookie borrada ya salio
  // del frasco y esto siempre daria false. Compara solo por nombre (la firma no trae URL).
  // Borrar se define por la vigencia vencida (Max-Age<=0 o Expires pasado), no por el valor.
  perdioSesion(setCookie: string[]): boolean {
    const ahora = Date.now();
    const httpOnly = new Set(
      this.jar.serializeSync().cookies.filter((c) => c.httpOnly).map((c) => c.key),
    );
    for (const linea of setCookie) {
      const c = Cookie.parse(linea, { loose: true });
      if (!c || !httpOnly.has(c.key)) continue;
      const maxAge = c.maxAge;
      const borra =
        (typeof maxAge === 'number' && maxAge <= 0) ||
        (c.expires instanceof Date && c.expires.getTime() <= ahora);
      if (borra) return true;
    }
    return false;
  }

  vaciar(): void {
    this.jar.removeAllCookiesSync();
  }
}
