// Web Push: el aviso lleva solo {"t":"hay-algo"} (una solicitud), {"t":"generada"} (llego una clave generada) o
// {"t":"aviso"} (un aviso de la puerta, 13.3). Para los enlaces (14): {"t":"enlace"} (alguien abrio tu enlace).
import { readFileSync, statSync } from 'node:fs';
import * as webpush from 'web-push';
import type { Suscripcion } from './buzones.js';

export const CARGA_PUSH = '{"t":"hay-algo"}';
export const CARGA_PUSH_GENERADA = '{"t":"generada"}';
export const CARGA_PUSH_AVISO = '{"t":"aviso"}';
export const CARGA_PUSH_ENLACE = '{"t":"enlace"}';
export type EnviarPush = (sub: Suscripcion, carga: string) => Promise<void>;

export interface Vapid {
  subject: string;
  publicKey: string;
  privateKey: string;
}

/** Lee el archivo VAPID (JSON, modo 600). */
export function leerVapid(ruta: string): Vapid {
  if ((statSync(ruta).mode & 0o077) !== 0) throw new Error('El archivo VAPID debe tener modo 600.');
  const j = JSON.parse(readFileSync(ruta, 'utf8')) as Partial<Vapid>;
  if (!j.subject || !j.publicKey || !j.privateKey) throw new Error('El archivo VAPID está incompleto.');
  return { subject: j.subject, publicKey: j.publicKey, privateKey: j.privateKey };
}

export function pushWeb(v: Vapid): EnviarPush {
  return async (sub, carga) => {
    await webpush.sendNotification(sub, carga, {
      vapidDetails: { subject: v.subject, publicKey: v.publicKey, privateKey: v.privateKey },
      TTL: 3600,
      timeout: 10_000,
      urgency: 'high',
    });
  };
}

/** Solo los servicios de push conocidos: evita que el relevo haga peticiones a destinos arbitrarios. */
export function hostPushPermitido(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '') return false;
  const h = u.hostname.toLowerCase();
  return (
    h === 'fcm.googleapis.com' ||
    h.endsWith('.push.services.mozilla.com') ||
    h.endsWith('.push.apple.com') ||
    h.endsWith('.notify.windows.com')
  );
}

export function suscripcionValida(x: unknown): x is Suscripcion {
  if (typeof x !== 'object' || x === null) return false;
  const s = x as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  return (
    typeof s.endpoint === 'string' &&
    s.endpoint.length <= 2048 &&
    hostPushPermitido(s.endpoint) &&
    typeof s.keys === 'object' &&
    s.keys !== null &&
    typeof s.keys.p256dh === 'string' &&
    s.keys.p256dh.length <= 256 &&
    typeof s.keys.auth === 'string' &&
    s.keys.auth.length <= 256
  );
}
