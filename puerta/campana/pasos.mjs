// Los cinco controles genericos de la campana de medicion. Cada uno es `(page, sistema) => Promise<{ ok, nota }>`:
// `page` ya esta dentro de la puerta (una pagina de Playwright con la sesion de prueba) y `sistema` es la entrada
// de campana.json mas lo que pone `correr.mjs` (`urlPuerta`, `hostReal`). Que enlace o formulario usar en cada sistema
// va en `sistema.selectores`, nunca en el codigo de puerta/src. Las notas son fijas: no llevan URLs, valores de
// formularios ni el texto de un error (podrian traer la direccion de un vale o una clave).
//
// selectores (todo opcional; lo que falta da «No aplica» en ese control, que cuenta como ok pero se ve en la tabla):
//   textoAdentro: texto que solo se ve ya adentro (entro sola)
//   enlaces: selector de los enlaces a seguir (por defecto `a[href]`)
//   evitar: expresion regular (texto) de rutas que no se siguen, ademas de salir/borrar/etc.
//   formulario: { pagina?, selector, campos?: { "<selector>": "<valor>" }, enviar }   (guardo un cambio)
//   subir: { pagina?, entrada, enviar } o { ruta }   y   bajar: { enlace } o { ruta }   (subio y bajo)
//   vivo: { pagina?, esperaMs? }   (parte en vivo)

export const PANTALLAS = 10;
const ESPERA_CORTA_MS = 15_000;
// copia de PELIGROSOS de src/salud.ts (un .mjs no importa un .ts); test/campana.test.ts comprueba que sean iguales
export const PELIGROSOS = /(log-?out|log-?off|sign-?out|salir|cerrar|desconect|exit|delete|borrar|eliminar|remove|destroy|\.(zip|gz|tar|pdf|exe|png|jpe?g|gif|svg|ico|css|js|mp[34]|csv|xlsx?))/i;

const ok = (nota) => ({ ok: true, nota });
const mal = (nota) => ({ ok: false, nota });
const noAplica = (que) => ok(`No aplica: ${que}.`);
const fallo = () => mal('Falló: la página dio un error o tardó demasiado.');

const sel = (sistema) => sistema.selectores ?? {};
const aqui = (page, ruta) => new URL(ruta, page.url()).href;

/** @param {import('playwright-core').Page} page */
async function conTiempo(page, f) {
  page.setDefaultTimeout(ESPERA_CORTA_MS);
  try {
    return await f();
  } catch {
    return fallo();
  }
}

/** 1. Entro sola: la puerta puso la clave y la persona ve el sistema por dentro. */
export async function entroSola(page, sistema) {
  return conTiempo(page, async () => {
    const r = await page.goto(sistema.urlPuerta, { waitUntil: 'domcontentloaded' });
    if (!r || r.status() >= 400) return mal('No entró: la página de adentro dio un error.');
    const host = new URL(page.url()).host;
    if (sistema.hostReal && host === sistema.hostReal) return mal('No pasó por la puerta: la página es la del sistema real.');
    if ((await page.locator('input[type="password"]:visible').count()) > 0) return mal('No entró: el sistema sigue pidiendo la clave.');
    const texto = sel(sistema).textoAdentro;
    if (texto && (await page.getByText(texto).first().count()) === 0) return mal('No entró: no se ve lo que solo se ve adentro.');
    return ok('Entró sola.');
  });
}

/** 2. Navego 10 pantallas por enlaces internos, sin errores de pagina ni peticiones directas al origen real. */
export async function navego10(page, sistema) {
  return conTiempo(page, async () => {
    const errores = [];
    const alError = (e) => errores.push(String(e?.message ?? e).slice(0, 80));
    const alPedir = (req) => {
      if (sistema.hostReal && new URL(req.url()).host === sistema.hostReal) errores.push('real');
    };
    page.on('pageerror', alError);
    page.on('request', alPedir);
    try {
      const evitar = sel(sistema).evitar ? new RegExp(sel(sistema).evitar, 'i') : null;
      const enlaces = sel(sistema).enlaces ?? 'a[href]';
      const vistas = new Set();
      const pendientes = [sistema.urlPuerta];
      let abiertas = 0;
      while (abiertas < PANTALLAS && pendientes.length > 0) {
        const destino = new URL(pendientes.shift());
        destino.hash = '';
        const clave = destino.origin + destino.pathname;
        if (vistas.has(clave)) continue;
        vistas.add(clave);
        const r = await page.goto(destino.href, { waitUntil: 'domcontentloaded' });
        // un enlace que sale del sistema (otro origen) no es una pantalla: se salta
        if (new URL(page.url()).origin !== destino.origin) continue;
        if (!r || r.status() >= 400) return mal(`La pantalla ${abiertas + 1} dio un error.`);
        abiertas++;
        const hrefs = await page.$$eval(enlaces, (as) => as.map((a) => a.getAttribute('href') ?? ''));
        for (const h of hrefs) {
          if (h === '' || h.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(h)) continue;
          let u;
          try {
            u = new URL(h, page.url());
          } catch {
            continue;
          }
          if (u.origin !== new URL(page.url()).origin || PELIGROSOS.test(u.pathname) || evitar?.test(u.pathname)) continue;
          pendientes.push(u.href);
        }
      }
      if (errores.includes('real')) return mal('Una petición salió directo al sistema real.');
      if (errores.length > 0) return mal('Una pantalla dio un error de página.');
      if (abiertas < 1) return mal('No se pudo abrir ninguna pantalla.');
      return ok(abiertas >= PANTALLAS ? `Navegó ${PANTALLAS} pantallas.` : `Navegó ${abiertas} de ${PANTALLAS} pantallas (no hay más enlaces).`);
    } finally {
      page.off('pageerror', alError);
      page.off('request', alPedir);
    }
  });
}

