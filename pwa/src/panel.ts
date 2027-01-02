// Logica del panel del dueno (spec 13.3), sin DOM: leer lo que manda el agente (todo es texto no confiable),
// armar lo que se le pide y orquestar las operaciones. Las pantallas viven en pantallas-panel.ts.
import { hora, horarioOk, neutralizar, sistemaGuardadoOk } from './logica.js';

export class ErrorPanel extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorPanel';
  }
}

export const NO_ENTIENDE_RESPUESTA = 'El servidor contestó algo que este teléfono no entiende';
/** una solicitud que espera la huella del dueno vive 5 minutos (11.5) */
export const ESPERA_APROBACION_MS = 5 * 60_000 + 15_000;
/** `campos` y `probar` abren un navegador en la puerta: el agente espera hasta 60 s */
export const ESPERA_NAVEGADOR_MS = 75_000;
export const MAX_FILAS_REGISTRO = 50;

const esObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const esTxt = (x: unknown, min: number, max: number): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;

/** Lo minimo de Telefono que usa este modulo (las pruebas lo reemplazan). */
export type ConPanel = { pedirPanel(op: string, args?: Record<string, unknown>, o?: { esperaMs?: number }): Promise<unknown> };

// ---------- r-panel ----------

export type RespuestaPanel = { ok: true; datos: unknown } | { ok: false; mensaje: string };

/** El texto de un r-panel (13.3). null si no tiene la forma exacta. */
export function leerRPanel(texto: string): { ts: number; res: RespuestaPanel } | null {
  let v: unknown;
  try {
    v = JSON.parse(texto);
  } catch {
    return null;
  }
  if (!esObj(v) || v.t !== 'r-panel' || !Number.isSafeInteger(v.ts) || (v.ts as number) < 0 || typeof v.ok !== 'boolean') return null;
  const claves = Object.keys(v).sort().join(',');
  // con ts y ok legibles pero el resto fuera de forma (sin `datos`, claves de mas, mensaje ilegible): es la respuesta a
  // ese pedido, y se muestra como error legible en vez de dejarlo esperando
  const ilegible = { ts: v.ts as number, res: { ok: false, mensaje: NO_ENTIENDE_RESPUESTA } as RespuestaPanel };
  if (v.ok) return claves === 'datos,ok,t,ts' ? { ts: v.ts as number, res: { ok: true, datos: v.datos } } : ilegible;
  if (claves !== 'mensaje,ok,t,ts' || !esTxt(v.mensaje, 1, 500)) return ilegible;
  return { ts: v.ts as number, res: { ok: false, mensaje: v.mensaje } };
}

// ---------- avisos ----------

export type ClaseAviso = 'ritmo' | 'clave-cambiada' | 'entrada-fallida' | 'salud';
/** `de`: el mensaje del buzon que lo trajo, "<epoca>:<n>"; con el, uno repetido no se guarda otra vez. */
export type AvisoGuardado = { clase: ClaseAviso; persona: string | null; sistema: string | null; hora: string; recibido: number; de?: string };
const CLASES: string[] = ['ritmo', 'clave-cambiada', 'entrada-fallida', 'salud'];

/** El texto de un `aviso` (13.3). null si no tiene la forma exacta. */
export function leerAviso(texto: string): Omit<AvisoGuardado, 'recibido' | 'de'> | null {
  let v: unknown;
  try {
    v = JSON.parse(texto);
  } catch {
    return null;
  }
  if (!esObj(v) || v.t !== 'aviso' || Object.keys(v).sort().join(',') !== 'clase,hora,persona,sistema,t') return null;
  if (typeof v.clase !== 'string' || !CLASES.includes(v.clase)) return null;
  const nombre = (x: unknown): x is string | null => x === null || esTxt(x, 1, 64);
  if (!nombre(v.persona) || !nombre(v.sistema) || !esTxt(v.hora, 1, 64) || Number.isNaN(Date.parse(v.hora))) return null;
  return { clase: v.clase as ClaseAviso, persona: v.persona, sistema: v.sistema, hora: v.hora };
}

