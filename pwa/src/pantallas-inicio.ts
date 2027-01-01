// El inicio del telefono: primero lo que espera respuesta. Solo DOM con textContent y sin estilos en linea.
import { boton, cajaError, conHoja, el } from './dom.js';
import { mensajeFijo, type Espera } from './inicio.js';
import { hora, type Estado } from './logica.js';

export interface DatosInicio {
  /** lo que hay que decir al llegar desde un aviso; queda fijo hasta salir de la pantalla */
  mensaje?: string | null;
  conectado: boolean;
  esperas: Espera[];
  estado: (Estado & { recibido: number }) | null;
  generadas: Array<{ id: string; recibida: number }>;
  trabajo: { dominio: string; alEntrar: () => Promise<void> } | null;
  alAbrir: (e: Espera) => void;
  alQuitar: (alias: string) => Promise<void>;
  alCerrar: () => Promise<void>;
  alVerGenerada: (id: string) => void;
  alEnviar: () => void;
  alConectar: (() => void) | null;
  /** los avisos de la puerta sin descartar: se informan, no esperan respuesta */
  avisosNegocio?: { n: number; alVer: () => void } | null;
}

/** La pregunta de cerrar la boveda: una sola redaccion para todas las pantallas que la ofrecen. */
export const HOJA_CERRAR_BOVEDA = {
  abrir: 'Cerrar la bóveda',
  titulo: '¿Cerrar la bóveda?',
  texto: 'Se corta lo que esté usando una clave ahora. Para abrirla hará falta aprobar de nuevo.',
  si: 'Sí, cerrar',
  no: 'No, dejarla abierta',
};

const clase = (destacado: boolean): string => (destacado ? 'btn' : 'btn btn-b');

/** Una solicitud vencida ya no espera respuesta: solo se puede mirar. */
const vencida = (e: Espera): boolean => e.t === 'solicitud' && !e.viva;

function tarjeta(e: Espera, destacado: boolean, alAbrir: (e: Espera) => void): HTMLElement {
  const texto =
    e.t === 'altas'
      ? [el('p', { class: 't' }, e.n === 1 ? '1 persona quiere entrar a tu grupo' : `${e.n} personas quieren entrar a tu grupo`)]
      : [el('p', { class: 't' }, e.titulo), el('p', { class: 's' }, e.linea)];
  const accion = e.t === 'altas' ? 'Revisar' : vencida(e) ? 'Ver' : 'Revisar y aprobar';
  return el('li', {}, el('div', { class: vencida(e) ? 'espera vencida' : 'espera' }, ...texto, boton(accion, clase(destacado), () => alAbrir(e))));
}

function boveda(d: DatosInicio): HTMLElement {
  const e = d.estado;
  return el(
    'section',
    { class: 'botones' },
    e
      ? el('p', {}, 'La bóveda está ', el('span', { class: e.desbloqueada ? 'est ok' : 'est' }, e.desbloqueada ? 'abierta' : 'cerrada'))
      : el('p', { class: 'mut' }, 'Todavía no sabemos si la bóveda está abierta o cerrada.'),
    e ? el('p', { class: 'nota' }, `Actualizado a las ${hora(e.recibido)}.`) : null,
    // sin noticias se dibuja igual: cerrar de mas no hace dano; la hoja protege del toque equivocado
    !e || e.desbloqueada
      ? conHoja({ ...HOJA_CERRAR_BOVEDA, clase: 'btn btn-b', accion: d.alCerrar })
      : null,
  );
}

