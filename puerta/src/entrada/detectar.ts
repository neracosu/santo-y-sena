// Deteccion de los campos de una pagina de entrada, para el panel del dueño (13.3, operacion `campos`).
// Solo LEE el DOM: nunca escribe en la pagina, nunca devuelve un valor ni el HTML. Del resultado salen
// selectores, la clase del campo y una etiqueta en texto plano.
import type { Entradas } from './navegador.js';

export type CampoVisto = { selector: string; clase: 'texto' | 'clave' | 'boton'; etiqueta: string };

export const MAX_CAMPOS = 24;
export const MAX_ETIQUETA = 64;
export const MAX_SELECTOR = 200;
// tope del resultado entero (la respuesta del panel cabe en 48 000 bytes del lado del agente)
export const MAX_RESULTADO = 16 * 1024;
export const PLAZO_MS = 30_000;

export type ResultadoCampos = { ok: true; campos: CampoVisto[] } | { ok: false; mensaje: string };

// Mensajes fijos: nunca el texto de un error, una direccion ni nada de la pagina.
export const MENSAJES_CAMPOS = {
  destino: 'Esa dirección no se puede revisar.',
  tiempo: 'La página tardó demasiado en responder.',
  navegador: 'No se pudo abrir la página.',
  ocupada: 'La puerta está ocupada revisando otras páginas.',
} as const;

