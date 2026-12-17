// Corre DENTRO de la pagina (page.evaluate): debe ser autocontenida, sin imports ni
// funciones auxiliares fuera de su cuerpo. Solo lee el DOM; nunca lo modifica.
export function buscarCampos(doc: Document): { usuario: Element | null; clave: Element | null; totp: Element | null; enviar: Element | null } {
  const visible = (e: Element): boolean => {
    const h = e as HTMLElement;
    if (h.hidden || e.getClientRects().length === 0) return false;
    const st = getComputedStyle(e);
    return st.visibility !== 'hidden' && st.display !== 'none';
  };
  const tipoDe = (e: Element): string => (e.getAttribute('type') || 'text').toLowerCase();
  const TEXTO = ['text', 'email', 'tel', 'search', 'number', ''];
  const etiquetaDe = (e: Element): string => {
    const i = e as HTMLInputElement;
    const partes = [i.name, i.id, e.getAttribute('placeholder'), e.getAttribute('aria-label')];
    if (i.labels) for (const l of Array.from(i.labels)) partes.push(l.textContent);
    return partes.filter(Boolean).join(' ');
  };
  const esTotp = (e: Element): boolean => {
    if ((e.getAttribute('autocomplete') || '').toLowerCase().includes('one-time-code')) return true;
    if (tipoDe(e) === 'password' || !TEXTO.includes(tipoDe(e))) return false;
    const ml = e.getAttribute('maxlength');
    if (ml !== null && ml !== '') {
      const n = Number(ml);
      if (!(n >= 6 && n <= 8)) return false;
      return /otp|totp|2fa|c[oó]digo|token/i.test(etiquetaDe(e)) || (e.getAttribute('inputmode') || '').toLowerCase() === 'numeric';
    }
    // sin maxlength, «código de usuario» o «token» no bastan: hace falta una pista fuerte
    const i = e as HTMLInputElement;
    return (e.getAttribute('inputmode') || '').toLowerCase() === 'numeric' || /otp|totp|2fa/i.test(`${i.name} ${i.id}`);
  };

  const todos = Array.from(doc.querySelectorAll('input')).filter((e) => tipoDe(e) !== 'hidden' && visible(e));
  // contenedores: cada <form> y, aparte, los campos sueltos (sin form)
  const grupos = new Map<Element | null, Element[]>();
  for (const e of todos) {
    const f = (e as HTMLInputElement).form;
    grupos.set(f, [...(grupos.get(f) ?? []), e]);
  }
  const candidatos: Array<{ form: Element | null; campos: Element[] }> = [];
  for (const [form, campos] of grupos) {
    const claves = campos.filter((e) => tipoDe(e) === 'password');
    if (claves.length >= 2) continue; // formulario de registrarse
    candidatos.push({ form, campos });
  }
  const conClave = candidatos.find((g) => g.campos.some((e) => tipoDe(e) === 'password'));
  const elegido = conClave ?? candidatos.find((g) => g.campos.some((e) => TEXTO.includes(tipoDe(e)) || esTotp(e)));
  if (!elegido) return { usuario: null, clave: null, totp: null, enviar: null };

  const { form, campos } = elegido;
  const clave = campos.find((e) => tipoDe(e) === 'password') ?? null;
  const totp = campos.find((e) => e !== clave && esTotp(e)) ?? null;
  const posibles = campos.filter((e) => e !== clave && e !== totp && TEXTO.includes(tipoDe(e)));
  let usuario: Element | null =
    posibles.find((e) => (e.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).includes('username')) ??
    posibles.find((e) => tipoDe(e) === 'email') ??
    null;
  if (!usuario) {
    if (clave) {
      const antes = posibles.filter((e) => !!(e.compareDocumentPosition(clave) & Node.DOCUMENT_POSITION_FOLLOWING));
      usuario = antes[antes.length - 1] ?? null; // el texto visible inmediatamente anterior a la clave
    } else usuario = posibles[0] ?? null;
  }
  const botones = Array.from((form ?? doc).querySelectorAll('button, input[type=submit], input[type=image]')).filter(visible);
  const enviar =
    botones.find((b) => (b.tagName === 'BUTTON' ? (b.getAttribute('type') || 'submit').toLowerCase() === 'submit' : true)) ?? botones[0] ?? null;
  return { usuario, clave, totp, enviar };
}
