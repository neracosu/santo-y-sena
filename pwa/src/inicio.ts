// Que espera respuesta en el inicio, y en que orden. Sin DOM: se prueba en Node.
import type { EnlaceVisto } from './enlaces.js';
import { textoQuien, textoSolicitud, vigencia } from './logica.js';
import type { SolicitudRespaldo } from './respaldos.js';
import type { Pendiente } from './telefono.js';

export type Espera =
  | { t: 'solicitud'; id: string; titulo: string; linea: string; viva: boolean }
  | { t: 'enlace'; id: string; titulo: string; linea: string }
  | { t: 'respaldo'; id: string; titulo: string; linea: string }
  | { t: 'altas'; n: number };

function minutos(ms: number): string {
  const m = Math.ceil(ms / 60_000);
  return m <= 1 ? 'menos de 1 minuto' : `${m} minutos`;
}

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
  const porVencimiento = [...o.pendientes].sort((a, b) => a.solicitud.vence - b.solicitud.vence);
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