/** 3. Guardo un cambio: un POST de formulario que responde 2xx o 3xx. */
export async function guardoCambio(page, sistema) {
  const f = sel(sistema).formulario;
  if (!f) return noAplica('no se configuró un formulario');
  return conTiempo(page, async () => {
    await page.goto(f.pagina ? aqui(page, f.pagina) : sistema.urlPuerta, { waitUntil: 'domcontentloaded' });
    for (const [campo, valor] of Object.entries(f.campos ?? {})) await page.locator(campo).first().fill(String(valor));
    const respuesta = page.waitForResponse((r) => r.request().method() === 'POST');
    respuesta.catch(() => undefined); // si el clic falla, la espera no queda huerfana
    await page.locator(f.enviar).first().click();
    const r = await respuesta;
    const e = r.status();
    return e >= 200 && e < 400 ? ok('Guardó un cambio.') : mal('El sistema no aceptó el cambio.');
  });
}

/** 4. Subio y bajo un archivo. */
export async function subioYBajo(page, sistema) {
  const subir = sel(sistema).subir;
  const bajar = sel(sistema).bajar;
  if (!subir && !bajar) return noAplica('no se configuró subir ni bajar');
  return conTiempo(page, async () => {
    if (subir) {
      await page.goto(subir.pagina ? aqui(page, subir.pagina) : sistema.urlPuerta, { waitUntil: 'domcontentloaded' });
      const contenido = Buffer.alloc(64 * 1024, 'campana');
      if (subir.entrada) {
        await page.locator(subir.entrada).first().setInputFiles({ name: 'campana.txt', mimeType: 'text/plain', buffer: contenido });
        const respuesta = page.waitForResponse((r) => r.request().method() === 'POST');
        respuesta.catch(() => undefined);
        await page.locator(subir.enviar).first().click();
        const e = (await respuesta).status();
        if (e < 200 || e >= 400) return mal('El sistema no aceptó el archivo.');
      } else {
        const e = await page.evaluate(
          async ([ruta, tam]) => (await fetch(ruta, { method: 'POST', body: new Blob([new Uint8Array(tam)]) })).status,
          [subir.ruta, contenido.length],
        );
        if (e < 200 || e >= 400) return mal('El sistema no aceptó el archivo.');
      }
    }
    if (bajar) {
      await page.goto(bajar.pagina ? aqui(page, bajar.pagina) : sistema.urlPuerta, { waitUntil: 'domcontentloaded' });
      if (bajar.enlace) {
        const bajada = page.waitForEvent('download');
        bajada.catch(() => undefined);
        await page.locator(bajar.enlace).first().click();
        const d = await bajada;
        if ((await d.failure()) !== null) return mal('La descarga falló.');
      } else {
        const r = await page.evaluate(async (ruta) => {
          const x = await fetch(ruta);
          return { estado: x.status, bytes: (await x.arrayBuffer()).byteLength };
        }, bajar.ruta);
        if (r.estado < 200 || r.estado >= 400 || r.bytes === 0) return mal('La descarga falló.');
      }
    }
    return ok(subir && bajar ? 'Subió y bajó un archivo.' : subir ? 'Subió un archivo.' : 'Bajó un archivo.');
  });
}

/** 5. La parte en vivo: si la pagina abrio un WebSocket o un SSE, que haya recibido al menos un mensaje. */
export async function parteEnVivo(page, sistema) {
  const v = sel(sistema).vivo ?? {};
  return conTiempo(page, async () => {
    // cuenta lo que abre y lo que recibe la propia pagina (WebSocket y EventSource), desde antes de que cargue
    await page.addInitScript(() => {
      const w = window;
      w.__vivo = { abiertas: 0, mensajes: 0 };
      const Ws = w.WebSocket;
      w.WebSocket = new Proxy(Ws, {
        construct(objetivo, args) {
          const s = new objetivo(...args);
          w.__vivo.abiertas++;
          s.addEventListener('message', () => w.__vivo.mensajes++);
          return s;
        },
      });
      const Es = w.EventSource;
      if (Es) {
        w.EventSource = new Proxy(Es, {
          construct(objetivo, args) {
            const s = new objetivo(...args);
            w.__vivo.abiertas++;
            s.addEventListener('message', () => w.__vivo.mensajes++);
            return s;
          },
        });
      }
    });
    await page.goto(v.pagina ? aqui(page, v.pagina) : sistema.urlPuerta, { waitUntil: 'domcontentloaded' });
    const espera = v.esperaMs ?? 3000;
    await page.waitForFunction(() => window.__vivo && window.__vivo.abiertas > 0, null, { timeout: espera }).catch(() => undefined);
    const abiertas = await page.evaluate(() => window.__vivo?.abiertas ?? 0);
    if (abiertas === 0) return noAplica('la página no abrió conexiones en vivo');
    await page.waitForFunction(() => window.__vivo.mensajes > 0, null, { timeout: ESPERA_CORTA_MS }).catch(() => undefined);
    const mensajes = await page.evaluate(() => window.__vivo.mensajes);
    return mensajes > 0 ? ok('La parte en vivo recibió mensajes.') : mal('La parte en vivo se abrió pero no recibió nada.');
  });
}

/** Los cinco, en el orden de la tabla. */
export const CONTROLES = [
  ['entro', entroSola],
  ['navego', navego10],
  ['guardo', guardoCambio],
  ['archivos', subioYBajo],
  ['vivo', parteEnVivo],
];
