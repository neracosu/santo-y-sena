// Pantallas de equipos (fase 3): «Mi equipo», la auditoria y los enlaces de los companeros de los que esta persona
// es respaldo. Solo DOM con textContent y clases de estilo.css. Los nombres del equipo los escribio otra persona:
// se muestran como texto y nada mas. Los numeros del plan son los que dijo el servidor: aqui no hay ninguno.
import { boton, cajaError, conHoja, el } from './dom.js';
import { NOMBRE_ILEGIBLE, TEXTO_FUERA, TEXTO_MISMO_NOMBRE, type AltaVista, type EquipoVisto, type FilaAuditoria, type MiembroVisto, type PlanVisto } from './equipos.js';
import { AVISO_RESPALDO, type SolicitudRespaldo } from './respaldos.js';
import type { Rol } from '@santo-y-sena/nucleo/equipos';

export const TEXTO_NOMBRES = 'El servidor no ve los nombres: viajan cifrados con una llave que solo tienen los miembros del equipo.';
export const TEXTO_PENDIENTE = 'Tu solicitud para entrar espera a un administrador.';
/** Lo que la auditoria garantiza, dicho sin prometer de mas (protocolo/ESPECIFICACION.md, «Bitacora», «Lo que no cubre»). */
export const TEXTO_AUDITORIA_GARANTIA =
  'Cada anotación la firmó el teléfono de alguien que es o fue del equipo: el servidor no puede inventar una. Tampoco puede cambiar lo que este teléfono ya había visto. Sí podría callarse anotaciones que ningún administrador ha visto todavía.';
export const TEXTO_LLAVE = 'El nombre lo escribió cada quien; la llave no se puede copiar. Si dudas de quién es alguien, pídele que te lea su llave en «Mi equipo».';

/** La huella de la llave, junto al nombre. */
const llave = (huella: string): HTMLElement => el('p', { class: 's huella' }, `Llave ${huella}`);
const mismoNombre = (repetido: boolean): HTMLElement | null => (repetido ? el('p', { class: 'alerta repetido' }, TEXTO_MISMO_NOMBRE) : null);

function volver(alVolver: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', class: 'volver' }, '‹ Volver');
  b.addEventListener('click', alVolver);
  return b;
}

