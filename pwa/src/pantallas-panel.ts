// Pantallas del panel del dueno (spec 13.3): equipo, sistemas, permiso de hoy, registro y avisos.
// Solo DOM con textContent (el() usa nodos de texto): nada que venga del agente, de la puerta o de un sistema se
// interpreta como HTML. Sin estilos en linea.
import { hora, neutralizar, textoDuracion, textoHorario } from './logica.js';
import type { CampoVisto, FilaVista, FormSistema, Horario, PersonaVista, Receta, Resumen, SistemaVista } from './panel.js';
import { textoDeAviso, textoSalud, type AvisoGuardado, type EquipoCache } from './panel.js';
import { conHoja } from './dom.js';
import { boton, el } from './pantallas.js';

const n = neutralizar;

function cajaError(): HTMLElement {
  const e = el('p', { class: 'alerta', role: 'alert' });
  e.hidden = true;
  return e;
}

function volverA(alVolver: () => void, texto = '‹ Volver'): HTMLElement {
  const v = el('button', { type: 'button', class: 'volver' }, texto);
  v.addEventListener('click', alVolver);
  return v;
}

type Campo<E extends HTMLElement> = { caja: HTMLElement; control: E };

function campoTexto(etiqueta: string, atributos: Record<string, string> = {}): Campo<HTMLInputElement> {
  const control = el('input', { type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...atributos });
  return { caja: el('label', { class: 'campo' }, el('span', {}, etiqueta), control), control };
}

function campoLista(etiqueta: string, opciones: Array<[string, string]>, clase = ''): Campo<HTMLSelectElement> {
  const control = el('select', clase ? { class: clase } : {}, ...opciones.map(([valor, texto]) => el('option', { value: valor }, texto)));
  return { caja: el('label', { class: 'campo' }, el('span', {}, etiqueta), control), control };
}

function marca(etiqueta: string, valor: string, activa = false, clase = ''): { caja: HTMLElement; control: HTMLInputElement } {
  const control = el('input', { type: 'checkbox', value: valor, ...(clase ? { class: clase } : {}) });
  control.checked = activa;
  return { caja: el('label', { class: 'casilla' }, control, el('span', {}, etiqueta)), control };
}

// ---------- el inicio: avisos y entrada al panel ----------

export function seccionAvisos(o: { avisos: AvisoGuardado[]; alDescartar: () => Promise<void> }): HTMLElement | null {
  if (o.avisos.length === 0) return null;
  const err = cajaError();
  return el(
    'section',
    { class: 'botones avisos-puerta' },
    el('h2', {}, 'Avisos de la puerta'),
    el(
      'ul',
      { class: 'lista' },
      ...o.avisos.map((a) =>
        el('li', {}, el('div', { class: 'caja' }, el('p', { class: 't' }, textoDeAviso(a)), el('p', { class: 's' }, `A las ${hora(Date.parse(a.hora))}`))),
      ),
    ),
    err,
    conHoja(
      {
        abrir: 'Descartar los avisos',
        clase: 'btn btn-b',
        titulo: '¿Descartar estos avisos?',
        texto: 'No se pueden volver a ver.',
        si: 'Sí, descartar',
        no: 'No',
        accion: o.alDescartar,
      },
      err,
    ),
  );
}

export type DestinoPanel = 'equipo' | 'sistemas' | 'hoy' | 'registro';

export function seccionPanel(o: { alIr: (d: DestinoPanel) => void }): HTMLElement {
  const b = (texto: string, d: DestinoPanel) => boton(texto, 'btn btn-b', () => o.alIr(d));
  return el(
    'section',
    { class: 'botones panel' },
    el('h2', {}, 'La puerta de tu equipo'),
    el('p', { class: 'nota' }, 'Quién entra, a qué sistemas y qué hace. Dar acceso siempre pide tu huella; quitarlo, no.'),
    b('Equipo', 'equipo'),
    b('Sistemas', 'sistemas'),
    b('Hoy', 'hoy'),
    b('Registro', 'registro'),
  );
}

// ---------- equipo ----------