/** La frase de un aviso. Los nombres vienen del agente: se neutralizan. */
export function textoDeAviso(a: Pick<AvisoGuardado, 'clase' | 'persona' | 'sistema'>): string {
  const quien = a.persona === null ? 'Alguien' : neutralizar(a.persona);
  const donde = a.sistema === null ? 'un sistema' : `«${neutralizar(a.sistema)}»`;
  switch (a.clase) {
    case 'ritmo':
      return `${quien} va demasiado rápido en ${donde}. La puerta lo frenó.`;
    case 'clave-cambiada':
      return `La clave de ${donde} ya no funciona: cambió en el sistema.`;
    case 'entrada-fallida':
      return `Falló una entrada a ${donde}${a.persona === null ? '' : ` de ${quien}`}.`;
    case 'salud':
      return `La prueba diaria de ${donde} falló.`;
  }
}

// ---------- resumen ----------

export type Horario = { dias: number[]; desde: string; hasta: string };
export type PersonaVista = { id: string; nombre: string; sistemas: string[]; horario: Horario | null; maxMinutos: number | null; cortada: boolean };
export type Salud = { ok: boolean; hora: string; nota: string };
export type Reglas = { sensibles: string[]; descargas: 'permitir' | 'pedir' | 'bloquear'; ritmoPorMin: number; salir: string | null };
export type Receta = { usuario: string; clave: string; boton: string; totp: string | null };
export type SistemaGuardado = {
  id: string; nombre: string; inicio: string; alias: string; permitidos: string[];
  plantilla: 'cpanel' | 'whm' | 'wordpress' | null; entrada: 'puerta' | 'persona'; reglas: Reglas; receta: Receta | null;
};
export type SistemaVista = SistemaGuardado & { salud: Salud | null };
export type Resumen = {
  puerta: { conectada: boolean; dominio: string | null };
  jornada: string[];
  personas: PersonaVista[];
  sistemas: SistemaVista[];
  invitaciones: Array<{ nombre: string; vence: string }>;
};
export type EquipoCache = { hora: number; personas: Array<{ id: string; nombre: string }> };

/** Una salud: `{ok, hora, nota}`. null si no es. */
export function leerSalud(x: unknown): Salud | null {
  if (!esObj(x) || typeof x.ok !== 'boolean' || !esTxt(x.hora, 1, 64) || Number.isNaN(Date.parse(x.hora)) || typeof x.nota !== 'string' || x.nota.length > 500) return null;
  return { ok: x.ok, hora: x.hora, nota: x.nota };
}

/** Lo que dice la salud de un sistema. Una nota (por ejemplo "No se prueba sola") se muestra tal cual, no se resume en "bien". */
export function textoSalud(s: Salud | null): { estado: 'sin' | 'bien' | 'nota' | 'falla'; etiqueta: string; nota: string; cuando: string } {
  if (s === null) return { estado: 'sin', etiqueta: 'Sin probar', nota: '', cuando: '' };
  const cuando = hora(Date.parse(s.hora));
  const nota = neutralizar(s.nota);
  if (!s.ok) return { estado: 'falla', etiqueta: 'Falla', nota, cuando };
  return nota === '' ? { estado: 'bien', etiqueta: 'Bien', nota: '', cuando } : { estado: 'nota', etiqueta: 'Con nota', nota, cuando };
}

function personaVista(x: unknown): PersonaVista | null {
  if (!esObj(x) || typeof x.id !== 'string' || !RE_ID_PERSONA.test(x.id) || !esTxt(x.nombre, 1, 64) || typeof x.cortada !== 'boolean') return null;
  if (!Array.isArray(x.sistemas) || x.sistemas.length > 32 || !x.sistemas.every((s) => typeof s === 'string' && RE_ID_SISTEMA.test(s))) return null;
  if (x.horario !== null && !horarioOk(x.horario)) return null;
  if (x.maxMinutos !== null && !(Number.isInteger(x.maxMinutos) && (x.maxMinutos as number) >= 15 && (x.maxMinutos as number) <= 480)) return null;
  return { id: x.id, nombre: x.nombre, sistemas: x.sistemas as string[], horario: x.horario as Horario | null, maxMinutos: x.maxMinutos as number | null, cortada: x.cortada };
}

