// Pantallas del telefono (spec 4.1). Solo DOM con textContent: nada del agente se interpreta como HTML.
// Sin estilos en linea (la CSP no los permite): todo por clases de estilo.css.
import {
  FRASE_FIJA, FRASE_FIJA_OTRA, laPideOtraPersona, siApruebas, TEXTO_NO_APROBAR, TEXTO_NO_FUI_YO, textoCuando, type Resultado,
} from './aprobar.js';
import { detalleDe, textoQuien, textoSolicitud, vigencia, AVISO_ORIGEN } from './logica.js';
import { HOJA_CERRAR_BOVEDA } from './pantallas-inicio.js';
import type { EstadoRespuesta, Pendiente } from './telefono.js';
import { boton, cajaError, conHoja, el } from './dom.js';

export { boton, el } from './dom.js';

/**
 * Sabe si quien usa la pantalla ya toco algun campo (input o change burbujean hasta `raiz`). La app lo usa para no
 * repintar una vista con un formulario a medio escribir cuando llega un evento: repintar borraria lo escrito, y una
 * clave escrita no se guarda en ningun otro sitio. `limpiar` se llama al mostrar una vista nueva.
 */
export function vigilarEdicion(raiz: Pick<HTMLElement, 'addEventListener'>): { editado(): boolean; limpiar(): void } {
  let tocado = false;
  const marcar = (): void => {
    tocado = true;
  };
  raiz.addEventListener('input', marcar);
  raiz.addEventListener('change', marcar);
  return { editado: () => tocado, limpiar: () => void (tocado = false) };
}

// ---------- detalle y resultado ----------

const TEXTO_VENCIDA = 'Esta solicitud venció. Si todavía hace falta, hay que pedirla otra vez.';
const TEXTO_NO_ENTENDIDA = 'Este teléfono no sabe explicar lo que pide esta solicitud, así que no te deja aprobarla.';

const TEXTO_ENVIANDO = 'Enviando tu respuesta…';
export const TEXTO_REPETIR = 'No sabemos si tu respuesta llegó. Puedes enviarla otra vez.';
const TEXTO_SIN_SABER = 'Ya contestaste esta solicitud, pero no sabemos si tu respuesta llegó. Si todavía hace falta, hay que pedirla otra vez.';

// en estos la nota de textoSolicitud dice lo mismo que «Si apruebas» (tambien en quitar un sistema)
const NOTA_REPETIDA: ReadonlySet<string> = new Set(['persona', 'jornada', 'ruta-web']);

// al guardar un sistema, lo unico que se puede plegar. Lo que da acceso, el Id (decide que sistema se reemplaza) y
// cualquier rotulo nuevo quedan a la vista
const PLEGABLES: ReadonlySet<string> = new Set([
  'Plantilla', 'Ritmo máximo', 'Ruta de salida',
  'Campo del usuario', 'Campo de la clave', 'Botón', 'Campo del código del autenticador',
]);

// dice lo que pasaria al aprobar: en una vencida no va
const FILA_AL_APROBAR = 'Al aprobar';

type Filas = Array<[string, string]>;

export function repartirDetalle(lineas: Filas, pliega: boolean): { vista: Filas; plegadas: Filas } {
  const plegable = ([k]: [string, string]): boolean => pliega && PLEGABLES.has(k);
  return { vista: lineas.filter((l) => !plegable(l)), plegadas: lineas.filter(plegable) };
}

/** Rotulo encima y valor debajo, a todo el ancho: en dos columnas no cabe en un telefono angosto. */
function cuadro(filas: Filas, claseValor: (k: string) => string | null = () => null): HTMLElement {
  return el(
    'dl',
    { class: 'filas caja' },
    ...filas.map(([k, val]) => {
      const clase = claseValor(k);
      return el('div', { class: 'pila' }, el('dt', {}, k), el('dd', clase ? { class: clase } : {}, val));
    }),
  );
}

