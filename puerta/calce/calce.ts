// El calce: script sin dependencias que la puerta inyecta al inicio de cada pagina HTML.
// Traduce en el navegador las direcciones que la pagina arma con JavaScript y que aun nombran el origen real.
// Nunca debe romper la pagina: cada envoltorio vuelve al comportamiento original si algo falla.

export interface Par {
  real: string;
  puerta: string;
}

// Escalon 4 (entrada: 'persona'): la ficha que va en el campo de clave (la puerta la cambia por la clave real al
// reenviar el envio), el usuario y, si el sistema tiene receta, sus selectores CSS. La clave real nunca llega aqui.
export interface EntradaPersona {
  ficha: string;
  usuario: string;
  selUsuario?: string;
  selClave?: string;
}

interface Config {
  pares: Par[];
  entrada?: EntradaPersona;
}

const ESQUEMA_O_DOBLE_BARRA = /^[\u0000-\u0020]*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;

// El navegador quita tabuladores y saltos de linea de cualquier URL antes de interpretarla.
function limpiar(url: string): string {
  return url.replace(/[\t\n\r]/g, '');
}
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
    if (!ESQUEMA_O_DOBLE_BARRA.test(limpiar(url))) return url;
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
    if (!ESQUEMA_O_DOBLE_BARRA.test(limpiar(url))) return null;
    const u = resolver(url, base);
    if (!u || !REDES.has(u.protocol) || u.username || u.password) return null;
    if (traducirParaCalce(url, base, pares) !== url) return null;
    const n = new URL(u.href);
    aHttp(n);
    const propio = resolver(base, base);
    if (propio && n.origin === propio.origin) return null;
    if (pares.some((p) => origenDe(p.puerta) === n.origin)) return null;
    if (hermanoDe(u.href, base)) return null; // otro subdominio de la puerta: no es ajeno
    return u.origin;
  } catch {
    return null;
  }
}

const HOST_PUERTA = /^p-[0-9a-f]{10}\.(.+)$/;

// Host de un hermano (otro subdominio opaco del mismo dominio de la puerta) al que va `url`; null si no.
export function hermanoDe(url: string, base: string): string | null {
  try {
    const actual = new URL(base);
    const m = HOST_PUERTA.exec(actual.hostname);
    if (!m) return null;
    const u = new URL(url, base);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.host === actual.host) return null;
    const n = HOST_PUERTA.exec(u.hostname);
    return n && n[1] === m[1] ? u.host : null;
  } catch {
    return null;
  }
}

export function leerConfig(script: { dataset?: { config?: string } } | null): Config | null {
  try {
    const crudo = script?.dataset?.config;
    if (!crudo) return null;
    const c = JSON.parse(crudo) as Partial<Config>;
    if (!c || !Array.isArray(c.pares)) return null;
    const pares = c.pares.filter((p): p is Par => !!p && typeof p.real === 'string' && typeof p.puerta === 'string');
    const entrada = entradaValida(c.entrada);
    return entrada ? { pares, entrada } : { pares };
  } catch {
    return null;
  }
}

const FICHA_EXACTA = /^sys-ficha-[A-Za-z0-9_-]{22}$/;
const selectorValido = (x: unknown): x is string => typeof x === 'string' && x.length >= 1 && x.length <= 200;

function entradaValida(e: unknown): EntradaPersona | null {
  if (!e || typeof e !== 'object') return null;
  const x = e as Record<string, unknown>;
  if (typeof x.ficha !== 'string' || !FICHA_EXACTA.test(x.ficha) || typeof x.usuario !== 'string' || x.usuario.length > 256) return null;
  return {
    ficha: x.ficha, usuario: x.usuario, ...(selectorValido(x.selUsuario) ? { selUsuario: x.selUsuario } : {}), ...(selectorValido(x.selClave) ? { selClave: x.selClave } : {}),
  };
}

type Campo = HTMLInputElement | HTMLTextAreaElement;

// Escribe un valor como si lo hubiera escrito la persona: con el setter nativo (los marcos que controlan el campo lo
// ven) y con los eventos input y change.
function escribir(e: Campo, valor: string): void {
  const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const set = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (set) set.call(e, valor);
  else e.value = valor;
  e.dispatchEvent(new Event('input', { bubbles: true }));
  e.dispatchEvent(new Event('change', { bubbles: true }));
}

const tipoDe = (e: Element): string => (e.getAttribute('type') || 'text').toLowerCase();
const esCampo = (e: Element | null): e is Campo => e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement;
const claveNueva = (e: Element): boolean => (e.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).includes('new-password');

