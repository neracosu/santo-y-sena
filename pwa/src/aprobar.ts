// Lo que se dice de cada solicitud, en palabras llanas: la frase «si apruebas…», quien la origina, el resultado y a
// donde lleva el toque de un aviso. Puro. Nunca es mas permisivo que textoSolicitud: lo que ella no entiende, no se dice.
import type { Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { detalleDe, hace, minutos, neutralizar, texto, textoSolicitud, vigencia } from './logica.js';

/** Frase llana de lo que pasa si se aprueba; null si la solicitud no se entiende. */
export function siApruebas(s: Solicitud): string | null {
  if (!textoSolicitud(s).entendida) return null;
  const d = detalleDe(s);
  switch (s.tipo) {
    case 'desbloquear': {
      const conClave = typeof d.alias === 'string' && d.alias !== '';
      const clave = `tu servidor podrá usar la clave «${texto(d, 'alias')}» hasta que la cierres`;
      const negocio = 'las personas de tu negocio podrán entrar hoy a los sistemas de abajo';
      // pueden venir las dos cosas: no se calla ninguna
      if ('jornada' in d) return conClave ? `Se abre la bóveda, ${clave} y ${negocio}.` : `Se abre la bóveda y ${negocio}.`;
      if (conClave) return `Se abre la bóveda y ${clave}.`;
      return 'Tu servidor podrá usar las claves que tú permitas, hasta que cierres la bóveda.';
    }
    case 'permiso':
      return `Tu servidor podrá usar la clave «${texto(d, 'alias')}» hasta que cierres la bóveda.`;
    case 'uso':
      return `Tu servidor usará la clave «${texto(d, 'alias')}» una sola vez.`;
    case 'tope':
      return `La clave «${texto(d, 'alias')}» podrá usarse otras ${d.tope as number} veces en la próxima hora.`;
    case 'agregar': {
      const x = texto(d, 'alias');
      // las de programa no van a la boveda y se entregan sin permiso (especificacion 15.2 a 15.4). Solo se presenta
      // como nueva la que trae el destino de agregar: cualquier otra marca es un cambio
      if (d.tipo === 'programa') {
        const nueva = d.destino === 'programas de este usuario' && d.reemplaza !== true;
        return nueva
          ? `Se guarda «${x}» para los programas de tu servidor. Podrán leerla sin pedirte permiso, también con la bóveda cerrada.`
          : `Se cambia «${x}», que usan los programas de tu servidor. Podrán leer el valor nuevo sin pedirte permiso, también con la bóveda cerrada.`;
      }
      if (d.reemplaza === true) return `Se guarda la clave «${x}» en tu bóveda y reemplaza la que había con ese nombre.`;
      return `Se guarda una clave nueva en tu bóveda con el nombre «${x}».`;
    }
    case 'generar':
      return `Se crea en tu base de datos «${texto(d, 'base')}» un usuario con permisos de ${texto(d, 'permisos')}, y su clave llega a este teléfono.`;
    case 'politica':
      return `Cambian las reglas para usar la clave «${texto(d, 'alias')}»: quedan como se ve abajo.`;
    case 'jornada':
      return 'Las personas de tu negocio podrán entrar hoy a los sistemas de abajo, hasta que la bóveda se cierre.';
    case 'sistema': {
      if (d.accion === 'quitar') {
        return `Se borra el sistema «${texto(d, 'nombre')}» y todas las personas pierden el acceso a él. Su clave guardada también se borra si ningún otro sistema la usa.`;
      }
      const nombre = neutralizar((d.sistema as { nombre: string }).nombre);
      return `Las personas que tú elijas podrán entrar a «${nombre}» sin conocer su clave.`;
    }
    case 'persona': {
      const n = texto(d, 'nombre');
      if (d.accion === 'confirmar') return `${n} podrá entrar a los sistemas que le asignes. Aprueba solo si te dijo este mismo código.`;
      if (d.accion === 'quitar') return `${n} pierde el acceso a todos los sistemas.`;
      return `El acceso de ${n} queda como se ve abajo. Si estaba cortado, lo recupera.`;
    }
    case 'ruta-web': {
      const accion = d.clase === 'descarga' ? 'descargar de' : 'abrir';
      return `${texto(d, 'persona')} podrá ${accion} esa dirección en «${texto(d, 'sistema')}» durante 10 minutos.`;
    }
  }
}

/** true si la origina otra persona: el boton de rechazo dice «No aprobar». */
export function laPideOtraPersona(s: Solicitud): boolean {
  if (!textoSolicitud(s).entendida) return false;
  return s.tipo === 'ruta-web' || (s.tipo === 'persona' && detalleDe(s).accion === 'confirmar');
}

export const TEXTO_NO_FUI_YO = 'No fui yo';
export const TEXTO_NO_APROBAR = 'No aprobar';
export const FRASE_FIJA = '¿Tú lo pediste? Aprueba. Si no, toca «No fui yo».';
export const FRASE_FIJA_OTRA = '¿Esperabas esto de esa persona? Aprueba. Si no, toca «No aprobar».';

/** «Hace 1 minuto · tienes 5 minutos» / «Hace 12 minutos · venció». */
export function textoCuando(s: Solicitud, ahora: number): string {
  const v = vigencia(s, ahora);
  let queda = 'venció';
  if (v.viva) queda = v.restanteMs <= 60_000 ? 'tienes menos de un minuto' : `tienes ${minutos(v.restanteMs)}`;
  return `${hace(ahora - s.creada)} · ${queda}`;
}

export type Resultado =
  | { t: 'aprobada'; titulo: string; texto: string }
  | { t: 'rechazada'; titulo: string; texto: string; ofreceCerrar: boolean };

function textoAprobada(s: Solicitud): string {
  const generico = 'Hecho. Ya se lo dijimos a tu servidor.';
  if (!textoSolicitud(s).entendida) return generico;
  const d = detalleDe(s);
  switch (s.tipo) {
    case 'desbloquear': {
      const clave = typeof d.alias === 'string' && d.alias !== '' ? `tu servidor ya puede usar la clave «${texto(d, 'alias')}»` : null;
      const negocio = 'jornada' in d ? 'tu negocio quedó abierto por hoy' : null;
      if (clave && negocio) return `La bóveda quedó abierta, ${clave} y ${negocio}.`;
      const extra = clave ?? negocio;
      return extra ? `La bóveda quedó abierta y ${extra}.` : 'La bóveda quedó abierta.';
    }
    case 'permiso':
    case 'uso':
    case 'tope':
      return `Tu servidor ya puede usar la clave «${texto(d, 'alias')}».`;
    case 'agregar':
      return d.tipo === 'programa'
        ? `«${texto(d, 'alias')}» quedó guardada para los programas de tu servidor.`
        : `La clave «${texto(d, 'alias')}» quedó guardada.`;
    case 'generar':
      return 'El usuario se está creando. Su clave te llega aquí en un momento.';
    case 'politica':
      return 'El cambio quedó hecho.';
    case 'persona':
      return d.accion === 'confirmar'
        ? `${texto(d, 'nombre')} ya es parte de tu negocio. Dale acceso a sus sistemas en «Mi negocio».`
        : generico;
    case 'ruta-web':
      return `${texto(d, 'persona')} ya puede seguir.`;
    case 'jornada':
    case 'sistema':
      return generico;
  }
}

export function resultadoAprobar(s: Solicitud): Resultado {
  return { t: 'aprobada', titulo: 'Aprobado', texto: textoAprobada(s) };
}

/** `estado` null: no se sabe si la boveda esta abierta, y entonces se ofrece cerrarla. */
export function resultadoRechazar(s: Solicitud, estado: { desbloqueada: boolean } | null): Resultado {
  if (laPideOtraPersona(s)) {
    return { t: 'rechazada', titulo: 'No se aprobó', texto: 'Esa persona tendrá que pedirlo otra vez.', ofreceCerrar: false };
  }
  const ofreceCerrar = estado === null || estado.desbloqueada;
  const mensaje = ofreceCerrar
    ? 'Si no sabes quién lo pidió, cierra la bóveda y revisa tu servidor.'
    : 'Si no sabes quién lo pidió, revisa tu servidor. La bóveda está cerrada.';
  return { t: 'rechazada', titulo: 'No se aprobó nada', texto: mensaje, ofreceCerrar };
}

/** A donde lleva el toque de un aviso. `vivas`: ids de las solicitudes vivas; `enTarea`: hay una tarea a medias. */
export type DestinoAviso = { t: 'detalle'; id: string } | { t: 'inicio'; mensaje: string | null } | { t: 'negocio' } | { t: 'nada' };

export const MENSAJE_NADA_ESPERA = 'No hay ninguna solicitud esperando.';

/** `leido`: se pudo leer el buzon; sin eso no se afirma que no hay nada. */
export function destinoDeAviso(o: { etiqueta: string; vivas: string[]; enTarea: boolean; leido: boolean }): DestinoAviso {
  if (o.enTarea) return { t: 'nada' };
  if (o.etiqueta === 'santo-aviso') return { t: 'negocio' };
  if (o.etiqueta === 'santo-aprobar') {
    const [id, ...otras] = o.vivas;
    if (id === undefined) return { t: 'inicio', mensaje: o.leido ? MENSAJE_NADA_ESPERA : null };
    if (otras.length === 0) return { t: 'detalle', id };
  }
  return { t: 'inicio', mensaje: null };
}

/**
 * Si el toque de un aviso no debe mover a la persona. El detalle de una solicitud que ya no esta viva no cuenta: desde
 * ahi se va a la nueva.
 */
export function hayTarea(o: { conBarra: boolean; detalleVencido: boolean; hoja: boolean; subida: boolean; editado: boolean; accion: boolean }): boolean {
  return o.hoja || o.subida || o.editado || o.accion || (!o.conBarra && !o.detalleVencido);
}
