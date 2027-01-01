// Ayudas de DOM comunes a la app y a la pagina de quien recibe. Solo textContent: nada se interpreta como HTML.
// Sin estilos en linea (la CSP no los permite): todo por clases de estilo.css.
type Hijo = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...hijos: Hijo[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const h of hijos) if (h) e.append(typeof h === 'string' ? document.createTextNode(h) : h);
  return e;
}

/** Boton que se deshabilita mientras corre su accion y muestra el error, si lo hay, debajo. */
export function boton(
  texto: string,
  clase: string,
  accion: () => Promise<void> | void,
  errores?: HTMLElement,
  /** corre cuando el boton vuelve a quedar libre: para quien ademas lo apaga por su cuenta */
  alQuedarLibre?: () => void,
): HTMLButtonElement {
  const b = el('button', { type: 'button', class: clase }, texto);
  b.addEventListener('click', async () => {
    if (b.disabled) return;
    b.disabled = true;
    if (errores) {
      errores.hidden = true;
      errores.textContent = '';
    }
    try {
      await accion();
    } catch (e) {
      if (errores) {
        errores.textContent = e instanceof Error ? e.message : 'Algo salió mal. Vuelve a intentar.';
        errores.hidden = false;
      }
    } finally {
      b.disabled = false;
      alQuedarLibre?.();
    }
  });
  return b;
}

export function cajaError(): HTMLElement {
  const e = el('p', { class: 'alerta', role: 'alert' });
  e.hidden = true;
  return e;
}

// Las hojas abiertas y lo que espera a que se cierren: un repintado de fondo se las llevaria.
const hojas = new Set<HTMLElement>();
const enEspera = new Set<() => void>();
const cierres = new WeakMap<HTMLElement, () => void>();
const negativas = new WeakMap<HTMLElement, () => void>();

let avisarHojas: ((hay: boolean) => void) | null = null;

/** `f(true)` al abrirse la primera hoja (dentro del toque) y `f(false)` cuando no queda ninguna. */
export function vigilarHojas(f: ((hay: boolean) => void) | null): void {
  avisarHojas = f;
}

export function hojaAbierta(): boolean {
  return hojas.size > 0;
}

/** true si hay que esperar: `f` queda guardada y corre una vez cuando se cierre la ultima hoja. */
export function trasLaHoja(f: () => void): boolean {
  if (!hojaAbierta()) return false;
  enEspera.add(f);
  return true;
}

/** La pantalla se cambia por una navegacion: sus hojas ya no existen y lo que esperaba sobra. */
export function olvidarHojas(): void {
  const habia = hojaAbierta();
  hojas.clear();
  enEspera.clear();
  if (habia) avisarHojas?.(false);
}

/** Cierra la hoja de un `conHoja`, si la tiene abierta: antes de cambiar su boton, para que no quede contando como abierta. */
export function cerrarHoja(caja: HTMLElement): void {
  cierres.get(caja)?.();
}

/** El atras del telefono con una pregunta a la vista: como tocar el «No» (con la accion en marcha, que esta apagado, nada). */
export function cancelarHojas(): void {
  for (const caja of [...hojas]) negativas.get(caja)?.();
}

/** La unica forma de confirmar: el boton se convierte en una hoja con la pregunta, el «No» primero y el «Si» debajo. */
export function conHoja(
  o: {
    abrir: string; clase: string; titulo: string; texto: string; si: string; no: string; accion: () => Promise<void> | void;
    /** la pregunta protege la salida de la pantalla: el atras del telefono toca este boton en vez de irse */
    alSalir?: boolean;
  },
  errores?: HTMLElement,
): HTMLElement {
  const caja = el('div', { class: 'con-hoja' });
  const cerrar = (): void => {
    caja.replaceChildren(abrir);
    if (!hojas.delete(caja) || hojaAbierta()) return;
    // antes de lo que esperaba: eso puede navegar
    avisarHojas?.(false);
    const pendientes = [...enEspera];
    enEspera.clear();
    for (const f of pendientes) f();
  };
  const abrir = boton(
    o.abrir,
    o.clase,
    () => {
      const fallo = cajaError();
      const no = boton(o.no, 'btn btn-b', cerrar);
      const si = boton(
        o.si,
        'btn btn-r',
        async () => {
          // con la accion en marcha no se cierra: su error se perderia
          no.disabled = true;
          try {
            await o.accion();
            cerrar();
          } finally {
            no.disabled = false;
          }
        },
        fallo,
      );
      negativas.set(caja, () => {
        if (!no.disabled) cerrar();
      });
      hojas.add(caja);
      if (hojas.size === 1) avisarHojas?.(true);
      const hoja = el('div', { class: 'hoja', role: 'alertdialog', 'aria-label': o.titulo }, el('h2', {}, o.titulo), el('p', {}, o.texto), fallo, no, si);
      caja.replaceChildren(hoja);
      // que «No» y «Si» no queden detras de la barra fija (el scroll-padding de estilo.css le hace el sitio)
      hoja.scrollIntoView?.({ block: 'nearest' });
    },
    errores,
  );
  if (o.alSalir) abrir.setAttribute('data-al-salir', '');
  cierres.set(caja, cerrar);
  cerrar();
  return caja;
}
