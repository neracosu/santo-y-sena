// Arranque de la PWA: elige la pantalla, sondea el buzon mientras la app esta a la vista y conecta los botones.
// La logica vive en telefono.ts; aqui solo hay pegamento con el navegador.
import { deB64u } from '@santo-y-sena/nucleo/primitivas';
import { AlmacenIndexado } from './almacen.js';
import { AVISO_RESUELTA, AVISO_VENCIDA, leerEnlace, type Enlace } from './logica.js';
import { ErrorPasskey } from './passkey.js';
import * as P from './pantallas.js';
import { ErrorRelevo } from './relevo.js';
import { ErrorTelefono, Telefono, type Evento } from './telefono.js';

type Vista =
  | { v: 'sin-enlace' }
  | { v: 'invalido' }
  | { v: 'emparejar'; enlace: Enlace }
  | { v: 'codigo'; codigo: string }
  | { v: 'esperando' }
  | { v: 'falta-huella' }
  | { v: 'emparejado' }
  | { v: 'inicio' }
  | { v: 'detalle'; id: string }
  | { v: 'generada'; id: string };

const tel = new Telefono({ almacen: new AlmacenIndexado(), credenciales: navigator.credentials });
const raiz = document.getElementById('app')!;
let vista: Vista = { v: 'sin-enlace' };

const GENERICO = 'Algo salió mal. Vuelve a intentar.';

/** Solo mensajes propios llegan a la pantalla; lo demas (errores del navegador en ingles) se resume. */
function propio(e: unknown): Error {
  if (e instanceof ErrorPasskey || e instanceof ErrorRelevo || e instanceof ErrorTelefono) return e;
  return new Error(GENERICO);
}

function accion<A extends unknown[], R>(f: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a) => {
    try {
      return await f(...a);
    } catch (e) {
      throw propio(e);
    }
  };
}

function esIphone(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function avisosPosibles(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission !== 'granted';
}

async function suscribir(pedirPermiso: boolean): Promise<void> {
  const clave = await tel.vapid();
  if (!clave) throw new ErrorTelefono('El servidor todavía no tiene los avisos configurados.');
  if (pedirPermiso) {
    const permiso = await Notification.requestPermission();
    if (permiso !== 'granted') throw new ErrorTelefono('No diste permiso para los avisos. Puedes activarlos en los ajustes del navegador.');
  }
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deB64u(clave).slice().buffer as ArrayBuffer }));
  await tel.activarAvisos(sub.toJSON());
}

const activarAvisos = accion(async () => {
  await suscribir(true);
  P.avisar('Avisos activados.');
  await pintar();
});

function ir(v: Vista): void {
  vista = v;
  void pintar();
}

