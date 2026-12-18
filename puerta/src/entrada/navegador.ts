import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { RecetaEnsenada } from '@santo-y-sena/nucleo/puerta';
import { chromium as playwright, type BrowserContext, type BrowserServer, type ElementHandle, type Page } from 'playwright-core';
import { Secret, TOTP } from 'otpauth';
import { puertoDe, type CookieExportada } from '../frasco.js';
import { INCLUIDAS } from '../incluidas.js';
import { hostPermitido, origenConClave } from '../origenes.js';
import { canonica, direccionesPropias, inicioInadmisible, puertoProhibido, verificarDestinos } from '../salida.js';
import type { Clave, Sistema } from '../tipos.js';
import { buscarCampos } from './campos.js';
import { contieneClave, cookiesSinClave, llegadaSinClave } from './fuga.js';
import type { Receta } from './receta.js';

export type ResultadoEntrada =
  | { ok: true; cookies: CookieExportada[]; ua: string; llegada: string; receta: Receta | null; entrada?: string }
  | { ok: false; motivo: 'sin-campos' | 'rechazada' | 'tiempo' | 'navegador' };

export interface OpcionesEntradas {
  chromium: string; // ruta del ejecutable
  sandbox?: boolean; // true deja el sandbox de Chromium; por defecto se lanza con --no-sandbox
  simultaneas?: number; // por defecto 2
  tiempoMs?: number; // tope por entrada, por defecto 30 000
  // Solo para pruebas y observacion:
  vigilar?: { lanzado(pid: number): void; cerrado(pid: number): void };
  resolver?: (host: string) => Promise<string[]>;
  propias?: string[];
  httpSinInternos?: boolean; // deja http aun sin permitirInternos (los sistemas de mentira no tienen TLS)
  internosDePrueba?: boolean; // `sondear` admite destinos internos (sistemas de mentira); nunca en produccion
}

// Esquemas que el Chromium de la entrada puede pedir. Sin permitirInternos, http nunca: la clave no viaja
// en claro por internet (ni en la pagina inicial, ni en un salto, ni en la `action` de un formulario).
export function esquemaPermitido(s: Sistema, u: URL, httpSinInternos = false): boolean {
  if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:' || u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (!!s.permitirInternos || httpSinInternos);
}

interface CamposVivos {
  usuario: ElementHandle | null;
  clave: ElementHandle | null;
  totp: ElementHandle | null;
  enviar: ElementHandle | null;
}

const MAX_ENVIOS = 4;
const ESPERA_RED_MS = 10_000;

const dormir = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const sinConsulta = (url: string): string => {
  const u = new URL(url);
  return u.origin + u.pathname;
};

async function resolverPorDefecto(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((r) => r.address);
}

// Puertos de los origenes cuyas respuestas pusieron cada cookie (por nombre y valor). Playwright exporta
// las cookies sin puerto; el frasco las ata al puerto que las puso (las de JavaScript, al de la llegada).
interface CookiesVistas {
  puertos(nombre: string, valor: string): string[] | undefined;
  listas(): Promise<void>;
}

function vigilarCookies(ctx: BrowserContext): CookiesVistas {
  const vistas = new Map<string, Set<string>>();
  const pendientes = new Set<Promise<void>>();
  ctx.on('response', (r) => {
    const p = (async () => {
      try {
        const sc = await r.headerValue('set-cookie');
        if (!sc) return;
        const puerto = puertoDe(r.url());
        for (const linea of sc.split('\n')) {
          const par = linea.split(';', 1)[0]!;
          const i = par.indexOf('=');
          if (i <= 0) continue;
          const k = `${par.slice(0, i).trim()}=${par.slice(i + 1).trim()}`;
          let v = vistas.get(k);
          if (!v) vistas.set(k, (v = new Set()));
          v.add(puerto);
        }
      } catch {
        // una respuesta que ya no existe no aporta nada
      }
    })();
    pendientes.add(p);
    void p.finally(() => pendientes.delete(p));
  });
  return {
    puertos: (nombre, valor) => {
      const v = vistas.get(`${nombre}=${valor}`);
      return v ? [...v] : undefined;
    },
    listas: async () => {
      await Promise.all([...pendientes]);
    },
  };
}

