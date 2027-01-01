// Pantallas de quien envia una clave por un enlace (fase 2). Solo DOM con textContent y clases de estilo.css.
// El secreto solo vive en el campo mientras se escribe: nunca en un atributo, y el campo se vacia al crear.
import { MAX_NOTA_SOBRE, planDeTrozos } from '@santo-y-sena/nucleo/enlaces';
import { boton, cajaError, cerrarHoja, conHoja, el } from './dom.js';
import { TEXTO_APROBADA_ARCHIVO, VIGENCIA_POR_OMISION, type EnlaceVisto, type Vigencia } from './enlaces.js';
import { TEXTO_MISMO_NOMBRE, type MiembroVisto } from './equipos.js';
import type { Avance } from './subida.js';
import { cuerpoDelMensaje, enlaceRecortado, fechaHora, FRASE_ENVIA, mensajeConEnlace, textoMaximo, textoTamano, TRES_LINEAS } from './textos-enlace.js';

export { textoMaximo, textoTamano };

export const TEXTO_OPCION_RESPALDO = 'Un compañero puede aprobar por mí';
/** Los limites de un respaldo, dichos en pantalla (asi lo pide el diseno de la fase 3). */
export const TEXTO_RESPALDO_PERSONA = 'Un compañero de respaldo es una persona más que puede aprobar este enlace: elige solo a alguien en quien confíes. Después no se le puede retirar el permiso; sí puedes anular el enlace.';
export const TEXTO_RESPALDO_INTENTOS = 'Con compañeros de respaldo, cada teléfono cuenta sus propios 5 intentos y nosotros llevamos la cuenta de los intentos de todos juntos. Si hiciéramos trampa, podrían probarse más códigos que sin ellos.';

const textoTope = (n: number): string => `Tu plan permite ${n} ${n === 1 ? 'compañero' : 'compañeros'} de respaldo por enlace.`;

function volver(alVolver: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  b.addEventListener('click', alVolver);
  return b;
}

const esperaAprobacion = (e: EnlaceVisto): boolean => e.estado === 'pendiente' || e.estado === 'filtrada';

export interface FormEnlace {
  secreto: string;
  nota: string;
  vigencia: Vigencia;
  /** las ik (base64url) de los companeros elegidos como respaldo; vacio si la opcion quedo apagada */
  respaldos: string[];
  /** Solo si se eligio un archivo: entonces `secreto` es la nota para quien lo recibe, y puede ir vacia. */
  archivo?: File;
}

export interface TopeArchivo { tope: number; conPlan: boolean }

const TEXTO_PROMESA = 'Solo lo verá esa persona, y solo cuando tú lo apruebes. Nosotros no podemos leerlo.';
const TEXTO_PROMESA_RESPALDO = 'Solo lo verá esa persona, y solo cuando lo apruebes tú o un compañero que elijas. Nosotros no podemos leerlo.';
/** Lo mas que admite el formato para un texto, en bytes: la misma regla del Emisor, dicha aqui sin tecnicismos. */
const MAX_TEXTO = 65_536;
const bytesDe = (texto: string): number => new TextEncoder().encode(texto).length;
const VIGENCIAS: Array<[Vigencia, string]> = [['24h', '24 horas'], ['72h', '3 días'], ['7d', '7 días']];

/** Por que no se puede enviar un archivo de ese tamano, o null. La misma regla del Emisor: cuenta el tamano relleno. */
function motivoArchivo(tamano: number, tope: number): string | null {
  if (tamano === 0) return 'El archivo está vacío.';
  let cabe = false;
  try {
    cabe = planDeTrozos(tamano).relleno <= tope;
  } catch {
    // mas grande de lo que admite el formato
  }
  return cabe ? null : `Este archivo es demasiado grande. El máximo es ${textoMaximo(tope)}.`;
}

/**
 * La zona de adjuntar: vacia y oculta hasta que se sepa el tope (`ofrecer`). `alCambiar` dice que hay elegido y si se
 * puede enviar.
 */
