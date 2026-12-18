// Service worker: solo los avisos Web Push. No guarda nada en cache: cada apertura trae la PWA del relevo.
// El aviso nunca dice que se pide: solo «Hay algo que aprobar», «Llegó una clave generada» o «Hay un aviso de la
// puerta» (el relevo tampoco sabe mas).
import { etiquetaAviso, textoAviso } from './aviso.js';

interface EventoExtensible extends Event {
  waitUntil(p: Promise<unknown>): void;
}
interface EventoAviso extends EventoExtensible {
  notification: Notification;
  data?: { text(): string } | null;
}
interface ClienteVentana {
  url: string;
  focus(): Promise<unknown>;
}
interface AmbitoSw {
  skipWaiting(): Promise<void>;
  registration: ServiceWorkerRegistration;
  clients: {
    claim(): Promise<void>;
    matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<ClienteVentana[]>;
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
  e.waitUntil(
    sw.registration.showNotification('Santo y Seña', {
      body: textoAviso(carga),
      tag: etiquetaAviso(carga),
      icon: 'icono-192.png',
    }),
  );
});

sw.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ventanas) => {
      const abierta = ventanas.find((v) => new URL(v.url).pathname.startsWith('/app/'));
      return abierta ? abierta.focus() : sw.clients.openWindow('/app/');
    }),
  );
});
