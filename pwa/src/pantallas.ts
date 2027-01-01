// Pantallas del telefono (spec 4.1). Solo DOM con textContent: nada del agente se interpreta como HTML.
// Sin estilos en linea (la CSP no los permite): todo por clases de estilo.css.
import {
  FRASE_FIJA, FRASE_FIJA_OTRA, laPideOtraPersona, siApruebas, TEXTO_NO_APROBAR, TEXTO_NO_FUI_YO, textoCuando, type Resultado,
} from './aprobar.js';
import { detalleDe, textoQuien, textoSolicitud, vigencia, AVISO_ORIGEN } from './logica.js';
import { HOJA_CERRAR_BOVEDA } from './pantallas-inicio.js';
import type { Pendiente } from './telefono.js';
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

// ---------- emparejar ----------

export function pantallaSinEnlace(alVolver: () => void): HTMLElement {
  const volver = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  volver.addEventListener('click', alVolver);
  return el(
    'section',
    {},
    volver,
    el('p', { class: 'eti' }, 'Teléfono aprobador'),
    el('h1', {}, 'Este teléfono todavía no está emparejado'),
    el(
      'ol',
      { class: 'pasos' },
      el('li', {}, 'En la terminal del servidor corre ', el('span', { class: 'ruta' }, 'santo emparejar'), ' y escribe tu frase.'),
      el('li', {}, 'Escanea con este teléfono el código QR que aparece, o abre aquí el enlace que muestra.'),
      el('li', {}, 'Sigue los pasos: crearás una llave con tu huella y verás un código de 6 dígitos.'),
    ),
  );
}

export function pantallaEnlaceInvalido(): HTMLElement {
  return el(
    'section',
    {},
    el('h1', {}, 'Este enlace no es válido'),
    el('p', { class: 'lede' }, 'Vuelve a correr santo emparejar en la terminal y abre el enlace nuevo, completo, en este teléfono.'),
  );
}

export function pantallaEmparejar(o: { yaEmparejado: boolean; iphone: boolean; alCrear: () => Promise<void> }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Emparejar'),
    el('h1', {}, 'Este teléfono va a aprobar lo que pida tu servidor'),
    el(
      'p',
      { class: 'lede' },
      'Vas a crear una llave de acceso (passkey) para Santo y Seña. La protege tu huella o el bloqueo de pantalla, y se guarda en el Gestor de contraseñas de Google.',
    ),
    o.iphone
      ? el(
          'div',
          { class: 'caja' },
          el('h2', {}, 'En iPhone, primero activa Google'),
          el(
            'ol',
            { class: 'pasos' },
            el('li', {}, 'Abre ', el('span', { class: 'ruta' }, 'Ajustes › Contraseñas › Opciones de contraseñas'), '.'),
            el('li', {}, 'Enciende Google (Chrome) como proveedor de contraseñas.'),
            el('li', {}, 'Vuelve aquí y toca «Crear la llave».'),
          ),
        )
      : el('div', { class: 'aviso' }, 'En Android, el Gestor de contraseñas de Google ya es el de siempre: no tienes que cambiar nada.'),
    el(
      'div',
      { class: 'caja' },
      el('h2', {}, 'Qué va a pasar'),
      el(
        'ol',
        { class: 'pasos' },
        el('li', {}, 'El teléfono te pide la huella para crear la llave.'),
        el('li', {}, 'Aparece un código de 6 dígitos: lo escribes en la terminal.'),
        el('li', {}, 'Listo. Desde entonces, cada aprobación cuesta una huella.'),
      ),
    ),
    o.yaEmparejado ? el('p', { class: 'alerta' }, 'Este teléfono ya estaba emparejado. Emparejar de nuevo borra lo de antes.') : null,
    err,
    boton('Crear la llave', 'btn', o.alCrear, err),
  );
}

export function pantallaCodigo(codigo: string): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Emparejar'),
    el('h1', {}, 'Escribe este código en la terminal donde corriste santo emparejar'),
    el('p', { class: 'codigo', 'aria-label': `Código ${codigo.split('').join(' ')}` }, codigo),
    el('p', { class: 'espera' }, 'Esperando la confirmación de la terminal…'),
    el('p', { class: 'nota' }, 'Si el código no coincide con el de la terminal, no se empareja nada: vuelve a empezar.'),
  );
}