async function pintar(): Promise<void> {
  const v = vista;
  let n: Node;
  switch (v.v) {
    case 'sin-enlace':
      n = P.pantallaSinEnlace();
      break;
    case 'invalido':
      n = P.pantallaEnlaceInvalido();
      break;
    case 'emparejar':
      n = P.pantallaEmparejar({
        yaEmparejado: (await tel.fase()) !== 'nuevo',
        iphone: esIphone(),
        alCrear: accion(async () => {
          const fecha = new Date().toLocaleDateString('es-VE');
          const { codigo } = await tel.emparejar(v.enlace, `Santo y Seña (${fecha})`);
          ir({ v: 'codigo', codigo });
          void bucle();
        }),
      });
      break;
    case 'codigo':
      n = P.pantallaCodigo(v.codigo);
      break;
    case 'esperando':
      n = P.el(
        'section',
        { class: 'botones' },
        P.el('p', { class: 'eti' }, 'Emparejar'),
        P.el('h1', {}, 'Emparejamiento a medias'),
        P.el('p', { class: 'lede' }, 'Si ya escribiste el código en la terminal, espera aquí unos segundos. Si no, vuelve a empezar con santo emparejar.'),
        P.el('p', { class: 'espera' }, 'Esperando la confirmación de la terminal…'),
      );
      break;
    case 'falta-huella':
      n = P.pantallaFaltaHuella(
        accion(async () => {
          await tel.terminarEmparejo();
          ir({ v: 'emparejado' });
        }),
      );
      break;
    case 'emparejado':
      n = P.pantallaEmparejado({ avisos: avisosPosibles(), alAvisos: activarAvisos, alSeguir: () => ir({ v: 'inicio' }) });
      break;
    case 'inicio':
      n = P.pantallaInicio({
        pendientes: await tel.solicitudes(),
        estado: await tel.estado(),
        generadas: await tel.generadas(),
        ahora: Date.now(),
        avisos: avisosPosibles(),
        alAbrir: (id) => ir({ v: 'detalle', id }),
        alRevocar: accion(async (alias: string) => {
          await tel.revocar(alias);
          P.avisar(`Pedí revocar «${alias}».`);
        }),
        alBloquear: accion(async () => {
          await tel.bloquear();
          P.avisar('Pedí bloquear la bóveda.');
        }),
        alAvisos: activarAvisos,
        alVerGenerada: (id) => ir({ v: 'generada', id }),
        alOlvidar: accion(async () => {
          const ok = window.confirm(
            '¿Olvidar este teléfono? Dejará de aprobar. Para volver a usarlo tendrás que correr santo emparejar con tu frase. La llave del Gestor de contraseñas de Google se borra aparte.',
          );
          if (!ok) return;
          await tel.olvidar();
          ir({ v: 'sin-enlace' });
        }),
      });
      break;
    case 'detalle': {
      const p = await tel.solicitud(v.id);
      if (!p) {
        P.avisar(AVISO_RESUELTA);
        return ir({ v: 'inicio' });
      }
      n = P.pantallaDetalle({
        p,
        ahora: Date.now(),
        alVolver: () => ir({ v: 'inicio' }),
        alAprobar: accion(async () => {
          const r = await tel.aprobar(v.id);
          if (r === 'ok') P.avisar('Aprobado. Ya se lo dije a tu servidor.');
          else if (r === 'vencida') {
            P.avisar(AVISO_VENCIDA);
            return void pintar();
          } else P.avisar(AVISO_RESUELTA);
          ir({ v: 'inicio' });
        }),
        alRechazar: accion(async () => {
          const r = await tel.rechazar(v.id);
          P.avisar(r === 'ok' ? 'Rechazado.' : AVISO_RESUELTA);
          ir({ v: 'inicio' });
        }),
      });
      break;
    }
    case 'generada':
      n = P.pantallaGenerada({
        alMostrar: accion(() => tel.verGenerada(v.id)),
        alOlvidar: accion(async () => {
          await tel.olvidarGenerada(v.id);
          ir({ v: 'inicio' });
        }),
        alVolver: () => ir({ v: 'inicio' }),
      });
      break;
  }
  if (vista === v) raiz.replaceChildren(n);
}

async function alEventos(ev: Evento[]): Promise<void> {
  for (const e of ev) {
    if (e.t === 'emparejado') return ir({ v: 'emparejado' });
    if (e.t === 'falta-huella') return ir({ v: 'falta-huella' });
    if (e.t === 'resuelta' && vista.v === 'detalle' && vista.id === e.id) {
      P.avisar(AVISO_RESUELTA);
      return ir({ v: 'inicio' });
    }
  }
  if (vista.v === 'inicio') await pintar();
}

// ---------- sondeo del buzon ----------

let sondeo: AbortController | null = null;
const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function bucle(): Promise<void> {
  if (sondeo) return;
  const ctl = new AbortController();
  sondeo = ctl;
  let pausa = 0;
  try {
    while (!ctl.signal.aborted && document.visibilityState === 'visible') {
      if ((await tel.fase()) === 'nuevo') break;
      try {
        const ev = await tel.recibir(25, ctl.signal);
        pausa = 0;
        if (ev.length > 0) await alEventos(ev);
      } catch {
        if (ctl.signal.aborted) break;
        pausa = Math.min(pausa ? pausa * 2 : 2000, 30_000);
        await dormir(pausa);
      }
    }
  } finally {
    if (sondeo === ctl) sondeo = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void pintar();
    void bucle();
  } else {
    sondeo?.abort();
    sondeo = null;
  }
});

// ---------- arranque ----------

async function desdeEnlace(): Promise<boolean> {
  const h = location.hash;
  if (!h) return false;
  // el secreto no se queda en la barra ni en el historial
  history.replaceState(null, '', location.pathname + location.search);
  try {
    ir({ v: 'emparejar', enlace: leerEnlace(h) });
  } catch {
    ir({ v: 'invalido' });
  }
  return true;
}

async function iniciar(): Promise<void> {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => undefined);
  }
  if (!(await desdeEnlace())) {
    const f = await tel.fase();
    ir(f === 'nuevo' ? { v: 'sin-enlace' } : f === 'esperando-ktel' ? { v: 'esperando' } : f === 'falta-huella' ? { v: 'falta-huella' } : { v: 'inicio' });
    if (f === 'listo' && 'Notification' in window && Notification.permission === 'granted') {
      // el relevo pudo perder la suscripcion: se vuelve a mandar sin preguntar
      suscribir(false).catch(() => undefined);
    }
  }
  void bucle();
}

window.addEventListener('hashchange', () => void desdeEnlace());
void iniciar();
