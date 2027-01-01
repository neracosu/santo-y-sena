// La pagina de quien recibe un enlace (/i/<id>): una pantalla por paso. Solo DOM con textContent; el secreto nunca
// va en un atributo y llega oculto. Un archivo recibido no se muestra ni se abre aqui: solo se guarda.
import { nombreSeguro } from '@santo-y-sena/nucleo/enlaces';
import { boton, cajaError, el } from './dom.js';
import { neutralizar } from './logica.js';
import { textoTamano } from './pantallas-enlaces.js';
import type { PasoR } from './recibir-logica.js';

export interface AccionesReceptor {
  alReintentar: () => void;
  alCopiar: (texto: string) => Promise<void>;
  /** `nombre` es el que mando quien envia, sin sanear */
  alGuardar: (nombre: string, datos: Uint8Array) => void;
  /** true si S acepto la denuncia */
  alDenunciar: (motivo: string) => Promise<boolean>;
}

type AccionesTexto = Pick<AccionesReceptor, 'alReintentar' | 'alCopiar'>;
type PasoBajando = Extract<PasoR, { t: 'bajando' }>;
type PasoArchivo = Extract<PasoR, { t: 'archivo' }>;
/** Los pasos en que se sabe que el enlace traia un archivo, o que no se pudo con el. */
type PasoConArchivo = PasoBajando | PasoArchivo | Extract<PasoR, { motivo: 'archivo' | 'memoria' | 'inesperado' }>;

const TEXTO_FALLO: Record<Extract<PasoR, { t: 'fallo' }>['motivo'], [string, string]> = {
  limite: ['Demasiados intentos', 'Hubo demasiados intentos desde tu conexión. Espera un minuto y vuelve a intentar.'],
  servidor: ['No se pudo abrir el enlace', 'El servidor respondió algo que no se entiende. Vuelve a intentar más tarde.'],
  aprobacion: ['No se pudo abrir el enlace', 'La aprobación que llegó no es válida, así que no se abrió nada. Pídele a quien te lo envió un enlace nuevo.'],
  archivo: ['No se pudo abrir el archivo', 'El archivo no coincide con el que te enviaron. No se guardó nada. Pídele a quien te lo envió que lo mande de nuevo.'],
  memoria: ['No se pudo abrir el archivo', 'Este aparato no tiene memoria suficiente para abrir un archivo de este tamaño. Ábrelo en una computadora con un enlace nuevo.'],
  inesperado: ['No se pudo abrir el archivo', 'No se pudo abrir el archivo en este dispositivo. Pídele a quien te lo envió que lo mande de nuevo.'],
};

export const TEXTO_POR_RESPALDO = 'Aprobado por un respaldo de quien te lo envió';
export const TEXTO_ES_INVITACION = 'Es una invitación a un equipo de Santo y Seña. Cópiala, abre la app en tu teléfono, entra en «Más», toca «Crear un equipo o unirme a uno» y pégala en «La invitación».';
/** Como empieza una invitacion a un equipo (especificacion, «Alta de un miembro»). */
const RE_INVITACION = /^sys-equipo\.1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const TEXTO_BORRADO = 'Ya se borró del servidor. Si cierras esta página no podrás volver a verlo.';
export const TEXTO_NO_CERRAR = 'No cierres esta página hasta guardar el archivo.';
export const TEXTO_SIN_REVISAR = 'Santo y Seña no puede revisar este archivo. Ábrelo solo si confías en quien te lo envió.';

const avisoBorrado = (borrado: boolean): HTMLElement =>
  borrado
    ? el('p', { class: 'bien' }, TEXTO_BORRADO)
    : el('p', { class: 'aviso' }, 'Todavía no se pudo confirmar el borrado en el servidor; se sigue intentando. Si cierras esta página no podrás volver a verlo.');

const avisoRespaldo = (porRespaldo: boolean): HTMLElement | null => (porRespaldo ? el('p', { class: 'aviso por-respaldo' }, TEXTO_POR_RESPALDO) : null);

function abierto(secreto: string, borrado: boolean, porRespaldo: boolean, o: AccionesTexto): HTMLElement {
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
    avisoRespaldo(porRespaldo),
    RE_INVITACION.test(secreto.trim()) ? el('p', { class: 'aviso es-invitacion' }, TEXTO_ES_INVITACION) : null,
    lugar,
    err,
    copiar,
    mostrar,
    avisoBorrado(borrado),
  );
}

/** «Denunciar este enlace»: abre un campo de motivo; al enviarse queda solo el resultado. */
function controlDenuncia(alDenunciar: AccionesReceptor['alDenunciar']): HTMLElement {
  const err = cajaError();
  const motivo = el('textarea', { maxlength: '500' });
  const caja = el('div', { class: 'denuncia' });
  const abrir = (si: boolean): void => {
    formulario.hidden = !si;
    denunciar.hidden = si;
  };
  const denunciar = boton('Denunciar este enlace', 'volver', () => abrir(true));
  const enviar = boton(
    'Enviar denuncia',
    'btn btn-r',
    async () => {
      if (!(await alDenunciar(motivo.value))) throw new Error('No se pudo enviar la denuncia.');
      caja.replaceChildren(el('p', { class: 'bien', role: 'status' }, 'Denuncia enviada.'));
    },
    err,
  );
  const formulario = el(
    'div',
    { class: 'denuncia-formulario' },
    el('label', { class: 'campo' }, el('span', {}, 'Motivo (opcional)'), motivo),
    err,
    enviar,
    boton('Cancelar', 'btn btn-b', () => abrir(false)),
  );
  abrir(false);
  caja.append(denunciar, formulario);
  return caja;
}

