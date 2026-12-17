// El calce: script sin dependencias que la puerta inyecta al inicio de cada pagina HTML.
// Traduce en el navegador las direcciones que la pagina arma con JavaScript y que aun nombran el origen real.
// Nunca debe romper la pagina: cada envoltorio vuelve al comportamiento original si algo falla.

export interface Par {
  real: string;
  puerta: string;
}

interface Config {
  pares: Par[];
  hermanosSinPase: string[];
}

const ESQUEMA_O_DOBLE_BARRA = /^\s*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;
const REDES = new Set(['http:', 'https:', 'ws:', 'wss:']);

function resolver(url: string, base: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  }
}

function aHttp(u: URL): void {
  if (u.protocol === 'ws:') u.protocol = 'http:';
  else if (u.protocol === 'wss:') u.protocol = 'https:';
}

function origenDe(texto: string): string | null {
  try {
    const u = new URL(texto);
    aHttp(u);
    return u.origin;
  } catch {
    return null;
  }
}

// Devuelve la URL traducida a la puerta, o la misma cadena si no hay nada que traducir.
export function traducirParaCalce(url: string, base: string, pares: Par[]): string {
  try {
    if (!ESQUEMA_O_DOBLE_BARRA.test(url)) return url;
    const u = resolver(url, base);
    if (!u || !REDES.has(u.protocol) || u.username || u.password) return url;
    const esWs = u.protocol === 'ws:' || u.protocol === 'wss:';
    aHttp(u);
    for (const p of pares) {
      if (origenDe(p.real) !== u.origin) continue;
      const destino = new URL(p.puerta);
      const esquema = esWs ? (destino.protocol === 'https:' ? 'wss:' : 'ws:') : destino.protocol;
      return `${esquema}//${destino.host}${u.pathname}${u.search}${u.hash}`;
    }
    return url;
  } catch {
    return url;
  }
}

// Origen (solo origen, nunca ruta ni consulta) de una absoluta ajena que no se pudo traducir; null si no aplica.
export function origenNoTraducible(url: string, base: string, pares: Par[]): string | null {
  try {
    if (!ESQUEMA_O_DOBLE_BARRA.test(url)) return null;
    const u = resolver(url, base);
    if (!u || !REDES.has(u.protocol) || u.username || u.password) return null;
    if (traducirParaCalce(url, base, pares) !== url) return null;
    const propio = resolver(base, base);
    const o = u.origin;
    if (propio && (o === propio.origin || o === `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${propio.host}`)) return null;
    if (pares.some((p) => origenDe(p.puerta) === origenDe(`${u.protocol}//${u.host}`))) return null;
    return o;
  } catch {
    return null;
  }
}

function leerConfig(script: HTMLScriptElement | null): Config | null {
  try {
    const crudo = script?.dataset.config;
    if (!crudo) return null;
    const c = JSON.parse(crudo) as Partial<Config>;
    if (!c || !Array.isArray(c.pares)) return null;
    const pares = c.pares.filter((p): p is Par => !!p && typeof p.real === 'string' && typeof p.puerta === 'string');
    const hermanos = Array.isArray(c.hermanosSinPase) ? c.hermanosSinPase.filter((h) => typeof h === 'string') : [];
    return { pares, hermanosSinPase: hermanos };
  } catch {
    return null;
  }
}

