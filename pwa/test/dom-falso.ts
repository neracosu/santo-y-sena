// Un DOM minimo para probar las pantallas en Node (sin jsdom). Solo lo que usan pantallas.ts y compania.
// `innerHTML` lanza: ninguna pantalla debe interpretar HTML.
export class NodoTexto {
  constructor(public nodeValue: string) {}
  get textContent(): string {
    return this.nodeValue;
  }
}

export class Elemento {
  attrs: Record<string, string> = {};
  hijos: Array<Elemento | NodoTexto> = [];
  oyentes: Record<string, Array<() => unknown>> = {};
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  /** un `details` abierto */
  open = false;
  /** lo elegido en un `input type=file` */
  files: unknown[] = [];
  constructor(public tag: string) {}
  setAttribute(k: string, v: string): void {
    this.attrs[k] = v;
  }
  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }
  get children(): Elemento[] {
    return this.hijos.filter((h): h is Elemento => h instanceof Elemento);
  }
  append(...n: Array<Elemento | NodoTexto | string>): void {
    for (const x of n) {
      if (x instanceof Elemento) x.padre = this;
      this.hijos.push(typeof x === 'string' ? new NodoTexto(x) : x);
    }
  }
  prepend(...n: Array<Elemento | NodoTexto | string>): void {
    this.hijos.unshift(...n.map((x) => (typeof x === 'string' ? new NodoTexto(x) : x)));
  }
  insertBefore(n: Elemento, ref: Elemento | null): void {
    const i = ref ? this.hijos.indexOf(ref) : -1;
    this.hijos.splice(i < 0 ? this.hijos.length : i, 0, n);
  }
  replaceChildren(...n: Array<Elemento | NodoTexto | string>): void {
    this.hijos = [];
    this.append(...n);
  }
  addEventListener(t: string, f: () => unknown): void {
    (this.oyentes[t] ??= []).push(f);
  }
  private padre: Elemento | null = null;
  remove(): void {
    const { padre } = this;
    if (padre) padre.hijos = padre.hijos.filter((h) => h !== this);
    this.padre = null;
  }
  /** despacha un evento a los oyentes de su tipo (sin burbujeo) */
  dispatchEvent(e: { type: string }): boolean {
    for (const f of this.oyentes[e.type] ?? []) f();
    return true;
  }
  get textContent(): string {
    return this.hijos.map((h) => h.textContent).join('');
  }
  set textContent(v: string) {
    this.hijos = [new NodoTexto(v)];
  }
  set innerHTML(_v: string) {
    throw new Error('innerHTML prohibido');
  }
  /** un toque: respeta `disabled` y espera a los oyentes */
  async click(): Promise<void> {
    if (this.disabled) return;
    for (const f of this.oyentes.click ?? []) await f();
  }
  /** la persona elige archivos en un `input type=file` */
  elegir(...archivos: unknown[]): void {
    this.files = archivos;
    for (const f of this.oyentes.change ?? []) f();
  }
}

export const documentoFalso = {
  createElement: (tag: string) => new Elemento(tag),
  createTextNode: (t: string) => new NodoTexto(t),
  querySelector: () => null,
  body: new Elemento('body'),
};

export function todos(raiz: Elemento | NodoTexto): Elemento[] {
  if (raiz instanceof NodoTexto) return [];
  return [raiz, ...raiz.hijos.flatMap((h) => todos(h))];
}

export function buscar(raiz: Elemento, f: (e: Elemento) => boolean): Elemento | undefined {
  return todos(raiz).find(f);
}

export const conClase = (raiz: Elemento, clase: string): Elemento => {
  const e = buscar(raiz, (x) => (x.attrs.class ?? '').split(' ').includes(clase));
  if (!e) throw new Error(`no hay .${clase}`);
  return e;
};

export const botonCon = (raiz: Elemento, texto: string): Elemento | undefined =>
  buscar(raiz, (x) => x.tag === 'button' && x.textContent === texto);
