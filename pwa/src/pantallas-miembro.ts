// Pantallas del modo miembro (spec 13.4 y 13.5). Solo DOM con textContent: el nombre del sistema, el "desde" y cualquier
// texto que venga de la puerta se muestran como texto, nunca como HTML. Sin estilos en linea.
import { neutralizar } from './logica.js';
import { conHoja } from './dom.js';
import { boton, el } from './pantallas.js';
import type { ParaTelefono } from './puerta.js';

function cajaError(): HTMLElement {
  const e = el('p', { class: 'alerta', role: 'alert' });
  e.hidden = true;
  return e;
}

export function pantallaSinEquipo(): HTMLElement {
  return el(
    'section',
    {},
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Este teléfono todavía no es de ningún equipo'),
    el('p', { class: 'lede' }, 'Pide a quien administra tu equipo un enlace de invitación y ábrelo en este teléfono.'),
  );
}

export function pantallaEnlaceMiembroInvalido(): HTMLElement {
  return el(
    'section',
    {},
    el('h1', {}, 'Este enlace no es válido'),
    el('p', { class: 'lede' }, 'Pide una invitación nueva a quien administra tu equipo y ábrela completa en este teléfono.'),
  );
}

export function pantallaAltaMiembro(o: { dominio: string; alCrear: () => Promise<void> }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Vas a entrar a los sistemas de tu equipo con tu huella'),
    el('p', { class: 'lede' }, 'Vas a crear una llave de acceso (passkey) en este teléfono. La protege tu huella o el bloqueo de pantalla.'),
    el('p', { class: 'nota' }, `Dominio de tu equipo: ${o.dominio}`),
    err,
    boton('Crear mi llave', 'btn', o.alCrear, err),
  );
}

/**
 * El codigo del alta. Sin `alVolverAPedir`, se espera la confirmacion; con el, la solicitud vencio sin respuesta y se
 * puede volver a pedir la misma alta (sin crear otra llave): `texto` dice por que.
 */
export function pantallaCodigoMiembro(codigo: string, vencida?: { texto: string; alVolverAPedir: () => Promise<void> }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Dile este código a quien te invitó'),
    el('p', { class: 'codigo', 'aria-label': `Código ${codigo.split('').join(' ')}` }, codigo),
    ...(vencida
      ? [el('p', { class: 'alerta', role: 'status' }, vencida.texto), err, boton('Volver a pedir', 'btn', vencida.alVolverAPedir, err)]
      : [
        el('p', { class: 'espera' }, 'Esperando que lo confirme…'),
        el('p', { class: 'nota' }, 'Esa persona compara el código con el que ve y lo aprueba con su huella.'),
      ]),
  );
}

/** El alta ya no sirve (vencio la invitacion, la rechazaron o el enlace ya se uso): pedir otra invitacion. */
export function pantallaAltaVencida(texto: string): HTMLElement {
  return el('section', {}, el('p', { class: 'eti' }, 'Equipo'), el('h1', {}, 'La invitación ya no sirve'), el('p', { class: 'lede' }, texto));
}

/** Seccion del miembro: sola (si el telefono no es de un dueno) o al pie del inicio del dueno. */
export function seccionMiembro(o: { dominio: string; alEntrar: () => Promise<void>; alOlvidar: () => Promise<void> }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones miembro' },
    el('p', { class: 'eti' }, 'Mi equipo'),
    el('p', { class: 'lede' }, `Para entrar desde una computadora, abre ${o.dominio} y escanea el código.`),
    err,
    boton('Entrar desde este teléfono', 'btn', o.alEntrar, err),
    conHoja(
      {
        abrir: 'Olvidar mi equipo en este teléfono',
        clase: 'btn btn-r',
        titulo: '¿Olvidar tu equipo en este teléfono?',
        texto: 'Dejarás de entrar a sus sistemas con esta huella. Para volver tendrás que pedir otra invitación.',
        si: 'Sí, olvidar',
        no: 'No',
        accion: o.alOlvidar,
      },
      err,
    ),
  );
}

export function pantallaInicioMiembro(o: { dominio: string; alEntrar: () => Promise<void>; alOlvidar: () => Promise<void> }): HTMLElement {
  return el('div', { class: 'botones' }, el('h1', {}, 'Tu equipo'), seccionMiembro(o));
}

/** La entrada de un QR: el sistema, de donde viene, y los tres numeros. Nada de esto se interpreta como HTML. */
export function pantallaEntrada(o: { p: ParaTelefono; alElegir: (n: number) => Promise<void>; alVolver: () => void }): HTMLElement {
  const err = cajaError();
  const { p } = o;
  const cancelar = el('button', { type: 'button', class: 'volver' }, 'Cancelar');
  cancelar.addEventListener('click', o.alVolver);
  // al tocar uno de los tres numeros, los tres quedan deshabilitados hasta que termine: no se pueden tocar dos
  const numeros: HTMLButtonElement[] = [];
  let ocupado = false;
  for (const n of p.opciones ?? []) {
    numeros.push(
      boton(String(n), 'btn numero-opcion', async () => {
        if (ocupado) return;
        ocupado = true;
        for (const b of numeros) b.disabled = true;
        try {
          await o.alElegir(n);
        } finally {
          ocupado = false;
          for (const b of numeros) b.disabled = false;
        }
      }, err),
    );
  }
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Entrada'),
    el('h1', {}, p.sistema ? `Entrar a ${neutralizar(p.sistema)}` : 'Entrar a tus sistemas'),
    el('p', { class: 'lede' }, `Desde: ${neutralizar(p.desde)}`),
    el('p', {}, 'Toca el número que ves en la computadora'),
    err,
    ...numeros,
    el('p', { class: 'alerta' }, 'Si no estás frente a esa computadora, no toques nada.'),
    cancelar,
  );
}

export function pantallaResultado(o: { ok: boolean; texto: string; alVolver: () => void }): HTMLElement {
  const volver = el('button', { type: 'button', class: 'btn btn-b' }, 'Volver');
  volver.addEventListener('click', o.alVolver);
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: o.ok ? 'bien' : 'alerta', role: o.ok ? 'status' : 'alert' }, o.texto),
    volver,
  );
}
