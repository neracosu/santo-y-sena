// Arranque de la PWA: elige la pantalla, sondea el buzon mientras la app esta a la vista y conecta los botones.
// La logica vive en telefono.ts; aqui solo hay pegamento con el navegador.
import { planDeTrozos } from '@santo-y-sena/nucleo/enlaces';
import { deB64u } from '@santo-y-sena/nucleo/primitivas';
import { AlmacenIndexado } from './almacen.js';
import { destinoDeAviso, hayTarea, resultadoAprobar, resultadoRechazar, type Resultado } from './aprobar.js';
import { AVISO_ENLACE, AVISO_PUERTA, etiquetaDeHash, etiquetaDeMensaje, FRAGMENTO_AVISO } from './aviso.js';
import { cancelarHojas, hojaAbierta, olvidarHojas, trasLaHoja, vigilarHojas } from './dom.js';
import { AccionesEnMarcha, AccionesPorVista, cortarSubidaAlSalir, NavegacionAplazada, noSeInterrumpe, sigueEnFormulario, frenoAntesDeEnviar, AVISO_DEL_FRENO, repintadoLibre, repintadoPropio, detenerOAvisar, responderReintento, retroceder, avisarMientrasSube } from './durante-subida.js';
import { TEXTO_PEDIDA_OTRA } from './textos-enlace.js';
import { Emisor, ErrorEnvio, type EnlaceVisto } from './enlaces.js';
import { Equipos, ErrorEquipos, type AltaVista } from './equipos.js';
import { esperas, mensajeFijo, type Espera } from './inicio.js';
import { crearInstalador, TEXTO_NO_INSTALO } from './instalar.js';
import { crearSondeo, Lecturas, PLAZO_TOQUE_MS } from './lecturas.js';
import { AVISO_RESUELTA, clasificarPegado, clasificarTexto, neutralizar, TEXTO_GENERICO, vigencia, type Enlace } from './logica.js';
import { ErrorMiembro, Miembro, sePuedeReintentar, TEXTO_ALTA_SIN_CONFIRMAR, TEXTO_ALTA_VENCIDA, type ParaTelefono } from './miembro.js';
import {
  agregarSistema, armarSistemaNuevo, ErrorAMedias, terminarSistema, cargarResumen, cortarAhora, detalleCambiarPersona, ErrorPanel, NO_ENTIENDE_RESPUESTA, ESPERA_NAVEGADOR_MS, leerCampos, leerInvitacion,
  leerRegistro, leerSalud, pedirAprobacion, sistemaConReceta, textoSalud, type CampoVisto, type FilaVista, type Resumen, type SistemaGuardado,
} from './panel.js';
import { conBarra, pantallaDeFase, pestanaDe, pestanasDe, RAIZ, Recorrido, type QueTelefono } from './navegacion.js';
import { ErrorPasskey } from './passkey.js';
import * as P from './pantallas.js';
import * as PC from './pantallas-conectar.js';
import * as PE from './pantallas-enlaces.js';
import * as PQ from './pantallas-equipos.js';
import { pantallaInicio } from './pantallas-inicio.js';
import * as M from './pantallas-miembro.js';
import * as PP from './pantallas-panel.js';
import { barra, cambiarBarra, pantallaMas, pantallaNegocio } from './pantallas-pestanas.js';
import { ErrorRelevo } from './relevo.js';
import { AVISO_RESPALDO, Respaldos } from './respaldos.js';
import { TEXTO_SUBIDA_CANCELADA, type Avance } from './subida.js';
import { ErrorTelefono, Telefono, type Evento, type ResultadoRespuesta } from './telefono.js';

type Vista =
  | { v: 'invalido' }
  // en iPhone, antes del paso 1; `completo` es el enlace tal como llego, para copiarlo (lleva un secreto: solo vive aqui)
  | { v: 'instalar-iphone'; enlace: Enlace; completo: string }
  | { v: 'emparejar'; enlace: Enlace }
  // `buzon`: el del intento, para saber si fue ese el que termino de conectarse
  | { v: 'codigo'; codigo: string; buzon: string | undefined }
  | { v: 'esperando' }
  | { v: 'falta-huella' }
  | { v: 'dejar-avisar' }
  | { v: 'instalar-android' }
  | { v: 'emparejado' }
  // `mensaje`: lo que se dice al llegar desde un aviso; se borra al salir
  | { v: 'inicio' | 'miembro' | 'sin-enlace'; mensaje?: string | null }
  | { v: 'mas' }
  | { v: 'negocio' }
  // como conectar este telefono (se llega desde el inicio)
  | { v: 'conectar' }
  | { v: 'detalle'; id: string }
  // en que quedo una solicitud: se queda hasta «Listo»
  | { v: 'resultado'; r: Resultado }
  | { v: 'generada'; id: string }
  | { v: 'sin-equipo' }
  | { v: 'invalido-miembro' }
  | { v: 'alta-miembro'; invitacion: { idInv: Uint8Array; secreto: Uint8Array; pkAgente: Uint8Array; dominio: string } }
  | { v: 'codigo-miembro'; codigo: string; vencida?: boolean }
  | { v: 'alta-vencida'; texto: string }
  | { v: 'entrada'; id: string; p: ParaTelefono }
  // en que quedo la entrada desde una computadora
  | { v: 'resultado-entrada'; ok: boolean; texto: string }
  | { v: 'equipo' }
  | { v: 'invitacion'; nombre: string; enlace: string; vence: string }
  | { v: 'persona'; id: string }
  | { v: 'sistemas' }
  | { v: 'sistema-nuevo' }
  | { v: 'ensenar'; id: string; campos: CampoVisto[] }
  | { v: 'hoy' }
  | { v: 'registro'; persona: string; sistema: string }
  // `formulario`: el que se esta viendo; si la subida de su archivo no termina, se vuelve a el con lo escrito
  | { v: 'enviar'; formulario?: HTMLElement }
  | { v: 'subiendo'; subida: Subida }
  | { v: 'enlace-creado'; enlace: string; vence: number; companeros: number }
  | { v: 'enlaces' }
  // `sigue`: con dos aparatos, la solicitud (su hora) para la que se toco «Seguir»; al volver a entrar se pregunta otra vez
  | { v: 'aprobar-enlace'; id: string; sigue?: number }
  // aprobado: se queda hasta «Listo»
  | { v: 'entregado'; archivo: boolean; porCompanero?: boolean }
  // equipos de la fase 3 (nada que ver con 'equipo', que es el panel del dueno de la fase 1b)
  | { v: 'equipo-nuevo' }
  | { v: 'mi-equipo' }
  | { v: 'invitacion-equipo'; enlace: string; vence: number }
  | { v: 'auditoria-equipo'; reintento?: boolean }
  | { v: 'respaldos' }
  | { v: 'aprobar-respaldo'; id: string; sigue?: number };

const almacen = new AlmacenIndexado();
const aLaVista = (): boolean => document.visibilityState === 'visible';
const lecturas = new Lecturas();
const tel = new Telefono({ almacen, credenciales: navigator.credentials, lecturas, aLaVista });
// el modo miembro habla directo con la puerta por HTTPS: nunca por el relevo
const miembro = new Miembro({ almacen, credenciales: navigator.credentials });
// enviar una clave por un enlace (fase 2): no necesita ni el emparejamiento ni un equipo
const emisor = new Emisor({ almacen, origen: location.origin });
// equipos y aprobadores de respaldo (fase 3): solo si el servidor los ofrece; si no, la app no muestra nada de esto
const equipos = new Equipos({ almacen, emisor });
const respaldos = new Respaldos({ almacen, equipos });
let hayEquipos = false;
const raiz = document.getElementById('app')!;
const lugarBarra = document.getElementById('barra')!;
let vista: Vista = { v: 'sin-enlace' };
// lo que el boton de atras recuerda: las vistas, al paso del historial del navegador
const recorrido = new Recorrido<Vista>(history);
const edicion = P.vigilarEdicion(raiz);
// desde el arranque: el navegador avisa que se puede instalar cuando quiere, una sola vez
const instalador = crearInstalador(window as Parameters<typeof crearInstalador>[0]);

const GENERICO = 'Algo salió mal. Vuelve a intentar.';

/** Solo mensajes propios llegan a la pantalla; lo demas (errores del navegador en ingles) se resume. */
function propio(e: unknown): Error {
  if (e instanceof ErrorPasskey || e instanceof ErrorRelevo || e instanceof ErrorTelefono || e instanceof ErrorMiembro || e instanceof ErrorPanel || e instanceof ErrorEnvio || e instanceof ErrorEquipos) return e;
  return new Error(GENERICO);
}

// lo que la persona puso en marcha en cada pantalla (huella, envio): volver a la app no la repinta mientras tanto
const acciones = new AccionesPorVista();

function accion<A extends unknown[], R>(f: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a) => {
    try {
      return await acciones.correr(vista, () => f(...a));
    } catch (e) {
      throw propio(e);
    }
  };
}

function esIphone(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function avisosPosibles(): boolean {
  // con el permiso ya negado el navegador no vuelve a preguntar: no se ofrece un boton que no puede funcionar
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission === 'default';
}

/** Ya hay permiso: a quien envia se le dice que le avisaremos cuando abran su enlace. */
function avisosActivos(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission === 'granted';
}

async function suscribir(pedirPermiso: boolean): Promise<void> {
  const clave = await tel.vapid();
  if (!clave) throw new ErrorTelefono('Tu servidor todavía no tiene los avisos configurados.');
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
  const v = vista;
  await suscribir(true);
  P.avisar('Avisos activados.');
  // no se repinta una pantalla que la persona ya dejo; el paso 4 va directo al final
  if (vista === v && v.v !== 'dejar-avisar') await pintar();
});

/** El navegador deja instalarla ahora y no esta instalada. */
const ofrecerInstalar = (): boolean => instalador.sePuede() && !instalador.instalada();

/** El dialogo de instalar del navegador. Si no se pudo mostrar, se dice como hacerlo a mano. */
async function instalarApp(): Promise<void> {
  if ((await instalador.instalar()) === 'fallo') P.avisar(TEXTO_NO_INSTALO);
}

/**
 * Lo que sigue a quedar conectado, en orden: pedir los avisos si todavia se puede (paso 4), ofrecer instalar la app y el
 * final. `avisosHechos`: ya se paso por el paso 4, con permiso o sin el.
 */
