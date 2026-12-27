// Pantallas del telefono (spec 4.1). Solo DOM con textContent: nada del agente se interpreta como HTML.
// Sin estilos en linea (la CSP no los permite): todo por clases de estilo.css.
import type { Estado } from './logica.js';
import { hora, textoQuien, textoSolicitud, vigencia, AVISO_ORIGEN, AVISO_VENCIDA } from './logica.js';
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

function minutos(ms: number): string {
  const m = Math.ceil(ms / 60_000);
  return m <= 1 ? 'menos de 1 minuto' : `${m} minutos`;
}

// ---------- emparejar ----------

export function pantallaSinEnlace(): HTMLElement {
  return el(
    'section',
    {},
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
    boton('Ir a las solicitudes', o.avisos ? 'btn btn-b' : 'btn', o.alSeguir),
  );
}

// ---------- inicio ----------

export type VistaInicio = {
  pendientes: Pendiente[];
  estado: (Estado & { recibido: number }) | null;
  generadas: Array<{ id: string; recibida: number }>;
  ahora: number;
  avisos: boolean;
  alAbrir: (id: string) => void;
  alRevocar: (alias: string) => Promise<void>;
  alBloquear: () => Promise<void>;
  alAvisos: () => Promise<void>;
  alVerGenerada: (id: string) => void;
  alOlvidar: () => Promise<void>;
};

function tarjeta(p: Pendiente, ahora: number, alAbrir: (id: string) => void): HTMLElement {
  const s = p.solicitud;
  const v = vigencia(s, ahora);
  const b = el(
    'button',
    { type: 'button', class: v.viva ? 'tarjeta' : 'tarjeta vencida' },
    el('p', { class: 't' }, textoSolicitud(s).titulo),
    el('p', { class: 's' }, `${textoQuien(s.quien)} · ${hora(s.creada)} · ${v.viva ? `vence en ${minutos(v.restanteMs)}` : 'venció'}`),
  );
  b.addEventListener('click', () => alAbrir(p.id));
  return el('li', {}, b);
}

export function pantallaInicio(v: VistaInicio): HTMLElement {
  const err = cajaError();
  const e = v.estado;
  const permisos = el('div', { class: 'caja' });
  if (!e) {
    permisos.append(el('p', { class: 'mut' }, 'Todavía no hay noticias del servidor sobre la bóveda.'));
  } else {
    permisos.append(
      el('p', {}, 'La bóveda está ', el('span', { class: e.desbloqueada ? 'est ok' : 'est' }, e.desbloqueada ? 'abierta' : 'cerrada')),
    );
    if (e.permisos.length === 0) permisos.append(el('p', { class: 'mut' }, 'No hay permisos vigentes.'));
    for (const p of e.permisos) {
      permisos.append(
        el(
          'div',
          { class: 'permiso' },
          el(
            'div',
            {},
            el('p', { class: 'a' }, p.alias),
            el('p', { class: 'v' }, p.vence ? `Hasta las ${hora(Date.parse(p.vence))}` : 'Hasta que la bóveda se cierre'),
          ),
          conHoja(
            {
              abrir: 'Quitar',
              clase: 'btn btn-r btn-chico',
              titulo: `¿Quitar el permiso de «${p.alias}»?`,
              texto: 'Lo que la esté usando deja de poder hacerlo.',
              si: 'Sí, quitar',
              no: 'No',
              accion: () => v.alRevocar(p.alias),
            },
            err,
          ),
        ),
      );
    }
    permisos.append(el('p', { class: 'nota' }, `Actualizado a las ${hora(e.recibido)}.`));
  }

  const generadas =
    v.generadas.length === 0
      ? null
      : el(
          'section',
          { class: 'botones' },
          el('h2', {}, 'Claves nuevas para ti'),
          el(
            'ul',
            { class: 'lista' },
            ...v.generadas.map((g) => {
              const b = el(
                'button',
                { type: 'button', class: 'tarjeta' },
                el('p', { class: 't' }, 'Clave generada'),
                el('p', { class: 's' }, `Llegó a las ${hora(g.recibida)} · mostrarla pide tu huella`),
              );
              b.addEventListener('click', () => v.alVerGenerada(g.id));
              return el('li', {}, b);
            }),
          ),
        );

  return el(
    'div',
    { class: 'botones' },
    el(
      'section',
      { class: 'botones' },
      el('h1', {}, 'Solicitudes'),
      v.pendientes.length === 0
        ? el('p', { class: 'vacio' }, 'No hay nada que aprobar ahora.')
        : el('ul', { class: 'lista' }, ...v.pendientes.map((p) => tarjeta(p, v.ahora, v.alAbrir))),
    ),
    generadas,
    el('section', { class: 'botones' }, el('h2', {}, 'Permisos vigentes'), permisos),
    err,
    // se dibuja siempre: el estado que guarda el telefono es de mejor esfuerzo (puede perderse un aviso tras abrir)
    // y cerrar de mas no hace dano; la hoja ya protege del toque equivocado
    conHoja(
      {
        abrir: 'Cerrar la bóveda',
        clase: 'btn btn-b',
        titulo: '¿Cerrar la bóveda?',
        texto: 'Se corta lo que esté usando una clave ahora. Para abrirla hará falta aprobar de nuevo.',
        si: 'Sí, cerrar',
        no: 'No, dejarla abierta',
        accion: v.alBloquear,
      },
      err,
    ),
    v.avisos ? boton('Activar avisos', 'btn btn-b', v.alAvisos, err) : null,
    el(
      'footer',
      { class: 'pie' },
      el('p', {}, 'Cerrar la bóveda y quitar un permiso no piden huella: solo quitan permisos, nunca los dan.'),
      conHoja(
        {
          abrir: 'Olvidar este teléfono',
          clase: 'btn btn-b',
          titulo: '¿Desconectar este teléfono?',
          texto: 'Dejará de aprobar. Para volver a usarlo tendrás que conectarlo otra vez desde tu servidor. La llave guardada en el Gestor de contraseñas de Google se borra aparte.',
          si: 'Sí, desconectar',
          no: 'No',
          accion: v.alOlvidar,
        },
        err,
      ),
    ),
  );
}