/** El `datos` de un `resumen`. null si algo no encaja (no se muestra a medias). */
export function leerResumen(x: unknown): Resumen | null {
  if (!esObj(x) || !esObj(x.puerta) || typeof x.puerta.conectada !== 'boolean') return null;
  const dominio = x.puerta.dominio;
  if (dominio !== null && !esTxt(dominio, 1, 253)) return null;
  if (!Array.isArray(x.jornada) || !x.jornada.every((s) => typeof s === 'string' && RE_ID_SISTEMA.test(s))) return null;
  if (!Array.isArray(x.personas) || x.personas.length > 64 || !Array.isArray(x.sistemas) || x.sistemas.length > 32 || !Array.isArray(x.invitaciones)) return null;
  const personas: PersonaVista[] = [];
  for (const p of x.personas) {
    const v = personaVista(p);
    if (!v) return null;
    personas.push(v);
  }
  const sistemas: SistemaVista[] = [];
  for (const s of x.sistemas) {
    if (!esObj(s)) return null;
    const { salud, ...resto } = s;
    if (!sistemaGuardadoOk(resto)) return null;
    const sal = salud === null || salud === undefined ? null : leerSalud(salud);
    if (salud !== null && salud !== undefined && sal === null) return null;
    sistemas.push({ ...(resto as unknown as SistemaGuardado), salud: sal });
  }
  const invitaciones: Array<{ nombre: string; vence: string }> = [];
  for (const i of x.invitaciones) {
    if (!esObj(i) || !esTxt(i.nombre, 1, 64) || !esTxt(i.vence, 1, 64)) return null;
    invitaciones.push({ nombre: i.nombre, vence: i.vence });
  }
  return { puerta: { conectada: x.puerta.conectada, dominio: dominio as string | null }, jornada: x.jornada as string[], personas, sistemas, invitaciones };
}

/** Pide el resumen y recuerda id y nombre de las personas (para poder cortar aunque la boveda se bloquee). */
export async function cargarResumen(tel: ConPanel & { guardarEquipoCache(c: EquipoCache): Promise<void> }, ahora: () => number = Date.now): Promise<Resumen> {
  const r = leerResumen(await tel.pedirPanel('resumen'));
  if (!r) throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
  await tel.guardarEquipoCache({ hora: ahora(), personas: r.personas.map((p) => ({ id: p.id, nombre: p.nombre })) });
  return r;
}

// ---------- registro ----------

export type FilaVista = { hora: string; persona: string; sistema: string; detalle: string };

const corto = (x: unknown, max = 160): string => {
  if (typeof x === 'number' && Number.isFinite(x)) return String(x);
  if (typeof x !== 'string') return '';
  return neutralizar(x.length > max ? `${x.slice(0, max)}…` : x);
};

function horaDeFila(x: unknown): string {
  if (typeof x === 'string' || typeof x === 'number') {
    const ms = typeof x === 'number' ? x : Date.parse(x);
    if (Number.isFinite(ms) && ms > 0) {
      const d = new Date(ms);
      return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')} ${hora(ms)}`;
    }
  }
  return corto(x, 40);
}

/**
 * La respuesta a `registro` (13.7): `{ok: true, filas}` o `{ok: false, mensaje, filas: []}`. Cada fila es la que escribe
 * puerta/src/registro.ts: {t, persona, sistema, metodo, ruta, estado, bytes, ms, evento?, motivo?, regla?}. Todo se lee
 * como texto; si la puerta no pudo leer el registro, `mensaje` sale como texto y no hay filas.
 */
export function leerRegistro(datos: unknown): { filas: FilaVista[]; mensaje: string | null } {
  if (!esObj(datos) || !Array.isArray(datos.filas) || typeof datos.ok !== 'boolean') throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
  if (!datos.ok) {
    return { filas: [], mensaje: typeof datos.mensaje === 'string' && datos.mensaje !== '' ? neutralizar(datos.mensaje).slice(0, 200) : NO_ENTIENDE_RESPUESTA };
  }
  const salida: FilaVista[] = [];
  for (const f of datos.filas.slice(0, MAX_FILAS_REGISTRO)) {
    if (!esObj(f)) continue;
    // `estado` 0 es el de las filas de evento (entrada, salida...): no dice nada
    const estado = f.estado === 0 ? '' : f.estado;
    const partes = [f.evento, f.metodo, f.ruta, estado, f.motivo, f.regla].map((p) => corto(p)).filter((p) => p !== '');
    salida.push({ hora: horaDeFila(f.t), persona: corto(f.persona, 64), sistema: corto(f.sistema, 64), detalle: partes.join(' · ') });
  }
  return { filas: salida, mensaje: null };
}

// ---------- campos (Ensenar la entrada) ----------

export type CampoVisto = { selector: string; clase: 'texto' | 'clave' | 'boton'; etiqueta: string };