export function pantallaFaltaHuella(alTerminar: () => Promise<void>): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Emparejar'),
    el('h1', {}, 'Falta un paso'),
    el('p', { class: 'lede' }, 'La terminal confirmó el código. Pon tu huella una vez más para guardar la pieza de este teléfono.'),
    err,
    boton('Terminar con mi huella', 'btn', alTerminar, err),
  );
}

export function pantallaEmparejado(o: { avisos: boolean; alAvisos: () => Promise<void>; alSeguir: () => void }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('p', { class: 'eti' }, 'Emparejado'),
    el('h1', {}, 'Listo: este teléfono ya aprueba'),
    el('p', { class: 'lede' }, 'Cuando tu servidor pida algo, lo verás aquí con el detalle. Aprobar cuesta una huella; rechazar, no.'),
    o.avisos ? el('p', { class: 'aviso' }, 'Activa los avisos para enterarte sin abrir la app. En iPhone, los avisos funcionan solo si agregaste esta página a la pantalla de inicio.') : null,
    err,
    o.avisos ? boton('Activar avisos', 'btn', o.alAvisos, err) : null,
    boton('Ir al inicio', o.avisos ? 'btn btn-b' : 'btn', o.alSeguir),
  );
}

// ---------- detalle y resultado ----------

const TEXTO_VENCIDA = 'Esta solicitud venció. Si todavía hace falta, hay que pedirla otra vez.';
const TEXTO_NO_ENTENDIDA = 'Este teléfono no sabe explicar lo que pide esta solicitud, así que no te deja aprobarla.';

// en estos la nota de textoSolicitud dice lo mismo que «Si apruebas» (tambien en quitar un sistema)
const NOTA_REPETIDA: ReadonlySet<string> = new Set(['persona', 'jornada', 'ruta-web']);

// al guardar un sistema, lo unico que se puede plegar. Lo que da acceso, y cualquier rotulo nuevo, queda a la vista
const PLEGABLES: ReadonlySet<string> = new Set([
  'Id', 'Plantilla', 'Rutas sensibles', 'Ritmo máximo', 'Ruta de salida',
  'Campo del usuario', 'Campo de la clave', 'Botón', 'Campo del código del autenticador',
]);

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
  const aprobable = viva && t.entendida;
  // vencida ya no se puede aprobar: nada de lo que hable de aprobarla
  const conNota = viva && !NOTA_REPETIDA.has(s.tipo) && !(s.tipo === 'sistema' && detalleDe(s).accion === 'quitar');
  const filas: Filas = [
    ['Quién lo pide', textoQuien(s.quien)],
    ['Cuándo', textoCuando(s, o.ahora)],
  ];
  if (viva && pasa !== null) filas.push(['Si apruebas', pasa]);
  return el(
    'section',
    { class: 'botones' },
    volver,
    el('h1', { class: 'corta' }, t.titulo),
    cuadro(filas),
    el('p', { class: 'nota' }, AVISO_ORIGEN),
    t.nota && conNota ? el('p', { class: 'aviso' }, t.nota) : null,
    seccionDetalle(s, t.lineas),
    aprobable ? el('p', { class: 'lede' }, otra ? FRASE_FIJA_OTRA : FRASE_FIJA) : null,
    viva ? null : el('p', { class: 'alerta' }, TEXTO_VENCIDA),
    viva && !t.entendida ? el('p', { class: 'alerta' }, TEXTO_NO_ENTENDIDA) : null,
    err,
    aprobable ? boton('Aprobar con mi huella', 'btn', o.alAprobar, err) : null,
    viva
      ? el('div', { class: 'aparte' }, boton(otra ? TEXTO_NO_APROBAR : TEXTO_NO_FUI_YO, aprobable ? 'btn btn-b' : 'btn', o.alRechazar, err))
      : boton('Quitar de la lista', 'btn', o.alQuitar, err),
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

export function avisar(texto: string): void {
  document.querySelector('.toast')?.remove();
  const t = el('div', { class: 'toast', role: 'status' }, texto);
  document.body.append(t);
  clearTimeout(temporizador);
  temporizador = setTimeout(() => t.remove(), 4000);
}