function zonaArchivo(alCambiar: (archivo: File | null, sePuede: boolean) => void): { nodo: HTMLElement; ofrecer: (t: TopeArchivo) => void } {
  const nodo = el('div', { class: 'botones adjunto' });
  nodo.hidden = true;
  const ofrecer = (t: TopeArchivo): void => {
    const entrada = el('input', { type: 'file', class: 'campo-archivo' });
    entrada.hidden = true;
    const poner = (archivo: File | null): void => {
      const motivo = archivo ? motivoArchivo(archivo.size, t.tope) : null;
      if (archivo) {
        const err = cajaError();
        err.textContent = motivo ?? '';
        err.hidden = motivo === null;
        nodo.replaceChildren(
          entrada,
          el(
            'div',
            { class: 'caja enlace archivo-elegido' },
            el('p', { class: 't' }, archivo.name),
            el('p', { class: 's' }, textoTamano(archivo.size)),
            boton('Quitar', 'btn btn-b btn-fila', () => poner(null)),
          ),
          err,
        );
      } else {
        nodo.replaceChildren(
          entrada,
          boton('Adjuntar un archivo', 'btn btn-b', () => {
            // sin esto, volver a elegir el mismo archivo no avisaria
            entrada.value = '';
            entrada.click();
          }),
          el('p', { class: 'nota' }, `Hasta ${textoMaximo(t.tope)} por archivo${t.conPlan ? ' (plan de tu equipo)' : ''}.`),
        );
      }
      alCambiar(archivo, motivo === null);
    };
    entrada.addEventListener('change', () => {
      const f = entrada.files?.[0];
      if (f) poner(f);
    });
    poner(null);
    nodo.hidden = false;
  };
  return { nodo, ofrecer };
}

