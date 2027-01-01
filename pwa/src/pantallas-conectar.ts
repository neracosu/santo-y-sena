// Conectar este telefono, en pasos y con palabras de quien no sabe de tecnica. Solo DOM con textContent.
// Sin estilos en linea (la CSP no los permite): todo por clases de estilo.css.
import { boton, cajaError, conHoja, el } from './dom.js';

const ORDEN = 'santo emparejar';

const paso = (n: number): HTMLElement => el('p', { class: 'eti' }, `Paso ${n} de 4`);

const volver = (texto: string, accion: () => void): HTMLElement => {
  const b = el('button', { type: 'button', class: 'volver' }, texto);
  b.addEventListener('click', accion);
  return b;
};

function pegarEnlace(alPegar: (enlace: string) => Promise<void>): HTMLElement {
  const err = cajaError();
  const campo = el('textarea', { class: 'campo-secreto', rows: '3', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  return el(
    'details',
    {},
    el('summary', {}, '¿Tienes el enlace de conexión? Pégalo aquí'),
    el(
      'div',
      { class: 'botones' },
      campo,
      err,
      boton(
        'Seguir',
        'btn btn-b',
        () => {
          const texto = campo.value.trim();
          // el enlace lleva un secreto: no se queda en el campo
          campo.value = '';
          return alPegar(texto);
        },
        err,
      ),
    ),
  );
}

export function pantallaAntesDeEmpezar(o: { alVolver: () => void; alPegar: ((enlace: string) => Promise<void>) | null }): HTMLElement {
  const err = cajaError();
  const copiar = boton(
    'Copiar',
    'btn btn-b',
    async () => {
      try {
        await navigator.clipboard.writeText(ORDEN);
      } catch {
        throw new Error('No se pudo copiar. Escríbela a mano en tu servidor.');
      }
      copiar.textContent = 'Copiado';
    },
    err,
  );
  return el(
    'section',
    { class: 'botones' },
    volver('‹ Volver', o.alVolver),
    el('h1', {}, 'Necesitas el código QR de tu servidor'),
    el(
      'div',
      { class: 'caja' },
      el('h2', {}, '¿Tú instalaste Santo y Seña?'),
      el('p', {}, 'En tu servidor escribe:'),
      el('p', { class: 'ruta' }, ORDEN),
      copiar,
      err,
      el('p', {}, 'Te pide tu frase secreta y te muestra el código QR.'),
    ),
    el('div', { class: 'caja' }, el('h2', {}, '¿Lo instaló otra persona?'), el('p', {}, 'Pídele que te muestre el código QR.')),
    el('p', { class: 'lede' }, 'Cuando lo tengas a la vista, escanéalo con la cámara de este teléfono.'),
    o.alPegar ? pegarEnlace(o.alPegar) : null,
  );
}

export function pantallaEnlaceInvalido(o: { alInicio: () => void }): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'Este enlace de conexión no sirve'),
    el('p', { class: 'lede' }, 'Está incompleto o ya se usó. Pide el código QR otra vez en tu servidor y escanéalo completo.'),
    boton('Ir al inicio', 'btn', o.alInicio),
  );
}

/** Paso 1. */
export function pantallaCrearLlave(o: { yaConectado: boolean; iphone: boolean; alCrear: () => Promise<void>; alCancelar: () => void }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    paso(1),
    el('h1', {}, 'Crea tu llave con la huella'),
    el(
      'p',
      { class: 'lede' },
      'Tu teléfono te va a pedir la huella o el bloqueo de pantalla. Con eso se crea la llave con la que vas a aprobar. Tu huella no sale de este teléfono.',
    ),
    o.iphone
      ? el(
          'div',
          { class: 'caja' },
          el('h2', {}, 'En iPhone, primero activa Google'),
          el(
            'ol',
            { class: 'pasos' },
            // en un solo span: cada hijo del li ocupa una celda de la rejilla
            el('li', {}, el('span', {}, 'Abre ', el('span', { class: 'ruta' }, 'Ajustes › Contraseñas › Opciones de contraseñas'), '.')),
            el('li', {}, 'Enciende Google (Chrome) como proveedor de contraseñas.'),
            el('li', {}, 'Vuelve aquí y toca «Crear mi llave».'),
          ),
        )
      : null,
    o.yaConectado ? el('p', { class: 'alerta' }, 'Este teléfono ya estaba conectado. Conectarlo de nuevo borra lo de antes.') : null,
    err,
    boton('Crear mi llave', 'btn', o.alCrear, err),
    el('div', { class: 'aparte' }, volver('Cancelar', o.alCancelar)),
  );
}

/** Paso 2. */
export function pantallaCodigo(o: { codigo: string; alCancelar: () => void }): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    paso(2),
    el('h1', {}, 'Escribe este código en tu servidor'),
    el('p', { class: 'lede' }, 'En la misma ventana donde salió el código QR.'),
    el('p', { class: 'codigo', 'aria-label': `Código ${o.codigo.split('').join(' ')}` }, o.codigo),
    el('p', { class: 'espera' }, 'Esperando a tu servidor…'),
    el('p', { class: 'nota' }, 'El código sirve una sola vez. Si no coincide con el de tu servidor, no se conecta nada.'),
    el(
      'div',
      { class: 'aparte' },
      conHoja({
        abrir: 'Cancelar',
        clase: 'volver',
        titulo: '¿Cancelar la conexión?',
        texto: 'Tendrás que pedir otro código QR en tu servidor.',
        si: 'Sí, cancelar',
        no: 'No',
        accion: o.alCancelar,
      }),
    ),
  );
}