function trasConectar(avisosHechos = false): Vista {
  if (!avisosHechos && avisosPosibles()) return { v: 'dejar-avisar' };
  return ofrecerInstalar() ? { v: 'instalar-android' } : { v: 'emparejado' };
}

/** Lo que abre un enlace de conexion, venga de la barra o pegado. En iPhone sin instalar, primero como instalarla. */
function trasAbrirConexion(enlace: Enlace, completo: string): Vista {
  return esIphone() && !instalador.instalada() ? { v: 'instalar-iphone', enlace, completo } : { v: 'emparejar', enlace };
}

/** El buzon de lo que este guardado ahora: distingue un intento de conexion de otro. */
async function buzonActual(): Promise<string | undefined> {
  return (await tel.datosPublicos())?.buzonTel;
}

/**
 * La persona cancelo desde la vista `v` el intento cuyo buzon es `buzon`. Si el servidor gano (quedo conectado), sigue
 * como cualquier conexion; si no, corre `despues`.
 */
async function cancelarIntento(v: Vista, buzon: string | undefined, despues: () => unknown): Promise<void> {
  let conectado: boolean;
  cancelando = true;
  try {
    await tel.cancelarConexion();
    conectado = (await tel.fase()) === 'listo' && (await buzonActual()) === buzon;
  } finally {
    cancelando = false;
  }
  if (vista !== v) return;
  if (conectado) {
    P.avisar('Tu servidor ya había aceptado el código: este teléfono quedó conectado.');
    return ir(trasConectar());
  }
  await despues();
}

// mientras se cancela, «a medias» no se va sola: a donde ir lo decide quien cancelo
let cancelando = false;

// los toques de «Crear mi llave»: solo el ultimo puede deshacer lo suyo
let intentos = 0;

/** Un intento de conexion se deshizo sin que la persona estuviera mirandolo: lo que lo mostraba se pone al dia. */
function trasDeshacer(): void {
  if (vista.v === 'esperando' || VISTAS_PORTADA.includes(vista.v)) repintarSiLibre();
  void repintarBarra();
}

// ---------- enviar una clave por un enlace (fase 2) ----------

const VISTAS_PORTADA = ['sin-enlace', 'inicio', 'miembro', 'mas', 'negocio'];

/** La suscripcion de este navegador tambien avisa de los enlaces. S solo la guarda mientras haya alguno. */
async function suscribirEnlaces(pedirPermiso: boolean): Promise<void> {
  const clave = await emisor.vapid();
  if (!clave) throw new ErrorEnvio('El servidor todavía no tiene los avisos configurados.');
  if (pedirPermiso) {
    const permiso = await Notification.requestPermission();
    if (permiso !== 'granted') throw new ErrorEnvio('No diste permiso para los avisos. Puedes activarlos en los ajustes del navegador.');
  }
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deB64u(clave).slice().buffer as ArrayBuffer }));
  await emisor.activarAvisos(sub.toJSON());
}

function avisosDeEnlacesSiHayPermiso(): void {
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && Notification.permission === 'granted') {
    suscribirEnlaces(false).catch(() => undefined);
  }
}

async function copiarEnlace(texto: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(texto);
  } catch {
    throw new ErrorEnvio('No se pudo copiar. Mantén pulsado el enlace para copiarlo a mano.');
  }
}

async function compartirEnlace(texto: string): Promise<boolean> {
  try {
    await navigator.share({ text: texto });
    return true;
  } catch (e) {
    // quien cierra la hoja de compartir no hizo nada malo, pero tampoco lo mando
    if ((e as { name?: string } | null)?.name === 'AbortError') return false;
    throw new ErrorEnvio('No se pudo compartir. Usa el botón de copiar.');
  }
}

/** La subida de un archivo en esta ventana, hasta que termina o se acaba de deshacer. */
interface Subida {
  ctl: AbortController;
  archivo: File;
  /** a donde se vuelve si no termina, con todo lo escrito */
  formulario: HTMLElement;
  avance: Avance;
  /** mueve la barra de la pantalla que se esta viendo */
  mover: (a: Avance) => void;
  /** los enlaces que habia antes de empezar: el Emisor no dice el id hasta el final */
  antes: Set<string>;
}
let subida: Subida | null = null;

function subidaEnCurso(enlaces: EnlaceVisto[]): string | undefined {
  const s = subida;
  return s ? enlaces.find((e) => e.estado === 'subiendo' && !s.antes.has(e.id) && e.archivo?.tamano === s.archivo.size)?.id : undefined;
}

async function nombrarRespaldos(id: string, elegidos: string[]): Promise<void> {
  if (elegidos.length === 0) return;
  try {
    await equipos.delegar(id, elegidos);
  } catch (e) {
    // el enlace ya existe y sirve; lo que no quedo fue (todo o parte de) el respaldo, y se dice
    P.avisar(`El enlace se creó, pero no se pudo nombrar el respaldo. ${propio(e).message}`);
  }
}

async function crearDeTexto(f: PE.FormEnlace): Promise<{ id: string; enlace: string; vence: number }> {
  const r = await emisor.crear(f.secreto, { nota: f.nota, vigencia: f.vigencia });
  await nombrarRespaldos(r.id, f.respaldos);
  return r;
}

/**
 * Sube el archivo del formulario con la pantalla de avance a la vista. Salir de ella aborta (ver `ir`). Si no termina,
 * vuelve el mismo formulario, con lo escrito, y ahi se lee el motivo.
 */
async function enviarArchivo(f: PE.FormEnlace, archivo: File, formulario: HTMLElement): Promise<{ id: string; enlace: string; vence: number }> {
  const antes = new Set((await emisor.lista()).map((e) => e.id));
  // se fue de la pantalla mientras tanto: no se empieza nada ni se le trae de vuelta
  if (!sigueEnFormulario(vista, formulario)) throw new ErrorEnvio(TEXTO_SUBIDA_CANCELADA);
  const s: Subida = {
    ctl: new AbortController(), archivo, formulario, avance: { hechos: 0, total: planDeTrozos(archivo.size).trozos }, mover: () => undefined, antes,
  };
  subida = s;
  const quitarAviso = avisarMientrasSube(window, s.ctl.signal);
  ir({ v: 'subiendo', subida: s });
  try {
    let datos: Uint8Array;
    try {
      datos = new Uint8Array(await archivo.arrayBuffer());
    } catch {
      throw new ErrorEnvio('No se pudo leer el archivo. Vuelve a elegirlo.');
    }
    const r = await emisor.crearConArchivo(
      { nombre: archivo.name, tipo: archivo.type, datos },
      {
        nota: f.nota, mensaje: f.secreto, vigencia: f.vigencia, senal: s.ctl.signal,
        alAvanzar: (a) => {
          s.avance = a;
          s.mover(a);
        },
      },
    );
    await nombrarRespaldos(r.id, f.respaldos);
    if (s.ctl.signal.aborted) {
      // se cancelo cuando ya estaba terminando: ese enlace no se le va a mostrar a nadie
      await emisor.cancelar(r.id).catch(() => undefined);
      throw new ErrorEnvio(TEXTO_SUBIDA_CANCELADA);
    }
    return r;
  } catch (e) {
    if (vista.v === 'subiendo' && vista.subida === s) ir({ v: 'enviar', formulario });
    else if (!sigueEnFormulario(vista, formulario)) P.avisar(propio(e).message);
    throw e;
  } finally {
    quitarAviso();
    if (subida === s) subida = null;
    if (vista.v === 'enlaces') repintarSiLibre();
  }
}

/** Aborta la subida en curso si es la de ese enlace; false si ya no lo es. Nunca anula nada. */
async function cortarSubida(id: string): Promise<boolean> {
  if (!subida || subidaEnCurso(await emisor.lista()) !== id) return false;
  subida?.ctl.abort();
  return true;
}

const detenerSubida = accion((id: string) => detenerOAvisar(() => cortarSubida(id), P.avisar));

const cancelarEnlace = accion(async (id: string, reenviar = false) => {
  const v = vista;
  try {
    if (await cortarSubida(id)) return;
    await emisor.cancelar(id);
  } catch (e) {
    // se fue de la pantalla: la caja del error ya no se ve
    if (vista !== v) return P.avisar(propio(e).message);
    throw e;
  }
  // se fue a otra parte mientras tanto: no se la mueve de ahi
  if (vista !== v) return;
  ir({ v: reenviar ? 'enviar' : 'enlaces' });
});

// Sondeo de los enlaces: espera larga contra S mientras la app esta a la vista y haya algun enlace sin terminar.
let sondeoEnlaces: AbortController | null = null;
async function bucleEnlaces(): Promise<void> {
  if (sondeoEnlaces) return;
  const ctl = new AbortController();
  sondeoEnlaces = ctl;
  let pausa = 0;
  try {
    while (!ctl.signal.aborted && document.visibilityState === 'visible' && (await emisor.hayVivos())) {
      const desde = Date.now();
      try {
        const r = await emisor.sincronizar(25, ctl.signal);
        pausa = 0;
        if (r.nuevas.length > 0 && vista.v !== 'aprobar-enlace') P.avisar(AVISO_ENLACE);
        if (r.cambio && (VISTAS_PORTADA.includes(vista.v) || vista.v === 'enlaces' || vista.v === 'aprobar-enlace')) repintarSiLibre();
        if (r.cambio) void repintarBarra();
        // si S contesto sin esperar, no se le pregunta sin parar
        if (Date.now() - desde < 1000) await dormir(1000);
      } catch {
        if (ctl.signal.aborted) break;
        pausa = Math.min(pausa ? pausa * 2 : 2000, 30_000);
        await dormir(pausa);
      }
    }
  } finally {
    if (sondeoEnlaces === ctl) sondeoEnlaces = null;
  }
}

// ---------- equipos y aprobadores de respaldo (fase 3) ----------

const VISTAS_RESPALDO = ['respaldos', 'aprobar-respaldo', 'mi-equipo'];