function fechaHora(ms: number): string {
  return new Date(ms).toLocaleString('es-VE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const atencion = (s: SolicitudRespaldo): boolean => s.estado === 'por-atender' || s.estado === 'mia';

/** La entrada en la portada. Solo se pinta si el servidor ofrece equipos (eso lo decide app.ts). */
export function seccionEquipo(o: { equipo: EquipoVisto | null; respaldos: SolicitudRespaldo[]; alAbrir: () => void; alRespaldos: () => void }): HTMLElement {
  const eq = o.equipo;
  const n = eq?.miembros.length ?? 0;
  return el(
    'section',
    { class: 'botones equipo' },
    el('h2', {}, 'Compañeros de respaldo'),
    eq === null ? el('p', { class: 'lede' }, 'Con un equipo, un compañero de confianza puede aprobar por ti cuando no estés disponible.') : null,
    eq?.fase === 'pendiente' ? el('p', { class: 'aviso' }, TEXTO_PENDIENTE) : null,
    eq?.fase === 'fuera' ? el('p', { class: 'aviso' }, TEXTO_FUERA) : null,
    eq && eq.rol === 'admin' && eq.altas > 0
      ? el('p', { class: 'alerta' }, eq.altas === 1 ? 'Hay 1 persona esperando para entrar al equipo.' : `Hay ${eq.altas} personas esperando para entrar al equipo.`)
      : null,
    o.respaldos.some(atencion) ? el('p', { class: 'alerta' }, AVISO_RESPALDO) : null,
    eq === null ? boton('Crear un equipo o unirme a uno', 'btn btn-b', o.alAbrir) : boton(n > 0 ? `Mi equipo (${n})` : 'Mi equipo', 'btn btn-b', o.alAbrir),
    o.respaldos.length > 0 ? boton(`Enlaces de mis compañeros (${o.respaldos.length})`, 'btn btn-b', o.alRespaldos) : null,
  );
}

export function pantallaEquipoNuevo(o: {
  alCrear: (nombre: string) => Promise<void>;
  alUnirse: (invitacion: string, nombre: string) => Promise<void>;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const nombre = el('input', { type: 'text', class: 'campo-nombre', maxlength: '40', autocomplete: 'off' });
  const invitacion = el('textarea', { class: 'campo-invitacion', rows: '3', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  return el(
    'section',
    { class: 'botones' },
    volver(o.alVolver),
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Crear un equipo o unirte a uno'),
    el('p', { class: 'lede' }, 'En un equipo, cada quien puede nombrar a un compañero para que apruebe sus enlaces cuando no esté disponible.'),
    el('label', { class: 'campo' }, el('span', {}, 'Tu nombre, como lo van a ver tus compañeros'), nombre),
    el('p', { class: 'nota' }, TEXTO_NOMBRES),
    err,
    boton('Crear un equipo', 'btn', () => o.alCrear(nombre.value), err),
    el('h2', {}, '¿Te invitaron a uno?'),
    el('p', { class: 'lede' }, 'Quien administra el equipo te manda un enlace de Santo y Seña. Ábrelo, copia lo que trae y pégalo aquí.'),
    el('label', { class: 'campo' }, el('span', {}, 'La invitación'), invitacion),
    boton(
      'Unirme con la invitación',
      'btn btn-b',
      async () => {
        await o.alUnirse(invitacion.value, nombre.value);
        invitacion.value = '';
      },
      err,
    ),
    el('p', { class: 'nota' }, 'Un teléfono pertenece a un solo equipo a la vez.'),
  );
}

const NOMBRE_ROL: Record<Rol, string> = { admin: 'Administrador', miembro: 'Miembro' };

function cajaPlan(p: PlanVisto): HTMLElement {
  return el(
    'dl',
    { class: 'filas caja plan' },
    el('div', {}, el('dt', {}, 'Plan'), el('dd', {}, `Plan: ${p.plan}`)),
    el('div', {}, el('dt', {}, 'Miembros'), el('dd', {}, `Hasta ${p.miembros} miembros`)),
    el('div', {}, el('dt', {}, 'Respaldos'), el('dd', {}, `Hasta ${p.respaldosPorEnlace} respaldos por enlace`)),
    el('div', {}, el('dt', {}, 'Auditoría'), el('dd', {}, `Se guardan ${p.diasAuditoria} días de auditoría`)),
    p.hasta === null ? null : el('div', {}, el('dt', {}, 'Pase'), el('dd', {}, `Vigente hasta el ${fechaHora(p.hasta * 1000)}`)),
    p.siguienteDesde === null ? null : el('div', {}, el('dt', {}, 'Renovación'), el('dd', {}, `Hay otro pase registrado: entra en vigor el ${fechaHora(p.siguienteDesde * 1000)}`)),
  );
}

export interface AccionesEquipo {
  alInvitar: () => Promise<void>;
  alAprobarAlta: (ik: string) => Promise<void>;
  alDescartarAlta: (ik: string) => Promise<void>;
  alQuitar: (ik: string) => Promise<void>;
  alCambiarRol: (ik: string, rol: Rol) => Promise<void>;
  alAplicarSalidas: () => Promise<void>;
  alPase: (texto: string) => Promise<void>;
  alSalir: () => Promise<void>;
  alOlvidar: () => Promise<void>;
  alRepetirAlta: () => Promise<void>;
  alActualizar: () => Promise<void>;
  alAuditoria: () => void;
  alVolver: () => void;
}

export function pantallaMiEquipo(
  o: {
    equipo: EquipoVisto;
    /** solo para administradores: las altas que esperan */
    altas: AltaVista[];
    /** si lo que dijo el servidor no se pudo verificar: se muestra y no se deja cambiar nada */
    problema: string | null;
  } & AccionesEquipo,
): HTMLElement {
  const err = cajaError();
  const eq = o.equipo;
  const cabeza = [volver(o.alVolver), el('p', { class: 'eti' }, 'Equipo'), el('h1', {}, 'Mi equipo')];
  if (eq.fase === 'pendiente' || eq.fase === 'creando') {
    return el(
      'section',
      { class: 'botones' },
      ...cabeza,
      eq.fase === 'pendiente'
        ? el('p', { class: 'lede' }, 'Tu solicitud ya se mandó. Falta que un administrador del equipo te incorpore: avísale. Mientras tanto no ves a nadie del equipo.')
        : el('p', { class: 'lede' }, 'El equipo se creó en este teléfono pero todavía no llegó al servidor.'),
      o.problema ? el('p', { class: 'alerta' }, o.problema) : null,
      err,
      boton('Volver a comprobar', 'btn', o.alActualizar, err),
      eq.fase === 'pendiente' ? boton('Volver a mandar mi solicitud', 'btn btn-b', o.alRepetirAlta, err) : null,
      conHoja(
        {
          abrir: 'Olvidar este equipo',
          clase: 'btn btn-r btn-chico',
          titulo: '¿Olvidar este equipo?',
          texto:
            eq.fase === 'pendiente'
              ? 'Se pierde tu solicitud para entrar. Para volver a pedirlo tendrás que usar una invitación.'
              : 'Este teléfono borra lo que guarda de este equipo.',
          si: 'Sí, olvidar',
          no: 'No',
          accion: o.alOlvidar,
        },
        err,
      ),
    );
  }
  if (eq.fase === 'fuera') {
    return el('section', { class: 'botones' }, ...cabeza, el('p', { class: 'alerta' }, TEXTO_FUERA), err,
      conHoja(
        {
          abrir: 'Olvidar este equipo',
          clase: 'btn',
          titulo: '¿Olvidar este equipo?',
          texto: 'Este teléfono borra lo que guarda de este equipo.',
          si: 'Sí, olvidar',
          no: 'No',
          accion: o.alOlvidar,
        },
        err,
      ),
    );
  }
  const admin = eq.rol === 'admin' && o.problema === null;
  const fila = (m: MiembroVisto): HTMLElement =>
    el(
      'li',
      { class: 'caja miembro' },
      el('p', { class: 't' }, m.yo ? `${m.nombre} (tú)` : m.nombre),
      el('p', { class: 's' }, NOMBRE_ROL[m.rol]),
      llave(m.huella),
      mismoNombre(m.repetido),
      admin && !m.yo
        ? m.rol === 'admin'
          ? conHoja(
              {
                abrir: 'Quitar como administrador',
                clase: 'btn btn-b btn-chico',
                titulo: m.nombre === NOMBRE_ILEGIBLE ? '¿Quitar como administrador?' : `¿Quitar a ${m.nombre} como administrador?`,
                texto: 'Deja de poder invitar y quitar personas.',
                si: 'Sí, quitar',
                no: 'No',
                accion: () => o.alCambiarRol(m.ik, 'miembro'),
              },
              err,
            )
          : conHoja(
              {
                abrir: 'Hacer administrador',
                clase: 'btn btn-b btn-chico',
                titulo: m.nombre === NOMBRE_ILEGIBLE ? '¿Hacer administrador?' : `¿Hacer administrador a ${m.nombre}?`,
                texto: 'Podrá invitar y quitar personas del equipo.',
                si: 'Sí, hacerlo',
                no: 'No',
                accion: () => o.alCambiarRol(m.ik, 'admin'),
              },
              err,
            )
        : null,
      admin && !m.yo
        ? conHoja(
            {
              abrir: 'Quitar del equipo',
              clase: 'btn btn-r btn-chico',
              titulo: '¿Quitar del equipo?',
              texto: `${m.nombre === NOMBRE_ILEGIBLE ? 'Esta persona' : m.nombre} dejará de estar en el equipo y no se le podrán encargar más enlaces. Los que ya tiene encargados los puede aprobar hasta que venzan o se anulen.`,
              si: 'Sí, quitar',
              no: 'No',
              accion: () => o.alQuitar(m.ik),
            },
            err,
          )
        : null,
    );
  const alta = (a: AltaVista): HTMLElement =>
    el(
      'li',
      { class: 'caja alta' },
      el('p', { class: 't' }, a.nombre ?? 'Sin nombre legible'),
      llave(a.huella),
      mismoNombre(a.repetido),
      a.nombre === null ? el('p', { class: 's' }, 'No viene de una invitación de este equipo: no se puede incorporar.') : el('p', { class: 's' }, 'Confirma con esa persona que fue ella quien pidió entrar.'),
      // sin nombre legible no se puede incorporar: el titulo siempre tiene a quien nombrar
      a.nombre === null
        ? null
        : conHoja(
            {
              abrir: 'Incorporar',
              clase: 'btn btn-chico',
              titulo: `¿Incorporar a ${a.nombre} al equipo?`,
              texto: 'Podrá aprobar enlaces de sus compañeros como respaldo.',
              si: 'Sí, incorporar',
              no: 'No',
              accion: () => o.alAprobarAlta(a.ik),
            },
            err,
          ),
      conHoja(
        {
          abrir: 'Descartar',
          clase: 'btn btn-b btn-chico',
          titulo: '¿Descartar esta solicitud?',
          texto: 'La persona tendrá que pedir entrar otra vez.',
          si: 'Sí, descartar',
          no: 'No',
          accion: () => o.alDescartarAlta(a.ik),
        },
        err,
      ),
    );
  const pase = el('textarea', { class: 'campo-pase', rows: '3', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off' });
  return el(
    'section',
    { class: 'botones' },
    ...cabeza,
    o.problema
      ? el(
          'div',
          { class: 'botones' },
          el('p', { class: 'alerta' }, o.problema),
          el('p', { class: 'nota' }, 'Lo que ves abajo es lo último que este teléfono verificó. No se puede cambiar nada del equipo hasta poder comprobarlo con el servidor.'),
          boton('Volver a comprobar', 'btn', o.alActualizar, err),
        )
      : null,
    el('ul', { class: 'lista' }, ...eq.miembros.map(fila)),
    el('p', { class: 'nota' }, TEXTO_NOMBRES),
    el('p', { class: 'nota' }, TEXTO_LLAVE),
    err,
    admin && o.altas.length > 0 ? el('h2', {}, 'Quieren entrar') : null,
    admin && o.altas.length > 0 ? el('ul', { class: 'lista' }, ...o.altas.map(alta)) : null,
    admin ? boton('Invitar a alguien', 'btn', o.alInvitar, err) : null,
    admin && eq.salidas > 0
      ? conHoja(
          {
            abrir: `Quitar a quienes pidieron salir (${eq.salidas})`,
            clase: 'btn btn-b',
            titulo: '¿Quitar a quienes pidieron salir?',
            texto: 'Dejarán de estar en el equipo y no se les podrán encargar más enlaces. Los que ya tienen encargados los pueden aprobar hasta que venzan o se anulen. Para volver tendrás que invitarlos otra vez.',
            si: 'Sí, quitar',
            no: 'No',
            accion: o.alAplicarSalidas,
          },
          err,
        )
      : null,
    admin ? boton('Ver la auditoría', 'btn btn-b', o.alAuditoria) : null,
    eq.plan ? el('h2', {}, 'Plan y topes') : null,
    eq.plan ? cajaPlan(eq.plan) : null,
    eq.plan ? el('p', { class: 'nota' }, 'Un tope nunca quita lo que ya existe: solo frena añadir más.') : null,
    admin ? el('label', { class: 'campo' }, el('span', {}, 'Si te dieron un pase de plan, pégalo aquí'), pase) : null,
    admin
      ? boton(
          'Registrar el pase',
          'btn btn-b',
          async () => {
            await o.alPase(pase.value);
            pase.value = '';
          },
          err,
        )
      : null,
    conHoja(
      {
        abrir: 'Salir del equipo',
        clase: 'btn btn-r btn-chico',
        titulo: '¿Salir del equipo?',
        texto: 'Este teléfono olvida el equipo. Para volver tendrás que usar otra invitación.',
        si: 'Sí, salir',
        no: 'No',
        accion: o.alSalir,
      },
      err,
    ),
  );
}

export function pantallaAuditoria(o: {
  filas: FilaAuditoria[];
  /** cuantos dias guarda el plan, segun el servidor */
  dias: number | null;
  /** null si no hay nada que exportar */
  alExportar: (() => void) | null;
  alVolver: () => void;
  /** Si lo que da el servidor no coincide con lo que este telefono ya habia visto: no se muestra ninguna fila. */
  problema?: { texto: string; alAceptar: () => Promise<void>; alReintentar: () => Promise<void> } | null;
}): HTMLElement {
  if (o.problema) {
    const err = cajaError();
    return el(
      'section',
      { class: 'botones' },
      volver(o.alVolver),
      el('p', { class: 'eti' }, 'Equipo'),
      el('h1', {}, 'Auditoría'),
      el('p', { class: 'alerta' }, o.problema.texto),
      // lo destacado es comprobar otra vez: aceptar lo nuevo salta una comprobacion y queda al final, sin destacar
      boton('Volver a comprobar', 'btn', o.problema.alReintentar, err),
      err,
      el(
        'p',
        { class: 'nota' },
        'Este teléfono recuerda lo último que comprobó del registro, y lo que el servidor entrega ahora no lo contiene: falta algo que ya habías visto, o cambió. Puede ser una falla del servidor o una manipulación. No se muestra nada.',
      ),
      el('p', { class: 'nota' }, 'Si sabes por qué pasó (por ejemplo, el servidor perdió datos y te lo avisaron), más abajo puedes aceptar el registro como viene. Si no lo sabes, no lo aceptes y avisa a quien administra el servidor.'),
      // sin la caja de errores de arriba: abrir la hoja la vaciaria, y la hoja muestra los suyos
      conHoja({
        abrir: 'Aceptar el registro como lo da ahora el servidor',
        clase: 'btn btn-b',
        titulo: '¿Aceptar el registro como está?',
        texto: 'Lo que habías visto antes ya no se podrá comprobar.',
        si: 'Sí, aceptar',
        no: 'No',
        accion: o.problema.alAceptar,
      }),
    );
  }
  const fila = (f: FilaAuditoria): HTMLElement =>
    el(
      'li',
      { class: 'caja registro' },
      el('p', { class: 't' }, f.texto),
      el('p', { class: 's' }, `${f.quien}${f.sobre === '' ? '' : ` → ${f.sobre}`} · ${fechaHora(f.cuando)}`),
    );
  return el(
    'section',
    { class: 'botones' },
    volver(o.alVolver),
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Auditoría'),
    el('p', { class: 'lede' }, 'Quién hizo qué y cuándo; nunca qué se envió.'),
    el('p', { class: 'nota' }, TEXTO_AUDITORIA_GARANTIA),
    o.dias === null ? null : el('p', { class: 'nota' }, `El plan del equipo guarda los últimos ${o.dias} días.`),
    o.filas.length === 0 ? el('p', { class: 'vacio' }, 'Todavía no hay nada anotado.') : el('ul', { class: 'lista' }, ...o.filas.map(fila)),
    o.alExportar ? boton('Exportar (CSV)', 'btn btn-b', o.alExportar) : null,
  );
}

/** Los enlaces de companeros de los que esta persona es respaldo. */
export function pantallaRespaldos(o: {
  solicitudes: SolicitudRespaldo[];
  alAtender: (id: string) => Promise<void>;
  alAbrir: (id: string) => void;
  alVolver: () => void;
}): HTMLElement {
  const err = cajaError();
  const fila = (s: SolicitudRespaldo): HTMLElement =>
    el(
      'li',
      { class: 'caja custodia' },
      el('p', { class: 't' }, `Enlace de ${s.de}`),
      llave(s.huella),
      el('p', {}, el('span', { class: atencion(s) ? 'est esp' : 'est' }, s.texto)),
      el('p', { class: 's' }, `Vence el ${fechaHora(s.vence * 1000)}`),
      s.fallos > 0 ? el('p', { class: 's' }, `${s.fallos} de 5 intentos fallidos en este teléfono`) : null,
      s.estado === 'por-atender' ? boton('Atender', 'btn', () => o.alAtender(s.id), err) : null,
      s.estado === 'mia' ? boton('Revisar y aprobar', 'btn', () => o.alAbrir(s.id)) : null,
    );
  return el(
    'section',
    { class: 'botones' },
    volver(o.alVolver),
    el('p', { class: 'eti' }, 'Equipo'),
    el('h1', {}, 'Enlaces de mis compañeros'),
    el('p', { class: 'lede' }, 'Un compañero te nombró respaldo de estos enlaces: si alguien abre uno y él no está, puedes aprobarlo tú. No ves lo que envió.'),
    o.solicitudes.length === 0 ? el('p', { class: 'vacio' }, 'Ningún compañero te ha nombrado respaldo de un enlace.') : el('ul', { class: 'lista' }, ...o.solicitudes.map(fila)),
    err,
    el('p', { class: 'aviso' }, 'Antes de aprobar: Llama a la persona que lo abrió, confirma que es quien tu compañero esperaba y pídele el código por la llamada.'),
  );
}
