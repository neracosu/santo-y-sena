// Que espera respuesta en el inicio, y en que orden. Sin DOM: se prueba en Node.
import type { EnlaceVisto } from './enlaces.js';
import { minutos, textoQuien, textoSolicitud, venceEn, vigencia } from './logica.js';
import type { SolicitudRespaldo } from './respaldos.js';
import type { Pendiente } from './telefono.js';

export type Espera =
  | { t: 'solicitud'; id: string; titulo: string; linea: string; viva: boolean }
  | { t: 'enlace'; id: string; titulo: string; linea: string }
  | { t: 'respaldo'; id: string; titulo: string; linea: string }
  | { t: 'altas'; n: number };

function solicitud(p: Pendiente, ahora: number): Espera {
  const s = p.solicitud;
  const v = vigencia(s, ahora);
  const cuando = v.viva ? `vence en ${minutos(v.restanteMs)}` : 'venció';
  return { t: 'solicitud', id: p.id, titulo: textoSolicitud(s).titulo, linea: `${textoQuien(s.quien)} · ${cuando}`, viva: v.viva };
}

function enlace(e: EnlaceVisto): Espera {
  const nota = e.nota === '' ? 'Sin mensaje' : `«${e.nota}»`;
  const linea = e.estado === 'filtrada' ? `${nota} · puede haberse filtrado` : nota;
  return { t: 'enlace', id: e.id, titulo: 'Alguien abrió tu enlace', linea };
}

/** Orden: solicitudes vivas (la que vence antes, primero), enlaces, respaldos, altas y, al final, las vencidas. */
export function esperas(o: {
  pendientes: Pendiente[];
  enlaces: EnlaceVisto[];
  respaldos: SolicitudRespaldo[];
  altas: number;
  ahora: number;
}): Espera[] {
  const porVencimiento = [...o.pendientes].sort((a, b) => venceEn(a.solicitud) - venceEn(b.solicitud));
  const viva = (p: Pendiente): boolean => vigencia(p.solicitud, o.ahora).viva;
  return [
    ...porVencimiento.filter(viva).map((p) => solicitud(p, o.ahora)),
    ...o.enlaces.filter((e) => e.estado === 'pendiente' || e.estado === 'filtrada').map(enlace),
    ...o.respaldos
      .filter((r) => r.estado === 'por-atender' || r.estado === 'mia')
      .map((r): Espera => ({ t: 'respaldo', id: r.id, titulo: `Un enlace de ${r.de} espera aprobación`, linea: 'Te eligió como compañero de respaldo' })),
    ...(o.altas > 0 ? [{ t: 'altas', n: o.altas } satisfies Espera] : []),
    ...porVencimiento.filter((p) => !viva(p)).map((p) => solicitud(p, o.ahora)),
  ];
}

/** El mensaje fijo de un aviso tocado: con una solicitud viva a la vista no se dice. */
export function mensajeFijo(mensaje: string | null | undefined, lista: Espera[]): string | null {
  return lista.some((e) => e.t === 'solicitud' && e.viva) ? null : (mensaje ?? null);
}