// Sondeo de lo que este telefono custodia como respaldo (espera larga), mientras la app esta a la vista y tenga
// equipo. Quien espera a que lo incorporen pregunta de vez en cuando si ya entro.
let sondeoRespaldos: AbortController | null = null;
async function bucleRespaldos(): Promise<void> {
  if (sondeoRespaldos || !hayEquipos) return;
  const ctl = new AbortController();
  sondeoRespaldos = ctl;
  let pausa = 0;
  try {
    while (!ctl.signal.aborted && document.visibilityState === 'visible') {
      const fase = (await equipos.ver())?.fase;
      if (fase !== 'miembro' && fase !== 'pendiente') break;
      const desde = Date.now();
      try {
        if (fase === 'pendiente') {
          if ((await equipos.actualizar())?.fase === 'miembro') {
            P.avisar('Ya eres parte del equipo.');
            if (VISTAS_PORTADA.includes(vista.v) || vista.v === 'mi-equipo') repintarSiLibre();
          } else await dormir(8000);
          continue;
        }
        // en cada vuelta se pone al dia la lista del equipo (y, para quien administra, cuantos esperan entrar). Si S
        // entrega algo que no cuadra no se acepta nada: el motivo se lee en «Mi equipo».
        const antes = JSON.stringify(await equipos.ver());
        await equipos.actualizar().catch(() => undefined);
        if (JSON.stringify(await equipos.ver()) !== antes) {
          if (VISTAS_PORTADA.includes(vista.v)) repintarSiLibre();
          void repintarBarra();
        }
        const r = await respaldos.sincronizar(25, ctl.signal);
        pausa = 0;
        if (r.nuevas.length > 0 && vista.v !== 'aprobar-respaldo') P.avisar(AVISO_RESPALDO);
        if (r.cambio && (VISTAS_PORTADA.includes(vista.v) || VISTAS_RESPALDO.includes(vista.v))) repintarSiLibre();
        if (r.cambio) void repintarBarra();
        if (Date.now() - desde < 1000) await dormir(1000);
      } catch {
        if (ctl.signal.aborted) break;
        pausa = Math.min(pausa ? pausa * 2 : 2000, 30_000);
        await dormir(pausa);
      }
    }
  } finally {
    if (sondeoRespaldos === ctl) sondeoRespaldos = null;
  }
}

