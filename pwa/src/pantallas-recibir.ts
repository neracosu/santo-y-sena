// La pagina de quien recibe un enlace (/i/<id>): una pantalla por paso. Solo DOM con textContent; el secreto nunca
// va en un atributo y llega oculto. Un archivo recibido no se muestra ni se abre aqui: solo se guarda.
import { nombreSeguro } from '@santo-y-sena/nucleo/enlaces';
import { boton, cajaError, el } from './dom.js';
import { neutralizar } from './logica.js';
import type { PasoR } from './recibir-logica.js';
import { MENSAJE_PEDIR_OTRO, textoTamano, TRES_PASOS } from './textos-enlace.js';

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

/** Lo que dice cada pantalla de «no se pudo» y que se puede hacer en ella. */
type NoSePudo = { titulo: string; que: string; hacer: string } & Salida;
/** O se pide otro enlace o se reintenta, nunca las dos cosas: el boton destacado es uno solo. */
type Salida = { pedirOtro: true; reintentar: false; reportar: boolean } | { pedirOtro: false; reintentar: true; reportar: false };

const PEDIR = { pedirOtro: true, reintentar: false, reportar: false } as const;
const REINTENTAR = { pedirOtro: false, reintentar: true, reportar: false } as const;
const PEDIR_O_REPORTAR = { pedirOtro: true, reintentar: false, reportar: true } as const;

type PasoFallido = Extract<PasoR, { t: 'invalido' | 'no-disponible' | 'ajeno' | 'ocupado' | 'rechazado' }>['t'];

const TEXTO_NO_SE_PUDO: Record<PasoFallido, NoSePudo> = {
  invalido: { titulo: 'Este enlace está incompleto', que: 'Le falta una parte: suele pasar al copiarlo a medias.', hacer: 'Pídele a quien te lo mandó que te lo mande otra vez, completo.', ...PEDIR },
  'no-disponible': { titulo: 'Este enlace ya no sirve', que: 'Puede que haya vencido, que lo hayan anulado o que ya se haya abierto una vez.', hacer: 'Si todavía lo necesitas, pide uno nuevo.', ...PEDIR },
  ajeno: { titulo: 'Este enlace no se puede abrir', que: 'No pudimos comprobar que viene de quien lo creó, así que no se pidió ni se mostró nada.', hacer: 'Pide uno nuevo.', ...PEDIR },
  ocupado: { titulo: 'Este enlace ya se está abriendo en otro lado', que: 'Solo se puede abrir en un aparato a la vez.', hacer: 'Si todavía tienes abierta la primera página, sigue en esa. Si no, llama a quien te lo mandó: desde su teléfono puede dejarte abrirlo otra vez. Después toca «Intentar de nuevo».', ...REINTENTAR },
  rechazado: { titulo: 'No te lo entregaron', que: 'Quien te lo mandó no aprobó esta vez.', hacer: 'Llámalo y vuelve a intentar: saldrá un código nuevo.', ...REINTENTAR },
};

const NO_ABRIO_ENLACE = 'No se pudo abrir el enlace';
const NO_ABRIO_ARCHIVO = 'No se pudo abrir el archivo';

const TEXTO_FALLO: Record<Extract<PasoR, { t: 'fallo' }>['motivo'], NoSePudo> = {
  limite: { titulo: 'Demasiados intentos', que: 'Hubo demasiados intentos desde tu conexión.', hacer: 'Espera un minuto y vuelve a intentar.', ...REINTENTAR },
  servidor: { titulo: NO_ABRIO_ENLACE, que: 'Algo falló de nuestro lado.', hacer: 'Vuelve a intentar en un rato.', ...REINTENTAR },
  aprobacion: { titulo: NO_ABRIO_ENLACE, que: 'La aprobación que llegó no era válida, así que no se abrió nada.', hacer: 'Pide uno nuevo.', ...PEDIR },
  archivo: { titulo: NO_ABRIO_ARCHIVO, que: 'El archivo no coincide con el que te mandaron. No se guardó nada.', hacer: 'Pide que te lo manden de nuevo.', ...PEDIR_O_REPORTAR },
  memoria: { titulo: NO_ABRIO_ARCHIVO, que: 'Este aparato no tiene memoria suficiente para un archivo de este tamaño.', hacer: 'Pide uno nuevo y ábrelo en una computadora.', ...PEDIR },
  inesperado: { titulo: NO_ABRIO_ARCHIVO, que: 'Algo falló en este aparato.', hacer: 'Pide que te lo manden de nuevo.', ...PEDIR_O_REPORTAR },
};