// `origenConClave` vive en origenes.ts (tambien lo usa el escalon 4 al poner la clave en el envio de la persona).
export { origenConClave };

// Entra a un sistema real con un Chromium nuevo por cada entrada. La clave solo se escribe
// en los campos de la pagina: no se registra, no se guarda y no viaja en ningun error.
export class Entradas {
  private readonly simultaneas: number;
  private readonly tiempoMs: number;
  private activos = 0;
  private readonly cola: Array<(ok: boolean) => void> = [];
  private readonly servidores = new Set<BrowserServer>();
  private cerrado = false;
  // `sondear` (campos del panel) nunca ocupa mas de la mitad de los cupos de Chromium (al menos 1): las entradas de
  // personas no esperan por revisiones de campos
  private readonly maxSondeos: number;
  private sondeos = 0;
  private readonly colaSondeos: Array<(ok: boolean) => void> = [];

  constructor(private readonly o: OpcionesEntradas) {
    this.simultaneas = o.simultaneas ?? 2;
    this.maxSondeos = Math.max(1, Math.floor(this.simultaneas / 2));
    this.tiempoMs = o.tiempoMs ?? 30_000;
  }

  private adquirir(): Promise<boolean> {
    if (this.cerrado) return Promise.resolve(false);
    if (this.activos < this.simultaneas) {
      this.activos++;
      return Promise.resolve(true);
    }
    return new Promise((res) => this.cola.push(res));
  }

  private liberar(): void {
    const sig = this.cola.shift();
    if (sig) sig(!this.cerrado); // el cupo pasa directo al siguiente
    else this.activos--;
  }

  async entrar(s: Sistema, c: Clave): Promise<ResultadoEntrada> {
    let inicio: URL;
    try {
      inicio = new URL(s.inicio);
    } catch {
      return { ok: false, motivo: 'navegador' };
    }
    if (!esquemaPermitido(s, inicio, this.o.httpSinInternos) || inicio.protocol === 'data:' || inicio.protocol === 'blob:' || inicio.protocol === 'about:') {
      return { ok: false, motivo: 'navegador' };
    }
    if (!(await this.adquirir())) return { ok: false, motivo: 'navegador' };
    try {
      return await this.correr(s, c);
    } catch {
      return { ok: false, motivo: 'navegador' };
    } finally {
      this.liberar();
    }
  }

  /**
   * Al arrancar el servicio: ¿Chromium se lanza con la configuracion real (sandbox incluido) y abre una pagina en
   * blanco? Toma un cupo como una entrada; nunca toca la red ni un sistema. Nunca lanza: false ante cualquier fallo.
   */
  async comprobarNavegador(tiempoMs = 30_000): Promise<boolean> {
    if (!(await this.adquirir())) return false;
    const vacio: Sistema = { id: 'comprobar', nombre: 'comprobar', inicio: 'about:blank', alias: 'comprobar' };
    try {
      return await this.lanzar<boolean>(
        vacio,
        tiempoMs,
        async (ctx) => {
          const page = await ctx.newPage();
          return (await page.evaluate(() => 1 + 1)) === 2;
        },
        () => false,
      );
    } catch {
      return false;
    } finally {
      this.liberar();
    }
  }

  /**
   * Entrada de la prueba de salud: igual que `entrar`, pero primero toma un cupo de sondeo (nunca mas de la mitad de
   * los cupos de Chromium), para que las entradas de personas no esperen por ella.
   */
  async entrarDePrueba(s: Sistema, c: Clave): Promise<ResultadoEntrada> {
    if (!(await this.adquirirSondeo())) return { ok: false, motivo: 'navegador' };
    try {
      return await this.entrar(s, c);
    } finally {
      this.liberarSondeo();
    }
  }

  private adquirirSondeo(): Promise<boolean> {
    if (this.cerrado) return Promise.resolve(false);
    if (this.sondeos < this.maxSondeos) {
      this.sondeos++;
      return Promise.resolve(true);
    }
    return new Promise((res) => this.colaSondeos.push(res));
  }

