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
export function boton(texto: string, clase: string, accion: () => Promise<void> | void, errores?: HTMLElement): HTMLButtonElement {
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
    }
  });
  return b;
}

export function cajaError(): HTMLElement {
  const e = el('p', { class: 'alerta', role: 'alert' });
  e.hidden = true;
  return e;
}

/** La unica forma de confirmar: el boton se convierte en una hoja con la pregunta, el «No» primero y el «Si» debajo. */
export function conHoja(
  o: { abrir: string; clase: string; titulo: string; texto: string; si: string; no: string; accion: () => Promise<void> | void },
  errores?: HTMLElement,
): HTMLElement {
  const caja = el('div', { class: 'con-hoja' });
  const cerrar = (): void => caja.replaceChildren(abrir);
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
      caja.replaceChildren(
        el('div', { class: 'hoja', role: 'alertdialog', 'aria-label': o.titulo }, el('h2', {}, o.titulo), el('p', {}, o.texto), fallo, no, si),
      );
    },
    errores,
  );
  cerrar();
  return caja;
}