// ---------- detalle ----------

const ETIQUETA_TIPO: Record<string, string> = {
  desbloquear: 'Abrir', generar: 'Crear', agregar: 'Guardar', persona: 'Equipo', sistema: 'Sistema', jornada: 'Permiso de hoy', 'ruta-web': 'Ruta',
};

export function pantallaDetalle(o: {
  p: Pendiente;
  ahora: number;
  alAprobar: () => Promise<void>;
  alRechazar: () => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const s = o.p.solicitud;
  const t = textoSolicitud(s);
  const v = vigencia(s, o.ahora);
  const err = cajaError();
  const volver = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  volver.addEventListener('click', o.alVolver);
  const filas: Array<[string, string]> = [
    ['Origen', textoQuien(s.quien)],
    ['Pedida a las', hora(s.creada)],
    ['La solicitud vence', `${hora(s.vence)}${v.viva ? ` (${minutos(v.restanteMs)})` : ''}`],
    ...t.lineas,
  ];
  return el(
    'section',
    { class: 'botones' },
    volver,
    el('p', { class: 'eti' }, ETIQUETA_TIPO[s.tipo] ?? 'Permiso'),
    el('h1', {}, t.titulo),
    el('dl', { class: 'filas caja' }, ...filas.map(([k, val]) => el('div', {}, el('dt', {}, k), el('dd', {}, val)))),
    t.nota ? el('p', { class: 'aviso' }, t.nota) : null,
    el('p', { class: 'aviso' }, AVISO_ORIGEN),
    v.viva ? null : el('p', { class: 'alerta' }, AVISO_VENCIDA),
    t.entendida ? null : el('p', { class: 'alerta' }, 'Este teléfono no sabe explicar lo que pide esta solicitud, así que no te deja aprobarla. Recházala.'),
    err,
    v.viva && t.entendida ? boton('Aprobar con mi huella', 'btn', o.alAprobar, err) : null,
    boton('Rechazar', 'btn btn-r', o.alRechazar, err),
  );
}

// ---------- clave generada ----------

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
    el('p', { class: 'eti' }, 'Clave generada'),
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