export const TEXTO_POR_RESPALDO = 'Lo aprobó un compañero de quien te lo mandó.';
export const TEXTO_ES_INVITACION = 'Es una invitación a un equipo de Santo y Seña. Cópiala, abre la app en tu teléfono, entra en «Más», toca «Crear un equipo o unirme a uno» y pégala en «La invitación».';
/** Como empieza una invitacion a un equipo (especificacion, «Alta de un miembro»). */
const RE_INVITACION = /^sys-equipo\.1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const TEXTO_SIN_INSTALAR = 'No tienes que instalar nada ni crear una cuenta. Nunca te vamos a pedir una contraseña.';
const TEXTO_NO_CONOCES = '¿No sabes quién te lo mandó? No sigas.';
const TEXTO_TARDA = '¿Tarda? Escríbele o llámalo y dile que ya abriste el enlace.';
const TEXTO_SI_TARDA = '¿Sigue así? Revisa tu conexión y recarga la página. Si no abre, pídele a quien te lo mandó un enlace nuevo.';
const TITULO_RECIBIDO = 'Esto es lo que te mandaron';
const TEXTO_GUARDALO = 'Guárdalo ahora: al cerrar esta página ya no se puede volver a abrir.';
export const TEXTO_BORRADO = 'Ya no queda copia en ningún otro lado.';
export const TEXTO_NO_CERRAR = 'No cierres esta página.';
export const TEXTO_SIN_REVISAR = 'No podemos revisar este archivo. Ábrelo solo si confías en quien te lo mandó.';

const avisoBorrado = (borrado: boolean): HTMLElement =>
  borrado
    ? el('p', { class: 'bien' }, TEXTO_BORRADO)
    : el('p', { class: 'aviso' }, 'Todavía estamos borrando la copia. Si cierras esta página no podrás volver a verlo.');

const avisoRespaldo = (porRespaldo: boolean): HTMLElement | null => (porRespaldo ? el('p', { class: 'aviso por-respaldo' }, TEXTO_POR_RESPALDO) : null);

/** Donde va el aviso del borrado en cada pantalla: al confirmarse se cambia solo eso, sin repintar lo destapado. */
const lugaresBorrado = new WeakMap<HTMLElement, HTMLElement>();

function conBorrado(borrado: boolean, antes: Array<HTMLElement | null>, despues: HTMLElement | null = null): HTMLElement {
  const lugar = el('div', {}, avisoBorrado(borrado));
  const seccion = el('section', { class: 'botones' }, ...antes, lugar, despues);
  lugaresBorrado.set(seccion, lugar);
  return seccion;
}

/** Los tres puntos de arriba: en cual de los tres pasos va la persona. */
function indicador(paso: 1 | 2 | 3, texto = `Paso ${paso} de 3`): HTMLElement {
  const puntos = [1, 2, 3].map((n) => el('li', n <= paso ? { class: 'hecho' } : {}));
  return el(
    'div',
    { class: 'indicador' },
    // los puntos son solo para la vista: al lector de pantalla le basta el texto
    el('ol', { class: 'pasos-recibir', 'aria-hidden': 'true' }, ...puntos),
    el('p', { class: 'eti paso-texto' }, texto),
  );
}

const listo = (): HTMLElement => indicador(3, 'Listo');
const guardalo = (): HTMLElement => el('p', { class: 'alerta' }, TEXTO_GUARDALO);

