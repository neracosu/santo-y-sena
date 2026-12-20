// La pagina de quien recibe un enlace (/i/<id>): una pantalla por paso. Solo DOM con textContent; el secreto nunca
// va en un atributo y llega oculto.
import { boton, cajaError, el } from './dom.js';
import type { PasoR } from './recibir-logica.js';

export interface AccionesReceptor {
  alReintentar: () => void;
  alCopiar: (texto: string) => Promise<void>;
}

const TEXTO_FALLO: Record<'limite' | 'servidor' | 'aprobacion', [string, string]> = {
  limite: ['Demasiados intentos', 'Hubo demasiados intentos desde tu conexión. Espera un minuto y vuelve a intentar.'],
  servidor: ['No se pudo abrir el enlace', 'El servidor respondió algo que no se entiende. Vuelve a intentar más tarde.'],
  aprobacion: ['No se pudo abrir el enlace', 'La aprobación que llegó no es válida, así que no se abrió nada. Pídele a quien te lo envió un enlace nuevo.'],
};

export const TEXTO_POR_RESPALDO = 'Aprobado por un respaldo de quien te lo envió';
export const TEXTO_ES_INVITACION = 'Es una invitación a un equipo de Santo y Seña. Cópiala, abre la app en tu teléfono, entra en «Equipo» y pégala en «La invitación».';
/** Como empieza una invitacion a un equipo (especificacion, «Alta de un miembro»). */
const RE_INVITACION = /^sys-equipo\.1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const TEXTO_BORRADO = 'Ya se borró del servidor. Si cierras esta página no podrás volver a verlo.';

function abierto(secreto: string, borrado: boolean, porRespaldo: boolean, o: AccionesReceptor): HTMLElement {
  const err = cajaError();
  const lugar = el('p', { class: 'secreto secreto-recibido', 'aria-live': 'polite' }, '••••••••');
  let visible = false;
  const mostrar = boton('Mostrar', 'btn btn-b', () => {
    visible = !visible;
    lugar.textContent = visible ? secreto : '••••••••';
    mostrar.textContent = visible ? 'Ocultar' : 'Mostrar';
  });
  const copiar = boton(
    'Copiar',
    'btn',
    async () => {
      await o.alCopiar(secreto);
      copiar.textContent = 'Copiado';
    },
    err,
  );
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Aprobado'),
    el('h1', {}, 'Esto es lo que te enviaron'),
    porRespaldo ? el('p', { class: 'aviso por-respaldo' }, TEXTO_POR_RESPALDO) : null,
    RE_INVITACION.test(secreto.trim()) ? el('p', { class: 'aviso es-invitacion' }, TEXTO_ES_INVITACION) : null,
    lugar,
    err,
    copiar,
    mostrar,
    borrado
      ? el('p', { class: 'bien' }, TEXTO_BORRADO)
      : el('p', { class: 'aviso' }, 'Todavía no se pudo confirmar el borrado en el servidor; se sigue intentando. Si cierras esta página no podrás volver a verlo.'),
  );
}

export function pantallaReceptor(p: PasoR, o: AccionesReceptor): HTMLElement {
  const reintentar = (): HTMLButtonElement => boton('Intentar de nuevo', 'btn', o.alReintentar);
  switch (p.t) {
    case 'cargando':
      return el('section', { class: 'botones' }, el('p', { class: 'espera' }, 'Abriendo el enlace…'));
    case 'invalido':
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, 'Este enlace no es válido o está incompleto'),
        el('p', { class: 'lede' }, 'Pídele a quien te lo envió que te lo mande de nuevo, completo.'),
      );
    case 'no-disponible':
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, 'Este enlace ya no está disponible'),
        el('p', { class: 'lede' }, 'Si todavía necesitas lo que traía, pídele a quien te lo envió que cree uno nuevo.'),
      );
    case 'ajeno':
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, 'Este enlace no se puede abrir'),
        el('p', { class: 'alerta' }, 'Lo que respondió el servidor no corresponde a quien creó este enlace. No se pidió ni se mostró nada. Pídele que te mande un enlace nuevo.'),
      );
    case 'ocupado':
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, 'Este enlace ya se está abriendo en otro lugar'),
        el('p', { class: 'lede' }, 'Si fuiste tú (por ejemplo, recargaste la página), pídele a quien te lo envió que descarte la solicitud anterior y vuelve a intentar.'),
        reintentar(),
      );
    case 'esperando':
      return el(
        'section',
        { class: 'botones' },
        el('p', { class: 'eti' }, 'Recibir una clave'),
        el('h1', {}, 'Avísale a quien te lo envió que ya abriste el enlace'),
        el('p', { class: 'lede' }, 'Su teléfono tiene que responder antes de que aparezca tu código. Deja esta página abierta.'),
        el('p', { class: 'espera' }, 'Esperando su teléfono…'),
      );
    case 'codigo':
      return el(
        'section',
        { class: 'botones' },
        el('p', { class: 'eti' }, 'Recibir una clave'),
        el('h1', {}, 'Llama a quien te lo envió y díctale este código'),
        el('p', { class: 'codigo', 'aria-label': `Código ${p.codigo.split('').join(' ')}` }, p.codigo),
        el('p', { class: 'aviso' }, 'No lo escribas en el mismo chat donde recibiste el enlace.'),
        el('p', { class: 'espera' }, 'Esperando su aprobación…'),
      );
    case 'abierto':
      return abierto(p.secreto, p.borrado, p.porRespaldo, o);
    case 'rechazado':
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, 'La aprobación no fue concedida'),
        el('p', { class: 'lede' }, 'Puedes intentarlo otra vez: saldrá un código nuevo.'),
        reintentar(),
      );
    case 'fallo': {
      const [titulo, texto] = TEXTO_FALLO[p.motivo];
      return el('section', { class: 'botones' }, el('h1', {}, titulo), el('p', { class: 'alerta' }, texto), p.motivo === 'aprobacion' ? null : reintentar());
    }
  }
}