  private liberarSondeo(): void {
    const sig = this.colaSondeos.shift();
    if (sig) sig(!this.cerrado);
    else this.sondeos--;
  }

  async cerrar(): Promise<void> {
    this.cerrado = true;
    for (const r of this.cola.splice(0)) r(false);
    for (const r of this.colaSondeos.splice(0)) r(false);
    await Promise.all([...this.servidores].map((srv) => this.matar(srv)));
  }

  // Mata el proceso que lanzamos nosotros (por su PID, via Playwright), nunca por nombre.
  private async matar(srv: BrowserServer): Promise<void> {
    const pid = srv.process().pid;
    try {
      await srv.kill();
    } catch {
      /* ya murio */
    }
    if (pid !== undefined && this.servidores.delete(srv)) this.o.vigilar?.cerrado(pid);
  }

  private correr(s: Sistema, c: Clave): Promise<ResultadoEntrada> {
    return this.lanzar<ResultadoEntrada>(
      s,
      this.tiempoMs,
      (ctx) => this.flujo(ctx, s, c, vigilarCookies(ctx)),
      (motivo) => ({ ok: false, motivo }),
    );
  }

  // Un Chromium nuevo con la red vigilada para `s`: corre `hacer` dentro del tope y lo mata siempre.
  private async lanzar<R>(s: Sistema, tiempoMs: number, hacer: (ctx: BrowserContext) => Promise<R>, fallo: (motivo: 'tiempo' | 'navegador') => R, estricto?: { alTerminar: () => void }): Promise<R> {
    let servidor: BrowserServer | undefined;
    let vencio = false;
    let reloj: NodeJS.Timeout | undefined;
    const limite = new Promise<R>((res) => {
      reloj = setTimeout(() => {
        vencio = true;
        res(fallo('tiempo'));
        if (servidor) void this.matar(servidor);
      }, tiempoMs);
    });
    const trabajo = (async (): Promise<R> => {
      const srv = await playwright.launchServer({
        executablePath: this.o.chromium,
        args: this.o.sandbox === true ? [] : ['--no-sandbox'],
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      servidor = srv;
      this.servidores.add(srv);
      const pid = srv.process().pid;
      if (pid !== undefined) this.o.vigilar?.lanzado(pid);
      if (vencio) {
        await this.matar(srv);
        return fallo('tiempo');
      }
      const browser = await playwright.connect(srv.wsEndpoint());
      const ctx = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block', permissions: [] });
      try {
        await this.vigilarRed(ctx, s);
        return await hacer(ctx);
      } finally {
        await ctx.close().catch(() => undefined);
      }
    })();
    try {
      return await Promise.race([trabajo, limite]);
    } catch {
      return vencio ? fallo('tiempo') : fallo('navegador');
    } finally {
      clearTimeout(reloj);
      const limpiar = async (): Promise<void> => {
        // si el tiempo vencio mientras Chromium aun arrancaba, esperar a que `trabajo` lo vea y lo mate
        if (vencio) await Promise.race([trabajo.catch(() => undefined), dormir(10_000)]);
        else trabajo.catch(() => undefined);
        if (servidor) await this.matar(servidor);
      };
      if (estricto && vencio) {
        // plazo estricto: se contesta ya y la limpieza sigue aparte (el cupo se suelta al terminarla)
        void limpiar().catch(() => undefined).finally(estricto.alTerminar);
      } else {
        try {
          await limpiar();
        } finally {
          estricto?.alTerminar();
        }
      }
    }
  }

  /**
   * Abre `inicio` (de quien sea: el panel del dueño) y corre `leer` sobre la pagina, sin tocar nada. Mismas reglas que
   * una entrada: el destino pasa por la guarda de sistemas (nunca este servidor, en ningun puerto), la red del
   * navegador queda vigilada, entra en la cola de Chromium y el plazo TOTAL (cola incluida) es `tiempoMs`.
   * Nunca lanza ni devuelve un texto de error: solo un motivo fijo.
   */
  async sondear<R>(inicio: string, leer: (page: Page) => Promise<R>, tiempoMs = 30_000): Promise<{ ok: true; valor: R } | { ok: false; motivo: 'destino' | 'tiempo' | 'navegador' }> {
    const sistema: Sistema = { id: 'sondeo', nombre: 'sondeo', inicio, alias: 'sondeo', ...(this.o.internosDePrueba ? { permitirInternos: true } : {}) };
    let url: URL;
    try {
      url = new URL(inicio);
    } catch {
      return { ok: false, motivo: 'destino' };
    }
    const propias = new Set((this.o.propias ?? direccionesPropias()).map(canonica));
    if (inicioInadmisible(sistema, propias) !== null || !esquemaPermitido(sistema, url, this.o.httpSinInternos) || url.protocol === 'data:' || url.protocol === 'blob:' || url.protocol === 'about:') {
      return { ok: false, motivo: 'destino' };
    }
    const fin = Date.now() + tiempoMs;
    let abandonado = false;
    let reloj: NodeJS.Timeout | undefined;
    const plazo = new Promise<'tiempo'>((res) => {
      reloj = setTimeout(() => res('tiempo'), tiempoMs);
    });
    // primero el cupo propio de los sondeos y despues uno de Chromium; si se abandono, ninguno se queda perdido
    const cupo = (async (): Promise<boolean> => {
      if (!(await this.adquirirSondeo())) return false;
      if (abandonado) {
        this.liberarSondeo();
        return false;
      }
      const ok = await this.adquirir();
      if (!ok) {
        this.liberarSondeo();
        return false;
      }
      if (abandonado) {
        this.liberar();
        this.liberarSondeo();
        return false;
      }
      return true;
    })();
    const soltar = (): void => {
      this.liberar();
      this.liberarSondeo();
    };
    try {
      const turno = await Promise.race([cupo, plazo]);
      if (turno === 'tiempo') {
        abandonado = true;
        return { ok: false, motivo: 'tiempo' };
      }
      if (!turno) return { ok: false, motivo: 'navegador' };
      const resto = fin - Date.now();
      if (resto <= 0) {
        soltar();
        return { ok: false, motivo: 'tiempo' };
      }
      type Salida = { ok: true; valor: R } | { ok: false; motivo: 'tiempo' | 'navegador' };
      // `lanzar` suelta los cupos al terminar su limpieza (despues de contestar, si el plazo vencio)
      return await this.lanzar<Salida>(
        sistema,
        resto,
        async (ctx) => {
          const page = await ctx.newPage();
          page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
          page.on('download', (d) => void d.cancel().catch(() => undefined));
          await page.goto(inicio, { waitUntil: 'domcontentloaded', timeout: Math.max(1, fin - Date.now()) });
          return { ok: true, valor: await leer(page) };
        },
        (motivo) => ({ ok: false, motivo }),
        { alTerminar: soltar },
      );
    } catch {
      return { ok: false, motivo: 'navegador' };
    } finally {
      clearTimeout(reloj);
    }
  }

  // Toda peticion del navegador pasa por aqui: nada interno, nada de esquemas raros.
  private async vigilarRed(ctx: BrowserContext, s: Sistema): Promise<void> {
    const resolver = this.o.resolver ?? resolverPorDefecto;
    const propias = new Set((this.o.propias ?? direccionesPropias()).map(canonica));
    const veredictos = new Map<string, Promise<boolean>>();
    const permitido = (host: string): Promise<boolean> => {
      const h = host.replace(/^\[|\]$/g, '');
      let v = veredictos.get(h);
      if (!v) {
        v = (async () => {
          try {
            verificarDestinos(isIP(h) !== 0 ? [h] : await resolver(h), propias);
            return true;
          } catch {
            return false;
          }
        })();
        veredictos.set(h, v);
      }
      return v;
    };
    await ctx.route('**/*', async (route) => {
      try {
        const u = new URL(route.request().url());
        if (!esquemaPermitido(s, u, this.o.httpSinInternos)) return await route.abort('blockedbyclient');
        if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return await route.continue();
        // con permitirInternos el destino puede ser esta maquina: nunca sus puertos de cPanel, WHM y webmail.
        // Sin el, un sistema ajeno en esos puertos se admite (Ruling 28): lo que manda es que no sea este servidor
        if (s.permitirInternos) return await (puertoProhibido(puertoDe(u.href)) ? route.abort('blockedbyclient') : route.continue());
        // solo el dominio del sistema y los `permitidos`: un tercero no se resuelve ni se pide
        // (cierra la revinculacion de DNS hacia direcciones internas desde dominios ajenos)
        const ok = async (h: URL): Promise<boolean> => hostPermitido(s, h.hostname) && (await permitido(h.hostname));
        if (!(await ok(u))) return await route.abort('blockedbyclient');
        // Chromium no vuelve a enrutar las redirecciones que sigue solo: aqui se piden sin seguirlas
        // y cada destino se revisa antes de que el navegador lo toque.
        const peticion = route.request();
        let actual = u;
        let resp = await route.fetch({ maxRedirects: 0 });
        let cambioDeOrigen = false;
        const cabeceras = { ...peticion.headers() }; // se van recortando; nunca se reconstruyen
        delete cabeceras['host'];
        let comoGet = false; // tras 301/302/303 se sigue con GET y sin cuerpo (nunca la clave)
        for (let saltos = 0; ; saltos++) {
          const destino = resp.headers()['location'];
          const st = resp.status();
          if (st < 300 || st >= 400 || !destino) break;
          const d = new URL(destino, actual);
          if (saltos >= 5 || (d.protocol !== 'http:' && d.protocol !== 'https:') || !esquemaPermitido(s, d, this.o.httpSinInternos) || !(await ok(d))) {
            return await route.abort('blockedbyclient');
          }
          if (peticion.isNavigationRequest()) {
            // la navegacion nueva vuelve a pasar por esta ruta; se conservan las cookies de la respuesta
            const cookie = resp.headers()['set-cookie'];
            return await route.fulfill({
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) },
              body: `<!doctype html><meta charset="utf-8"><script>location.replace(${JSON.stringify(d.href).replace(/</g, '\\u003c')})</script>`,
            });
          }
          // el origen que cuenta es el de la peticion ORIGINAL: una vez fuera, no se vuelve a llevar nada de el
          if (d.origin !== u.origin) {
            cambioDeOrigen = true;
            for (const h of ['authorization', 'proxy-authorization', 'cookie', 'origin', 'referer']) delete cabeceras[h];
          }
          const conservar = !comoGet && (st === 307 || st === 308);
          if (conservar && cambioDeOrigen) return await route.abort('blockedbyclient'); // el cuerpo no cambia de origen
          actual = d;
          if (conservar) {
            resp = await route.fetch({ url: d.href, headers: cabeceras, maxRedirects: 0 });
          } else {
            comoGet = true;
            delete cabeceras['content-type'];
            delete cabeceras['content-length'];
            resp = await ctx.request.fetch(d.href, { method: 'GET', headers: cabeceras, maxRedirects: 0 });
          }
        }
        await route.fulfill({ response: resp });
      } catch {
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });
    // el login no necesita WebSocket: cerrarlos evita un camino sin vigilar hacia direcciones internas
    await ctx.routeWebSocket(/.*/, (ws) => {
      void ws.close();
    });
    let paginas = 0;
    ctx.on('page', (p) => {
      if (++paginas > 1) void p.close().catch(() => undefined); // ventanas emergentes: solo vale la primera pagina
    });
  }

  private async buscar(page: Page): Promise<CamposVivos> {
    const doc = await page.evaluateHandle(() => document);
    const h = await page.evaluateHandle(buscarCampos, doc);
    const sacar = async (k: string): Promise<ElementHandle | null> => (await h.getProperty(k)).asElement();
    const r = { usuario: await sacar('usuario'), clave: await sacar('clave'), totp: await sacar('totp'), enviar: await sacar('enviar') };
    await h.dispose();
    await doc.dispose();
    return r;
  }

  private async esperarCampos(page: Page, hastaMs: number): Promise<CamposVivos> {
    const fin = Date.now() + hastaMs;
    for (;;) {
      try {
        const r = await this.buscar(page);
        if (r.clave || r.usuario || r.totp || Date.now() >= fin) return r;
      } catch {
        if (Date.now() >= fin) throw new Error('pagina inestable');
      }
      await dormir(150);
    }
  }

  private async flujo(ctx: BrowserContext, s: Sistema, c: Clave, vistas: CookiesVistas): Promise<ResultadoEntrada> {
    const page = await ctx.newPage();
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    page.on('download', (d) => void d.cancel().catch(() => undefined));
    await page.goto(s.inicio, { waitUntil: 'domcontentloaded', timeout: this.tiempoMs });

    // 1) la receta ensenada por el dueño: si sus selectores no estan, no se adivina (sin-campos)
    const ensenada = s.guardado?.receta ?? null;
    if (ensenada) return (await this.conReceta(ctx, page, s, c, vistas, ensenada, false))!;
    // 2) la receta de la plantilla: si la pagina ya no es como se esperaba, se sigue con la deteccion generica
    const plantilla = s.guardado?.plantilla ?? null;
    if (plantilla) {
      const r = await this.conReceta(ctx, page, s, c, vistas, INCLUIDAS[plantilla].receta, true);
      if (r !== null) return r;
    }
    // 3) la deteccion generica

    let ultimo: 'ninguno' | 'usuario' | 'clave' | 'totp' = 'ninguno';
    let entrada = '';
    let candidata: Receta | null = null;
    let envios = 0;
    let claveEnviada = false;
    let firma = new Set<string>(); // cookies HttpOnly justo antes del ultimo envio
    for (;;) {
      const campos = await this.esperarCampos(page, envios === 0 ? 5000 : 800);
      if (envios === 0) {
        if (!campos.clave && !campos.usuario && !campos.totp) return { ok: false, motivo: 'sin-campos' };
        entrada = sinConsulta(page.url());
      } else if (campos.clave) {
        if (ultimo === 'clave') return { ok: false, motivo: 'rechazada' };
      } else if (campos.totp) {
        if (ultimo === 'totp') return { ok: false, motivo: 'rechazada' };
      } else if (campos.usuario && ultimo === 'usuario') {
        return { ok: false, motivo: 'rechazada' };
      } else {
        return this.exito(ctx, page, entrada, envios === 1 ? candidata : null, firma, c, vistas);
      }
      if (envios >= MAX_ENVIOS) return { ok: false, motivo: 'rechazada' };

      if (campos.clave) {
        if (claveEnviada) return { ok: false, motivo: 'rechazada' }; // la clave se envia una sola vez
        claveEnviada = true;
        if (envios === 0 && campos.usuario && !campos.totp) candidata = await this.aprender(page, campos, c);
        if (campos.usuario) await campos.usuario.fill(c.usuario, { timeout: 5000 });
        await campos.clave.fill(c.clave, { timeout: 5000 });
        if (campos.totp) {
          if (!c.totp) return { ok: false, motivo: 'rechazada' };
          await campos.totp.fill(this.codigo(c.totp), { timeout: 5000 });
        }
        ultimo = 'clave';
      } else if (campos.totp) {
        if (!c.totp) return { ok: false, motivo: 'rechazada' };
        await campos.totp.fill(this.codigo(c.totp), { timeout: 5000 });
        ultimo = 'totp';
      } else if (campos.usuario) {
        await campos.usuario.fill(c.usuario, { timeout: 5000 });
        ultimo = 'usuario';
      }
      envios++;
      firma = await this.firmas(ctx);
      if (campos.enviar) await campos.enviar.click({ timeout: 5000 });
      else await (campos.clave ?? campos.totp ?? campos.usuario)!.press('Enter', { timeout: 5000 });
      await page.waitForLoadState('networkidle', { timeout: ESPERA_RED_MS }).catch(() => undefined);
    }
  }

  // El elemento visible que elige un selector CSS (querySelector: nunca otro motor de selectores ni script del
  // dueño), o null. Solo la pagina principal. Un error de la pagina en plena navegacion cuenta como «aun no».
  private async elemento(page: Page, selector: string): Promise<ElementHandle | null> {
    try {
      const h = await page.evaluateHandle((sel) => {
        try {
          const e = document.querySelector(sel);
          if (!e || (e as HTMLElement).hidden || e.getClientRects().length === 0) return null;
          const st = getComputedStyle(e);
          return st.visibility === 'hidden' || st.display === 'none' ? null : e;
        } catch {
          return null; // selector mal escrito
        }
      }, selector);
      const e = h.asElement();
      if (!e) await h.dispose();
      return e;
    } catch {
      return null;
    }
  }

  private async esperarElemento(page: Page, selector: string, hastaMs: number): Promise<ElementHandle | null> {
    const fin = Date.now() + hastaMs;
    for (;;) {
      const e = await this.elemento(page, selector);
      if (e || Date.now() >= fin) return e;
      await dormir(150);
    }
  }

  // Entra con selectores (de la receta ensenada o de la plantilla). null solo si `puedeCaer` y no estan los
  // campos: quien llama sigue con la deteccion generica. La clave nunca se escribe en una pagina de otro origen
  // que el del sistema ni en un formulario cuya accion vaya a otro origen.
  private async conReceta(
    ctx: BrowserContext, page: Page, s: Sistema, c: Clave, vistas: CookiesVistas, r: RecetaEnsenada, puedeCaer: boolean,
  ): Promise<ResultadoEntrada | null> {
    const falta: ResultadoEntrada | null = puedeCaer ? null : { ok: false, motivo: 'sin-campos' };
    if (![r.usuario, r.clave, r.boton].every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 200)) return falta;
    const usuario = await this.esperarElemento(page, r.usuario, 5000);
    const clave = usuario ? await this.esperarElemento(page, r.clave, 2000) : null;
    const boton = clave ? await this.esperarElemento(page, r.boton, 2000) : null;
    if (!usuario || !clave || !boton) return falta;

    let aqui: URL;
    try {
      aqui = new URL(page.url());
    } catch {
      return { ok: false, motivo: 'sin-campos' };
    }
    // la clave solo se escribe en una pagina del origen exacto de `inicio` (o de un `permitidos` https) ...
    if (!origenConClave(s, aqui)) return { ok: false, motivo: 'sin-campos' };
    // ... y en un formulario cuyo destino cae igual: `getAttribute` (un <input name="action"> no lo sombrea), el
    // `formaction` del boton y la base del documento
    const destinos = await page.evaluate(
      ([c, b]) => {
        const resolver = (v: string | null): string | null => (v === null ? null : new URL(v, document.baseURI).href);
        const f = (c as HTMLInputElement).form;
        const g = (b as HTMLElement).closest('form');
        return [resolver(f ? f.getAttribute('action') : null), resolver(g ? g.getAttribute('action') : null), resolver((b as HTMLElement).getAttribute('formaction'))];
      },
      [clave, boton] as const,
    ).catch(() => null);
    if (destinos === null) return { ok: false, motivo: 'sin-campos' };
    for (const d of destinos) {
      if (d === null) continue; // sin destino propio: la pagina misma
      try {
        if (!origenConClave(s, new URL(d))) return { ok: false, motivo: 'sin-campos' };
      } catch {
        return { ok: false, motivo: 'sin-campos' };
      }
    }
    const entrada = sinConsulta(page.url());

    const totpSelector = typeof r.totp === 'string' && r.totp.length >= 1 && r.totp.length <= 200 ? r.totp : null;
    let envios = 0;
    let firma = new Set<string>();
    // el codigo de un solo uso se exige pero no hay semilla: se avisa antes de escribir nada (no es una clave rechazada)
    if (totpSelector && !c.totp && (await this.elemento(page, totpSelector))) return { ok: false, motivo: 'sin-campos' };
    try {
      await usuario.fill(c.usuario, { timeout: 5000 });
      await clave.fill(c.clave, { timeout: 5000 });
      const totpAhora = totpSelector ? await this.elemento(page, totpSelector) : null;
      if (totpAhora) {
        if (!c.totp) return { ok: false, motivo: 'sin-campos' };
        await totpAhora.fill(this.codigo(c.totp), { timeout: 5000 });
      }
      firma = await this.firmas(ctx);
      envios++;
      await boton.click({ timeout: 5000 });
      await page.waitForLoadState('networkidle', { timeout: ESPERA_RED_MS }).catch(() => undefined);
      // segundo paso: el codigo de un solo uso aparece despues de la clave
      if (totpSelector && !totpAhora) {
        const t = await this.esperarElemento(page, totpSelector, 2000);
        if (t) {
          // la clave ya fue aceptada y falta el codigo: no es una clave rechazada
          if (!c.totp) return { ok: false, motivo: 'sin-campos' };
          await t.fill(this.codigo(c.totp), { timeout: 5000 });
          const b2 = (await this.elemento(page, r.boton)) ?? null;
          firma = await this.firmas(ctx);
          envios++;
          if (b2) await b2.click({ timeout: 5000 });
          else await t.press('Enter', { timeout: 5000 });
          await page.waitForLoadState('networkidle', { timeout: ESPERA_RED_MS }).catch(() => undefined);
        }
      }
    } catch {
      // un campo que no se deja llenar o un boton que no se puede pulsar: la receta no sirve en esta pagina
      return { ok: false, motivo: 'sin-campos' };
    }
    // si la clave sigue ahi, el sistema no acepto
    if (envios > 0 && (await this.elemento(page, r.clave))) return { ok: false, motivo: 'rechazada' };
    return this.exito(ctx, page, entrada, null, firma, c, vistas);
  }