/** La misma que trae escrita recibir.html: al arrancar el programa no salta nada. */
const presentacion = (): HTMLElement =>
  el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'Alguien te mandó algo privado'),
    el('p', { class: 'lede' }, 'Para que solo tú lo veas, se abre en tres pasos:'),
    el('ol', { class: 'pasos' }, ...TRES_PASOS.map((t) => el('li', {}, t))),
    el('p', { class: 'nota' }, TEXTO_SIN_INSTALAR),
    el('p', { class: 'aviso' }, TEXTO_NO_CONOCES),
    el('p', { class: 'espera abriendo' }, 'Abriendo…'),
    // la muestra la hoja de estilos a los 15 s: sirve aunque este programa no llegue a cargar
    el('p', { class: 'nota si-tarda' }, TEXTO_SI_TARDA),
  );

/** La presentacion se ve un instante: lo que tranquiliza se repite mientras la persona espera. */
const tranquilidad = (): HTMLElement[] => [el('p', { class: 'nota' }, TEXTO_SIN_INSTALAR), el('p', { class: 'nota' }, TEXTO_NO_CONOCES)];

function abierto(secreto: string, borrado: boolean, porRespaldo: boolean, o: AccionesTexto): HTMLElement {
  const err = cajaError();
  const lugar = el('p', { class: 'secreto secreto-recibido', 'aria-live': 'polite' }, '••••••••');
  let visible = false;
  const ver = boton('Ver', 'btn btn-b', () => {
    visible = !visible;
    lugar.textContent = visible ? secreto : '••••••••';
    ver.textContent = visible ? 'Ocultar' : 'Ver';
  });
  const copiar = boton(
    'Copiar clave',
    'btn',
    async () => {
      await o.alCopiar(secreto);
      copiar.textContent = 'Copiado';
    },
    err,
  );
  // sin «Reportar este enlace»: S solo admite reportar los que traen un archivo (especificacion, 19.8)
  return conBorrado(
    borrado,
    [
      listo(),
      el('h1', {}, TITULO_RECIBIDO),
      guardalo(),
      avisoRespaldo(porRespaldo),
      RE_INVITACION.test(secreto.trim()) ? el('p', { class: 'aviso es-invitacion' }, TEXTO_ES_INVITACION) : null,
      lugar,
      ver,
      copiar,
      err,
    ],
  );
}