/** Guarda un texto como archivo. Un enlace con `download` a un Blob: sin HTML interpretado y sin salir del origen. */
function descargar(nombre: string, texto: string): void {
  const url = URL.createObjectURL(new Blob([texto], { type: 'text/csv;charset=utf-8' }));
  const a = P.el('a', { href: url, download: nombre });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Una accion sobre el equipo que termina repintando «Mi equipo» con un aviso breve. */
const enEquipo = <A extends unknown[]>(f: (...a: A) => Promise<unknown>, listo: string) =>
  accion(async (...a: A) => {
    await f(...a);
    P.avisar(listo);
    await repintarPropio();
  });

const olvidarEquipo = accion(async () => {
  await respaldos.olvidarTodo();
  await equipos.olvidar();
  await inicioSegunFase();
});

/** El texto que se le muestra a la persona por un fallo del modo miembro: siempre uno propio. */
function textoDe(e: unknown): string {
  return e instanceof ErrorMiembro || e instanceof ErrorPasskey ? e.message : TEXTO_GENERICO;
}

// modo telefono: crear, abrir y aprobar la entrada con una huella; despues la app va al canje de la puerta
const entrarAqui = accion(async () => {
  const { url } = await miembro.entrarAqui();
  location.assign(url);
});

const olvidarMiembro = accion(async () => {
  await miembro.olvidar();
  await inicioSegunFase();
});

// ---------- panel del dueno (13.3) ----------

const VISTAS_PANEL = ['equipo', 'persona', 'sistemas', 'sistema-nuevo', 'hoy', 'registro'];

/** El resumen del panel, o el motivo por el que no hay (la boveda bloqueada, sin respuesta...), siempre como texto propio. */
async function leerPanel(): Promise<{ resumen: Resumen | null; mensaje: string | null }> {
  try {
    const resumen = await cargarResumen(tel);
    if (resumen.puerta.dominio !== null) await tel.anotarPuerta();
    return { resumen, mensaje: null };
  } catch (e) {
    return { resumen: null, mensaje: propio(e).message };
  }
}

/** Una operacion que espera tu huella: se pide, la solicitud llega a esta app y el resultado sale en un aviso breve. */
function enSegundoPlano(pedido: string, trabajo: Promise<unknown>, listo: string): void {
  P.avisar(pedido);
  trabajo.then(
    () => P.avisar(listo),
    (e) => P.avisar(propio(e).message),
  ).finally(() => {
    if (VISTAS_PANEL.includes(vista.v)) repintarSiLibre();
  });
}

const pedirYVolver = (pedido: string, trabajo: () => Promise<unknown>, listo: string) =>
  accion(async () => {
    enSegundoPlano(pedido, trabajo(), listo);
    ir({ v: 'inicio' });
  });

const PEDIDO_APROBAR = 'Te pedí la aprobación. Ábrela en Inicio y aprueba con tu huella.';

// El ultimo «Agregar un sistema» que fallo: su motivo queda fijo en «Sistemas» y en el formulario hasta que se termine,
// se vuelva a intentar o se descarte. `sistema` (sin secretos) si la clave ya quedo guardada.
let fallaAgregar: { texto: string; sistema: SistemaGuardado | null } | null = null;

function agregarEnSegundoPlano(trabajo: () => Promise<{ nombre: string }>): () => Promise<void> {
  return pedirYVolver(
    PEDIDO_APROBAR,
    async () => {
      fallaAgregar = null;
      try {
        return await trabajo();
      } catch (e) {
        fallaAgregar = { texto: propio(e).message, sistema: e instanceof ErrorAMedias ? e.sistema : null };
        // el motivo se lee en el formulario, fijo: si nadie esta en otra cosa, se vuelve a el; con un resultado a la
        // vista, se abre despues de «Listo»
        if (vista.v === 'resultado') irSolo({ v: 'sistema-nuevo' });
        else if ((vista.v === 'inicio' || vista.v === 'negocio' || vista.v === 'sistemas') && !edicion.editado() && !hojaAbierta()) ir({ v: 'sistema-nuevo' });
        throw e;
      }
    },
    'Listo: el sistema quedó agregado.',
  );
}

function vistaFallaAgregar(): PP.FallaAgregar | undefined {
  const f = fallaAgregar;
  if (!f) return undefined;
  const sistema = f.sistema;
  return {
    texto: f.texto,
    alTerminar: sistema === null ? null : agregarEnSegundoPlano(() => terminarSistema(tel, sistema)),
    alDescartar: () => {
      fallaAgregar = null;
      void pintar();
    },
  };
}

const cortarPersona = accion(async (id: string, nombre: string) => {
  await cortarAhora(tel, id);
  P.avisar(`Corté el acceso de ${neutralizar(nombre)}.`);
  if (VISTAS_PANEL.includes(vista.v)) repintarSiLibre();
});

/** Adonde se vuelve despues de una entrada o un olvido: lo que corresponda a lo que este telefono es. */
async function inicioSegunFase(): Promise<void> {
  const pendiente = aplazada.tomar();
  if (pendiente) return ir(pendiente);
  const f = await tel.fase();
  if (f === 'listo') return ir({ v: 'inicio' });
  if (f === 'nuevo' && (await miembro.fase()) === 'listo') return ir({ v: 'miembro' });
  ir(f === 'nuevo' ? { v: 'sin-enlace' } : f === 'esperando-ktel' ? { v: 'esperando' } : { v: 'falta-huella' });
}

// Sondeo del alta del miembro: cada 3 s como minimo (la puerta limita los sondeos mas rapidos), solo con la app a la vista.
const SONDEO_ALTA_MS = 3500;
let sondeandoAlta = false;
async function sondearAlta(): Promise<void> {
  if (sondeandoAlta) return;
  sondeandoAlta = true;
  try {
    while (document.visibilityState === 'visible' && (await miembro.fase()) === 'esperando') {
      try {
        const e = await miembro.revisarAlta();
        if (e === 'lista') {
          P.avisar('Listo. Ya puedes entrar a los sistemas de tu equipo.');
          // salir cortaria la subida o quitaria el resultado, y no hace falta aplazarlo: al volver al inicio ya sale
          // como miembro
          if (noSeInterrumpe(vista)) return;
          if (trasLaHoja(() => void inicioSegunFase())) return;
          return await inicioSegunFase();
        }
        if (e === 'vencida') {
          // con el alta guardada se puede volver a pedir la misma; si no, la invitacion ya no sirve
          const codigo = (await miembro.fase()) === 'vencida' ? await miembro.codigoPendiente() : null;
          return irSolo(codigo !== null ? { v: 'codigo-miembro', codigo, vencida: true } : { v: 'alta-vencida', texto: TEXTO_ALTA_VENCIDA });
        }
      } catch {
        // sin red o la puerta ocupada: se reintenta
      }
      await dormir(SONDEO_ALTA_MS);
    }
  } finally {
    sondeandoAlta = false;
  }
}

/** La pantalla que le toca a este telefono ahora: con la que arranca la app y a la que lleva el atras hasta el inicio. */
async function vistaDeFase(): Promise<Vista> {
  const mf = await miembro.fase();
  const v = pantallaDeFase(await tel.fase(), mf);
  if (v !== 'codigo-miembro') return { v };
  const codigo = (await miembro.codigoPendiente()) ?? '';
  return mf === 'vencida' ? { v, codigo, vencida: true } : { v, codigo };
}

/**
 * El atras llego a una pantalla de inicio guardada. Si la fase cambio desde entonces (un emparejamiento o un alta a
 * medias), ocupa su sitio la que toca; si no, sale lo que se aplazo mientras subia un archivo o se leia un resultado,
 * como al tocar «Inicio».
 */
async function alVolverAlInicio(v: Vista): Promise<void> {
  const toca = await vistaDeFase();
  if (vista !== v) return;
  if (toca.v !== v.v) {
    redirigir(toca);
    if (toca.v === 'codigo-miembro') void sondearAlta();
    return;
  }
  const pendiente = aplazada.tomar();
  if (pendiente) ir(pendiente);
}

const aplazada = new NavegacionAplazada<Vista>();

/**
 * Para las pantallas que se abren por un evento, sin que nadie toque nada: si sube un archivo o hay un resultado a la
 * vista, salen al volver al inicio.
 */
function irSolo(v: Vista): void {
  // se aplaza antes de mirar la hoja: al salir de la subida o del resultado se olvida lo que las hojas esperaban
  if (aplazada.aplazar(vista, v)) return;
  if (trasLaHoja(() => irSolo(v))) return;
  ir(v);
}

function ir(v: Vista): void {
  recorrido.ir(v);
  mostrar(v);
}

/** Una pantalla que no sirve y manda a otra sin que nadie toque nada: atras no debe volver a ella. */
function redirigir(v: Vista): void {
  recorrido.reemplazar(v);
  mostrar(v);
}

/** El atras del telefono y todos los «‹ Volver». Sin nada detras (recarga, llegada por un enlace), a `porDefecto` o al inicio. */
function atras(porDefecto?: Vista): void {
  if (recorrido.hayAnterior()) history.back();
  else if (porDefecto) ir(porDefecto);
  else void inicioSegunFase();
}

// el repintado de la solicitud que esta en pantalla, para cuando venza: nunca hay mas de uno
let alVencer: ReturnType<typeof setTimeout> | undefined;
// la huella o el envio del detalle: mientras esten en marcha no se repinta al vencer
const enDetalle = new AccionesEnMarcha();

/** Pone la vista en pantalla sin tocar el recorrido. */
function mostrar(v: Vista): void {
  cortarSubidaAlSalir(vista, v);
  if (vista !== v && 'mensaje' in vista) delete vista.mensaje;
  clearTimeout(alVencer);
  olvidarHojas();
  vista = v;
  edicion.limpiar();
  void pintar();
}

/** Repinta por algo que paso fuera de la pantalla, sin llevarse por delante lo que la persona tiene a la vista. */
const repintarSiLibre = repintadoLibre({ vista: () => vista.v, editado: () => edicion.editado(), pintar: () => void pintar() });

/** Repinta por algo que la persona confirmo: la hoja lo demora, lo escrito no lo frena. */
const repintarPropio = repintadoPropio((alEsperar) => pintar(alEsperar));

// ---------- las raices: Inicio, Mas, Mi negocio y la barra de pestanas ----------

/** Lo que espera respuesta: lo usan el inicio y la cuenta de su pestana. */
async function reunirEsperas(): Promise<Espera[]> {
  const equipo = hayEquipos ? await equipos.ver() : null;
  return esperas({
    pendientes: await tel.solicitudes(),
    enlaces: await emisor.lista(),
    respaldos: hayEquipos ? await respaldos.lista() : [],
    altas: equipo?.rol === 'admin' ? equipo.altas : 0,
    ahora: Date.now(),
  });
}

const cerrarBoveda = accion(async () => {
  await tel.bloquear();
  P.avisar('Pedí cerrar la bóveda.');
});

/** La pantalla que atiende cada cosa que espera. */
function vistaDeEspera(e: Espera): Vista {
  if (e.t === 'solicitud') return { v: 'detalle', id: e.id };
  if (e.t === 'enlace') return { v: 'aprobar-enlace', id: e.id };
  return e.t === 'respaldo' ? { v: 'respaldos' } : { v: 'mi-equipo' };
}

/** El mismo inicio para todos: dueno, miembro o quien solo envia claves. */
async function pintarInicio(v: { mensaje?: string | null }): Promise<HTMLElement> {
  const conectado = (await tel.fase()) === 'listo';
  const dominio = await miembro.dominio();
  const avisos = conectado ? (await tel.avisosPuerta()).length : 0;
  const lista = await reunirEsperas();
  // en cuanto hay una viva el mensaje sobra, y ya no vuelve
  if (v.mensaje && mensajeFijo(v.mensaje, lista) === null) delete v.mensaje;
  return pantallaInicio({
    mensaje: v.mensaje,
    conectado,
    esperas: lista,
    estado: conectado ? await tel.estado() : null,
    generadas: await tel.generadas(),
    trabajo: dominio ? { dominio, alEntrar: entrarAqui } : null,
    alAbrir: (e) => ir(vistaDeEspera(e)),
    alQuitar: accion(async (alias: string) => {
      await tel.revocar(alias);
      P.avisar(`Pedí quitar «${alias}».`);
    }),
    alCerrar: cerrarBoveda,
    alVerGenerada: (id) => ir({ v: 'generada', id }),
    alEnviar: () => ir({ v: 'enviar' }),
    alConectar: !conectado && (await miembro.fase()) !== 'listo' ? () => ir({ v: 'conectar' }) : null,
    avisosNegocio: avisos > 0 ? { n: avisos, alVer: () => ir({ v: 'negocio' }) } : null,
  });
}

async function pintarMas(): Promise<HTMLElement> {
  const conectado = (await tel.fase()) === 'listo';
  let respaldo: HTMLElement | null = null;
  if (hayEquipos) {
    const equipo = await equipos.ver();
    respaldo = PQ.seccionEquipo({
      equipo,
      respaldos: await respaldos.lista(),
      alAbrir: () => ir(equipo ? { v: 'mi-equipo' } : { v: 'equipo-nuevo' }),
      alRespaldos: () => ir({ v: 'respaldos' }),
    });
  }
  return pantallaMas({
    avisos: conectado && avisosPosibles() ? activarAvisos : null,
    respaldo,
    alNegocio: conectado && !(await tel.puertaVista()) ? () => ir({ v: 'negocio' }) : null,
    alInstalar: ofrecerInstalar()
      ? accion(async () => {
          const v = vista;
          await instalarApp();
          // el dialogo sirve una sola vez: la entrada se va, haya aceptado o no
          if (vista === v) await pintar();
        })
      : null,
    alCerrar: conectado ? cerrarBoveda : null,
    alOlvidarTrabajo: (await miembro.dominio()) ? olvidarMiembro : null,
    alConectarOtraVez: conectado ? () => ir({ v: 'conectar' }) : null,
    alDesconectar: conectado
      ? accion(async () => {
          await tel.olvidar();
          // nada de la sesion que se cierra se puede alcanzar con atras
          recorrido.desdeCero(history.length);
          ir({ v: (await miembro.fase()) === 'listo' ? 'miembro' : 'sin-enlace' });
        })
      : null,
  });
}

async function pintarNegocio(): Promise<HTMLElement> {
  const avisos = PP.seccionAvisos({
    avisos: await tel.avisosPuerta(),
    alDescartar: accion(async () => {
      await tel.descartarAvisosPuerta();
      await pintar();
    }),
  });
  return pantallaNegocio({ avisos, alIr: (d) => ir(d === 'registro' ? { v: 'registro', persona: '', sistema: '' } : { v: d }) });
}

async function queTelefono(): Promise<QueTelefono> {
  return {
    conectado: (await tel.fase()) === 'listo',
    miembro: (await miembro.fase()) === 'listo',
    puerta: await tel.puertaVista(),
    haEnviado: (await emisor.lista()).length > 0,
    equipos: hayEquipos,
    enEquipo: (await equipos.ver()) !== null,
  };
}

/** La barra de la vista `v`, o null: las pantallas de tarea no la llevan, y un telefono sin pestanas tampoco. */
async function armarBarra(v: Vista): Promise<HTMLElement | null> {
  if (!conBarra(v.v)) return null;
  const pestanas = pestanasDe(await queTelefono());
  if (pestanas.length === 0) return null;
  return barra({
    pestanas,
    activa: pestanaDe(v.v),
    esperan: (await reunirEsperas()).filter((e) => e.t !== 'solicitud' || e.viva).length,
    avisos: (await tel.avisosPuerta()).length,
    // volver a Inicio saca lo que esperaba (una subida lo aplaza). RAIZ solo nombra vistas sin datos
    alIr: (p) => (p === 'inicio' ? void inicioSegunFase() : ir({ v: RAIZ[p] } as Vista)),
  });
}

function ponerBarra(b: HTMLElement | null): void {
  cambiarBarra(lugarBarra, b, document.activeElement);
  lugarBarra.hidden = b === null;
  document.body.classList.toggle('con-barra', b !== null);
}

/** La vista que esta en la pantalla: distingue repintarla de navegar a otra. */
let pintada: Vista | null = null;

/** Cambiaron las esperas: la cuenta de la barra se pone al dia sin tocar la pantalla, este donde este. */
async function repintarBarra(): Promise<void> {
  const v = vista;
  // a medio navegar no: la barra la pone `pintar` junto con la pantalla
  if (pintada !== v) return;
  const b = await armarBarra(v);
  if (vista === v) ponerBarra(b);
}

/** `alEsperar`: el repintado que queda encargado si hay una hoja a la vista. */
async function pintar(alEsperar: () => void = repintarSiLibre): Promise<void> {
  const v = vista;
  if (pintada === v && trasLaHoja(alEsperar)) return;
  let n: Node;
  switch (v.v) {
    case 'sin-enlace':
    case 'inicio':
    case 'miembro':
      n = await pintarInicio(v);
      break;
    case 'mas':
      n = await pintarMas();
      break;
    case 'negocio':
      n = await pintarNegocio();
      break;
    case 'conectar':
      n = PC.pantallaAntesDeEmpezar({
        alVolver: () => atras(),
        alPegar: accion(async (texto: string) => {
          const c = clasificarPegado(texto, location.origin);
          if (c.tipo !== 'emparejar') throw new ErrorTelefono('Ese enlace no sirve. Cópialo completo otra vez.');
          ir(trasAbrirConexion(c.enlace, texto));
        }),
      });
      break;
    case 'invalido':
      n = PC.pantallaEnlaceInvalido({ alInicio: () => void inicioSegunFase() });
      break;
    case 'instalar-iphone':
      n = PC.pantallaInstalarIphone({
        alCopiar: accion(async () => {
          try {
            await navigator.clipboard.writeText(v.completo);
          } catch {
            throw new ErrorTelefono('No se pudo copiar el enlace. Puedes seguir sin instalar.');
          }
          P.avisar('Copiado. Ahora instala la app y pégalo ahí.');
        }),
        alSeguirSinInstalar: () => ir({ v: 'emparejar', enlace: v.enlace }),
      });
      break;
    case 'emparejar':
      n = PC.pantallaCrearLlave({
        yaConectado: await tel.hayConexion(),
        iphone: esIphone(),
        alCrear: accion(async () => {
          const fecha = new Date().toLocaleDateString('es-VE');
          const intento = ++intentos;
          const antes = await buzonActual();
          let codigo: string;
          try {
            ({ codigo } = await tel.emparejar(v.enlace, `Santo y Seña (${fecha})`));
          } catch (e) {
            // si fallo despues de guardar el intento (no salio el envio al servidor), no se deja a medias
            if (intento === intentos && (await buzonActual()) !== antes) {
              await tel.cancelarConexion();
              trasDeshacer();
            }
            throw e;
          }
          // se fue mientras se creaba la llave: nadie vio el codigo, asi que se deshace
          if (vista !== v) {
            if (intento === intentos) {
              await tel.cancelarConexion();
              trasDeshacer();
            }
            return;
          }
          const buzon = await buzonActual();
          void bucle();
          if (vista === v) ir({ v: 'codigo', codigo, buzon });
        }),
        alCancelar: () => void inicioSegunFase(),
      });
      break;
    case 'codigo':
      n = PC.pantallaCodigo({
        codigo: v.codigo,
        alCancelar: accion(async () => {
          // el servidor ya contesto y solo falta la huella: se termina (el paso 3 deja empezar de nuevo)
          if ((await tel.fase()) === 'falta-huella') {
            if (vista === v) ir({ v: 'falta-huella' });
            return;
          }
          await cancelarIntento(v, v.buzon, inicioSegunFase);
        }),
      });
      break;
    case 'esperando': {
      // ya no hay nada a medias (volvio la conexion anterior, o se completo): se va a lo que toque
      if ((await tel.fase()) !== 'esperando-ktel') {
        if (cancelando) return;
        const toca = await vistaDeFase();
        if (vista === v) redirigir(toca);
        return;
      }
      const buzon = await buzonActual();
      n = PC.pantallaConexionAMedias({
        alEmpezarDeNuevo: () => cancelarIntento(v, buzon, () => ir({ v: 'conectar' })).catch((e) => P.avisar(propio(e).message)),
      });
      break;
    }
    case 'falta-huella': {
      const buzon = await buzonActual();
      n = PC.pantallaConfirmar({
        alTerminar: accion(async () => {
          await tel.terminarEmparejo();
          if (vista === v) ir(trasConectar());
        }),
        alEmpezarDeNuevo: accion(() => cancelarIntento(v, buzon, () => ir({ v: 'conectar' }))),
      });
      break;
    }
    case 'dejar-avisar':
      // pudo esperar a que terminara una subida, y los avisos activarse mientras tanto
      if (!avisosPosibles()) return redirigir(trasConectar(true));
      n = PC.pantallaDejarAvisar({
        alActivar: async () => {
          try {
            await activarAvisos();
          } catch (e) {
            // sin avisos el telefono igual aprueba: se dice el motivo y se sigue
            P.avisar(propio(e).message);
          }
          if (vista === v) ir(trasConectar(true));
        },
        alAhoraNo: () => ir(trasConectar(true)),
      });
      break;
    case 'instalar-android':
      // con el dialogo del navegador abierto ya no se puede ofrecer otra vez: se queda asi hasta que la persona conteste
      if (pintada === v && acciones.ocupada(v)) return;
      // pudo esperar a que terminara una subida, o instalarse desde el menu del navegador mientras tanto
      if (!ofrecerInstalar()) return redirigir({ v: 'emparejado' });
      n = PC.pantallaInstalarAndroid({
        alInstalar: accion(async () => {
          await instalarApp();
          if (vista === v) ir({ v: 'emparejado' });
        }),
        alAhoraNo: () => ir({ v: 'emparejado' }),
      });
      break;
    case 'emparejado':
      // con el permiso ya dado no hay boton que tocar: el buzon nuevo se suscribe solo
      if ('Notification' in window && Notification.permission === 'granted') suscribir(false).catch(() => undefined);
      n = PC.pantallaConectado({ alSeguir: () => ir({ v: 'inicio' }) });
      break;
    case 'detalle': {
      // primero la respuesta: si su envio termina entre las dos lecturas, la solicitud ya no sale en la lista
      const respuesta = await tel.respuestaDe(v.id);
      const p = await tel.solicitud(v.id);
      if (vista !== v) return;
      if (!p) {
        P.avisar(AVISO_RESUELTA);
        return ir({ v: 'inicio' });
      }
      const s = p.solicitud;
      clearTimeout(alVencer);
      const vive = vigencia(s, Date.now());
      // vence pasado `vence`: un milisegundo despues
      if (vive.viva) {
        alVencer = setTimeout(
          () =>
            enDetalle.alQuedarLibre((fallo) => {
              if (vista !== v) return;
              // el repintado se lleva la caja de error de la pantalla: el motivo se dice aparte
              if (fallo !== undefined) P.avisar(propio(fallo).message);
              repintarSiLibre();
            }),
          vive.restanteMs + 1,
        );
      }
      // la misma solicitud sigue a la vista, aqui o reabierta desde Inicio
      const aLaVistaEsta = (): boolean => vista.v === 'detalle' && vista.id === v.id;
      const contestar = (enviar: () => Promise<ResultadoRespuesta>, o: { resultado: Resultado; enviada: string }) =>
        accion(() => enDetalle.correr(async () => {
          let r: ResultadoRespuesta;
          try {
            r = await enviar();
          } catch (e) {
            const quedo = await tel.respuestaDe(v.id);
            // nada cambio en lo que se puede contestar: el motivo se lee en la misma pantalla
            if (vista === v && quedo === respuesta) throw e;
            // se repinta, o ya no esta a la vista: la caja de error se pierde y se dice aparte
            if (vista === v) P.avisar(propio(e).message);
            else P.avisar(quedo === 'ninguna' ? `Tu respuesta no se envió. ${propio(e).message}` : P.TEXTO_REPETIR);
            // esperandolo, los botones de antes no vuelven a encenderse
            if (aLaVistaEsta()) await pintar();
            return;
          }
          // se fue a otra parte: no se la mueve de ahi
          if (!aLaVistaEsta()) {
            if (r === 'ok') P.avisar(o.enviada);
            return;
          }
          if (r === 'ok') return ir({ v: 'resultado', r: o.resultado });
          if (r === 'no-esta') {
            P.avisar(AVISO_RESUELTA);
            return ir({ v: 'inicio' });
          }
          // vencida, o ya contestada: lo dice la pantalla
          void pintar();
        }));
      n = P.pantallaDetalle({
        p,
        ahora: Date.now(),
        respuesta,
        alVolver: () => atras({ v: 'inicio' }),
        alQuitar: accion(() => enDetalle.correr(async () => {
          const quitada = await tel.quitarVencida(v.id);
          if (vista !== v) return;
          // sigue viva o ya no esta: el repintado dice cual de las dos
          if (!quitada) return void pintar();
          ir({ v: 'inicio' });
        })),
        alAprobar: contestar(() => tel.aprobar(v.id), { resultado: resultadoAprobar(s), enviada: 'Tu aprobación se envió.' }),
        alRechazar: contestar(() => tel.rechazar(v.id), { resultado: resultadoRechazar(s), enviada: 'Tu respuesta se envió.' }),
      });
      break;
    }
    case 'resultado':
      n = P.pantallaResultado({
        r: v.r,
        // tambien la llama el cierre al terminar: si ya se habia ido con «Listo», no se la trae de vuelta
        alListo: () => {
          if (vista === v) void inicioSegunFase();
        },
        alCerrar: v.r.t === 'rechazada' && v.r.ofreceCerrar
          ? async () => {
              try {
                await cerrarBoveda();
              } catch (e) {
                // la hoja ya no se ve: el motivo se dice igual
                if (vista === v) throw e;
                P.avisar(propio(e).message);
              }
            }
          : null,
      });
      break;
    case 'generada':
      n = P.pantallaGenerada({
        alMostrar: accion(() => tel.verGenerada(v.id)),
        alOlvidar: accion(async () => {
          await tel.olvidarGenerada(v.id);
          ir({ v: 'inicio' });
        }),
        alVolver: () => atras({ v: 'inicio' }),
      });
      break;
    case 'equipo': {
      raiz.replaceChildren(P.el('p', { class: 'espera' }, 'Leyendo el equipo…'));
      const { resumen, mensaje } = await leerPanel();
      n = PP.pantallaEquipo({
        resumen,
        mensaje,
        cache: resumen ? null : await tel.equipoCache(),
        alInvitar: accion(async (nombre: string) => {
          const inv = leerInvitacion(await tel.pedirPanel('invitar', { nombre }));
          ir({ v: 'invitacion', nombre, ...inv });
        }),
        alAbrirPersona: (id) => ir({ v: 'persona', id }),
        alCortar: cortarPersona,
        alVolver: () => atras({ v: 'negocio' }),
      });
      break;
    }
    case 'invitacion':
      n = PP.pantallaInvitacion({ nombre: v.nombre, enlace: v.enlace, vence: v.vence, alVolver: () => atras({ v: 'equipo' }) });
      break;
    case 'persona': {
      raiz.replaceChildren(P.el('p', { class: 'espera' }, 'Leyendo…'));
      const { resumen, mensaje } = await leerPanel();
      // mientras se leia, la barra deja irse: una lectura vieja no saca a nadie de donde esta
      if (vista !== v) return;
      const p = resumen?.personas.find((x) => x.id === v.id);
      if (!resumen || !p) {
        P.avisar(mensaje ?? 'Esa persona ya no está.');
        return ir({ v: 'equipo' });
      }
      n = PP.pantallaPersona({
        p,
        sistemas: resumen.sistemas,
        alGuardar: (c) =>
          pedirYVolver(PEDIDO_APROBAR, () => pedirAprobacion(tel, 'persona', detalleCambiarPersona(p, c)), 'Listo: el cambio quedó aplicado.')(),
        alCortar: () => cortarPersona(p.id, p.nombre),
        alQuitar: pedirYVolver(PEDIDO_APROBAR, () => pedirAprobacion(tel, 'persona', { accion: 'quitar', id: p.id, nombre: p.nombre }), 'Listo: la persona se quitó.'),
        alVolver: () => atras({ v: 'equipo' }),
      });
      break;
    }
    case 'sistemas': {
      raiz.replaceChildren(P.el('p', { class: 'espera' }, 'Leyendo los sistemas…'));
      const { resumen, mensaje } = await leerPanel();
      n = PP.pantallaSistemas({
        resumen,
        mensaje,
        alAgregar: () => ir({ v: 'sistema-nuevo' }),
        alProbar: accion(async (id: string) => {
          const salud = leerSalud(await tel.pedirPanel('probar', { idSistema: id }, { esperaMs: ESPERA_NAVEGADOR_MS }));
          if (!salud) throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
          const t = textoSalud(salud);
          P.avisar(`Prueba: ${t.etiqueta}${t.nota === '' ? '' : `. ${t.nota}`}`);
          if (vista.v === 'sistemas') void pintar();
        }),
        alEnsenar: accion(async (id: string) => {
          const s = resumen?.sistemas.find((x) => x.id === id);
          if (!s) throw new ErrorPanel('Ese sistema ya no está.');
          const campos = leerCampos(await tel.pedirPanel('campos', { inicio: s.inicio }, { esperaMs: ESPERA_NAVEGADOR_MS }));
          ir({ v: 'ensenar', id, campos });
        }),
        alQuitar: (s) =>
          pedirYVolver(PEDIDO_APROBAR, () => pedirAprobacion(tel, 'sistema', { accion: 'quitar', id: s.id, nombre: s.nombre }), 'Listo: el sistema se quitó.')(),
        alVolver: () => atras({ v: 'negocio' }),
        falla: vistaFallaAgregar(),
      });
      break;
    }
    case 'sistema-nuevo': {
      const { resumen } = await leerPanel();
      const existentes = resumen?.sistemas ?? [];
      n = PP.pantallaSistemaNuevo({
        validar: (f) => void armarSistemaNuevo(f, existentes),
        alEnviar: (f) => agregarEnSegundoPlano(() => agregarSistema(tel, f, existentes))(),
        alVolver: () => atras({ v: 'sistemas' }),
        falla: vistaFallaAgregar(),
      });
      break;
    }
    case 'ensenar': {
      const { resumen } = await leerPanel();
      if (vista !== v) return;
      const s = resumen?.sistemas.find((x) => x.id === v.id);
      if (!s) {
        P.avisar('Ese sistema ya no está.');
        return ir({ v: 'sistemas' });
      }
      n = PP.pantallaEnsenar({
        sistema: s,
        campos: v.campos,
        alElegir: (r) =>
          pedirYVolver(PEDIDO_APROBAR, () => pedirAprobacion(tel, 'sistema', { accion: 'guardar', sistema: sistemaConReceta(s, r) }), 'Listo: la entrada quedó guardada.')(),
        alVolver: () => atras({ v: 'sistemas' }),
      });
      break;
    }
    case 'hoy': {
      raiz.replaceChildren(P.el('p', { class: 'espera' }, 'Leyendo…'));
      const { resumen, mensaje } = await leerPanel();
      n = PP.pantallaHoy({
        resumen,
        mensaje,
        alDar: (ids) => pedirYVolver(PEDIDO_APROBAR, () => pedirAprobacion(tel, 'jornada', { sistemas: ids }), 'Listo: el permiso de hoy está dado.')(),
        alVolver: () => atras({ v: 'negocio' }),
      });
      break;
    }
    case 'registro': {
      raiz.replaceChildren(P.el('p', { class: 'espera' }, 'Leyendo el registro…'));
      const { resumen, mensaje } = await leerPanel();
      let filas: FilaVista[] | null = null;
      let falla = mensaje;
      try {
        const r = leerRegistro(
          await tel.pedirPanel('registro', { limite: 50, ...(v.persona !== '' ? { persona: v.persona } : {}), ...(v.sistema !== '' ? { sistema: v.sistema } : {}) }),
        );
        if (r.mensaje === null) filas = r.filas;
        else falla = r.mensaje;
      } catch (e) {
        falla = propio(e).message;
      }
      n = PP.pantallaRegistro({
        resumen,
        mensaje: falla,
        filas,
        persona: v.persona,
        sistema: v.sistema,
        alFiltrar: async (persona, sistema) => ir({ v: 'registro', persona, sistema }),
        alVolver: () => atras({ v: 'negocio' }),
      });
      break;
    }
    case 'sin-equipo':
      n = M.pantallaSinEquipo();
      break;
    case 'invalido-miembro':
      n = M.pantallaEnlaceMiembroInvalido();
      break;
    case 'alta-miembro':
      n = M.pantallaAltaMiembro({
        dominio: v.invitacion.dominio,
        alCrear: accion(async () => {
          try {
            const { codigo } = await miembro.darseDeAlta(v.invitacion);
            ir({ v: 'codigo-miembro', codigo });
            void sondearAlta();
          } catch (e) {
            // la invitacion ya no sirve (o el enlace ya se uso): se explica, sin otra llave
            if (e instanceof ErrorMiembro && e.motivo === 'alta-vencida') return ir({ v: 'alta-vencida', texto: e.message });
            throw e;
          }
        }),
      });
      break;
    case 'codigo-miembro':
      n = M.pantallaCodigoMiembro(
        v.codigo,
        v.vencida
          ? {
            texto: TEXTO_ALTA_SIN_CONFIRMAR,
            alVolverAPedir: accion(async () => {
              try {
                await miembro.volverAPedir();
              } catch (e) {
                if (e instanceof ErrorMiembro && e.motivo === 'alta-vencida') return ir({ v: 'alta-vencida', texto: e.message });
                throw e;
              }
              if ((await miembro.fase()) === 'listo') return ir({ v: 'miembro' });
              ir({ v: 'codigo-miembro', codigo: v.codigo });
              void sondearAlta();
            }),
          }
          : undefined,
      );
      break;
    case 'alta-vencida':
      n = M.pantallaAltaVencida(v.texto);
      break;
    case 'entrada':
      n = M.pantallaEntrada({
        p: v.p,
        alVolver: () => atras(),
        alElegir: (numero) => acciones.correr(v, async () => {
          try {
            await miembro.aprobar(v.id, v.p, numero);
            ir({ v: 'resultado-entrada', ok: true, texto: 'Listo. Vuelve a la computadora.' });
          } catch (e) {
            // una huella cancelada o fallida no cierra la entrada: se queda aqui y se puede reintentar mientras no venza
            if (sePuedeReintentar(e, v.p, Date.now())) throw new Error(textoDe(e));
            ir({ v: 'resultado-entrada', ok: false, texto: textoDe(e) });
          }
        }),
      });
      break;
    case 'resultado-entrada':
      n = M.pantallaResultado({ ok: v.ok, texto: v.texto, alVolver: () => atras() });
      break;
    case 'enviar': {
      if (v.formulario) {
        n = v.formulario;
        break;
      }
      const formulario = PE.pantallaCrearEnlace({
        // la opcion de respaldo solo existe para quien esta en un equipo: los companeros salen de la nomina verificada
        ...(hayEquipos ? { respaldo: await equipos.candidatos() } : {}),
        tope: emisor.topeSiHay(),
        alCrear: accion(async (f: PE.FormEnlace) => {
          const r = f.archivo ? await enviarArchivo(f, f.archivo, formulario) : await crearDeTexto(f);
          avisosDeEnlacesSiHayPermiso();
          ir({ v: 'enlace-creado', enlace: r.enlace, vence: r.vence, companeros: f.respaldos.length });
          void bucleEnlaces();
        }),
        alVolver: () => atras(),
      });
      v.formulario = formulario;
      n = formulario;
      break;
    }
    case 'subiendo': {
      const s = v.subida;
      n = PE.pantallaSubiendo({
        nombre: s.archivo.name,
        avance: s.avance,
        // `ir` la aborta; el motivo sale en el formulario cuando se acaba de deshacer
        alCancelar: () => ir({ v: 'enviar', formulario: s.formulario }),
        alMontar: (mover) => {
          s.mover = mover;
        },
      });
      break;
    }
    case 'enlace-creado':
      n = PE.pantallaEnlaceCreado({
        enlace: v.enlace,
        vence: v.vence,
        alCompartir: typeof navigator.share === 'function' ? compartirEnlace : null,
        alCopiar: copiarEnlace,
        alCopiarSolo: copiarEnlace,
        alListo: () => ir({ v: 'enlaces' }),
        companeros: v.companeros,
        avisos: avisosActivos(),
      });
      break;
    case 'enlaces': {
      const enlaces = await emisor.lista();
      const enCurso = subidaEnCurso(enlaces);
      n = PE.pantallaEnlaces({
        enlaces,
        ...(enCurso === undefined ? {} : { subidaEnCurso: enCurso }),
        avisos: avisosPosibles(),
        avisosActivos: avisosActivos(),
        alAbrir: (id) => ir({ v: 'aprobar-enlace', id }),
        alCancelar: cancelarEnlace,
        alDetener: detenerSubida,
        alQuitar: accion(async (id: string) => {
          await emisor.quitar(id);
          await pintar();
        }),
        alCrear: () => ir({ v: 'enviar' }),
        alAvisos: accion(async () => {
          await suscribirEnlaces(true);
          P.avisar('Avisos activados.');
          await pintar();
        }),
        // es la raiz de «Enviar». Sin barra (no quedan enlaces ni nada mas) si hace falta el «Volver»
        ...(pestanasDe(await queTelefono()).length > 0 ? {} : { alVolver: () => atras() }),
      });
      break;
    }
    case 'aprobar-enlace': {
      const e = await emisor.enlace(v.id);
      if (vista !== v) return;
      if (!e || !e.solicitud) return ir({ v: 'enlaces' });
      /** Si la solicitud ya se cerro (fallo contado, vencio...), el motivo se dice en un aviso y se vuelve a la lista. */
      const oVolver = async (err: unknown): Promise<void> => {
        const abierta = (await emisor.enlace(v.id))?.solicitud;
        if (vista !== v) return P.avisar(propio(err).message);
        if (abierta) throw err;
        P.avisar(propio(err).message);
        ir({ v: 'enlaces' });
      };
      const archivo = e.archivo !== undefined;
      const enPantalla = e.solicitud;
      /** true si no se debe mandar: la pantalla estaba atrasada, y se vuelve a dibujar. */
      const frenado = async (aprobar: boolean): Promise<boolean> => {
        const ahora = (await emisor.enlace(v.id))?.solicitud;
        const freno = frenoAntesDeEnviar(enPantalla, ahora, { aprobar, ...(v.sigue === undefined ? {} : { sigue: v.sigue }) });
        if (freno === null) return false;
        const aviso = AVISO_DEL_FRENO[freno];
        if (aviso) P.avisar(aviso);
        if (vista === v) await repintarPropio();
        return true;
      };
      n = PE.pantallaAprobarEnlace({
        e,
        sigue: v.sigue === e.solicitud.desde,
        alSeguir: () => {
          v.sigue = e.solicitud!.desde;
        },
        alAprobar: accion(async (codigo: string) => {
          if (await frenado(true)) return;
          try {
            await emisor.aprobar(v.id, codigo);
          } catch (err) {
            return oVolver(err);
          }
          if (vista !== v) return P.avisar('Aprobado.');
          ir({ v: 'entregado', archivo });
        }),
        alRechazar: accion(async () => {
          if (await frenado(false)) return;
          try {
            await emisor.rechazar(v.id);
          } catch (err) {
            return oVolver(err);
          }
          P.avisar('Rechazado.');
          if (vista === v) ir({ v: 'enlaces' });
        }),
        alPedirOtra: accion(async () => {
          if (await frenado(false)) return;
          try {
            await emisor.liberar(v.id);
          } catch (err) {
            return oVolver(err);
          }
          P.avisar(TEXTO_PEDIDA_OTRA(avisosActivos()));
          if (vista === v) ir({ v: 'enlaces' });
        }),
        alCancelar: () => cancelarEnlace(v.id),
        alVolver: () => atras({ v: 'enlaces' }),
      });
      break;
    }
    case 'entregado':
      n = PE.pantallaEntregado({
        archivo: v.archivo,
        porCompanero: v.porCompanero === true,
        alListo: () => ir(v.porCompanero ? { v: 'respaldos' } : { v: 'enlaces' }),
      });
      break;
    case 'equipo-nuevo':
      if (!hayEquipos) return void inicioSegunFase();
      if (await equipos.ver()) {
        if (vista === v) ir({ v: 'mi-equipo' });
        return;
      }
      n = PQ.pantallaEquipoNuevo({
        alCrear: accion(async (nombre: string) => {
          await equipos.crear(nombre);
          P.avisar('Equipo creado. Invita a tus compañeros.');
          void bucleRespaldos();
          ir({ v: 'mi-equipo' });
        }),
        alUnirse: accion(async (invitacion: string, nombre: string) => {
          await equipos.unirse(invitacion, nombre);
          ir({ v: 'mi-equipo' });
          void bucleRespaldos();
        }),
        alVolver: () => atras({ v: 'mas' }),
      });
      break;
    case 'mi-equipo': {
      let eq = await equipos.ver();
      if (vista !== v) return;
      if (!hayEquipos || !eq) return redirigir({ v: 'equipo-nuevo' });
      // todo lo que se muestra sale de la nomina verificada; si S no cuadra o no contesta, se dice y no se cambia nada
      let problema: string | null = null;
      let altas: AltaVista[] = [];
      try {
        eq = (await equipos.actualizar()) ?? eq;
        if (eq.fase === 'miembro' && eq.rol === 'admin' && eq.altas > 0) altas = await equipos.altas();
      } catch (e) {
        problema = propio(e).message;
      }
      n = PQ.pantallaMiEquipo({
        equipo: eq,
        altas,
        problema,
        alInvitar: accion(async () => {
          const r = await equipos.invitar();
          ir({ v: 'invitacion-equipo', enlace: r.enlace, vence: r.vence });
          void bucleEnlaces();
        }),
        alAprobarAlta: enEquipo((ik: string) => equipos.aprobarAlta(ik), 'Listo: ya es parte del equipo.'),
        alDescartarAlta: enEquipo((ik: string) => equipos.descartarAlta(ik), 'Solicitud descartada.'),
        alQuitar: enEquipo((ik: string) => equipos.quitar(ik), 'Quitado del equipo.'),
        alCambiarRol: enEquipo((ik: string, rol: 'admin' | 'miembro') => equipos.cambiarRol(ik, rol), 'Rol cambiado.'),
        alAplicarSalidas: enEquipo(() => equipos.aplicarSalidas(), 'Listo.'),
        alPase: enEquipo((texto: string) => equipos.registrarPase(texto), 'Pase registrado.'),
        alSalir: accion(async () => {
          await equipos.salir();
          await respaldos.olvidarTodo();
          P.avisar('Saliste del equipo.');
          await inicioSegunFase();
        }),
        alOlvidar: olvidarEquipo,
        alRepetirAlta: enEquipo(() => equipos.repetirAlta(), 'Solicitud enviada de nuevo.'),
        alActualizar: accion(() => pintar()),
        alAuditoria: () => ir({ v: 'auditoria-equipo' }),
        alVolver: () => atras({ v: 'mas' }),
      });
      break;
    }
    case 'invitacion-equipo':
      n = PE.pantallaEnlaceCreado({
        enlace: v.enlace,
        vence: v.vence,
        alCompartir: typeof navigator.share === 'function' ? compartirEnlace : null,
        alCopiar: copiarEnlace,
        alCopiarSolo: copiarEnlace,
        alListo: () => ir({ v: 'enlaces' }),
        textos: {
          eti: 'Equipo',
          titulo: 'Invitación creada',
          lede: 'Mándale este enlace a tu compañero. Cuando lo abra te va a aparecer en «Mis enlaces»: llámalo y aprueba con el código que te dicte. Lo que recibe es la invitación: la pega en su app y después tú lo incorporas desde «Mi equipo».',
          listo: 'Ir a mis enlaces',
        },
      });
      break;
    case 'auditoria-equipo': {
      let a: Awaited<ReturnType<Equipos['auditoria']>>;
      try {
        a = await equipos.auditoria();
      } catch (e) {
        if (vista !== v) return;
        if (e instanceof ErrorEquipos && e.codigo === 'auditoria-cabeza') {
          // lo que da S no contiene lo que este telefono ya habia visto: se dice, y aceptar lo nuevo lo decide la persona
          n = PQ.pantallaAuditoria({
            filas: [], dias: null, alExportar: null, alVolver: () => atras({ v: 'mi-equipo' }),
            problema: {
              texto: e.message,
              alAceptar: accion(async () => {
                await equipos.auditoria({ aceptar: true });
                P.avisar('Registro aceptado como viene.');
                await repintarPropio();
              }),
              // vuelve a pedir y verificar la auditoria, sin aceptar nada
              alReintentar: accion(() => {
                v.reintento = true;
                return pintar();
              }),
            },
          });
          responderReintento(v, true, P.avisar);
          break;
        }
        P.avisar(propio(e).message);
        return ir({ v: 'mi-equipo' });
      }
      responderReintento(v, false, P.avisar);
      const csv = a.csv;
      n = PQ.pantallaAuditoria({
        filas: a.filas,
        dias: (await equipos.ver())?.plan?.diasAuditoria ?? null,
        alExportar: a.filas.length > 0 ? () => descargar('auditoria-equipo.csv', csv) : null,
        alVolver: () => atras({ v: 'mi-equipo' }),
      });
      break;
    }
    case 'respaldos':
      n = PQ.pantallaRespaldos({
        solicitudes: await respaldos.lista(),
        alAtender: accion(async (id: string) => {
          await respaldos.atender(id);
          ir({ v: 'aprobar-respaldo', id });
        }),
        alAbrir: (id) => ir({ v: 'aprobar-respaldo', id }),
        alVolver: () => atras({ v: 'mas' }),
      });
      break;
    case 'aprobar-respaldo': {
      // la MISMA pantalla y las mismas reglas que quien envia; solo cambia quien firma y que se dice por quien
      const s = await respaldos.solicitud(v.id);
      if (vista !== v) return;
      if (!s || !s.e || !s.e.solicitud) return ir({ v: 'respaldos' });
      const solicitud = s.e.solicitud;
      const frenado = async (aprobar: boolean): Promise<boolean> => {
        const ahora = (await respaldos.solicitud(v.id))?.e?.solicitud;
        const freno = frenoAntesDeEnviar(solicitud, ahora, { aprobar, ...(v.sigue === undefined ? {} : { sigue: v.sigue }) });
        if (freno === null) return false;
        const aviso = AVISO_DEL_FRENO[freno];
        if (aviso) P.avisar(aviso);
        if (vista === v) await repintarPropio();
        return true;
      };
      /** Igual que quien envia: si la solicitud ya se cerro, o ya se fue de la pantalla, el motivo se dice en un aviso. */
      const oVolver = async (err: unknown): Promise<void> => {
        const abierta = (await respaldos.solicitud(v.id))?.e?.solicitud;
        if (vista !== v) return P.avisar(propio(err).message);
        if (abierta) throw err;
        P.avisar(propio(err).message);
        ir({ v: 'respaldos' });
      };
      n = PE.pantallaAprobarEnlace({
        e: s.e,
        porQuien: s.de,
        porQuienHuella: s.huella,
        sigue: v.sigue === solicitud.desde,
        alSeguir: () => {
          v.sigue = solicitud.desde;
        },
        alAprobar: accion(async (codigo: string) => {
          if (await frenado(true)) return;
          try {
            await respaldos.aprobar(v.id, codigo);
          } catch (err) {
            return oVolver(err);
          }
          if (vista !== v) return P.avisar(`Aprobado por ${s.de}.`);
          // este telefono no sabe si lleva archivo
          ir({ v: 'entregado', archivo: false, porCompanero: true });
        }),
        alRechazar: accion(async () => {
          if (await frenado(false)) return;
          try {
            await respaldos.rechazar(v.id);
          } catch (err) {
            return oVolver(err);
          }
          P.avisar('Rechazado.');
          if (vista === v) ir({ v: 'respaldos' });
        }),
        alCancelar: null,
        alVolver: () => atras({ v: 'respaldos' }),
      });
      break;
    }
  }
  // se lee antes de tocar la pantalla, para cambiar el contenido y la barra a la vez
  const b = await armarBarra(v);
  if (vista === v) {
    // la hoja pudo abrirse mientras se leia lo que habia que repintar
    if (pintada === v && trasLaHoja(alEsperar)) return;
    olvidarHojas();
    pintada = v;
    edicion.limpiar();
    raiz.replaceChildren(n);
    ponerBarra(b);
  }
}

// las pantallas que ya van despues de conectar: el aviso de que quedo conectado no las repite
const TRAS_CONECTAR = ['dejar-avisar', 'instalar-android', 'emparejado'];

const AVISO_NO_GUARDADO = 'Llegó algo que este teléfono no pudo guardar. Libera espacio y pídelo de nuevo.';

async function alEventos(ev: Evento[]): Promise<void> {
  // solo cabe un aviso a la vez: gana el de lo que se perdio, que no queda en ninguna lista
  const perdido = ev.some((e) => e.t === 'no-guardado');
  if (perdido) P.avisar(AVISO_NO_GUARDADO);
  for (const e of ev) {
    if (e.t === 'aviso' && !perdido) P.avisar(AVISO_PUERTA);
    // puede que ya este ahi (la respuesta llego mientras se cancelaba)
    if (e.t === 'emparejado') return TRAS_CONECTAR.includes(vista.v) ? undefined : irSolo(trasConectar());
    if (e.t === 'falta-huella') return irSolo({ v: 'falta-huella' });
    if (e.t === 'resuelta' && vista.v === 'detalle' && vista.id === e.id) {
      P.avisar(AVISO_RESUELTA);
      return ir({ v: 'inicio' });
    }
  }
  if (VISTAS_PORTADA.includes(vista.v)) repintarSiLibre();
  void repintarBarra();
}

// lo que lee pedirPanel por su cuenta llega a la app por el mismo camino que el sondeo
tel.alRecibirEventos((ev) => void alEventos(ev));

// ---------- sondeo del buzon ----------

const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

function leerBuzon(espera: number): Promise<void> {
  return lecturas.anotar(
    (async () => {
      const ev = await tel.recibir(espera);
      if (ev.length > 0) await alEventos(ev);
    })(),
  );
}

const bucle = crearSondeo({
  lecturas,
  aLaVista,
  hayBuzon: async () => {
    const fase = await tel.fase();
    // «a medias» se entera si volvio la conexion anterior
    if (vista.v === 'esperando' && fase !== 'esperando-ktel') repintarSiLibre();
    return fase !== 'nuevo';
  },
  leer: leerBuzon,
});

// ---------- el toque de un aviso ----------

// un aviso tocado espera a que la app tenga su primera pantalla
let arrancada: () => void = () => undefined;
const primeraPantalla = new Promise<void>((ok) => (arrancada = ok));

/** El aviso tocado llega justo antes de que la app pase al frente, y oculta no se empieza a leer. */
function cuandoEsteALaVista(): Promise<void> {
  return new Promise((ok) => {
    const mirar = (): void => {
      if (!aLaVista()) return;
      document.removeEventListener('visibilitychange', mirar);
      ok();
    };
    document.addEventListener('visibilitychange', mirar);
    mirar();
  });
}

async function atenderAviso(etiqueta: string, soltar: () => void): Promise<void> {
  let alTocar: Vista;
  let leido = false;
  try {
    await primeraPantalla;
    await cuandoEsteALaVista();
    alTocar = vista;
    leido = await lecturas.paraUnToque(async () => {
      if ((await tel.fase()) !== 'nuevo') await leerBuzon(0);
    }, PLAZO_TOQUE_MS);
  } finally {
    soltar();
    void bucle();
  }
  const vivas = (await tel.solicitudes()).filter((p) => vigencia(p.solicitud, Date.now()).viva).map((p) => p.id);
  const conNegocio = pestanasDe(await queTelefono()).includes('negocio');
  const portada = await vistaDeFase();
  // desde aqui sin esperas: lo que la persona tiene a la vista no cambia entre mirarlo y moverla
  // si mientras tanto se fue a otra parte, ahi se queda
  if (vista !== alTocar) return;
  const destino = destinoDeAviso({
    etiqueta,
    vivas,
    enTarea: hayTarea({
      conBarra: conBarra(vista.v),
      detalleVencido: vista.v === 'detalle' && !vivas.includes(vista.id),
      hoja: hojaAbierta(),
      subida: subida !== null,
      editado: edicion.editado(),
      accion: enDetalle.ocupado,
    }),
    leido,
  });
  if (destino.t === 'nada') return;
  if (destino.t === 'detalle') return ir({ v: 'detalle', id: destino.id });
  if (destino.t === 'negocio' && conNegocio) return ir({ v: 'negocio' });
  if (portada.v === 'inicio' || portada.v === 'miembro' || portada.v === 'sin-enlace') {
    ir({ v: portada.v, mensaje: destino.t === 'inicio' ? destino.mensaje : null });
  }
}

const tocado = (etiqueta: string | null): void => {
  if (etiqueta === null) return;
  // se reserva ya: el sondeo que arranque desde aqui no lee antes que el toque
  // si algo falla, la app se queda donde esta: el sondeo normal la pone al dia
  void atenderAviso(etiqueta, lecturas.reservar()).catch(() => undefined);
};

document.addEventListener('visibilitychange', () => {
  if (aLaVista()) {
    const v = vista;
    acciones.alVolver(v, () => {
      if (vista === v) repintarSiLibre();
    });
    void bucle();
    void sondearAlta();
    void bucleEnlaces();
    void bucleRespaldos();
  } else {
    // la lectura del buzon no se corta: termina sola y guarda lo que traiga. Estas dos piden un estado, que S no borra
    sondeoEnlaces?.abort();
    sondeoEnlaces = null;
    sondeoRespaldos?.abort();
    sondeoRespaldos = null;
  }
});

// ---------- arranque ----------

async function desdeEnlace(): Promise<boolean> {
  const h = location.hash;
  if (!h) return false;
  // un aviso tocado no es un enlace: se limpia igual y lo demas sigue como si no hubiera fragmento
  const deAviso = h.startsWith(FRAGMENTO_AVISO);
  // un enlace nuevo deja sin sentido lo que esperaba
  if (!deAviso) aplazada.tomar();
  const completo = location.href;
  // el secreto no se queda en la barra ni en el historial
  history.replaceState(history.state, '', location.pathname + location.search);
  // con la app ya abierta, el navegador apilo una entrada para el enlace: se suelta y la pantalla la apila el recorrido
  recorrido.soltarEntrada();
  if (deAviso) {
    tocado(etiquetaDeHash(h));
    return false;
  }
  const c = clasificarTexto(h);
  switch (c.tipo) {
    case 'emparejar':
      ir(trasAbrirConexion(c.enlace, completo));
      break;
    case 'miembro':
      ir({ v: 'alta-miembro', invitacion: c.invitacion });
      break;
    case 'entrada':
      await abrirEntrada(c.idEntrada);
      break;
    case 'invalido':
      ir(h.startsWith('#m=') || h.startsWith('#e=') ? { v: 'invalido-miembro' } : { v: 'invalido' });
      break;
  }
  return true;
}

// QR de una computadora: sin ser miembro no hay nada que hacer; con un equipo, se abre la entrada en la puerta
async function abrirEntrada(id: string): Promise<void> {
  if ((await miembro.fase()) !== 'listo') return ir({ v: 'sin-equipo' });
  try {
    ir({ v: 'entrada', id, p: await miembro.abrirEntrada(id) });
  } catch (e) {
    ir({ v: 'resultado-entrada', ok: false, texto: textoDe(e) });
  }
}

async function iniciar(): Promise<void> {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js', { scope: './' }).catch(() => undefined);
    navigator.serviceWorker.addEventListener('message', (e) => tocado(etiquetaDeMensaje(e.data)));
  }
  recorrido.arrancar(history.state, history.length);
  if (!(await desdeEnlace())) {
    const v = await vistaDeFase();
    ir(v);
    if (v.v === 'codigo-miembro' && !v.vencida) void sondearAlta();
    if ((await tel.fase()) === 'listo' && 'Notification' in window && Notification.permission === 'granted') {
      // el relevo pudo perder la suscripcion: se vuelve a mandar sin preguntar
      suscribir(false).catch(() => undefined);
    }
  }
  arrancada();
  void bucle();
  if (await emisor.hayVivos()) {
    // S pudo perder la suscripcion (solo la guarda mientras haya enlaces): se vuelve a mandar sin preguntar
    avisosDeEnlacesSiHayPermiso();
    void bucleEnlaces();
  }
  // equipos: se le pregunta al servidor una vez, sin frenar la portada; si no los ofrece, no aparece nada
  void equipos.disponible().then((hay) => {
    hayEquipos = hay;
    if (!hay) return;
    if (VISTAS_PORTADA.includes(vista.v)) repintarSiLibre();
    void bucleRespaldos();
  });
}

