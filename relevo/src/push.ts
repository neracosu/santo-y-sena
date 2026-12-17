// Web Push: el aviso lleva solo {"t":"hay-algo"}.
import { readFileSync, statSync } from 'node:fs';
import webpush from 'web-push';
import type { Suscripcion } from './buzones.js';

export const CARGA_PUSH = '{"t":"hay-algo"}';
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
  if (!j.subject || !j.publicKey || !j.privateKey) throw new Error('El archivo VAPID esta incompleto.');
  return { subject: j.subject, publicKey: j.publicKey, privateKey: j.privateKey };
}

export function pushWeb(v: Vapid): EnviarPush {
  return async (sub, carga) => {
    await webpush.sendNotification(sub, carga, {
      vapidDetails: { subject: v.subject, publicKey: v.publicKey, privateKey: v.privateKey },
      TTL: 3600,
      urgency: 'high',
    });
  };
}

export function suscripcionValida(x: unknown): x is Suscripcion {
  if (typeof x !== 'object' || x === null) return false;
  const s = x as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  return (
    typeof s.endpoint === 'string' &&
    s.endpoint.length <= 2048 &&
    s.endpoint.startsWith('https://') &&
    typeof s.keys === 'object' &&
    s.keys !== null &&
    typeof s.keys.p256dh === 'string' &&
    s.keys.p256dh.length <= 256 &&
    typeof s.keys.auth === 'string' &&
    s.keys.auth.length <= 256
  );
}