/** "Cortar ahora" pide la hoja, sin huella: cortar es bajar privilegios, pero un toque accidental no debe bastar. */
function cortarConHoja(nombre: string, clase: string, alCortar: () => Promise<void>, err: HTMLElement): HTMLElement {
  return conHoja(
    {
      abrir: 'Cortar ahora',
      clase,
      titulo: `¿Cortar a ${n(nombre)} ahora?`,
      texto: 'Pierde el acceso en su siguiente clic. Se lo puedes devolver con tu huella.',
      si: 'Sí, cortar',
      no: 'No',
      accion: alCortar,
    },
    err,
  );
}

export function pantallaEquipo(o: {
  resumen: Resumen | null;
  /** por que no hay resumen (la boveda bloqueada, sin respuesta...) */
  mensaje: string | null;
  cache: EquipoCache | null;
  alInvitar: (nombre: string) => Promise<void>;
  alAbrirPersona: (id: string) => void;
  alCortar: (id: string, nombre: string) => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const cortar = (id: string, nombre: string) => cortarConHoja(nombre, 'btn btn-r btn-chico', () => o.alCortar(id, nombre), err);
  const partes: Array<HTMLElement | null> = [volverA(o.alVolver), el('p', { class: 'eti' }, 'Equipo'), el('h1', {}, 'Tu equipo')];

  if (o.resumen === null) {
    partes.push(...porQueNoHay(o.mensaje, 'No se pudo leer el equipo.'));
    const personas = o.cache?.personas ?? [];
    if (personas.length > 0) {
      partes.push(
        el('p', { class: 'nota' }, 'Cortar el acceso sigue funcionando. Esta es la lista de la última vez que se pudo leer:'),
        el(
          'ul',
          { class: 'lista' },
          ...personas.map((p) => el('li', {}, el('div', { class: 'permiso' }, el('p', { class: 'a' }, n(p.nombre)), cortar(p.id, p.nombre)))),
        ),
      );
    }
    partes.push(err);
    return el('section', { class: 'botones' }, ...partes);
  }

  const r = o.resumen;
  partes.push(
    el('p', { class: 'nota' }, r.puerta.conectada ? `La puerta está conectada${r.puerta.dominio ? ` (${n(r.puerta.dominio)}).` : '.'}` : 'La puerta no está encendida.'),
  );
  if (r.personas.length === 0) partes.push(el('p', { class: 'vacio' }, 'Todavía no hay nadie en tu equipo.'));
  else {
    partes.push(
      el(
        'ul',
        { class: 'lista' },
        ...r.personas.map((p) => {
          const abrir = el(
            'button',
            { type: 'button', class: p.cortada ? 'tarjeta vencida' : 'tarjeta' },
            el('p', { class: 't' }, n(p.nombre)),
            el('p', { class: 's' }, p.cortada ? 'Acceso cortado' : p.sistemas.length === 0 ? 'Sin sistemas' : `${p.sistemas.length} sistema${p.sistemas.length === 1 ? '' : 's'}`),
          );
          abrir.addEventListener('click', () => o.alAbrirPersona(p.id));
          return el('li', { class: 'fila-persona' }, abrir, cortar(p.id, p.nombre));
        }),
      ),
    );
  }
  if (r.invitaciones.length > 0) {
    partes.push(
      el('h2', {}, 'Invitaciones pendientes'),
      el('ul', { class: 'lista' }, ...r.invitaciones.map((i) => el('li', { class: 'nota' }, `${n(i.nombre)} · vence a las ${hora(Date.parse(i.vence))}`))),
    );
  }
  const nombre = campoTexto('Nombre de la persona', { maxlength: '64', class: 'campo-nombre' });
  partes.push(
    el('h2', {}, 'Invitar a alguien'),
    el('p', { class: 'nota' }, 'Te doy un enlace para que lo abra en su teléfono. No te pide huella: no da nada hasta que apruebes su alta.'),
    nombre.caja,
    err,
    boton('Invitar a alguien', 'btn', async () => {
      const v = nombre.control.value.trim();
      if (v === '') throw new Error('Escribe el nombre de la persona.');
      await o.alInvitar(v);
    }, err),
  );
  return el('section', { class: 'botones' }, ...partes);
}

/** Compartir el enlace: `navigator.share` si existe; si no, copiar. */
export function accionCompartir(enlace: string): { texto: string; hacer: () => Promise<void> } {
  const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { share?: (d: ShareData) => Promise<void> });
  if (nav && typeof nav.share === 'function') {
    const compartir = nav.share.bind(nav);
    return {
      texto: 'Compartir',
      hacer: async () => {
        try {
          await compartir({ title: 'Invitación a Santo y Seña', text: 'Abre este enlace en tu teléfono para unirte al equipo:', url: enlace });
        } catch (e) {
          // cerrar la hoja de compartir no es un error
          if ((e as { name?: string } | null)?.name !== 'AbortError') throw new Error('No se pudo compartir. Copia el enlace a mano.');
        }
      },
    };
  }
  return {
    texto: 'Copiar',
    hacer: async () => {
      try {
        await navigator.clipboard.writeText(enlace);
      } catch {
        throw new Error('No se pudo copiar. Mantén pulsado el enlace para copiarlo a mano.');
      }
    },
  };
}