function abiertoAhora(permisos: Estado['permisos'], alQuitar: (alias: string) => Promise<void>): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h2', {}, 'Abierto ahora'),
    el(
      'div',
      { class: 'caja' },
      ...permisos.map((p) =>
        el(
          'div',
          { class: 'permiso' },
          el(
            'div',
            {},
            el('p', { class: 'a' }, p.alias),
            el('p', { class: 'v' }, p.vence ? `Hasta las ${hora(Date.parse(p.vence))}` : 'Hasta que la bóveda se cierre'),
          ),
          conHoja({
            abrir: 'Quitar',
            clase: 'btn btn-r btn-fila',
            titulo: `¿Quitar el permiso de «${p.alias}»?`,
            texto: 'Lo que la esté usando deja de poder hacerlo.',
            si: 'Sí, quitar',
            no: 'No',
            accion: () => alQuitar(p.alias),
          }),
        ),
      ),
    ),
  );
}

function clavesNuevas(generadas: DatosInicio['generadas'], alVer: (id: string) => void): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h2', {}, 'Claves nuevas para ti'),
    el(
      'ul',
      { class: 'lista' },
      ...generadas.map((g) =>
        el(
          'li',
          {},
          el(
            'div',
            { class: 'espera' },
            el('p', { class: 't' }, 'Clave nueva'),
            el('p', { class: 's' }, `Llegó a las ${hora(g.recibida)} · mostrarla pide tu huella`),
            boton('Ver', 'btn btn-b', () => alVer(g.id)),
          ),
        ),
      ),
    ),
  );
}

function avisosNegocio({ n, alVer }: NonNullable<DatosInicio['avisosNegocio']>): HTMLElement {
  return el('section', { class: 'botones' }, el('p', {}, n === 1 ? 'Hay 1 aviso de tu negocio' : `Hay ${n} avisos de tu negocio`), boton('Ver', 'btn btn-b', alVer));
}

function miTrabajo(trabajo: NonNullable<DatosInicio['trabajo']>, destacado: boolean): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones miembro' },
    el('h2', {}, 'Mi trabajo'),
    el('p', { class: 'lede' }, `Para entrar desde una computadora, abre ${trabajo.dominio} y escanea el código.`),
    err,
    boton('Entrar desde este teléfono', clase(destacado), trabajo.alEntrar, err),
  );
}

export function pantallaInicio(d: DatosInicio): HTMLElement {
  const hay = d.esperas.length > 0;
  // las vencidas se siguen viendo, pero ya no se cuentan
  const porResponder = d.esperas.filter((e) => !vencida(e)).length;
  const mensaje = mensajeFijo(d.mensaje, d.esperas);
  const enReposo = porResponder === 0 && (d.conectado || d.trabajo !== null);
  const titulo = porResponder > 0 ? `Te esperan (${porResponder})` : enReposo ? 'Inicio' : '¿Qué quieres hacer?';
  // un solo boton destacado: la primera espera viva; si no, entrar al trabajo (sin conectar); si no, enviar
  const primera = d.esperas.find((e) => !vencida(e));
  const destacaTrabajo = !primera && d.trabajo !== null && !d.conectado;
  const permisos = d.estado?.permisos ?? [];
  return el(
    'div',
    { class: 'botones' },
    el('h1', {}, titulo),
    mensaje ? el('p', { class: 'aviso' }, mensaje) : null,
    enReposo && !hay && !d.avisosNegocio && !mensaje ? el('p', { class: 'vacio' }, 'No hay nada esperando. Cuando alguien pida algo, te avisamos aquí.') : null,
    hay ? el('ul', { class: 'lista' }, ...d.esperas.map((e) => tarjeta(e, e === primera, d.alAbrir))) : null,
    d.avisosNegocio ? avisosNegocio(d.avisosNegocio) : null,
    d.conectado ? boveda(d) : null,
    permisos.length > 0 ? abiertoAhora(permisos, d.alQuitar) : null,
    d.generadas.length > 0 ? clavesNuevas(d.generadas, d.alVerGenerada) : null,
    d.trabajo ? miTrabajo(d.trabajo, destacaTrabajo) : null,
    boton('Enviar una clave', clase(!primera && !destacaTrabajo), d.alEnviar),
    d.alConectar ? boton('Conectar este teléfono', 'btn btn-b', d.alConectar) : null,
  );
}