// las pantallas de las que el atras no saca sin preguntar (marcan su boton con data-al-salir)
const PROTEGEN_LA_SALIDA = ['subiendo', 'enlace-creado', 'invitacion-equipo'];

// una hoja en la primera pantalla necesita una entrada propia para que atras la cierre
vigilarHojas((hay) => (hay ? recorrido.apoyarHoja() : recorrido.soltarHoja()));

window.addEventListener('popstate', (e) => {
  // abrir un enlace en la app tambien dispara popstate: de ese se encarga `hashchange`
  if (location.hash || recorrido.replegado(e.state)) return;
  retroceder<Vista>({
    resultado: () => recorrido.alRetroceder(e.state),
    entradaDeHoja: () => recorrido.consumirHoja(),
    hoja: hojaAbierta()
      ? () => {
          cancelarHojas();
          // con su accion en marcha la hoja se queda: vuelve a apoyarse
          if (hojaAbierta()) recorrido.apoyarHoja();
        }
      : null,
    // todavia sin pintar, el boton no existe: la pantalla se queda igual
    guardia: pintada === vista ? raiz.querySelector<HTMLElement>('[data-al-salir]') : PROTEGEN_LA_SALIDA.includes(vista.v) ? { click: () => undefined } : null,
    quedarse: () => recorrido.quedarse(),
    mostrar: (v) => {
      mostrar(v);
      if (v.v === 'inicio' || v.v === 'miembro' || v.v === 'sin-enlace') void alVolverAlInicio(v);
    },
    reiniciar: () => {
      recorrido.reiniciar();
      void inicioSegunFase();
    },
  });
});

window.addEventListener('hashchange', () => void desdeEnlace());
// lo que ofrece instalar se pone al dia si el navegador avisa despues de pintar (el instalador ya lo anoto)
for (const t of ['beforeinstallprompt', 'appinstalled']) {
  window.addEventListener(t, () => {
    if (vista.v === 'mas' || vista.v === 'instalar-android') repintarSiLibre();
  });
}
void iniciar();