export function pantallaInvitacion(o: { nombre: string; enlace: string; vence: string; alVolver: () => void }): HTMLElement {
  const err = cajaError();
  const c = accionCompartir(o.enlace);
  return el(
    'section',
    { class: 'botones' },
    volverA(o.alVolver),
    el('p', { class: 'eti' }, 'Invitación'),
    el('h1', {}, `Invitación para ${n(o.nombre)}`),
    el('p', { class: 'lede' }, 'Mándale este enlace: debe abrirlo en su teléfono. Cuando termine, te llegará una solicitud con un código; apruébala solo si te dice el mismo.'),
    el('p', { class: 'secreto enlace-invitacion' }, o.enlace),
    el('p', { class: 'nota' }, `Vence a las ${hora(Date.parse(o.vence))}.`),
    err,
    boton(c.texto, 'btn', c.hacer, err),
  );
}

// ---------- una persona ----------

export type CambiosPersona = { sistemas: string[]; horario: Horario | null; maxMinutos: number | null };

export function pantallaPersona(o: {
  p: PersonaVista;
  sistemas: SistemaVista[];
  alGuardar: (c: CambiosPersona) => Promise<void>;
  alCortar: () => Promise<void>;
  alQuitar: () => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const { p } = o;
  const marcas = o.sistemas.map((s) => ({ s, ...marca(n(s.nombre), s.id, p.sistemas.includes(s.id), 'marca-sistema') }));
  const limitar = marca('Solo dentro de un horario', 'horario', p.horario !== null, 'marca-horario');
  const dias = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'].map((d, i) => ({ i, ...marca(d, String(i), p.horario?.dias.includes(i) ?? false, 'marca-dia') }));
  const desde = campoTexto('Desde (HH:MM)', { class: 'campo-desde', maxlength: '5', placeholder: '08:00' });
  const hasta = campoTexto('Hasta (HH:MM)', { class: 'campo-hasta', maxlength: '5', placeholder: '18:00' });
  desde.control.value = p.horario?.desde ?? '';
  hasta.control.value = p.horario?.hasta ?? '';
  const duracion = campoTexto('Duración máxima en minutos (15 a 480; vacío = sin tope)', { class: 'campo-duracion', inputmode: 'numeric', maxlength: '3' });
  duracion.control.value = p.maxMinutos === null ? '' : String(p.maxMinutos);

  const leer = (): CambiosPersona => {
    let horario: Horario | null = null;
    if (limitar.control.checked) {
      const sel = dias.filter((d) => d.control.checked).map((d) => d.i);
      const d = desde.control.value.trim();
      const h = hasta.control.value.trim();
      const re = /^([01]\d|2[0-3]):([0-5]\d)$/;
      if (sel.length === 0 || !re.test(d) || !re.test(h) || d === h) throw new Error('Elige los días y escribe las horas como 08:00 y 18:00 (distintas).');
      horario = { dias: sel, desde: d, hasta: h };
    }
    const m = duracion.control.value.trim();
    let maxMinutos: number | null = null;
    if (m !== '') {
      maxMinutos = Number(m);
      if (!Number.isInteger(maxMinutos) || maxMinutos < 15 || maxMinutos > 480) throw new Error('La duración va de 15 a 480 minutos.');
    }
    return { sistemas: marcas.filter((x) => x.control.checked).map((x) => x.s.id), horario, maxMinutos };
  };

  return el(
    'section',
    { class: 'botones' },
    volverA(o.alVolver),
    el('p', { class: 'eti' }, 'Persona'),
    el('h1', {}, n(p.nombre)),
    p.cortada ? el('p', { class: 'alerta' }, 'Su acceso está cortado. Para devolverlo hace falta tu huella.') : null,
    el('h2', {}, 'Sistemas a los que entra'),
    o.sistemas.length === 0 ? el('p', { class: 'vacio' }, 'Todavía no hay sistemas.') : el('div', { class: 'botones' }, ...marcas.map((x) => x.caja)),
    el('h2', {}, 'Horario'),
    limitar.caja,
    el('div', { class: 'dias' }, ...dias.map((d) => d.caja)),
    desde.caja,
    hasta.caja,
    el('h2', {}, 'Duración'),
    duracion.caja,
    el('p', { class: 'nota' }, `Ahora: ${textoHorario(p.horario)}. ${textoDuracion(p.maxMinutos)}.`),
    err,
    boton(p.cortada ? 'Devolver el acceso' : 'Guardar los cambios', 'btn', () => o.alGuardar(leer()), err),
    p.cortada ? null : cortarConHoja(p.nombre, 'btn btn-r', o.alCortar, err),
    boton('Quitar', 'btn btn-r', o.alQuitar, err),
  );
}

// ---------- boveda bloqueada ----------

/** Lo que el agente dice cuando la boveda esta bloqueada (local/src/puerta/panel.ts, BOVEDA_BLOQUEADA). */
const MENSAJE_BOVEDA = 'La bóveda está bloqueada';

/** Que hacer con la boveda bloqueada: desde el telefono no se abre (decision abierta), y cortar sigue funcionando. */
export const AYUDA_BOVEDA =
  'La bóveda se abre en la computadora del servidor: entra por SSH y escribe /usr/local/bin/santo desbloquear (lo apruebas aquí con tu huella, o con su frase si agregas --frase). ' +
  'También se abre si apruebas «Abrir la bóveda» cuando alguien de tu equipo intenta entrar. Mientras tanto, «Cortar ahora» en Equipo sigue funcionando.';

/** El aviso de por que no hay datos; con la boveda bloqueada, ademas, que hacer. */
function porQueNoHay(mensaje: string | null, porDefecto: string): HTMLElement[] {
  const partes = [el('p', { class: 'alerta', role: 'alert' }, mensaje === null ? porDefecto : n(mensaje))];
  if (mensaje !== null && mensaje.startsWith(MENSAJE_BOVEDA)) partes.push(el('p', { class: 'nota ayuda-boveda' }, AYUDA_BOVEDA));
  return partes;
}

// ---------- sistemas ----------

/**
 * Lo que fallo la ultima vez que se agrego un sistema, fijo en pantalla (no un aviso que se va): el motivo que dio el
 * agente y, si la clave ya quedo guardada, «Terminar», que crea solo el sistema.
 */
export type FallaAgregar = { texto: string; alTerminar: (() => Promise<void>) | null; alDescartar: () => void };

function cajaFallaAgregar(f: FallaAgregar | undefined, err: HTMLElement): HTMLElement | null {
  if (!f) return null;
  return el(
    'div',
    { class: 'caja falla-agregar' },
    el('p', { class: 'alerta', role: 'alert' }, n(f.texto)),
    f.alTerminar === null ? null : boton('Terminar de crear el sistema', 'btn btn-chico', f.alTerminar, err),
    volverA(() => f.alDescartar(), 'Descartar este aviso'),
  );
}

function etiquetaSalud(s: SistemaVista): HTMLElement {
  const t = textoSalud(s.salud);
  return el(
    'div',
    { class: 'salud' },
    el('span', { class: `est ${t.estado === 'bien' ? 'ok' : t.estado === 'falla' ? 'no' : t.estado === 'nota' ? 'esp' : ''}`.trim() }, t.etiqueta),
    t.nota === '' ? null : el('p', { class: 'nota' }, t.nota),
    t.cuando === '' ? null : el('p', { class: 'nota' }, `Probado a las ${t.cuando}`),
  );
}

export function pantallaSistemas(o: {
  resumen: Resumen | null;
  mensaje: string | null;
  alAgregar: () => void;
  alProbar: (id: string) => Promise<void>;
  alEnsenar: (id: string) => Promise<void>;
  alQuitar: (s: SistemaVista) => Promise<void>;
  alVolver: () => void;
  falla?: FallaAgregar;
}): HTMLElement {
  const err = cajaError();
  const partes: Array<HTMLElement | null> = [volverA(o.alVolver), el('p', { class: 'eti' }, 'Sistemas'), el('h1', {}, 'Sistemas'), cajaFallaAgregar(o.falla, err)];
  if (o.resumen === null) {
    partes.push(...porQueNoHay(o.mensaje, 'No se pudo leer la lista de sistemas.'));
    return el('section', { class: 'botones' }, ...partes);
  }
  if (o.resumen.sistemas.length === 0) partes.push(el('p', { class: 'vacio' }, 'Todavía no hay sistemas.'));
  for (const s of o.resumen.sistemas) {
    partes.push(
      el(
        'div',
        { class: 'caja sistema' },
        el('p', { class: 'a' }, n(s.nombre)),
        el('p', { class: 'nota' }, n(s.inicio)),
        el('p', { class: 'nota' }, s.entrada === 'persona' ? 'La persona pasa el CAPTCHA' : 'La puerta escribe la clave'),
        etiquetaSalud(s),
        boton('Probar ahora', 'btn btn-b btn-chico', () => o.alProbar(s.id), err),
        boton('Enseñar la entrada', 'btn btn-b btn-chico', () => o.alEnsenar(s.id), err),
        boton('Quitar', 'btn btn-r btn-chico', () => o.alQuitar(s), err),
      ),
    );
  }
  partes.push(err, boton('Agregar un sistema', 'btn', () => o.alAgregar()));
  return el('section', { class: 'botones' }, ...partes);
}

/** El formulario de "Agregar un sistema". La clave y el TOTP se vacian apenas se envian. */
export function pantallaSistemaNuevo(o: {
  /** revisa el formulario sin enviar nada; lanza con el motivo */
  validar: (f: FormSistema) => void;
  alEnviar: (f: FormSistema) => Promise<void>;
  alVolver: () => void;
  falla?: FallaAgregar;
}): HTMLElement {
  const err = cajaError();
  const nombre = campoTexto('Nombre del sistema', { maxlength: '64', class: 'campo-nombre' });
  const inicio = campoTexto('Dirección de entrada (https://…)', { maxlength: '2048', class: 'campo-inicio', inputmode: 'url' });
  const usuario = campoTexto('Usuario', { maxlength: '256', class: 'campo-usuario' });
  // la clave: nunca en un atributo ni con autocompletado; el valor vive solo en la propiedad y se vacia al enviar
  const clave = campoTexto('Clave', { type: 'password', autocomplete: 'new-password', maxlength: '1024', class: 'campo-clave' });
  const totp = campoTexto('Semilla de un solo uso (TOTP), si la tiene', { type: 'password', autocomplete: 'off', maxlength: '256', class: 'campo-totp' });
  const plantilla = campoLista('Plantilla', [['', 'Ninguna'], ['cpanel', 'cPanel'], ['whm', 'WHM'], ['wordpress', 'WordPress']], 'campo-plantilla');
  const entrada = campoLista('Quién escribe la clave', [['puerta', 'La puerta la escribe sola'], ['persona', 'La persona pasa el CAPTCHA']], 'campo-entrada');
  const descargas = campoLista('Descargas', [['permitir', 'Permitidas'], ['pedir', 'Piden tu permiso'], ['bloquear', 'Bloqueadas']], 'campo-descargas');
  const sensibles = el('textarea', { class: 'campo-sensibles', rows: '3', spellcheck: 'false' });
  const permitidos = el('textarea', { class: 'campo-permitidos', rows: '2', spellcheck: 'false' });
  const ritmo = campoTexto('Ritmo máximo por minuto (30 a 6000)', { class: 'campo-ritmo', inputmode: 'numeric', placeholder: '600' });
  const salir = campoTexto('Ruta para cerrar sesión (opcional)', { class: 'campo-salir', maxlength: '512' });

  const leer = (): FormSistema => ({
    nombre: nombre.control.value,
    inicio: inicio.control.value,
    usuario: usuario.control.value,
    clave: clave.control.value,
    totp: totp.control.value,
    plantilla: plantilla.control.value as FormSistema['plantilla'],
    entrada: entrada.control.value as FormSistema['entrada'],
    descargas: descargas.control.value as FormSistema['descargas'],
    sensibles: sensibles.value,
    permitidos: permitidos.value,
    ritmoPorMin: ritmo.control.value,
    salir: salir.control.value,
  });

  return el(
    'section',
    { class: 'botones' },
    volverA(o.alVolver),
    el('p', { class: 'eti' }, 'Sistemas'),
    el('h1', {}, 'Agregar un sistema'),
    el('p', { class: 'lede' }, 'La clave viaja sellada hasta tu servidor y no se queda en este teléfono. Te pediré tu huella dos veces: una para guardar la clave y otra para crear el sistema.'),
    cajaFallaAgregar(o.falla, err),
    nombre.caja,
    inicio.caja,
    usuario.caja,
    clave.caja,
    totp.caja,
    plantilla.caja,
    entrada.caja,
    descargas.caja,
    el('label', { class: 'campo' }, el('span', {}, 'Rutas sensibles (una por línea; piden tu permiso)'), sensibles),
    el('label', { class: 'campo' }, el('span', {}, 'Otros dominios permitidos (uno por línea)'), permitidos),
    ritmo.caja,
    salir.caja,
    err,
    boton('Agregar el sistema', 'btn', async () => {
      const f = leer();
      o.validar(f);
      // enviado: la vista ya no guarda la clave, pase lo que pase despues
      clave.control.value = '';
      totp.control.value = '';
      await o.alEnviar(f);
    }, err),
  );
}

/** "Ensenar la entrada": el dueno elige, de lo que la puerta vio, el campo de cada cosa. Todo se muestra como texto. */
export function pantallaEnsenar(o: {
  sistema: SistemaVista;
  campos: CampoVisto[];
  alElegir: (r: Receta) => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const de = (clase: CampoVisto['clase'], vacio?: string): Array<[string, string]> => [
    ...(vacio ? ([['', vacio]] as Array<[string, string]>) : []),
    ...o.campos.filter((c) => c.clase === clase).map((c): [string, string] => [c.selector, `${c.etiqueta === '' ? '(sin etiqueta)' : n(c.etiqueta)} · ${c.selector}`]),
  ];
  const usuario = campoLista('Campo del usuario', de('texto'), 'campo-usuario');
  const clave = campoLista('Campo de la clave', de('clave'), 'campo-clave');
  const btn = campoLista('Botón para entrar', de('boton'), 'campo-boton');
  const totp = campoLista('Campo del código TOTP (si lo pide)', de('texto', 'Ninguno'), 'campo-totp');
  return el(
    'section',
    { class: 'botones' },
    volverA(o.alVolver),
    el('p', { class: 'eti' }, 'Enseñar la entrada'),
    el('h1', {}, n(o.sistema.nombre)),
    el('p', { class: 'lede' }, 'Esto es lo que la puerta vio en la página de entrada. Elige qué campo es cada cosa. Guardarlo pide tu huella.'),
    o.campos.length === 0 ? el('p', { class: 'alerta' }, 'La puerta no vio campos en esa página.') : null,
    usuario.caja,
    clave.caja,
    btn.caja,
    totp.caja,
    err,
    boton('Guardar la entrada', 'btn', async () => {
      if (usuario.control.value === '' || clave.control.value === '' || btn.control.value === '') throw new Error('Elige el campo del usuario, el de la clave y el botón.');
      const distintos = [usuario.control.value, clave.control.value, totp.control.value].filter((x) => x !== '');
      if (new Set(distintos).size !== distintos.length) throw new Error('El usuario, la clave y el código TOTP tienen que ser campos distintos. Elige un campo diferente para cada uno.');
      await o.alElegir({ usuario: usuario.control.value, clave: clave.control.value, boton: btn.control.value, totp: totp.control.value === '' ? null : totp.control.value });
    }, err),
  );
}

// ---------- hoy ----------

export function pantallaHoy(o: {
  resumen: Resumen | null;
  mensaje: string | null;
  alDar: (ids: string[]) => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const partes: Array<HTMLElement | null> = [volverA(o.alVolver), el('p', { class: 'eti' }, 'Hoy'), el('h1', {}, 'Permiso de hoy')];
  if (o.resumen === null) {
    partes.push(...porQueNoHay(o.mensaje, 'No se pudo leer el permiso de hoy.'));
    return el('section', { class: 'botones' }, ...partes);
  }
  const r = o.resumen;
  const nombreDe = (id: string): string => n(r.sistemas.find((s) => s.id === id)?.nombre ?? id);
  partes.push(
    el('h2', {}, 'Vigente ahora'),
    r.jornada.length === 0
      ? el('p', { class: 'vacio' }, 'No hay permiso de hoy: la puerta no puede abrir sistemas nuevos.')
      : el('ul', { class: 'lista' }, ...r.jornada.map((id) => el('li', { class: 'permiso-hoy' }, nombreDe(id)))),
    el('p', { class: 'nota' }, 'Dura hasta que la bóveda se bloquee.'),
    el('h2', {}, 'Dar el permiso de hoy'),
  );
  const marcas = r.sistemas.map((s) => ({ s, ...marca(n(s.nombre), s.id, r.jornada.includes(s.id), 'marca-sistema') }));
  if (marcas.length === 0) partes.push(el('p', { class: 'vacio' }, 'Todavía no hay sistemas.'));
  else {
    partes.push(
      el('div', { class: 'botones' }, ...marcas.map((m) => m.caja)),
      err,
      boton('Dar el permiso de hoy', 'btn', async () => {
        const ids = marcas.filter((m) => m.control.checked).map((m) => m.s.id);
        if (ids.length === 0) throw new Error('Elige al menos un sistema.');
        await o.alDar(ids);
      }, err),
    );
  }
  return el('section', { class: 'botones' }, ...partes);
}

// ---------- registro ----------

export function pantallaRegistro(o: {
  resumen: Resumen | null;
  mensaje: string | null;
  filas: FilaVista[] | null;
  persona: string;
  sistema: string;
  alFiltrar: (persona: string, sistema: string) => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const partes: Array<HTMLElement | null> = [volverA(o.alVolver), el('p', { class: 'eti' }, 'Registro'), el('h1', {}, 'Registro de la puerta')];
  if (o.resumen !== null) {
    const persona = campoLista('Persona', [['', 'Todas'], ...o.resumen.personas.map((p): [string, string] => [p.id, n(p.nombre)])], 'campo-persona');
    const sistema = campoLista('Sistema', [['', 'Todos'], ...o.resumen.sistemas.map((s): [string, string] => [s.id, n(s.nombre)])], 'campo-sistema');
    persona.control.value = o.persona;
    sistema.control.value = o.sistema;
    partes.push(persona.caja, sistema.caja, err, boton('Ver', 'btn btn-b', () => o.alFiltrar(persona.control.value, sistema.control.value), err));
  }
  if (o.mensaje !== null) partes.push(...porQueNoHay(o.mensaje, ''));
  if (o.filas !== null) {
    partes.push(
      o.filas.length === 0
        ? el('p', { class: 'vacio' }, 'No hay nada en el registro con ese filtro.')
        : el(
            'ul',
            { class: 'lista registro' },
            ...o.filas.map((f) =>
              el(
                'li',
                { class: 'fila-registro' },
                el('p', { class: 's' }, `${f.hora}${f.persona === '' ? '' : ` · ${f.persona}`}${f.sistema === '' ? '' : ` · ${f.sistema}`}`),
                f.detalle === '' ? null : el('p', { class: 't' }, f.detalle),
              ),
            ),
          ),
    );
  }
  return el('section', { class: 'botones' }, ...partes);
}