function elegir(doc: Document, sel: string | undefined): Campo | null {
  if (!sel) return null;
  try {
    const e = doc.querySelector(sel);
    return esCampo(e) ? e : null;
  } catch {
    return null; // selector mal escrito
  }
}

// El campo de clave (el de la receta, o el primer password que no es de clave nueva) y el de usuario (el de la
// receta, o en el mismo formulario: el que dice username, el de correo, o el texto inmediatamente anterior a la clave).
export function camposDeEntrada(doc: Document, e: EntradaPersona): { usuario: Campo | null; clave: Campo | null } {
  const clave = elegir(doc, e.selClave) ?? (Array.from(doc.querySelectorAll('input[type="password" i]')).find((x) => !claveNueva(x)) as HTMLInputElement | undefined) ?? null;
  let usuario = elegir(doc, e.selUsuario);
  if (!usuario && clave) {
    const f = clave instanceof HTMLInputElement ? clave.form : null;
    const TEXTO = ['text', 'email', 'tel', ''];
    const posibles = Array.from((f ?? doc).querySelectorAll('input')).filter((x) => x !== clave && TEXTO.includes(tipoDe(x)) && (f !== null || x.form === null));
    const antes = posibles.filter((x) => !!(x.compareDocumentPosition(clave) & Node.DOCUMENT_POSITION_FOLLOWING));
    usuario =
      antes.find((x) => (x.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).includes('username')) ??
      antes.find((x) => tipoDe(x) === 'email') ??
      antes[antes.length - 1] ??
      null;
  }
  return { usuario, clave };
}

// El campo de clave queda con la ficha y de solo lectura; el usuario se escribe si esta vacio. Vigila el documento:
// un formulario que aparece despues tambien, y antes de cada envio la ficha vuelve a su lugar.
function vigilarEntrada(e: EntradaPersona): void {
  const puestos = new WeakSet<Element>();
  const poner = (): void => {
    try {
      const { usuario, clave } = camposDeEntrada(document, e);
      if (!clave) return;
      if (!puestos.has(clave)) {
        puestos.add(clave);
        if (usuario && usuario.value === '') escribir(usuario, e.usuario);
      }
      if (clave.value !== e.ficha) escribir(clave, e.ficha);
      if (!clave.readOnly) clave.readOnly = true;
      if (clave.getAttribute('autocomplete') !== 'off') clave.setAttribute('autocomplete', 'off');
    } catch {
      // el calce nunca rompe la pagina
    }
  };
  try {
    poner();
    document.addEventListener('DOMContentLoaded', poner);
    document.addEventListener('submit', poner, true);
    // la persona no puede escribir sobre la ficha (ni pegar): solo lectura, y si algo la cambia, vuelve
    document.addEventListener('input', (ev) => {
      if (ev.target instanceof Element && puestos.has(ev.target)) poner();
    }, true);
    if (typeof MutationObserver === 'function') new MutationObserver(poner).observe(document.documentElement, { childList: true, subtree: true });
  } catch {
    // el calce nunca rompe la pagina
  }
}

// Los campos de clave nueva (autocomplete="new-password", en cualquier posicion de la lista y sin importar
// mayusculas) quedan deshabilitados: la puerta no deja cambiar la clave (y un envio con el campo igual se bloquea).
export const SELECTOR_CLAVE_NUEVA = 'input[autocomplete~="new-password" i]';

interface ConCampos {
  querySelectorAll(selector: string): ArrayLike<{ disabled: boolean }>;
}

export function deshabilitarClavesNuevas(raiz: ConCampos): number {
  let n = 0;
  try {
    const campos = raiz.querySelectorAll(SELECTOR_CLAVE_NUEVA);
    for (let i = 0; i < campos.length; i++) {
      const c = campos[i]!;
      if (!c.disabled) {
        c.disabled = true;
        n++;
      }
    }
  } catch {
    // sin campos que tocar
  }
  return n;
}

// Ahora, al terminar de cargar y en cada cambio del documento (campos agregados o un autocomplete cambiado).
function vigilarClavesNuevas(): void {
  try {
    deshabilitarClavesNuevas(document);
    document.addEventListener('DOMContentLoaded', () => deshabilitarClavesNuevas(document));
    if (typeof MutationObserver === 'function') {
      new MutationObserver(() => deshabilitarClavesNuevas(document)).observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['autocomplete', 'disabled'],
      });
    }
  } catch {
    // el calce nunca rompe la pagina
  }
}