// Corre DENTRO de la pagina (page.evaluate): autocontenida, sin imports ni auxiliares fuera de su cuerpo.
// Devuelve datos crudos; el lado de Node los vuelve a limpiar y acotar.
export function leerCampos(tope: { max: number; maxEtiqueta: number; maxSelector: number }): Array<{ selector: string; clase: string; etiqueta: string }> {
  const { max, maxEtiqueta, maxSelector } = tope;
  const doc = document;
  const visible = (e: Element): boolean => {
    if ((e as HTMLElement).hidden || e.getClientRects().length === 0) return false;
    const st = getComputedStyle(e);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  const texto = (t: string | null | undefined): string => {
    // texto plano: sin controles ni marcas de direccion, espacios colapsados, cortado por caracteres enteros
    const limpio = (t ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim();
    return Array.from(limpio).slice(0, maxEtiqueta).join('');
  };
  const unico = (sel: string): boolean => {
    try {
      return doc.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };
  const comilla = (v: string): string => `"${v.replace(/["\\]/g, '\\$&')}"`;
  const selectorDe = (e: Element): string | null => {
    const tag = e.tagName.toLowerCase();
    if (e.id) {
      const s = `#${CSS.escape(e.id)}`;
      if (unico(s)) return s;
    }
    const nombre = e.getAttribute('name');
    if (nombre) {
      const s = `${tag}[name=${comilla(nombre)}]`;
      if (unico(s)) return s;
    }
    // camino por posicion hasta el ancestro con id unico (o el cuerpo)
    const partes: string[] = [];
    let n: Element | null = e;
    while (n && n !== doc.body && n !== doc.documentElement) {
      const t = n.tagName.toLowerCase();
      if (n !== e && n.id && unico(`#${CSS.escape(n.id)}`)) {
        partes.unshift(`#${CSS.escape(n.id)}`);
        break;
      }
      const hermanos: Element[] = n.parentElement ? Array.from(n.parentElement.children).filter((x) => x.tagName === n!.tagName) : [n];
      partes.unshift(hermanos.length > 1 ? `${t}:nth-of-type(${hermanos.indexOf(n) + 1})` : t);
      n = n.parentElement;
    }
    const s = partes.join(' > ');
    return s !== '' && unico(s) ? s : null;
  };
  const etiquetaDe = (e: Element, clase: string): string => {
    const i = e as HTMLInputElement;
    if (clase === 'boton') {
      return texto(e.tagName === 'INPUT' ? i.getAttribute('value') : e.textContent) || texto(e.getAttribute('aria-label')) || texto(e.getAttribute('title'));
    }
    let r = '';
    if (i.labels && i.labels.length > 0) r = texto(Array.from(i.labels).map((l) => l.textContent).join(' '));
    return r || texto(e.getAttribute('aria-label')) || texto(e.getAttribute('placeholder')) || texto(e.getAttribute('title')) || texto(e.getAttribute('name'));
  };

  const SIN_USO = ['hidden', 'checkbox', 'radio', 'file', 'range', 'color', 'reset'];
  const salida: Array<{ selector: string; clase: string; etiqueta: string }> = [];
  const candidatos = Array.from(doc.querySelectorAll('input, textarea, button, [role=button]'));
  for (const e of candidatos) {
    if (salida.length >= max) break;
    if (!visible(e)) continue;
    const tag = e.tagName.toLowerCase();
    const tipo = (e.getAttribute('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
    let clase: string;
    if (tag === 'input' || tag === 'textarea') {
      if (SIN_USO.includes(tipo)) continue;
      clase = tipo === 'password' ? 'clave' : tipo === 'submit' || tipo === 'button' || tipo === 'image' ? 'boton' : 'texto';
    } else clase = 'boton';
    const selector = selectorDe(e);
    if (selector === null || selector.length > maxSelector) continue;
    salida.push({ selector, clase, etiqueta: etiquetaDe(e, clase) });
  }
  return salida;
}

const CLASES = new Set(['texto', 'clave', 'boton']);

// Lo que vuelve de la pagina no se cree: cada campo se revalida y se acota aqui.
export function limpiarCampos(crudo: unknown): CampoVisto[] {
  if (!Array.isArray(crudo)) return [];
  const salida: CampoVisto[] = [];
  let bytes = 2;
  for (const x of crudo) {
    if (salida.length >= MAX_CAMPOS) break;
    if (typeof x !== 'object' || x === null) continue;
    const { selector, clase, etiqueta } = x as Record<string, unknown>;
    if (typeof selector !== 'string' || typeof clase !== 'string' || typeof etiqueta !== 'string') continue;
    if (selector === '' || selector.length > MAX_SELECTOR || !CLASES.has(clase)) continue;
    const campo: CampoVisto = {
      selector,
      clase: clase as CampoVisto['clase'],
      etiqueta: Array.from(etiqueta.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, MAX_ETIQUETA).join(''),
    };
    const peso = Buffer.byteLength(JSON.stringify(campo), 'utf8') + 1;
    if (bytes + peso > MAX_RESULTADO) break;
    bytes += peso;
    salida.push(campo);
  }
  return salida;
}

export class ErrorDetectar extends Error {
  constructor(readonly motivo: 'destino' | 'tiempo' | 'navegador') {
    super(MENSAJES_CAMPOS[motivo]);
    this.name = 'ErrorDetectar';
  }
}

/** Los campos de entrada de `inicio` (hasta 24, sin valores). Lanza ErrorDetectar con un motivo fijo. */
export async function detectarCampos(entradas: Pick<Entradas, 'sondear'>, inicio: string, plazoMs: number = PLAZO_MS): Promise<CampoVisto[]> {
  const r = await entradas.sondear(
    inicio,
    async (page) => {
      // los campos pueden pintarse un poco despues de domcontentloaded: hasta 5 s por el primero
      const fin = Date.now() + 5000;
      for (;;) {
        let crudo: unknown = [];
        try {
          crudo = await page.evaluate(leerCampos, { max: MAX_CAMPOS, maxEtiqueta: MAX_ETIQUETA, maxSelector: MAX_SELECTOR });
        } catch {
          // la pagina cambia mientras se lee: se reintenta
        }
        if ((Array.isArray(crudo) && crudo.length > 0) || Date.now() >= fin) return limpiarCampos(crudo);
        await new Promise((res) => setTimeout(res, 150));
      }
    },
    plazoMs,
  );
  if (!r.ok) throw new ErrorDetectar(r.motivo);
  return r.valor;
}

/** Lo que se le contesta al agente: nunca una excepcion ni su texto. */
export async function resultadoDeCampos(entradas: Pick<Entradas, 'sondear'>, inicio: string, plazoMs: number = PLAZO_MS): Promise<ResultadoCampos> {
  try {
    return { ok: true, campos: await detectarCampos(entradas, inicio, plazoMs) };
  } catch (e) {
    return { ok: false, mensaje: MENSAJES_CAMPOS[e instanceof ErrorDetectar ? e.motivo : 'navegador'] };
  }
}