export function pantallaCrearEnlace(o: {
  alCrear: (f: FormEnlace) => Promise<void>;
  alVolver: () => void;
  /** Solo si esta persona esta en un equipo: sus companeros (de la nomina verificada) y el tope que dijo el servidor. */
  respaldo?: { candidatos: MiembroVisto[]; tope: number | null };
  /** Lo que puede medir un archivo; null si no se ofrecen. Si es una promesa, el boton aparece cuando llega (si falla, nunca). */
  tope?: TopeArchivo | null | Promise<TopeArchivo | null>;
}): HTMLElement {
  const err = cajaError();
  const r = o.respaldo && o.respaldo.candidatos.length > 0 ? o.respaldo : null;
  const interruptor = el('input', { type: 'checkbox', class: 'campo-respaldo' });
  const casillas = (r?.candidatos ?? []).map((m) => ({ m, caja: el('input', { type: 'checkbox', class: 'campo-companero', value: m.ik }) }));
  const zona = el(
    'div',
    { class: 'respaldos botones' },
    el('p', { class: 'aviso' }, TEXTO_RESPALDO_PERSONA),
    el('p', { class: 'nota' }, TEXTO_RESPALDO_INTENTOS),
    r && r.tope !== null ? el('p', { class: 'nota' }, textoTope(r.tope)) : null,
    // el nombre lo escribio cada quien: junto a el va la huella de la llave a la que se le entrega la custodia
    ...casillas.map((c) => el('label', { class: 'casilla' }, c.caja, el('span', {}, `${c.m.nombre} · llave ${c.m.huella}`))),
    casillas.some((c) => c.m.repetido) ? el('p', { class: 'alerta repetido' }, TEXTO_MISMO_NOMBRE) : null,
  );
  zona.hidden = true;
  const promesa = el('p', { class: 'nota promesa' }, TEXTO_PROMESA);
  interruptor.addEventListener('change', () => {
    zona.hidden = !interruptor.checked;
    promesa.textContent = interruptor.checked ? TEXTO_PROMESA_RESPALDO : TEXTO_PROMESA;
  });
  const elegidos = (): string[] => {
    if (!r || !interruptor.checked) return [];
    const ik = casillas.filter((c) => c.caja.checked).map((c) => c.m.ik);
    if (ik.length === 0) throw new Error('Elige al menos un compañero, o apaga la opción de compañero de respaldo.');
    if (r.tope !== null && ik.length > r.tope) throw new Error(textoTope(r.tope));
    return ik;
  };
  const secreto = el('textarea', {
    class: 'campo-secreto', rows: '6', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off',
    placeholder: 'Escribe aquí la clave o el mensaje', 'aria-label': 'La clave o el mensaje',
  });
  // aqui puede ir la clave del archivo: sin correccion ni mayusculas automaticas
  const mensaje = el('textarea', { class: 'campo-mensaje', rows: '3', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  const campoMensaje = el('label', { class: 'campo campo-del-mensaje' }, el('span', {}, 'Mensaje para quien lo recibe (opcional)'), mensaje);
  const nota = el('input', { type: 'text', class: 'campo-nota', maxlength: '80', autocomplete: 'off' });
  const vigencia = el('select', { class: 'campo-vigencia' }, ...VIGENCIAS.map(([value, texto]) => el('option', { value }, texto)));
  vigencia.value = VIGENCIA_POR_OMISION;

  // lo de dentro va plegado: el resumen dice lo que no quedo como viene
  const resumen = el('summary', {}, 'Más opciones');
  const resumir = (): void => {
    const partes = ['Más opciones'];
    const dura = VIGENCIAS.find(([v]) => v === vigencia.value);
    if (dura && vigencia.value !== VIGENCIA_POR_OMISION) partes.push(`vence en ${dura[1]}`);
    const n = interruptor.checked ? casillas.filter((c) => c.caja.checked).length : 0;
    if (n > 0) partes.push(`${n} ${n === 1 ? 'compañero' : 'compañeros'}`);
    resumen.textContent = partes.join(' · ');
  };
  for (const campo of [vigencia, interruptor, ...casillas.map((c) => c.caja)]) campo.addEventListener('change', resumir);
  const mas = el(
    'details',
    { class: 'mas-opciones' },
    resumen,
    el(
      'div',
      { class: 'botones' },
      campoMensaje,
      el('label', { class: 'campo' }, el('span', {}, 'Nombre para tu lista (opcional; solo lo ves tú)'), nota),
      el('label', { class: 'campo' }, el('span', {}, 'El enlace dura'), vigencia),
      r ? el('label', { class: 'casilla' }, interruptor, el('span', {}, TEXTO_OPCION_RESPALDO)) : null,
      r ? zona : null,
    ),
  );

  let modo: 'texto' | 'archivo' = 'texto';
  let archivo: File | null = null;
  let sePuede = true;
  let enviando = false;
  // no usa `boton`: al terminar, ese siempre se habilita, y aqui puede haber elegido un archivo que no se puede enviar
  const crear = el('button', { type: 'button', class: 'btn' }, 'Crear enlace');
  const bloqueado = (): boolean => enviando || (modo === 'archivo' && !sePuede);
  const habilitar = (): void => {
    crear.disabled = bloqueado();
  };

  /** Lo que se va a crear, solo con lo de la pestana elegida. Lanza lo que falta o sobra, en palabras. */
  const formulario = (): FormEnlace => {
    const conArchivo = modo === 'archivo';
    if (conArchivo && !archivo) throw new Error('Elige un archivo.');
    if (!conArchivo && secreto.value === '') throw new Error('Escribe lo que quieres mandar.');
    if (!conArchivo && bytesDe(secreto.value) > MAX_TEXTO) {
      throw new Error(`El texto es demasiado largo. Acórtalo${pestanas.hidden ? '' : ' o mándalo como archivo'}.`);
    }
    // estos dos estan dentro de «Mas opciones»: si fallan, se abre para que se vea el campo
    let respaldos: string[];
    try {
      if (conArchivo && bytesDe(mensaje.value) > MAX_NOTA_SOBRE) throw new Error('El mensaje es demasiado largo. Acórtalo.');
      respaldos = elegidos();
    } catch (e) {
      mas.open = true;
      throw e;
    }
    return {
      secreto: conArchivo ? mensaje.value : secreto.value, nota: nota.value, vigencia: vigencia.value as Vigencia, respaldos,
      ...(conArchivo && archivo ? { archivo } : {}),
    };
  };
  crear.addEventListener('click', async () => {
    if (bloqueado()) return habilitar();
    enviando = true;
    habilitar();
    err.hidden = true;
    err.textContent = '';
    try {
      await o.alCrear(formulario());
      // creado: lo escrito no se queda en el formulario
      secreto.value = '';
      mensaje.value = '';
    } catch (e) {
      err.textContent = e instanceof Error ? e.message : 'Algo salió mal. Vuelve a intentar.';
      err.hidden = false;
    } finally {
      enviando = false;
      habilitar();
    }
  });

  const adjunto = zonaArchivo((a, puede) => {
    archivo = a;
    sePuede = puede;
    habilitar();
  });
  const pestana = (texto: string, suyo: typeof modo): HTMLButtonElement => {
    const b = el('button', { type: 'button', class: 'eleccion', role: 'tab' }, texto);
    b.addEventListener('click', () => {
      // el motivo que hubiera era de la otra pestana
      err.hidden = true;
      err.textContent = '';
      elegir(suyo);
    });
    return b;
  };
  const escribir = pestana('Escribir', 'texto');
  const adjuntar = pestana('Archivo', 'archivo');
  adjuntar.hidden = true;
  // una sola opcion no es una eleccion: las pestanas aparecen cuando se ofrecen archivos
  const pestanas = el('div', { class: 'pestanas-envio', role: 'tablist' }, escribir, adjuntar);
  pestanas.hidden = true;
  const archivos = el('div', { class: 'panel-archivo' }, adjunto.nodo);
  const elegir = (nuevo: typeof modo): void => {
    modo = nuevo;
    escribir.setAttribute('aria-selected', String(modo === 'texto'));
    adjuntar.setAttribute('aria-selected', String(modo === 'archivo'));
    secreto.hidden = modo !== 'texto';
    archivos.hidden = campoMensaje.hidden = modo !== 'archivo';
    habilitar();
  };
  elegir('texto');
  const ofrecer = (t: TopeArchivo): void => {
    adjunto.ofrecer(t);
    pestanas.hidden = adjuntar.hidden = false;
  };
  if (o.tope instanceof Promise) o.tope.then((t) => t && ofrecer(t), () => undefined);
  else if (o.tope) ofrecer(o.tope);
  return el(
    'section',
    { class: 'botones' },
    volver(o.alVolver),
    el('h1', {}, '¿Qué quieres mandar?'),
    pestanas,
    secreto,
    archivos,
    promesa,
    mas,
    el('p', { class: 'nota' }, 'Si borras los datos de este navegador pierdes tus enlaces pendientes.'),
    err,
    crear,
  );
}

/** Mientras sube el archivo. `alMontar` recibe la funcion que mueve la barra: asi «Detener la subida» no se vuelve a crear con cada trozo. */
export function pantallaSubiendo(o: {
  nombre: string;
  avance: Avance;
  alCancelar: () => void;
  alMontar?: (mover: (a: Avance) => void) => void;
}): HTMLElement {
  const barra = el('progress', { class: 'avance', 'aria-label': 'Avance de la subida' });
  const porcentaje = el('p', { class: 'porcentaje' });
  const mover = (a: Avance): void => {
    porcentaje.textContent = `${a.total > 0 ? Math.floor((a.hechos / a.total) * 100) : 0} %`;
    barra.setAttribute('max', String(a.total));
    barra.setAttribute('value', String(a.hechos));
  };
  mover(o.avance);
  o.alMontar?.(mover);
  return el(
    'section',
    { class: 'botones subiendo' },
    el('h1', {}, 'Subiendo tu archivo…'),
    el('p', { class: 'subida-nombre' }, o.nombre),
    porcentaje,
    barra,
    el('p', { class: 'aviso' }, 'Deja la app abierta hasta que termine.'),
    detenerConHoja('btn btn-r', o.alCancelar, undefined, true),
  );
}

export function pantallaEnlaceCreado(o: {
  enlace: string;
  /** segundos Unix */
  vence: number;
  /**
   * Recibe el texto completo que se manda. null si el navegador no sabe compartir; resuelve false si la persona
   * cerro la hoja de compartir sin mandarlo.
   */
  alCompartir: ((texto: string) => Promise<boolean | void>) | null;
  /** recibe el texto completo que se manda */
  alCopiar: (texto: string) => Promise<void>;
  /** el enlace sin mensaje: solo se ofrece cuando no se puede compartir */
  alCopiarSolo: (enlace: string) => Promise<void>;
  alListo: () => void;
  /** cuantos companeros de respaldo se eligieron al crear */
  companeros?: number;
  /** los avisos estan activos: solo entonces se promete avisar cuando lo abran */
  avisos?: boolean;
  /** Para la invitacion a un equipo: sus propios textos, y sale solo el enlace, sin mensaje que lo acompane. */
  textos?: { eti: string; titulo: string; lede: string; listo: string };
}): HTMLElement {
  const err = cajaError();
  // el enlace no queda guardado: mientras no se haya copiado ni compartido, salir pregunta antes
  const listo = o.textos?.listo ?? 'Listo, ya lo mandé';
  // sin la caja de errores de «Copiar»: abrir la hoja la vaciaria, y con ella el «copialo a mano»
  const salida = conHoja({
    abrir: listo, clase: 'btn btn-b', alSalir: true, titulo: '¿Salir sin enviar el enlace?', texto: 'El enlace solo se muestra ahora. Si sales, se pierde y tendrás que crear otro.', si: 'Sí, salir', no: 'No, volver', accion: o.alListo,
  });
  let enviado = false;
  const marcarEnviado = (): void => {
    if (enviado) return;
    enviado = true;
    cerrarHoja(salida);
    salida.replaceChildren(boton(listo, 'btn btn-b', o.alListo, err));
  };
  const botonCopiar = (texto: string, clase: string, copiar: () => Promise<void>): HTMLButtonElement => {
    const b = boton(
      texto,
      clase,
      async () => {
        await copiar();
        b.textContent = 'Copiado';
        marcarEnviado();
      },
      err,
    );
    return b;
  };
  const botonCompartir = (texto: string, armar: () => string): HTMLButtonElement | null => {
    const compartir = o.alCompartir;
    if (!compartir) return null;
    return boton(
      texto,
      'btn',
      async () => {
        if ((await compartir(armar())) !== false) marcarEnviado();
      },
      err,
    );
  };

  if (o.textos) {
    return el(
      'section',
      { class: 'botones' },
      el('p', { class: 'eti' }, o.textos.eti),
      el('h1', {}, o.textos.titulo),
      el('p', { class: 'lede' }, o.textos.lede),
      el('p', { class: 'secreto enlace-creado enlace-invitacion' }, o.enlace),
      el('p', { class: 'nota' }, `El enlace solo se muestra ahora: no queda guardado en este teléfono. Vence el ${fechaHora(o.vence * 1000)}`),
      err,
      botonCompartir('Compartir', () => o.enlace),
      botonCopiar('Copiar', o.alCompartir ? 'btn btn-b' : 'btn', () => o.alCopiar(o.enlace)),
      salida,
    );
  }

  const cuerpo = el('textarea', { class: 'campo-acompanante', rows: '7', 'aria-label': 'El mensaje' });
  cuerpo.value = cuerpoDelMensaje(o.vence);
  const armar = (): string => mensajeConEnlace({ enlace: o.enlace, vence: o.vence, cuerpo: cuerpo.value });
  // el enlace entero lleva el secreto: solo como texto, nunca en un atributo
  const ruta = el('p', { class: 'ruta' });
  let completo = false;
  const verCompleto = (si: boolean): void => {
    completo = si;
    ruta.textContent = si ? o.enlace : enlaceRecortado(o.enlace);
    // entera se selecciona de un toque: una copia a mano a medias daria un enlace roto
    ruta.setAttribute('class', si ? 'ruta enlace-invitacion' : 'ruta');
    ver.textContent = si ? 'Ver menos' : 'Ver completo';
  };
  const ver = el('button', { type: 'button', class: 'btn btn-b btn-fila' });
  ver.addEventListener('click', () => verCompleto(!completo));
  verCompleto(false);
  // si no se pudo copiar, queda la direccion entera para hacerlo a mano
  const oAMano = (copiar: () => Promise<void>) => async (): Promise<void> => {
    try {
      await copiar();
    } catch (e) {
      verCompleto(true);
      throw e;
    }
  };
  const conMensaje = oAMano(() => o.alCopiar(armar()));
  return el(
    'section',
    { class: 'botones' },
    el('h1', {}, 'Tu enlace está listo'),
    el('p', { class: 'lede' }, 'Mándaselo a la persona.'),
    err,
    botonCompartir('Enviar por WhatsApp u otra app', armar),
    o.alCompartir ? botonCopiar('Copiar enlace', 'btn btn-b', conMensaje) : botonCopiar('Copiar enlace con mensaje', 'btn', conMensaje),
    o.alCompartir ? null : botonCopiar('Copiar solo el enlace', 'btn btn-b', oAMano(() => o.alCopiarSolo(o.enlace))),
    el('ul', { class: 'tres-lineas' }, ...TRES_LINEAS(o.vence, o.companeros).map((linea) => el('li', {}, linea))),
    el('p', { class: 'nota' }, `Qué sigue: cuando lo abra, ${o.avisos ? 'te avisamos' : 'lo verás en «Mis enlaces»'}. Te va a llamar para dictarte un código de 4 números.`),
    el(
      'details',
      { class: 'ver-mensaje' },
      el('summary', {}, 'Ver o cambiar el mensaje'),
      el('div', { class: 'botones' }, cuerpo, el('p', { class: 'nota' }, 'El enlace va al final, solo.')),
    ),
    ruta,
    ver,
    el('p', { class: 'nota' }, 'Por seguridad no guardamos el enlace. Si lo pierdes, crea otro.'),
    salida,
  );
}

/** La hoja de detener la subida: la misma en la pantalla de avance y en la lista. */
function detenerConHoja(clase: string, accion: () => Promise<void> | void, err?: HTMLElement, alSalir = false): HTMLElement {
  return conHoja({ abrir: 'Detener la subida', clase, alSalir, titulo: '¿Detener la subida?', texto: 'Se pierde lo que ya subió.', si: 'Sí, detener', no: 'No, seguir', accion }, err);
}

/** La hoja de anular un enlace: la misma en la lista y en la pantalla de aprobar. */
function anularConHoja(abrir: string, clase: string, accion: () => Promise<void>, err: HTMLElement): HTMLElement {
  return conHoja({ abrir, clase, titulo: '¿Anular este enlace?', texto: 'Ya nadie podrá abrirlo.', si: 'Sí, anular', no: 'No, dejarlo', accion }, err);
}

export function pantallaEnlaces(o: {
  enlaces: EnlaceVisto[];
  /** se puede ofrecer activar los avisos */
  avisos: boolean;
  /** ya estan activos: a quien nadie le ha abierto se le dice que le avisaremos */
  avisosActivos?: boolean;
  /** el id del enlace cuyo archivo esta subiendo esta misma app; los demas 'subiendo' quedaron a medias */
  subidaEnCurso?: string;
  alAbrir: (id: string) => void;
  /** `reenviar`: anularlo y pasar a enviar otro */
  alCancelar: (id: string, reenviar?: boolean) => Promise<void>;
  /** cortar la subida en curso, sin anular ningun enlace: si ya termino, no hace nada */
  alDetener: (id: string) => Promise<void>;
  alQuitar: (id: string) => Promise<void>;
  alCrear: () => void;
  alAvisos: () => Promise<void>;
  /** sin el: la pantalla es la raiz de la pestana «Enviar» */
  alVolver?: () => void;
}): HTMLElement {
  const err = cajaError();
  // un solo boton destacado: el primero que espera aprobacion
  const primero = o.enlaces.find(esperaAprobacion)?.id;
  const accionDe = (e: EnlaceVisto): HTMLElement =>
    e.estado === 'aprobada' && e.texto === TEXTO_APROBADA_ARCHIVO
      ? anularConHoja('Anular y enviar de nuevo', 'btn btn-r btn-fila', () => o.alCancelar(e.id, true), err)
      : e.estado === 'subiendo' && e.id === o.subidaEnCurso
        ? // nunca anula: la subida pudo terminar entre que se dibujo la fila y el toque
          detenerConHoja('btn btn-r btn-fila', () => o.alDetener(e.id), err)
        : e.viva || e.estado === 'cancelando'
          ? anularConHoja('Anular el enlace', 'btn btn-r btn-fila', () => o.alCancelar(e.id), err)
          : boton('Quitar de la lista', 'btn btn-b btn-fila', () => o.alQuitar(e.id), err);
  const fila = (e: EnlaceVisto): HTMLElement =>
    el(
      'li',
      { class: 'caja enlace' },
      el('p', { class: 't' }, e.nota === '' ? 'Sin nombre' : e.nota),
      el('p', {}, el('span', { class: esperaAprobacion(e) ? 'est esp' : e.estado === 'usada' ? 'est ok' : 'est' }, e.estado === 'subiendo' && e.id === o.subidaEnCurso ? 'Subiendo…' : e.texto)),
      e.archivo ? el('p', { class: 's' }, `${e.archivo.nombre} · ${textoTamano(e.archivo.tamano)}`) : null,
      e.viva ? el('p', { class: 's' }, `Vence el ${fechaHora(e.vence * 1000)}`) : null,
      o.avisosActivos && e.estado === 'abierta' ? el('p', { class: 's' }, 'Te avisamos cuando lo abran.') : null,
      e.fallos > 0 ? el('p', { class: 's' }, `${e.fallos} de 5 intentos fallidos`) : null,
      e.respaldos > 0
        ? el('p', { class: 's' }, e.respaldos === 1 ? 'Puede aprobarlo 1 compañero de respaldo' : `Pueden aprobarlo ${e.respaldos} compañeros de respaldo`)
        : null,
      esperaAprobacion(e) ? boton('Revisar y aprobar', e.id === primero ? 'btn' : 'btn btn-b', () => o.alAbrir(e.id)) : null,
      // lo delicado no va pegado al boton de aprobar
      esperaAprobacion(e) ? el('div', { class: 'aparte' }, accionDe(e)) : accionDe(e),
    );
  return el(
    'section',
    { class: 'botones' },
    o.alVolver ? volver(o.alVolver) : null,
    el('h1', {}, 'Mis enlaces'),
    o.enlaces.length === 0 ? el('p', { class: 'vacio' }, 'Todavía no has mandado nada.') : el('ul', { class: 'lista' }, ...o.enlaces.map(fila)),
    err,
    boton('Mandar otra cosa', primero === undefined ? 'btn' : 'btn btn-b', o.alCrear),
    o.avisos ? boton('Avisarme cuando abran mis enlaces', 'btn btn-b', o.alAvisos, err) : null,
    el('p', { class: 'nota' }, 'Tus enlaces se guardan en este teléfono. Si borras los datos del navegador, los que estén pendientes se pierden.'),
  );
}

/** El codigo dictado puede llegar pegado con espacios o guiones: solo cuentan los numeros. */
export function soloDigitos(escrito: string): string {
  return escrito.replace(/[^0-9]/g, '');
}

/** «Hoy 10:40 a. m.», o con la fecha si no fue hoy. */
function cuando(ms: number, ahora: number): string {
  const f = new Date(ms);
  if (f.toDateString() !== new Date(ahora).toDateString()) return fechaHora(ms);
  return `Hoy ${f.toLocaleTimeString('es-VE', { hour: 'numeric', minute: '2-digit' })}`;
}

/** Pone en una seccion lo que haya: los huecos (null) no cuentan. */
const poner = (seccion: HTMLElement, ...hijos: Array<HTMLElement | null>): void => {
  seccion.replaceChildren(...hijos.filter((h): h is HTMLElement => h !== null));
};

export function pantallaAprobarEnlace(o: {
  e: EnlaceVisto;
  alAprobar: (codigo: string) => Promise<void>;
  alRechazar: () => Promise<void>;
  /** null para un companero: el enlace no es suyo y no lo puede anular */
  alCancelar: (() => Promise<void>) | null;
  alVolver: () => void;
  /** Cuando aprueba un companero: el nombre (de la nomina verificada) de quien envio el enlace, y la huella de su llave. */
  porQuien?: string;
  porQuienHuella?: string;
  /** con dos aparatos: ya toco «Seguir» para esta misma solicitud */
  sigue?: boolean;
  alSeguir?: () => void;
  /** soltar la solicitud sin gastar intentos: se ofrece despues de «Seguir», y solo a quien envia */
  alPedirOtra?: () => Promise<void>;
  /** milisegundos, para las pruebas */
  ahora?: number;
}): HTMLElement {
  const s = o.e.solicitud;
  if (!s) {
    return el('section', { class: 'botones' }, volver(o.alVolver), el('h1', {}, 'No hay nada que aprobar'), el('p', { class: 'lede' }, o.e.texto));
  }
  const err = cajaError();
  const seccion = el('section', { class: 'botones' });
  const porQuien = (): HTMLElement | null =>
    o.porQuien === undefined
      ? null
      : el('p', { class: 'aviso por-quien' }, `Vas a aprobar por ${o.porQuien}${o.porQuienHuella ? ` (llave ${o.porQuienHuella})` : ''}. Hazlo solo si la persona que llama es quien ${o.porQuien} esperaba.`);

  const normal = (): void => {
    // la marca la guarda el servidor y solo la quita quien envia: al companero no se le promete nada que no pueda hacer
    if (o.porQuien !== undefined && s.filtrada && !s.lista) {
      poner(
        seccion,
        volver(o.alVolver),
        el('p', { class: 'eti' }, 'Paso 2 de 3'),
        el('h1', {}, `Abrieron un enlace de ${o.porQuien}`),
        porQuien(),
        el('p', { class: 'lede' }, `Ese intento quedó a medias. Pídele a la persona que abra el enlace otra vez, y avísale a ${o.porQuien} para que lo revise desde su teléfono.`),
        err,
        boton('No aprobar', 'btn', o.alRechazar, err),
      );
      return;
    }
    const codigo = el('input', {
      type: 'text', class: 'campo-codigo codigo-escrito', inputmode: 'numeric', autocomplete: 'off', maxlength: '9', 'aria-label': 'Código de 4 dígitos',
    });
    // solo dibujan lo escrito en el unico campo, que va encima de ellas
    const casillas = [0, 1, 2, 3].map(() => el('span', { class: 'digito', 'aria-hidden': 'true' }));
    let aprobando = false;
    // «Aprobar» solo se enciende con los 4 digitos, y nunca mientras ya se esta aprobando
    const alDia = (): void => {
      const digitos = soloDigitos(codigo.value);
      casillas.forEach((c, i) => {
        c.textContent = digitos[i] ?? '';
      });
      aprobar.disabled = aprobando || digitos.length !== 4;
    };
    const aprobar = boton(
      'Aprobar y entregar',
      'btn',
      async () => {
        const escrito = soloDigitos(codigo.value);
        // esta pantalla entrega un secreto: la regla se revisa aqui tambien, no solo al encender el boton
        if (escrito.length !== 4) return;
        codigo.value = '';
        aprobando = true;
        alDia();
        try {
          await o.alAprobar(escrito);
        } finally {
          aprobando = false;
        }
      },
      err,
      alDia,
    );
    codigo.addEventListener('input', () => {
      // el campo queda con lo mismo que muestran las casillas y que se va a mandar: los 4 primeros numeros
      const digitos = soloDigitos(codigo.value).slice(0, 4);
      if (codigo.value !== digitos) codigo.value = digitos;
      alDia();
    });
    // el cursor no se ve: que siempre escriba y borre al final
    const alFinal = (): void => codigo.setSelectionRange?.(codigo.value.length, codigo.value.length);
    codigo.addEventListener('focus', alFinal);
    codigo.addEventListener('click', alFinal);
    alDia();
    const quedan = 5 - o.e.fallos;
    // despues de «Seguir»: la marca de dos aparatos puede ser una recarga, y sin soltar la solicitud no hay codigo
    const pedir = s.filtrada && o.porQuien === undefined ? o.alPedirOtra : undefined;
    const aMedias = pedir !== undefined && !s.lista;
    const pedirOtra = (clase: string): HTMLElement[] =>
      pedir
        ? [boton('Pedirle que lo abra de nuevo', clase, pedir, err), el('p', { class: 'nota' }, 'No gasta intentos. Dile que abra el enlace otra vez: le saldrá un código nuevo.')]
        : [];
    poner(
      seccion,
      volver(o.alVolver),
      el('p', { class: 'eti' }, 'Paso 2 de 3'),
      el('h1', {}, o.porQuien === undefined ? 'Ya abrieron tu enlace' : `Abrieron un enlace de ${o.porQuien}`),
      porQuien(),
      o.e.nota === '' ? null : el('p', { class: 'nombre-enlace' }, `«${o.e.nota}»`),
      el('p', { class: 'nota' }, `${cuando(s.desde, o.ahora ?? Date.now())} · ${s.navegador} (dato sin confirmar)`),
      el('p', { class: 'lede' }, aMedias ? 'Ese intento quedó a medias. Pídele que abra el enlace otra vez.' : FRASE_ENVIA),
      s.lista ? el('div', { class: 'codigo-casillas' }, ...casillas, codigo) : aMedias ? null : el('p', { class: 'espera' }, 'Preparando… Aprovecha y llámalo.'),
      el('p', { class: 'nota' }, 'Si te lo manda por chat, no lo aceptes: pídeselo de viva voz.'),
      o.e.fallos === 0 || quedan <= 1 ? null : el('p', { class: 'nota' }, `Te quedan ${quedan} intentos con este enlace.`),
      quedan === 1 ? el('p', { class: 'alerta' }, 'Último intento: si el código falla, o si tocas «No es quien yo esperaba», el enlace se anula solo.') : null,
      err,
      s.lista ? aprobar : null,
      ...(aMedias ? pedirOtra('btn') : []),
      el('div', { class: 'aparte' }, boton('No es quien yo esperaba', 'btn btn-b', o.alRechazar, err)),
      pedir && !aMedias ? el('div', { class: 'aparte botones' }, ...pedirOtra('btn btn-b')) : null,
    );
  };

  if (s.filtrada && !o.sigue) {
    // antes del codigo, y sola: que nadie apruebe por inercia
    poner(
      seccion,
      volver(o.alVolver),
      el('h1', {}, 'Dos aparatos intentaron abrir este enlace'),
      porQuien(),
      el('p', { class: 'lede' }, 'Puede que el enlace le haya llegado a otra persona.'),
      err,
      o.alCancelar ? anularConHoja('Anular el enlace', 'btn', o.alCancelar, err) : boton('No aprobar', 'btn', o.alRechazar, err),
      el('p', { class: 'nota' }, o.alCancelar ? 'Es lo más seguro; luego creas otro.' : 'Es lo más seguro.'),
      el(
        'div',
        { class: 'aparte' },
        boton('Seguir: estoy hablando con la persona correcta', 'btn btn-b', () => {
          o.alSeguir?.();
          err.hidden = true;
          err.textContent = '';
          normal();
        }),
      ),
    );
  } else normal();
  return seccion;
}

/** Despues de aprobar: se queda hasta «Listo». */
export function pantallaEntregado(o: { archivo: boolean; porCompanero: boolean; alListo: () => void }): HTMLElement {
  // quien aprueba por otro no sabe si lleva archivo, ni tiene ese enlace en «Mis enlaces»
  const [titulo, texto] = o.porCompanero
    ? ['Aprobado', 'Falta que la otra persona termine de abrirlo.']
    : o.archivo
      ? ['Aprobado', 'Todavía lo están bajando. Cuando termine, en «Mis enlaces» dirá «Entregado».']
      : // sin el acuse de quien recibe no se afirma que ya lo tiene
        ['Aprobado', 'La otra persona ya puede verlo. Cuando termine de abrirlo, en «Mis enlaces» dirá «Entregado».'];
  return el('section', { class: 'botones' }, el('h1', {}, titulo!), el('p', { class: 'lede' }, texto!), boton('Listo', 'btn', o.alListo));
}
