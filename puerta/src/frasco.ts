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
  puertos?: string[]; // puertos de los origenes que se vieron poner esta cookie; sin esto, el de la llegada
}

// Nombre del pase propio de la puerta: jamas entra, sale ni se reenvia desde el frasco.
const PASE = '__Host-sys-pase';

const CAPITAL: Record<string, string> = { lax: 'Lax', strict: 'Strict', none: 'None' };

// Rechaza lo que inyectaria pares o atributos al reenviar. El nombre es un token (sin ; , espacios ni
// controles); en el valor bastan ; y controles: comas y espacios son legitimos y no parten la cabecera Cookie.
const PELIGRO = /[;,\s\x00-\x1F\x7F]/;
const PELIGRO_VALOR = /[;\x00-\x1F\x7F]/;
function valida(x: CookieExportada): boolean {
  const path = x.path || '/';
  return (
    x.name !== '' &&
    !PELIGRO.test(x.name) &&
    !PELIGRO_VALOR.test(x.value) &&
    path.startsWith('/') &&
    !/[;\x00-\x1F\x7F]/.test(path)
  );
}

// Puerto efectivo de una URL (443 u 80 si no lo dice).
export function puertoDe(url: string): string {
  const u = new URL(url);
  return u.port !== '' ? u.port : u.protocol === 'https:' || u.protocol === 'wss:' ? '443' : '80';
}

// Frasco: todas las cookies del sistema real de UNA sesion, solo en memoria.
// Regla central: una cookie HttpOnly del sistema real nunca llega al navegador.
// Cada cookie queda atada al puerto del origen que la puso (un almacen por puerto): los navegadores no
// distinguen puertos, la puerta si, para que la sesion de host:2083 nunca viaje a host:443.
export class Frasco {
  private readonly jars = new Map<string, CookieJar>();

  private jar(puerto: string): CookieJar {
    let j = this.jars.get(puerto);
    if (!j) this.jars.set(puerto, (j = new CookieJar(undefined, { rejectPublicSuffixes: true, looseMode: true })));
    return j;
  }

  private aplican(urlReal: string): Cookie[] {
    const j = this.jars.get(puertoDe(urlReal));
    return j ? j.getCookiesSync(urlReal).filter((c) => c.key !== PASE) : [];
  }

  private todas(): Cookie[] {
    return [...this.jars.values()].flatMap((j) => j.serializeSync().cookies.map((c) => Cookie.fromJSON(c)).filter((c): c is Cookie => c !== null));
  }

  // `llevaClave`: reconoce la clave del sistema en un valor; una cookie legible que la lleve queda HttpOnly en el
  // frasco (el sistema la sigue recibiendo, el navegador nunca), como en la entrada.
  guardar(setCookie: string[], urlReal: string, llevaClave?: (valor: string) => boolean): void {
    const j = this.jar(puertoDe(urlReal));
    for (const linea of setCookie) {
      const c = Cookie.parse(linea, { loose: true });
      if (!c || !c.key || c.key === PASE) continue;
      if (!c.httpOnly && llevaClave?.(c.value)) c.httpOnly = true;
      j.setCookieSync(c, urlReal, { ignoreError: true });
    }
  }

  // `llegada`: la pagina a la que llego la entrada; da el puerto de las cookies sin `puertos`.
  importar(cookies: CookieExportada[], llegada: string): void {
    const porDefecto = puertoDe(llegada);
    for (const x of cookies) {
      if (x.name === PASE || !valida(x)) continue;
      const host = x.domain.replace(/^\./, '');
      const puertos = x.puertos && x.puertos.length > 0 ? x.puertos.filter((p) => /^\d{1,5}$/.test(p)) : [porDefecto];
      for (const puerto of puertos) this.importarUna(x, host, puerto);
    }
  }

  private importarUna(x: CookieExportada, host: string, puerto: string): void {
    {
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
      this.jar(puerto).setCookieSync(c, `https://${host}${c.path}`, { ignoreError: true });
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
      this.jar(puertoDe(urlReal)).setCookieSync(copia, urlReal, { ignoreError: true });
    }
  }

  // Llamar ANTES de guardar con los mismos Set-Cookie: despues, la cookie borrada ya salio
  // del frasco y esto siempre daria false. Compara solo por nombre (la firma no trae URL).
  // Borrar se define por la vigencia vencida (Max-Age<=0 o Expires pasado), no por el valor.
  perdioSesion(setCookie: string[]): boolean {
    const ahora = Date.now();
    const httpOnly = new Set(this.todas().filter((c) => c.httpOnly).map((c) => c.key));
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

  // Valores de las cookies HttpOnly (de 16 o mas caracteres) de todos los puertos: los que se tachan de
  // los cuerpos que van a la persona. Los mas cortos darian falsos positivos en cualquier texto.
  secretos(): string[] {
    const ahora = new Date();
    return [...new Set(this.todas().filter((c) => c.httpOnly && c.value.length >= 16 && c.TTL(ahora.getTime()) > 0).map((c) => c.value))];
  }

  // true si hay alguna cookie HttpOnly viva en cualquier puerto (la sesion real que no debe salir en un cuerpo)
  tieneHttpOnly(): boolean {
    const ahora = Date.now();
    return this.todas().some((c) => c.httpOnly && c.TTL(ahora) > 0);
  }

  // Las cookies HttpOnly del frasco (dominio, ruta, nombre y valor): una nueva o cambiada tras un envio de entrada es
  // la prueba de sesion, como en la entrada con Chromium. Solo para comparar en memoria; nunca sale.
  firmaHttpOnly(): Set<string> {
    return new Set(this.todas().filter((c) => c.httpOnly).map((c) => `${c.domain}|${c.path}|${c.key}=${c.value}`));
  }

  vaciar(): void {
    for (const j of this.jars.values()) j.removeAllCookiesSync();
    this.jars.clear();
  }
}