/** Paso 3: solo si la respuesta del servidor llego cuando la app ya no tenia la huella del paso 1. */
export function pantallaConfirmar(o: { alTerminar: () => Promise<void>; alEmpezarDeNuevo: () => Promise<void> | void }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    paso(3),
    el('h1', {}, 'Confirma con tu huella'),
    el('p', { class: 'lede' }, 'Tu servidor aceptó el código. Pon tu huella una vez más para terminar de guardar tu llave.'),
    err,
    boton('Terminar con mi huella', 'btn', o.alTerminar, err),
    // la salida si la llave ya no sirve
    el(
      'div',
      { class: 'aparte' },
      conHoja({
        abrir: 'Empezar de nuevo',
        clase: 'btn btn-b',
        titulo: '¿Empezar de nuevo?',
        texto: 'Tendrás que pedir otro código QR en tu servidor.',
        si: 'Sí, empezar de nuevo',
        no: 'No',
        accion: o.alEmpezarDeNuevo,
      }),
    ),
  );
}

/** Paso 4: el permiso de avisos se pide despues del logro. */
export function pantallaDejarAvisar(o: { alActivar: () => Promise<void>; alAhoraNo: () => void }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    paso(4),
    el('h1', {}, 'Deja que te avisemos'),
    el(
      'p',
      { class: 'lede' },
      'Este teléfono ya puede aprobar. Cuando tu servidor pida algo, te llega un aviso. Sin avisos tendrás que abrir la app para ver si hay algo.',
    ),
    err,
    boton('Activar avisos', 'btn', o.alActivar, err),
    el('div', { class: 'aparte' }, boton('Ahora no', 'btn btn-b', o.alAhoraNo)),
  );
}

/** En iPhone, antes del paso 1: los avisos solo llegan a la app instalada, y ella no comparte nada con Safari. */
export function pantallaInstalarIphone(o: { alCopiar: () => Promise<void>; alSeguirSinInstalar: () => void }): HTMLElement {
  const err = cajaError();
  // el texto y su dibujo van juntos en una sola celda de la lista
  const conIcono = (texto: string, dibujo: string): HTMLElement =>
    el('li', {}, el('span', { class: 'con-icono' }, texto, el('img', { src: dibujo, alt: '' })));
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'En iPhone, primero instala la app'),
    el('p', { class: 'lede' }, 'En iPhone los avisos solo llegan a la app instalada.'),
    el(
      'ol',
      { class: 'pasos' },
      el('li', {}, 'Toca «Copiar el enlace de conexión», aquí abajo.'),
      conIcono('Toca Compartir', 'compartir.svg'),
      conIcono('Toca «Agregar a inicio»', 'agregar-a-inicio.svg'),
      el('li', {}, 'Abre Santo y Seña desde el icono nuevo, toca «Conectar este teléfono» y pega el enlace.'),
    ),
    el('p', { class: 'nota' }, 'El enlace sirve durante 10 minutos. ¿Ya tienes la app instalada? Copia el enlace y pégalo en ella.'),
    err,
    boton('Copiar el enlace de conexión', 'btn', o.alCopiar, err),
    el(
      'div',
      { class: 'aparte botones' },
      boton('Seguir sin instalar', 'btn btn-b', o.alSeguirSinInstalar),
      el('p', { class: 'nota' }, 'Podrás aprobar, pero no te llegarán avisos.'),
    ),
  );
}

/** En Android, con el telefono ya conectado y si el navegador lo permite. */
export function pantallaInstalarAndroid(o: { alInstalar: () => Promise<void>; alAhoraNo: () => void }): HTMLElement {
  const err = cajaError();
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'Instala la app'),
    el('p', { class: 'lede' }, 'Así la abres desde tu pantalla de inicio, como cualquier otra app.'),
    err,
    boton('Instalar en este teléfono', 'btn', o.alInstalar, err),
    el('div', { class: 'aparte' }, boton('Ahora no', 'btn btn-b', o.alAhoraNo)),
  );
}

export function pantallaConexionAMedias(o: { alEmpezarDeNuevo: () => void }): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'La conexión quedó a medias'),
    el('p', { class: 'lede' }, 'Si ya escribiste el código en tu servidor, espera aquí unos segundos. Si no, empieza de nuevo.'),
    el('p', { class: 'espera' }, 'Esperando a tu servidor…'),
    boton('Empezar de nuevo', 'btn btn-b', o.alEmpezarDeNuevo),
  );
}

export function pantallaConectado(o: { alSeguir: () => void }): HTMLElement {
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'Listo. Este teléfono ya aprueba.'),
    el('p', { class: 'lede' }, 'Cuando tu servidor pida algo, lo verás en Inicio con su detalle. Aprobar pide tu huella; decir que no, no.'),
    boton('Ir al inicio', 'btn', o.alSeguir),
  );
}