function iniciar(config: Config): void {
  const { pares } = config;
  const w = window as unknown as Record<string, any>;
  const fetchOriginal: typeof fetch | undefined = typeof fetch === 'function' ? fetch.bind(window) : undefined;
  const MAX_REPORTES = 20;
  const vistos = new Set<string>();
  const cola: string[] = [];
  let programado = false;

  function enviar(): void {
    programado = false;
    if (cola.length === 0) return;
    try {
      const cuerpo = JSON.stringify({ u: cola.splice(0) });
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon('/__puerta/reporte', new Blob([cuerpo], { type: 'application/json' }));
      } else if (fetchOriginal) {
        void fetchOriginal('/__puerta/reporte', { method: 'POST', body: cuerpo, keepalive: true, headers: { 'content-type': 'application/json' } }).catch(() => {});
      }
    } catch {
      // un reporte perdido no importa
    }
  }

  function reportar(url: string): void {
    try {
      const o = origenNoTraducible(url, location.href, pares);
      if (!o || vistos.has(o) || vistos.size >= MAX_REPORTES) return;
      vistos.add(o);
      cola.push(o);
      if (!programado) {
        programado = true;
        setTimeout(enviar, 1000);
      }
    } catch {
      // nunca romper la pagina
    }
  }

  function tr(url: string): string {
    try {
      const t = traducirParaCalce(url, location.href, pares);
      if (t === url) reportar(url);
      return t;
    } catch {
      return url;
    }
  }

  function trAny(x: unknown): unknown {
    try {
      if (typeof x === 'string') return tr(x);
      if (x instanceof URL) {
        const t = tr(x.href);
        return t === x.href ? x : t;
      }
    } catch {
      // se devuelve tal cual
    }
    return x;
  }

  // Envuelve un metodo solo si existe; si el envoltorio falla se llama al original.
  function envolver(objeto: any, nombre: string, hacer: (orig: (...a: any[]) => any) => (this: any, ...a: any[]) => any): void {
    try {
      const orig = objeto?.[nombre];
      if (typeof orig !== 'function') return;
      objeto[nombre] = hacer(orig);
    } catch {
      // propiedad no redefinible
    }
  }

  envolver(w, 'fetch', (orig) => function (this: any, entrada: any, ...resto: any[]) {
    try {
      if (typeof Request !== 'undefined' && entrada instanceof Request) {
        const t = tr(entrada.url);
        if (t !== entrada.url) return orig.call(this, new Request(t, entrada), ...resto);
      } else {
        return orig.call(this, trAny(entrada), ...resto);
      }
    } catch {
      // cae al original
    }
    return orig.call(this, entrada, ...resto);
  });

  if (typeof XMLHttpRequest !== 'undefined') {
    envolver(XMLHttpRequest.prototype, 'open', (orig) => function (this: any, metodo: any, url: any, ...resto: any[]) {
      let u = url;
      try {
        u = trAny(url);
      } catch {
        u = url;
      }
      return orig.call(this, metodo, u, ...resto);
    });
  }

  for (const nombre of ['WebSocket', 'EventSource']) {
    try {
      const Nativo = w[nombre];
      if (typeof Nativo !== 'function') continue;
      w[nombre] = new Proxy(Nativo, {
        construct(objetivo, args, nuevo) {
          let a = args;
          try {
            a = [trAny(args[0]), ...args.slice(1)];
          } catch {
            a = args;
          }
          return Reflect.construct(objetivo, a, nuevo === w[nombre] ? objetivo : nuevo);
        },
      });
    } catch {
      // se deja el original
    }
  }

  envolver(w, 'open', (orig) => function (this: any, url?: any, ...resto: any[]) {
    return orig.call(this, url === undefined ? url : trAny(url), ...resto);
  });

  if (typeof history !== 'undefined') {
    for (const nombre of ['pushState', 'replaceState']) {
      envolver(History.prototype, nombre, (orig) => function (this: any, estado: any, titulo: any, url?: any, ...resto: any[]) {
        let u = url;
        try {
          u = url == null ? url : trAny(url);
        } catch {
          u = url;
        }
        return orig.call(this, estado, titulo, u, ...resto);
      });
    }
  }

  function traducirAccion(f: HTMLFormElement): void {
    try {
      const accion = f.getAttribute('action');
      if (!accion) return;
      const t = tr(accion);
      if (t !== accion) f.setAttribute('action', t);
    } catch {
      // se envia tal cual
    }
  }

  if (typeof HTMLFormElement !== 'undefined') {
    envolver(HTMLFormElement.prototype, 'submit', (orig) => function (this: any, ...a: any[]) {
      traducirAccion(this);
      return orig.apply(this, a);
    });
    try {
      document.addEventListener('submit', (e) => {
        if (e.target instanceof HTMLFormElement) traducirAccion(e.target);
      }, true);
    } catch {
      // sin escucha global
    }
  }

  // location.assign/replace no se pueden redefinir en la mayoria de navegadores; se intenta y se calla.
  for (const nombre of ['assign', 'replace']) {
    try {
      const orig = (location as any)[nombre];
      if (typeof orig !== 'function') continue;
      Object.defineProperty(location, nombre, {
        configurable: true,
        value: function (this: any, url: any) {
          return orig.call(location, trAny(url));
        },
      });
    } catch {
      // no permitido: se omite
    }
  }

  try {
    const sw = navigator.serviceWorker;
    if (sw && typeof sw.register === 'function') {
      Object.defineProperty(sw, 'register', {
        configurable: true,
        value: () => Promise.reject(new Error('Bloqueado por Santo y Seña')),
      });
    }
  } catch {
    // sin service workers o no redefinible
  }

  // salto silencioso a los hermanos sin pase: una peticion al origen actual por cada uno
  if (fetchOriginal) {
    for (const host of config.hermanosSinPase) {
      try {
        void fetchOriginal('/__puerta/salto?a=' + encodeURIComponent(host), { mode: 'no-cors', credentials: 'include' }).catch(() => {});
      } catch {
        // errores tragados
      }
    }
  }
}

if (typeof document !== 'undefined' && document.currentScript) {
  try {
    const config = leerConfig(document.currentScript as HTMLScriptElement);
    if (config) iniciar(config);
  } catch {
    // el calce nunca rompe la pagina
  }
}