  private codigo(semilla: string): string {
    return new TOTP({ secret: Secret.fromBase32(semilla) }).generate();
  }

  // Solo nombres de campos y direcciones; nunca valores.
  private async aprender(page: Page, campos: CamposVivos, c: Clave): Promise<Receta | null> {
    try {
      if (contieneClave(page.url(), c)) return null; // la receta nunca guarda una direccion con la clave
      const clave = await campos.clave!.evaluate((e) => {
        const f = (e as HTMLInputElement).form;
        return { nombre: (e as HTMLInputElement).name, accion: f && typeof f.action === 'string' ? f.action : '', metodo: f ? f.method : '' };
      });
      const usuario = await campos.usuario!.evaluate((e) => (e as HTMLInputElement).name);
      if (!clave.nombre || !usuario || !clave.accion || clave.metodo.toLowerCase() !== 'post') return null;
      return { formulario: page.url(), accion: clave.accion, campos: { usuario, clave: clave.nombre } };
    } catch {
      return null;
    }
  }

  private async firmas(ctx: BrowserContext): Promise<Set<string>> {
    return new Set((await ctx.cookies()).filter((k) => k.httpOnly).map((k) => `${k.domain}|${k.path}|${k.name}=${k.value}`));
  }

  private async exito(ctx: BrowserContext, page: Page, entrada: string, receta: Receta | null, antes: Set<string>, c: Clave, vistas: CookiesVistas): Promise<ResultadoEntrada> {
    // sin una cookie HttpOnly nueva o cambiada por el ultimo envio no hay prueba de sesion (p. ej. una pagina de error)
    if (![...(await this.firmas(ctx))].some((f) => !antes.has(f))) return { ok: false, motivo: 'rechazada' };
    // la llegada y las cookies legibles terminan en el navegador: nunca con la clave
    const llegada = llegadaSinClave(page.url(), c);
    if (llegada === null) return { ok: false, motivo: 'rechazada' };
    await vistas.listas();
    const cookies: CookieExportada[] = cookiesSinClave((await ctx.cookies()).map((k) => {
      const puertos = vistas.puertos(k.name, k.value);
      return {
        name: k.name, value: k.value, domain: k.domain, path: k.path, expires: k.expires,
        httpOnly: k.httpOnly, secure: k.secure, sameSite: k.sameSite, ...(puertos ? { puertos } : {}),
      };
    }), c);
    const ua = await page.evaluate(() => navigator.userAgent);
    return { ok: true, cookies, ua, llegada, receta, entrada };
  }
}
