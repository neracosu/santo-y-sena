// Service worker: solo los avisos Web Push. No guarda nada en cache: cada apertura trae la PWA del relevo.
// El aviso nunca dice que se pide: solo "Hay algo que aprobar", "Llego una clave nueva" o "Hay un aviso de tu
// negocio" (el relevo tampoco sabe mas).
import { atenderToque, opcionesAviso, type VentanaApp } from './aviso.js';

interface EventoExtensible extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface EventoAviso extends EventoExtensible {
  notification: Notification;
  data?: { text(): string } | null;
}
interface AmbitoSw {
  skipWaiting(): Promise<void>;
  registration: ServiceWorkerRegistration;
  clients: {
    claim(): Promise<void>;
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<VentanaApp[]>;
    openWindow(url: string): Promise<unknown>;
  };
  addEventListener(tipo: 'install' | 'activate' | 'push' | 'notificationclick', f: (e: EventoAviso) => void): void;
}

const sw = self as unknown as AmbitoSw;

sw.addEventListener('install', (e) => e.waitUntil(sw.skipWaiting()));
sw.addEventListener('activate', (e) => e.waitUntil(sw.clients.claim()));

sw.addEventListener('push', (e) => {
  let carga: string | null = null;
  try {
    carga = e.data ? e.data.text() : null;
  } catch {
    carga = null;
  }
  e.waitUntil(sw.registration.showNotification('Santo y Seña', opcionesAviso(carga)));
});

sw.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    sw.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((ventanas) => atenderToque(e.notification.tag, ventanas, (url) => sw.clients.openWindow(url))),
  );
});
