// Instalar la app: lo que dice el navegador sobre ella. Sin DOM: la ventana se inyecta para probar.

export const TEXTO_NO_INSTALO = 'No se pudo instalar desde aquí. Prueba con el menú de tu navegador, «Instalar app».';

/** `fallo`: el navegador no pudo mostrar su dialogo, asi que la persona no contesto nada. */
export type ResultadoInstalar = 'aceptada' | 'rechazada' | 'fallo';

/** El evento de Chrome (no esta en los tipos del DOM): lo minimo que se usa. */
interface EventoInstalar {
  preventDefault(): void;
  prompt(): Promise<unknown>;
  userChoice: Promise<{ outcome: string }>;
}

interface Ventana {
  addEventListener(t: string, f: (e: unknown) => void): void;
  matchMedia(q: string): { matches: boolean };
  navigator: { standalone?: boolean };
}

export function crearInstalador(v: Ventana): {
  /** abierta como app (display-mode: standalone, o navigator.standalone en iPhone) o recien instalada */
  instalada(): boolean;
  /** el navegador disparo beforeinstallprompt y no se ha usado */
  sePuede(): boolean;
  /** muestra el dialogo del navegador y dice que contesto la persona */
  instalar(): Promise<ResultadoInstalar>;
} {
  // cada evento sirve para un solo dialogo
  let evento: EventoInstalar | null = null;
  let recienInstalada = false;
  v.addEventListener('beforeinstallprompt', (e) => {
    // sin el aviso propio del navegador: la app lo ofrece en su momento
    (e as EventoInstalar).preventDefault();
    evento = e as EventoInstalar;
  });
  v.addEventListener('appinstalled', () => {
    recienInstalada = true;
    evento = null;
  });
  return {
    instalada: () => recienInstalada || v.matchMedia('(display-mode: standalone)').matches || v.navigator.standalone === true,
    sePuede: () => evento !== null,
    async instalar() {
      const e = evento;
      if (!e) return 'rechazada';
      evento = null;
      try {
        await e.prompt();
        return (await e.userChoice).outcome === 'accepted' ? 'aceptada' : 'rechazada';
      } catch {
        return 'fallo';
      }
    },
  };
}