/** Los campos que la puerta vio en la pagina de inicio. Un selector con caracteres enganosos no se ofrece. */
export function leerCampos(datos: unknown): CampoVisto[] {
  if (!esObj(datos)) throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
  if (datos.ok === false) throw new ErrorPanel(typeof datos.mensaje === 'string' && datos.mensaje !== '' ? neutralizar(datos.mensaje).slice(0, 200) : NO_ENTIENDE_RESPUESTA);
  if (datos.ok !== true || !Array.isArray(datos.campos)) throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
  const salida: CampoVisto[] = [];
  for (const c of datos.campos.slice(0, 24)) {
    if (!esObj(c) || !esTxt(c.selector, 1, 200) || !esTxt(c.etiqueta, 0, 64)) continue;
    if (c.clase !== 'texto' && c.clase !== 'clave' && c.clase !== 'boton') continue;
    if (neutralizar(c.selector) !== c.selector) continue;
    salida.push({ selector: c.selector, clase: c.clase, etiqueta: c.etiqueta });
  }
  return salida;
}

// ---------- invitar ----------

/** El `datos` de `invitar`: el enlace tiene que ser https. */
export function leerInvitacion(datos: unknown): { enlace: string; vence: string } {
  if (!esObj(datos) || !esTxt(datos.enlace, 10, 2048) || !datos.enlace.startsWith('https://') || /\s/.test(datos.enlace) || !esTxt(datos.vence, 1, 64)) {
    throw new ErrorPanel(NO_ENTIENDE_RESPUESTA);
  }
  return { enlace: datos.enlace, vence: datos.vence };
}

// ---------- armar lo que se le pide al agente ----------

export function detalleCambiarPersona(p: PersonaVista, c: { sistemas?: string[]; horario?: Horario | null; maxMinutos?: number | null }): Record<string, unknown> {
  return {
    accion: 'cambiar',
    id: p.id,
    nombre: p.nombre,
    sistemas: c.sistemas ?? p.sistemas,
    horario: c.horario === undefined ? p.horario : c.horario,
    maxMinutos: c.maxMinutos === undefined ? p.maxMinutos : c.maxMinutos,
  };
}

export type FormSistema = {
  nombre: string;
  inicio: string;
  usuario: string;
  clave: string;
  totp: string;
  plantilla: '' | 'cpanel' | 'whm' | 'wordpress';
  entrada: 'puerta' | 'persona';
  descargas: 'permitir' | 'pedir' | 'bloquear';
  sensibles: string;
  permitidos: string;
  ritmoPorMin: string;
  salir: string;
};

const lineas = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter((l) => l !== '');

/** Un id de sistema ([a-z0-9-], nunca `portal`) a partir del nombre, distinto de los que ya existen. */
export function idDeNombre(nombre: string, usados: string[]): string {
  let base = nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/g, '');
  if (base === '' || base === 'portal') base = 'sistema';
  let id = base;
  for (let n = 2; usados.includes(id) || id === 'portal'; n++) id = `${base}-${n}`;
  return id;
}

export type SistemaNuevo = { alias: string; web: Record<string, unknown>; sistema: SistemaGuardado };

/** Valida el formulario de "Agregar un sistema" y arma las dos cosas: la credencial web y el sistema. */
export function armarSistemaNuevo(f: FormSistema, existentes: Array<{ id: string; alias?: string }>): SistemaNuevo {
  const nombre = f.nombre.trim();
  if (nombre.length < 1 || nombre.length > 64) throw new ErrorPanel('Escribe un nombre de 1 a 64 caracteres.');
  if (neutralizar(nombre) !== nombre) throw new ErrorPanel('El nombre tiene caracteres que se prestan a engaño.');
  const inicio = f.inicio.trim();
  let url: URL | null = null;
  try {
    url = new URL(inicio);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hostname === '' || /\s/.test(inicio) || inicio.length > 2048 || neutralizar(inicio) !== inicio) {
    throw new ErrorPanel('La dirección debe empezar por https:// y no llevar usuario.');
  }
  const usuario = f.usuario.trim();
  if (usuario.length < 1 || usuario.length > 256) throw new ErrorPanel('Escribe el usuario del sistema.');
  if (f.clave.length < 1 || f.clave.length > 1024) throw new ErrorPanel('Escribe la clave del sistema.');
  let totp: string | undefined;
  if (f.totp.trim() !== '') {
    totp = f.totp.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z2-7]{10,256}=*$/.test(totp)) throw new ErrorPanel('La semilla de un solo uso no es válida: son letras de la A a la Z y números del 2 al 7.');
  }
  const sensibles = lineas(f.sensibles);
  if (sensibles.length > 16 || sensibles.some((s) => s.length > 64)) throw new ErrorPanel('Pon hasta 16 rutas sensibles, de 64 caracteres como máximo.');
  const permitidos = lineas(f.permitidos);
  if (permitidos.length > 64 || permitidos.some((s) => s.length > 253)) throw new ErrorPanel('Pon hasta 64 dominios, de 253 caracteres como máximo.');
  const ritmo = f.ritmoPorMin.trim() === '' ? 600 : Number(f.ritmoPorMin);
  if (!Number.isInteger(ritmo) || ritmo < 30 || ritmo > 6000) throw new ErrorPanel('El ritmo máximo va de 30 a 6000 por minuto.');
  const salir = f.salir.trim();
  if (salir.length > 512) throw new ErrorPanel('La ruta de salida es demasiado larga.');
  if (existentes.length >= 32) throw new ErrorPanel('Ya hay 32 sistemas, que es el tope.');

  const id = idDeNombre(nombre, existentes.map((e) => e.id));
  let alias = `web-${id}`.slice(0, 64);
  for (let n = 2; existentes.some((e) => e.alias === alias); n++) alias = `web-${id}-${n}`.slice(0, 64);
  const sistema: SistemaGuardado = {
    id,
    nombre,
    inicio,
    alias,
    permitidos,
    plantilla: f.plantilla === '' ? null : f.plantilla,
    entrada: f.entrada,
    reglas: { sensibles, descargas: f.descargas, ritmoPorMin: ritmo, salir: salir === '' ? null : salir },
    receta: null,
  };
  const web: Record<string, unknown> = { alias, inicio, usuario, clave: f.clave };
  if (totp !== undefined) web.totp = totp;
  return { alias, web, sistema };
}