function seccionDetalle(s: Pendiente['solicitud'], lineas: Filas): HTMLElement | null {
  if (lineas.length === 0) return null;
  const { vista, plegadas } = repartirDetalle(lineas, s.tipo === 'sistema' && detalleDe(s).accion === 'guardar');
  // el codigo de quien quiere entrar se compara de viva voz: grande y monoespaciado
  const claseValor = (k: string): string | null => (s.tipo === 'persona' && k === 'Código' ? 'codigo' : null);
  return el(
    'div',
    { class: 'botones' },
    el('h2', {}, 'Detalle'),
    cuadro(vista, claseValor),
    plegadas.length > 0 ? el('details', {}, el('summary', {}, 'Ver el resto del detalle'), cuadro(plegadas, claseValor)) : null,
  );
}

export function pantallaDetalle(o: {
  p: Pendiente;
  ahora: number;
  /** con una respuesta ya en camino, o que no se sabe en que quedo, no se ofrece contestar; en `repetir-…`, solo lo mismo */
  respuesta: EstadoRespuesta;
  alAprobar: () => Promise<void>;
  alRechazar: () => Promise<void>;
  /** solo vencida: «Quitar de la lista» */
  alQuitar: () => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const s = o.p.solicitud;
  const t = textoSolicitud(s);
  const { viva } = vigencia(s, o.ahora);
  const err = cajaError();
  const volver = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  volver.addEventListener('click', o.alVolver);
  const pasa = siApruebas(s);
  const otra = laPideOtraPersona(s);
  const enviando = o.respuesta === 'enviando';
  const abierta = viva && o.respuesta === 'ninguna';
  const aprobable = viva && t.entendida && (abierta || o.respuesta === 'repetir-aprobar');
  const rechazable = abierta || (viva && o.respuesta === 'repetir-rechazar');
  const repite = viva && (o.respuesta === 'repetir-aprobar' || o.respuesta === 'repetir-rechazar');
  // vencida, contestada o a repetir el rechazo: nada de lo que hable de aprobarla
  const hablaDeAprobar = abierta || aprobable;
  const conNota = hablaDeAprobar && !NOTA_REPETIDA.has(s.tipo) && !(s.tipo === 'sistema' && detalleDe(s).accion === 'quitar');
  const filas: Filas = [
    ['Quién lo pide', textoQuien(s.quien)],
    ['Cuándo', textoCuando(s, o.ahora)],
  ];
  if (hablaDeAprobar && pasa !== null) filas.push(['Si apruebas', pasa]);
  const aviso = el('p', { class: 'nota', role: 'status' }, TEXTO_ENVIANDO);
  aviso.hidden = !enviando;
  // con una respuesta en marcha la otra queda apagada; si falla, vuelven las dos
  const aprobar: HTMLButtonElement | null = aprobable ? boton('Aprobar con mi huella', 'btn', () => contestar(rechazar, o.alAprobar), err) : null;
  const rechazar: HTMLButtonElement | null = rechazable
    ? boton(otra ? TEXTO_NO_APROBAR : TEXTO_NO_FUI_YO, aprobable ? 'btn btn-b' : 'btn', () => contestar(aprobar, o.alRechazar), err)
    : null;
  const contestar = async (laOtra: HTMLButtonElement | null, accion: () => Promise<void>): Promise<void> => {
    if (laOtra) laOtra.disabled = true;
    aviso.hidden = false;
    try {
      await accion();
    } finally {
      if (laOtra) laOtra.disabled = false;
      aviso.hidden = true;
    }
  };
  return el(
    'section',
    { class: 'botones' },
    volver,
    el('h1', { class: 'corta' }, t.titulo),
    cuadro(filas),
    el('p', { class: 'nota' }, AVISO_ORIGEN),
    t.nota && conNota ? el('p', { class: 'aviso' }, t.nota) : null,
    seccionDetalle(s, hablaDeAprobar ? t.lineas : t.lineas.filter(([k]) => k !== FILA_AL_APROBAR)),
    aprobable && rechazable ? el('p', { class: 'lede' }, otra ? FRASE_FIJA_OTRA : FRASE_FIJA) : null,
    viva || enviando ? null : el('p', { class: 'alerta' }, TEXTO_VENCIDA),
    viva && o.respuesta === 'sin-saber' ? el('p', { class: 'alerta' }, TEXTO_SIN_SABER) : null,
    abierta && !t.entendida ? el('p', { class: 'alerta' }, TEXTO_NO_ENTENDIDA) : null,
    repite ? el('p', { class: 'alerta' }, TEXTO_REPETIR) : null,
    err,
    aviso,
    aprobar,
    rechazar ? el('div', { class: 'aparte' }, rechazar) : null,
    viva || enviando ? null : boton('Quitar de la lista', 'btn', o.alQuitar, err),
  );
}

export function pantallaResultado(o: { r: Resultado; alListo: () => void; alCerrar: (() => Promise<void>) | null }): HTMLElement {
  const { r, alCerrar } = o;
  return el(
    'section',
    { class: 'botones' },
    el('h1', { class: 'corta' }, r.titulo),
    el('p', { class: 'lede corta' }, r.texto),
    boton('Listo', 'btn', o.alListo),
    r.t === 'rechazada' && r.ofreceCerrar && alCerrar
      ? el(
          'div',
          { class: 'aparte' },
          conHoja({
            ...HOJA_CERRAR_BOVEDA,
            clase: 'btn btn-b',
            accion: async () => {
              await alCerrar();
              o.alListo();
            },
          }),
        )
      : null,
  );
}

// ---------- clave nueva ----------

export function pantallaGenerada(o: {
  alMostrar: () => Promise<string>;
  alOlvidar: () => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const volver = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  volver.addEventListener('click', o.alVolver);
  const lugar = el('div', { class: 'botones' });
  const mostrar = boton(
    'Mostrar con mi huella',
    'btn',
    async () => {
      const clave = await o.alMostrar();
      const copiar = boton(
        'Copiar',
        'btn btn-b',
        async () => {
          try {
            await navigator.clipboard.writeText(clave);
          } catch {
            throw new Error('No se pudo copiar. Mantén pulsada la clave para copiarla a mano.');
          }
          copiar.textContent = 'Copiada';
        },
        err,
      );
      lugar.replaceChildren(el('p', { class: 'secreto' }, clave), copiar);
      mostrar.hidden = true;
    },
    err,
  );
  return el(
    'section',
    { class: 'botones' },
    volver,
    el('p', { class: 'eti' }, 'Clave nueva'),
    el('h1', {}, 'Una clave nueva solo para ti'),
    el('p', { class: 'lede' }, 'Llegó cifrada para este teléfono. A la IA solo le llegó el nombre, nunca la clave.'),
    err,
    lugar,
    mostrar,
    conHoja(
      {
        abrir: 'Borrarla de este teléfono',
        clase: 'btn btn-r',
        titulo: '¿Borrar esta clave del teléfono?',
        texto: 'No se puede volver a ver. Cópiala antes si la necesitas.',
        si: 'Sí, borrar',
        no: 'No',
        accion: o.alOlvidar,
      },
      err,
    ),
  );
}

// ---------- avisos breves ----------

let temporizador: ReturnType<typeof setTimeout> | undefined;
let breve: HTMLElement | undefined;
let fijo: HTMLElement | undefined;

export function avisar(texto: string): void {
  breve?.remove();
  const t = el('div', { class: 'toast', role: 'status' }, texto);
  breve = t;
  document.body.append(t);
  clearTimeout(temporizador);
  temporizador = setTimeout(() => t.remove(), 4000);
}

/** La causa casi siempre es la falta de espacio, pero el navegador no siempre lo dice. */
export const TEXTO_NO_GUARDADO =
  'Se perdió un mensaje de tu servidor porque este teléfono no pudo guardarlo. Suele ser por falta de espacio: borra fotos o apps que no uses. Si esperabas una solicitud o una clave, pídela otra vez.';

/** Uno que la persona tiene que ver: queda arriba, en cualquier pantalla, hasta que lo cierra. Los breves no lo tapan. */
export function avisarFijo(texto: string): void {
  fijo?.remove();
  const t: HTMLElement = el('div', { class: 'toast fijo', role: 'alert' }, el('p', {}, texto), boton('Entendido', 'btn btn-b btn-chico', () => t.remove()));
  fijo = t;
  document.body.append(t);
}