/** El nombre y el tipo los escribe quien envia: sin caracteres que den vuelta el texto y escondan la extension. */
function ficha(p: PasoBajando | PasoArchivo): HTMLElement {
  return el(
    'div',
    { class: 'ficha-archivo' },
    el('p', { class: 't' }, neutralizar(p.nombre)),
    el('p', { class: 's' }, textoTamano(p.tamano)),
    p.t === 'archivo' && p.tipo !== '' ? el('p', { class: 's' }, `Tipo declarado: ${neutralizar(p.tipo)}`) : null,
  );
}

/** La nota la escribe quien envia: va como cita rotulada para que no pase por un aviso de la pagina. */
const notaDe = (nota: string): HTMLElement | null =>
  nota === ''
    ? null
    : el('figure', { class: 'mensaje-remitente' }, el('figcaption', {}, 'Mensaje de quien te lo envió'), el('blockquote', { class: 'nota-archivo' }, nota));

function moverBarra(barra: HTMLProgressElement, p: PasoBajando): void {
  barra.setAttribute('max', String(p.total));
  barra.setAttribute('value', String(p.hechos));
}

function bajando(p: PasoBajando, denuncia: HTMLElement, barra: HTMLProgressElement): HTMLElement {
  moverBarra(barra, p);
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Aprobado'),
    el('h1', {}, 'Bajando el archivo que te enviaron'),
    avisoRespaldo(p.porRespaldo),
    ficha(p),
    barra,
    el('p', { class: 'aviso' }, TEXTO_NO_CERRAR),
    notaDe(p.nota),
    denuncia,
  );
}

function archivo(p: PasoArchivo, o: AccionesReceptor, denuncia: HTMLElement): HTMLElement {
  const err = cajaError();
  const copiar = boton(
    'Copiar',
    'btn btn-b',
    async () => {
      try {
        await o.alCopiar(p.nota);
      } catch {
        throw new Error('No se pudo copiar. Selecciona la nota y cópiala a mano.');
      }
      copiar.textContent = 'Copiado';
    },
    err,
  );
  const errGuardar = cajaError();
  const guardar = (): void => {
    try {
      o.alGuardar(p.nombre, p.datos);
    } catch {
      throw new Error('No se pudo guardar el archivo en este dispositivo.');
    }
  };
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Aprobado'),
    el('h1', {}, 'Este es el archivo que te enviaron'),
    avisoRespaldo(p.porRespaldo),
    ficha(p),
    boton('Guardar archivo', 'btn', guardar, errGuardar),
    errGuardar,
    el('p', { class: 'aviso' }, TEXTO_SIN_REVISAR),
    notaDe(p.nota),
    p.nota === '' ? null : copiar,
    err,
    avisoBorrado(p.borrado),
    denuncia,
  );
}

/** Guarda el archivo con la descarga del navegador. Nunca se navega a el ni se pone en la pagina. */
export function guardarArchivo(nombre: string, datos: Uint8Array): void {
  // tipo neutro: el que declara quien envia no decide como lo trata el navegador
  const url = URL.createObjectURL(new Blob([datos as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }));
  const a = el('a', { href: url, download: nombreSeguro(nombre) });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Pinta cada paso en `raiz`. Mientras baja el archivo solo mueve la barra, y la denuncia a medio escribir pasa de una
 * pantalla a la siguiente.
 */
export function pintorReceptor(raiz: HTMLElement, o: AccionesReceptor): (p: PasoR) => void {
  let denuncia: HTMLElement | null = null;
  let barra: HTMLProgressElement | null = null;
  return (p) => {
    if (p.t === 'bajando' && barra) return moverBarra(barra, p);
    barra = p.t === 'bajando' ? barraNueva() : null;
    if (p.t === 'cargando') denuncia = null;
    else denuncia ??= controlDenuncia(o.alDenunciar);
    raiz.replaceChildren(pantallaReceptor(p, o, denuncia ?? undefined, barra ?? undefined));
  };
}

const barraNueva = (): HTMLProgressElement => el('progress', { class: 'avance', 'aria-label': 'Avance de la descarga' });

/** Los pasos de un archivo necesitan todas las acciones; los demas, solo las dos de siempre. */
export function pantallaReceptor(p: Exclude<PasoR, PasoConArchivo>, o: AccionesTexto): HTMLElement;
export function pantallaReceptor(p: PasoR, o: AccionesReceptor, denuncia?: HTMLElement, barra?: HTMLProgressElement): HTMLElement;
export function pantallaReceptor(p: PasoR, o: AccionesTexto | AccionesReceptor, denuncia?: HTMLElement, barra?: HTMLProgressElement): HTMLElement {
  // la firma de arriba garantiza que en un paso de archivo estan todas
  const todas = o as AccionesReceptor;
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
    case 'bajando':
      return bajando(p, denuncia ?? controlDenuncia(todas.alDenunciar), barra ?? barraNueva());
    case 'archivo':
      return archivo(p, todas, denuncia ?? controlDenuncia(todas.alDenunciar));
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
      const otraVez = p.motivo === 'limite' || p.motivo === 'servidor';
      return el(
        'section',
        { class: 'botones' },
        el('h1', {}, titulo),
        el('p', { class: 'alerta' }, texto),
        otraVez ? reintentar() : null,
        p.motivo === 'archivo' || p.motivo === 'inesperado' ? (denuncia ?? controlDenuncia(todas.alDenunciar)) : null,
      );
    }
  }
}