/**
 * Agregar un sistema (dos aprobaciones con huella): primero la credencial web, luego el sistema que la usa. La clave
 * viaja sellada: al volver el control del primer pedido, ni el formulario ni el objeto de la clave la conservan.
 */
export async function agregarSistema(tel: ConPanel, f: FormSistema, existentes: Array<{ id: string; alias?: string }>): Promise<{ nombre: string }> {
  const n = armarSistemaNuevo(f, existentes);
  // pedirPanel arma el cuerpo antes de su primera espera: desde aqui la clave ya no hace falta en memoria
  const paso1 = tel.pedirPanel('agregar-web', n.web, { esperaMs: ESPERA_APROBACION_MS });
  n.web.clave = '';
  delete n.web.totp;
  f.clave = '';
  f.totp = '';
  await paso1;
  return terminarSistema(tel, n.sistema);
}

/**
 * La credencial quedo guardada y el sistema no: `sistema` (sin secretos) basta para terminar con «Terminar», que repite
 * solo el segundo pedido. Volver a agregarlo con el mismo nombre tambien sirve: el agente reemplaza la credencial que
 * ningun sistema usa (Ruling 50).
 */
export class ErrorAMedias extends ErrorPanel {
  constructor(readonly sistema: SistemaGuardado, motivo: string) {
    super(`La clave de «${neutralizar(sistema.nombre)}» quedó guardada, pero el sistema no se creó: ${motivo}`);
  }
}

/** El segundo paso de «Agregar un sistema»: crear el sistema que usa la credencial ya guardada. */
export async function terminarSistema(tel: ConPanel, sistema: SistemaGuardado): Promise<{ nombre: string }> {
  try {
    await tel.pedirPanel('pedir', { tipo: 'sistema', detalle: { accion: 'guardar', sistema } }, { esperaMs: ESPERA_APROBACION_MS });
  } catch (e) {
    throw new ErrorAMedias(sistema, e instanceof Error ? e.message : 'falló');
  }
  return { nombre: sistema.nombre };
}

/** Cortar no pide huella: solo quita. */
export function cortarAhora(tel: ConPanel, idPersona: string): Promise<unknown> {
  return tel.pedirPanel('cortar', { idPersona });
}

/** Una operacion que el dueno aprueba con su huella: se espera hasta que venza la solicitud. */
export function pedirAprobacion(tel: ConPanel, tipo: 'persona' | 'sistema' | 'jornada', detalle: Record<string, unknown>): Promise<unknown> {
  return tel.pedirPanel('pedir', { tipo, detalle }, { esperaMs: ESPERA_APROBACION_MS });
}

/** "Ensenar la entrada": el sistema con la receta que el dueno eligio de la lista de campos. */
export function sistemaConReceta(s: SistemaVista, r: Receta): SistemaGuardado {
  const { salud: _salud, ...resto } = s;
  return { ...resto, receta: r };
}