/** «Reportar este enlace»: abre un campo de motivo; al enviarse queda solo el resultado. */
function controlDenuncia(alDenunciar: AccionesReceptor['alDenunciar']): HTMLElement {
  const err = cajaError();
  const motivo = el('textarea', { maxlength: '500' });
  const caja = el('div', { class: 'denuncia aparte' });
  const abrir = (si: boolean): void => {
    formulario.hidden = !si;
    entrada.hidden = si;
  };
  const entrada = el(
    'div',
    { class: 'denuncia-entrada' },
    el('p', { class: 'mut' }, '¿No esperabas esto?'),
    boton('Reportar este enlace', 'volver', () => abrir(true)),
  );
  const enviar = boton(
    'Enviar el reporte',
    'btn btn-r',
    async () => {
      if (!(await alDenunciar(motivo.value))) throw new Error('No se pudo enviar el reporte. Vuelve a intentar.');
      caja.replaceChildren(el('p', { class: 'bien', role: 'status' }, 'Gracias. Recibimos tu reporte.'));
    },
    err,
  );
  const formulario = el(
    'div',
    { class: 'denuncia-formulario' },
    el('label', { class: 'campo' }, el('span', {}, 'Cuéntanos qué pasó (opcional)'), motivo),
    err,
    enviar,
    boton('Cancelar', 'btn btn-b', () => abrir(false)),
  );
  abrir(false);
  caja.append(entrada, formulario);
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
    : el('figure', { class: 'mensaje-remitente' }, el('figcaption', {}, 'Mensaje de quien te lo mandó'), el('blockquote', { class: 'nota-archivo' }, nota));

/** La barra de la descarga y su porcentaje, que se mueven juntos sin repintar la pantalla. */
interface Avance { barra: HTMLProgressElement; porcentaje: HTMLElement }

const avanceNuevo = (): Avance => ({
  barra: el('progress', { class: 'avance', 'aria-label': 'Avance de la descarga' }),
  // la barra ya lo dice a los lectores de pantalla: sin esto, cada trozo se anunciaria dos veces
  porcentaje: el('p', { class: 'porcentaje', 'aria-hidden': 'true' }),
});

function moverAvance(a: Avance, p: PasoBajando): void {
  a.barra.setAttribute('max', String(p.total));
  a.barra.setAttribute('value', String(p.hechos));
  a.porcentaje.textContent = `${p.total > 0 ? Math.floor((p.hechos * 100) / p.total) : 0} %`;
}

function bajando(p: PasoBajando, denuncia: HTMLElement, avance: Avance): HTMLElement {
  moverAvance(avance, p);
  return el(
    'section',
    { class: 'botones' },
    indicador(3),
    el('h1', {}, 'Bajando tu archivo…'),
    avisoRespaldo(p.porRespaldo),
    ficha(p),
    avance.barra,
    avance.porcentaje,
    el('p', { class: 'aviso' }, TEXTO_NO_CERRAR),
    notaDe(p.nota),
    denuncia,
  );
}

function archivo(p: PasoArchivo, o: AccionesReceptor, denuncia: HTMLElement): HTMLElement {
  const err = cajaError();
  const copiar = boton(
    'Copiar mensaje',
    'btn btn-b',
    async () => {
      try {
        await o.alCopiar(p.nota);
      } catch {
        throw new Error('No se pudo copiar. Selecciona el mensaje y cópialo a mano.');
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
      throw new Error('No se pudo guardar el archivo en este aparato.');
    }
  };
  return conBorrado(
    p.borrado,
    [
      listo(),
      el('h1', {}, TITULO_RECIBIDO),
      guardalo(),
      avisoRespaldo(p.porRespaldo),
      ficha(p),
      el('p', { class: 'aviso' }, TEXTO_SIN_REVISAR),
      boton('Guardar archivo', 'btn', guardar, errGuardar),
      errGuardar,
      notaDe(p.nota),
      p.nota === '' ? null : copiar,
      err,
    ],
    denuncia,
  );
}

/** Para pedir otro enlace sin tener que pensar que escribir. Si el navegador no deja copiar, queda a la vista. */
function pedirOtro(alCopiar: AccionesReceptor['alCopiar']): HTMLElement[] {
  const err = cajaError();
  const aMano = el('p', { class: 'mensaje-a-mano' }, MENSAJE_PEDIR_OTRO);
  aMano.hidden = true;
  const copiar = boton(
    'Copiar mensaje para pedir otro enlace',
    'btn',
    async () => {
      try {
        await alCopiar(MENSAJE_PEDIR_OTRO);
      } catch {
        aMano.hidden = false;
        throw new Error('No se pudo copiar. Selecciona el mensaje y cópialo a mano.');
      }
      copiar.textContent = 'Copiado. Pégalo en el chat con quien te lo mandó.';
    },
    err,
  );
  return [copiar, err, aMano];
}

/** Todas las pantallas de error: que paso, por que, que hacer y como. Un solo boton destacado. */
function noSePudo(s: NoSePudo, o: AccionesTexto, denuncia: () => HTMLElement): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, s.titulo),
    el('p', { class: 'lede' }, s.que),
    el('p', {}, s.hacer),
    s.reintentar ? boton('Intentar de nuevo', 'btn', o.alReintentar) : null,
    ...(s.pedirOtro ? pedirOtro(o.alCopiar) : []),
    s.reportar ? denuncia() : null,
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

/** Lo que se espera el reto antes de sugerir que se le escriba a quien envia. */
const PLAZO_TARDA_MS = 30_000;

export interface Reloj {
  poner: (f: () => void, ms: number) => unknown;
  quitar: (t: unknown) => void;
}

// envueltos: llamados como metodos de otro objeto, el navegador los rechaza
const RELOJ: Reloj = {
  poner: (f, ms) => setTimeout(f, ms),
  quitar: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** Se mete sin rehacer la pantalla (<main> es aria-live y lo anunciaria todo otra vez), antes de las notas de confianza. */
function avisarQueTarda(seccion: HTMLElement): void {
  const primeraNota = Array.from(seccion.children).find((h) => h.getAttribute('class') === 'nota') ?? null;
  seccion.insertBefore(el('p', { class: 'aviso' }, TEXTO_TARDA), primeraNota);
}

/**
 * Pinta cada paso en `raiz`. Mientras baja el archivo solo mueve la barra; al confirmarse el borrado solo cambia ese
 * aviso (lo destapado sigue a la vista), y el reporte a medio escribir pasa de una pantalla a la siguiente.
 */
export function pintorReceptor(raiz: HTMLElement, o: AccionesReceptor, reloj: Reloj = RELOJ): (p: PasoR) => void {
  let denuncia: HTMLElement | null = null;
  let avance: Avance | null = null;
  let antes: PasoR | null = null;
  let pantalla: HTMLElement | null = null;
  let espera: { t: unknown } | null = null;
  return (p) => {
    const previo = antes;
    antes = p;
    if (p.t === 'bajando' && avance) return moverAvance(avance, p);
    if (p.t === 'esperando' && espera) return;
    if (espera) {
      reloj.quitar(espera.t);
      espera = null;
    }
    const mismo =
      (p.t === 'abierto' && previo?.t === 'abierto' && previo.secreto === p.secreto) || (p.t === 'archivo' && previo?.t === 'archivo');
    const lugar = mismo && pantalla ? lugaresBorrado.get(pantalla) : undefined;
    if (lugar) return lugar.replaceChildren(avisoBorrado((p as { borrado: boolean }).borrado));
    avance = p.t === 'bajando' ? avanceNuevo() : null;
    if (p.t === 'cargando') denuncia = null;
    else denuncia ??= controlDenuncia(o.alDenunciar);
    const seccion = pantallaReceptor(p, o, denuncia ?? undefined, avance ?? undefined);
    pantalla = seccion;
    raiz.replaceChildren(seccion);
    if (p.t === 'esperando') espera = { t: reloj.poner(() => avisarQueTarda(seccion), PLAZO_TARDA_MS) };
  };
}

/** Los pasos de un archivo necesitan todas las acciones; los demas, solo las dos de siempre. */
export function pantallaReceptor(p: Exclude<PasoR, PasoConArchivo>, o: AccionesTexto): HTMLElement;
export function pantallaReceptor(p: PasoR, o: AccionesReceptor, denuncia?: HTMLElement, avance?: Avance): HTMLElement;
export function pantallaReceptor(p: PasoR, o: AccionesTexto | AccionesReceptor, denuncia?: HTMLElement, avance?: Avance): HTMLElement {
  // la firma de arriba garantiza que en un paso de archivo estan todas
  const todas = o as AccionesReceptor;
  const reporte = (): HTMLElement => denuncia ?? controlDenuncia(todas.alDenunciar);
  switch (p.t) {
    case 'cargando':
      return presentacion();
    case 'invalido':
    case 'no-disponible':
    case 'ajeno':
    case 'ocupado':
    case 'rechazado':
      return noSePudo(TEXTO_NO_SE_PUDO[p.t], o, reporte);
    case 'esperando':
      return el(
        'section',
        { class: 'botones' },
        indicador(1),
        el('h1', {}, 'Estamos avisándole a quien te lo mandó'),
        el('p', { class: 'lede' }, 'En unos segundos te sale un código de 4 números. No cierres esta página.'),
        ...tranquilidad(),
      );
    case 'codigo':
      return el(
        'section',
        { class: 'botones' },
        indicador(2),
        el('h1', {}, 'Llama a quien te lo mandó y díctale este código'),
        el('p', { class: 'codigo', 'aria-label': `Código ${p.codigo.split('').join(' ')}` }, p.codigo),
        el('p', { class: 'lede' }, 'Así sabe que eres tú quien lo va a abrir. Díctaselo de viva voz: no lo mandes por chat.'),
        el('p', { class: 'espera' }, 'Cuando lo escriba en su teléfono, aquí aparece lo que te mandó.'),
        el('p', { class: 'nota' }, '¿No contesta? Deja esta página abierta e inténtalo más tarde.'),
        ...tranquilidad(),
      );
    case 'abierto':
      return abierto(p.secreto, p.borrado, p.porRespaldo, o);
    case 'bajando':
      return bajando(p, reporte(), avance ?? avanceNuevo());
    case 'archivo':
      return archivo(p, todas, reporte());
    case 'fallo':
      return noSePudo(TEXTO_FALLO[p.motivo], o, reporte);
  }
}