function iniciar(config: Config): void {
  const { pares } = config;
  vigilarClavesNuevas();
  if (config.entrada) vigilarEntrada(config.entrada);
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

  // Salto a un hermano antes de la primera peticion hacia el: el pase de ese host se pide una vez por
  // pagina (promesa unica) y se recuerda 5 minutos en sessionStorage. Si falla, la peticion sigue igual.
  const saltos = new Map<string, Promise<void>>();
  const VIGENCIA_SALTO = 5 * 60_000;
  function saltar(host: string): Promise<void> {
    let p = saltos.get(host);
    if (p) return p;
    const llave = 'sys-salto:' + host;
    let recordado = false;
    try {
      const t = Number(sessionStorage.getItem(llave));
      recordado = t > 0 && Date.now() - t < VIGENCIA_SALTO;
    } catch {
      // sin sessionStorage
    }
    if (recordado || !fetchOriginal) p = Promise.resolve();
    else {
      // un salto colgado no deja colgadas las peticiones al hermano: tope de 5 s
      let senal: AbortSignal | undefined;
      try {
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') senal = AbortSignal.timeout(5000);
        else if (typeof AbortController !== 'undefined') {
          const ac = new AbortController();
          setTimeout(() => ac.abort(), 5000);
          senal = ac.signal;
        }
      } catch {
        // sin tope
      }
      p = fetchOriginal('/__puerta/salto?a=' + encodeURIComponent(host), { mode: 'no-cors', credentials: 'include', ...(senal ? { signal: senal } : {}) }).then(
        (r) => {
          // opaca: llego al canje del hermano; un 4xx del propio origen no se recuerda
          if (r.type !== 'opaque' && !r.ok) return;
          try {
            sessionStorage.setItem(llave, String(Date.now()));
          } catch {
            // sin sessionStorage
          }
        },
        () => undefined,
      );
    }
    saltos.set(host, p);
    return p;
  }
  function esperaDe(url: unknown): Promise<void> | null {
    try {
      const h = typeof url === 'string' || url instanceof URL ? hermanoDe(String(url), location.href) : null;
      return h ? saltar(h) : null;
    } catch {
      return null;
    }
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

  // Reconstruye una Request hacia la URL traducida; el cuerpo se copia explicitamente (un stream no sirve de init).
  async function reconstruir(t: string, r: Request): Promise<Request> {
    const init: RequestInit = {
      method: r.method,
      headers: r.headers,
      credentials: r.credentials,
      mode: r.mode === 'navigate' ? undefined : r.mode,
      cache: r.cache,
      redirect: r.redirect,
      referrer: r.referrer,
      referrerPolicy: r.referrerPolicy,
      integrity: r.integrity,
      keepalive: r.keepalive,
      signal: r.signal,
    };
    if (r.body) init.body = await r.clone().arrayBuffer();
    return new Request(t, init);
  }

  envolver(w, 'fetch', (orig) => function (this: any, entrada: any, ...resto: any[]) {
    let nueva: unknown = entrada;
    let pendiente: Promise<Request> | null = null;
    try {
      if (typeof Request !== 'undefined' && entrada instanceof Request) {
        const t = tr(entrada.url);
        if (t !== entrada.url) pendiente = reconstruir(t, entrada);
      } else {
        nueva = trAny(entrada);
      }
    } catch {
      nueva = entrada;
      pendiente = null;
    }
    const llamar = (): unknown =>
      // si no se pudo reconstruir la Request traducida se rechaza: nunca sale sin traducir hacia el real
      pendiente
        ? pendiente.then((r) => orig.call(this, r, ...resto), () => Promise.reject(new TypeError('No se pudo enviar la petición por la puerta')))
        : orig.call(this, nueva, ...resto);
    const destino = typeof Request !== 'undefined' && entrada instanceof Request ? (pendiente ? tr(entrada.url) : entrada.url) : nueva;
    const espera = esperaDe(destino);
    return espera ? espera.then(llamar) : llamar();
  });

  if (typeof XMLHttpRequest !== 'undefined') {
    const hermanoXhr = new WeakMap<object, string>();
    // cada open() o abort() invalida un send diferido que aun espera al salto
    const turno = new WeakMap<object, number>();
    const avanzar = (x: object): void => {
      turno.set(x, (turno.get(x) ?? 0) + 1);
    };
    envolver(XMLHttpRequest.prototype, 'abort', (orig) => function (this: any, ...a: any[]) {
      avanzar(this);
      hermanoXhr.delete(this);
      return orig.apply(this, a);
    });
    envolver(XMLHttpRequest.prototype, 'open', (orig) => function (this: any, ...a: any[]) {
      if (a.length >= 2) a[1] = trAny(a[1]);
      avanzar(this);
      hermanoXhr.delete(this);
      try {
        const asincrono = a.length < 3 || a[2] !== false;
        const h = asincrono && a.length >= 2 ? hermanoDe(String(a[1]), location.href) : null;
        if (h) hermanoXhr.set(this, h);
      } catch {
        // sin salto
      }
      return orig.apply(this, a);
    });
    // solo los XHR asincronos esperan al salto: se difiere el send
    envolver(XMLHttpRequest.prototype, 'send', (orig) => function (this: any, ...a: any[]) {
      const h = hermanoXhr.get(this);
      if (!h) return orig.apply(this, a);
      hermanoXhr.delete(this);
      const mio = turno.get(this);
      void saltar(h).then(() => {
        if (turno.get(this) !== mio) return; // abortado o reabierto mientras esperaba
        try {
          orig.apply(this, a);
        } catch {
          // abortado mientras esperaba
        }
      });
      return undefined;
    });
  }

  for (const nombre of ['WebSocket', 'EventSource']) {
    try {
      const Nativo = w[nombre];
      if (typeof Nativo !== 'function') continue;
      w[nombre] = new Proxy(Nativo, {
        construct(objetivo, args, nuevo) {
          const a = args.slice();
          if (a.length > 0) a[0] = trAny(a[0]);
          // el constructor no puede esperar: se lanza el salto (una sola vez por host) y se sigue. Si el
          // hermano aun no tenia pase, esta primera conexion falla y la reconexion de la app ya lo encuentra.
          try {
            if (a.length > 0 && (typeof a[0] === 'string' || a[0] instanceof URL)) {
              const h = hermanoDe(String(a[0]).replace(/^\s*ws(s?):/i, 'http$1:'), location.href);
              if (h) void saltar(h);
            }
          } catch {
            // sin salto
          }
          return Reflect.construct(objetivo, a, nuevo === w[nombre] ? objetivo : nuevo);
        },
      });
    } catch {
      // se deja el original
    }
  }

  envolver(w, 'open', (orig) => function (this: any, ...a: any[]) {
    if (a.length > 0 && a[0] !== undefined) a[0] = trAny(a[0]);
    return orig.apply(this, a);
  });

  if (typeof history !== 'undefined') {
    for (const nombre of ['pushState', 'replaceState']) {
      envolver(History.prototype, nombre, (orig) => function (this: any, ...a: any[]) {
        if (a.length >= 3 && a[2] != null) a[2] = trAny(a[2]);
        return orig.apply(this, a);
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
        try {
          if (e.target instanceof HTMLFormElement) traducirAccion(e.target);
          const b = (e as SubmitEvent).submitter;
          const fa = b?.getAttribute('formaction');
          if (b && fa) {
            const t = tr(fa);
            if (t !== fa) b.setAttribute('formaction', t);
          }
        } catch {
          // se envia tal cual
        }
      }, true);
    } catch {
      // sin escucha global
    }
  }

  // location.assign/replace/href no son redefinibles: se atrapa la navegacion con la Navigation API, donde exista.
  try {
    const nav = w.navigation;
    if (nav && typeof nav.addEventListener === 'function') {
      nav.addEventListener('navigate', (e: any) => {
        try {
          if (!e.cancelable || e.hashChange || e.downloadRequest != null || e.formData) return;
          const url = e.destination?.url;
          if (typeof url !== 'string') return;
          const t = traducirParaCalce(url, location.href, pares);
          if (t === url) {
            reportar(url);
            return;
          }
          e.preventDefault();
          if (e.navigationType === 'replace') location.replace(t);
          else location.assign(t);
        } catch {
          // la navegacion sigue su curso
        }
      });
    }
  } catch {
    // sin Navigation API: hueco conocido
  }

  const bloquear = () => Promise.reject(new Error('Bloqueado por Santo y Seña'));
  try {
    if (typeof ServiceWorkerContainer !== 'undefined') {
      Object.defineProperty(ServiceWorkerContainer.prototype, 'register', { configurable: true, writable: true, value: bloquear });
    }
  } catch {
    // no redefinible en el prototipo
  }
  try {
    const sw = navigator.serviceWorker;
    if (sw) Object.defineProperty(sw, 'register', { configurable: true, writable: true, value: bloquear });
  } catch {
    // sin service workers o no redefinible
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
