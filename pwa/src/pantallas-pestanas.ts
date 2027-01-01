// La barra de pestanas y las pantallas de dos de ellas: «Mi negocio» y «Mas».
// Solo DOM con textContent y sin estilos en linea.
import { boton, cajaError, conHoja, el } from './dom.js';
import { HOJA_CERRAR_BOVEDA } from './pantallas-inicio.js';
import type { Pestana } from './navegacion.js';
import type { DestinoPanel } from './pantallas-panel.js';

const ROTULO: Record<Pestana, string> = { inicio: 'Inicio', enviar: 'Enviar', negocio: 'Mi negocio', mas: 'Más' };

export function barra(o: { pestanas: Pestana[]; activa: Pestana | null; esperan: number; avisos?: number; alIr: (p: Pestana) => void }): HTMLElement | null {
  if (o.pestanas.length === 0) return null;
  return el(
    'nav',
    { class: 'barra', 'aria-label': 'Secciones' },
    ...o.pestanas.map((p) => {
      const b = boton(ROTULO[p], '', () => {
        // cada pestana empieza arriba
        globalThis.scrollTo?.(0, 0);
        o.alIr(p);
      });
      b.setAttribute('data-pestana', p);
      if (p === o.activa) b.setAttribute('aria-current', 'page');
      const n = p === 'inicio' ? o.esperan : p === 'negocio' ? (o.avisos ?? 0) : 0;
      if (n > 0) {
        b.append(el('span', { class: 'cuenta' }, String(n)));
        const que = p === 'inicio' ? (n === 1 ? 'espera' : 'esperan') : n === 1 ? 'aviso' : 'avisos';
        // sin esto un lector de pantalla diria «Inicio3»
        b.setAttribute('aria-label', `${ROTULO[p]}, ${n} ${que}`);
      }
      return b;
    }),
  );
}

/** Cambia la barra que esta puesta. Si el foco estaba en una pestana, pasa a la misma de la barra nueva. */
export function cambiarBarra(lugar: HTMLElement, nueva: HTMLElement | null, enfocado: Element | null): void {
  const pestana = enfocado?.getAttribute('data-pestana');
  lugar.replaceChildren(...(nueva ? [nueva] : []));
  if (!pestana || !nueva) return;
  const b = Array.from(nueva.children).find((x) => x.getAttribute('data-pestana') === pestana);
  (b as HTMLElement | undefined)?.focus({ preventScroll: true });
}

function seccionAvisos(avisos: () => Promise<void>): HTMLElement {
  const err = cajaError();
  return el('div', { class: 'botones' }, boton('Activar avisos', 'btn btn-b', avisos, err), err);
}

function seccionInstalar(instalar: () => Promise<void>): HTMLElement {
  const err = cajaError();
  return el('div', { class: 'botones' }, boton('Instalar la app', 'btn btn-b', instalar, err), err);
}

function seccionBoveda(alCerrar: () => Promise<void>): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('h2', {}, 'La bóveda'),
    err,
    conHoja(
      {
        ...HOJA_CERRAR_BOVEDA,
        abrir: 'Cerrar la bóveda ahora',
        clase: 'btn btn-b',
        accion: alCerrar,
      },
      err,
    ),
  );
}

function seccionTrabajo(alOlvidar: () => Promise<void>): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('h2', {}, 'Mi trabajo'),
    err,
    conHoja(
      {
        abrir: 'Olvidar mi equipo en este teléfono',
        clase: 'btn btn-r',
        titulo: '¿Olvidar tu equipo en este teléfono?',
        texto: 'Dejarás de entrar a sus sistemas con esta huella. Para volver tendrás que pedir otra invitación.',
        si: 'Sí, olvidar',
        no: 'No',
        accion: alOlvidar,
      },
      err,
    ),
  );
}

function pie(alDesconectar: () => Promise<void>, alConectarOtraVez: (() => void) | null): HTMLElement {
  const err = cajaError();
  const desconectar = conHoja(
    {
      abrir: 'Desconectar este teléfono',
      clase: 'btn btn-b',
      titulo: '¿Desconectar este teléfono?',
      texto: 'Dejará de aprobar. Para volver a usarlo tendrás que conectarlo otra vez desde tu servidor. La llave guardada en el Gestor de contraseñas de Google se borra aparte.',
      si: 'Sí, desconectar',
      no: 'No',
      accion: alDesconectar,
    },
    err,
  );
  return el(
    'footer',
    { class: 'pie' },
    el('p', {}, 'Cerrar la bóveda y quitar un permiso no piden huella: solo quitan permisos, nunca los dan.'),
    alConectarOtraVez ? boton('Conectar este teléfono otra vez', 'btn btn-b', alConectarOtraVez) : null,
    err,
    el('div', { class: 'aparte' }, desconectar),
  );
}

/** Lo que no es de todos los dias. Sin boton destacado; cada cosa solo si a este telefono le aplica. */
export function pantallaMas(o: {
  avisos: (() => Promise<void>) | null;
  /** la seccion de companeros de respaldo ya armada */
  respaldo: HTMLElement | null;
  alNegocio: (() => void) | null;
  alCerrar: (() => Promise<void>) | null;
  alOlvidarTrabajo: (() => Promise<void>) | null;
  /** a «Antes de empezar»: en iPhone el codigo QR abre Safari, y el enlace se pega en la app */
  alConectarOtraVez: (() => void) | null;
  alDesconectar: (() => Promise<void>) | null;
  /** null si el navegador no deja instalarla o ya lo esta */
  alInstalar: (() => Promise<void>) | null;
}): HTMLElement {
  return el(
    'div',
    { class: 'botones mas' },
    el('h1', {}, 'Más'),
    o.avisos ? seccionAvisos(o.avisos) : null,
    o.alInstalar ? seccionInstalar(o.alInstalar) : null,
    o.respaldo,
    o.alNegocio ? boton('Mi negocio', 'btn btn-b', o.alNegocio) : null,
    o.alCerrar ? seccionBoveda(o.alCerrar) : null,
    o.alOlvidarTrabajo ? seccionTrabajo(o.alOlvidarTrabajo) : null,
    o.alDesconectar ? pie(o.alDesconectar, o.alConectarOtraVez) : null,
  );
}

export function pantallaNegocio(o: { avisos: HTMLElement | null; alIr: (d: DestinoPanel) => void }): HTMLElement {
  const destino = (texto: string, d: DestinoPanel) => boton(texto, 'btn btn-b', () => o.alIr(d));
  return el(
    'div',
    { class: 'botones' },
    el('h1', {}, 'Mi negocio'),
    el('p', { class: 'nota' }, 'Quién entra, a qué sistemas y qué hace. Dar acceso siempre pide tu huella; quitarlo, no.'),
    o.avisos,
    destino('Equipo', 'equipo'),
    destino('Sistemas', 'sistemas'),
    destino('Hoy', 'hoy'),
    destino('Registro', 'registro'),
  );
}
