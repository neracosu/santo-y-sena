// Logica pura del telefono: leer el enlace, armar los mensajes al agente, leer los que llegan y los textos.
// Sin DOM ni WebAuthn: se prueba en Node. Formatos segun protocolo/ESPECIFICACION.md seccion 11.
import { b64u, concatenar, deB64u, sha256, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { CARACTERES_ENGANOSOS, type Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { leerEnlaceMiembro } from '@santo-y-sena/nucleo/puerta';
import { politicaEnPalabras, TOPE_MAX, TOPE_MIN, validarPolitica } from '@santo-y-sena/nucleo/politica';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const ETIQUETA_RELEVO = 'SyS v1 relevo';

export class ErrorEnlace extends Error {
  constructor() {
    super('Enlace inválido');
    this.name = 'ErrorEnlace';
  }
}

// ---------- enlace de emparejar (11.4 paso 1) ----------

export type Enlace = { idSesion: Bytes; pkAgente: Bytes; secreto: Bytes };

function parteCanonica(s: string, caracteres: number, bytes: number): Bytes {
  if (s.length !== caracteres) throw new ErrorEnlace();
  let b: Bytes;
  try {
    b = deB64u(s);
  } catch {
    throw new ErrorEnlace();
  }
  if (b.length !== bytes || b64u(b) !== s) throw new ErrorEnlace();
  return b;
}

/** Acepta la URL completa o solo `#p=...`. Exactamente un '#', 'p=', dos '.', largos 22/43/43 y canonicos. */
export function leerEnlace(texto: string): Enlace {
  const i = texto.indexOf('#');
  if (i < 0 || texto.indexOf('#', i + 1) >= 0) throw new ErrorEnlace();
  const frag = texto.slice(i + 1);
  if (!frag.startsWith('p=')) throw new ErrorEnlace();
  const partes = frag.slice(2).split('.');
  if (partes.length !== 3) throw new ErrorEnlace();
  return {
    idSesion: parteCanonica(partes[0]!, 22, 16),
    pkAgente: parteCanonica(partes[1]!, 43, 32),
    secreto: parteCanonica(partes[2]!, 43, 32),
  };
}

/**
 * Id del buzon del agente en el relevo. El enlace no lo trae aparte: es b64u(pkAgente) (43 caracteres).
 * El agente crea su buzon con ese id (dueno: su llave Ed25519).
 */
export function buzonDelAgente(pkAgente: Bytes): string {
  if (pkAgente.length !== 32) throw new ErrorEnlace();
  return b64u(pkAgente);
}

// ---------- bytes auxiliares ----------

export function u64(n: number): Bytes {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('tiempo no valido');
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function campo(x: Bytes): Bytes {
  if (x.length > 0xffff) throw new Error('campo demasiado largo');
  return concatenar(Uint8Array.of(x.length >> 8, x.length & 255), x);
}

/** info de HPKE entre buzones: "SyS v1 relevo" ‖ ASCII(t) [‖ extra] (11.8). */
export function infoRelevo(t: string, extra?: Bytes): Bytes {
  return extra ? concatenar(utf8(ETIQUETA_RELEVO), utf8(t), extra) : concatenar(utf8(ETIQUETA_RELEVO), utf8(t));
}

/** Lo que el dueno del buzon firma ante el relevo: etiqueta ‖ metodo ‖ ruta ‖ uint64_be(ts) ‖ SHA-256(cuerpo). */
export function bytesFirmaRelevo(metodo: string, ruta: string, ts: number, cuerpo: Bytes): Bytes {
  return concatenar(utf8(ETIQUETA_RELEVO), utf8(metodo), utf8(ruta), u64(ts), sha256(cuerpo));
}

export function cabeceraFirma(ts: number, firma: Bytes): string {
  if (firma.length !== 64) throw new Error('firma no valida');
  return `${ts}.${b64u(firma)}`;
}

// ---------- mensajes al agente (JSON interior, antes de sellar) ----------

export type AsercionBytes = { credId: Bytes; authenticatorData: Bytes; clientDataJSON: Bytes; firma: Bytes };

export type PartesMensajeEmparejar = {
  idSesion: Bytes;
  spki: Bytes;
  credId: Bytes;
  pkLecturaX25519: Bytes;
  pkLecturaP256: Bytes;
  pkEntregaX25519: Bytes;
  buzonTel: string;
  mac: Bytes;
};

export function armarEmparejar(p: PartesMensajeEmparejar): string {
  return JSON.stringify({
    t: 'emparejar',
    sesion: b64u(p.idSesion),
    spki: b64u(p.spki),
    credId: b64u(p.credId),
    pkLecturaX25519: b64u(p.pkLecturaX25519),
    pkLecturaP256: b64u(p.pkLecturaP256),
    pkEntregaX25519: b64u(p.pkEntregaX25519),
    buzonTel: p.buzonTel,
    mac: b64u(p.mac),
  });
}

export function armarRespuestaAprobar(o: { id: Bytes; asercion: AsercionBytes; ktel?: { enc: Bytes; ct: Bytes } }): string {
  if (o.id.length !== 16) throw new Error('id no valido');
  const a = o.asercion;
  const r: Record<string, unknown> = {
    t: 'respuesta',
    id: b64u(o.id),
    decision: 'aprobar',
    asercion: {
      credId: b64u(a.credId),
      authenticatorData: b64u(a.authenticatorData),
      clientDataJSON: b64u(a.clientDataJSON),
      firma: b64u(a.firma),
    },
  };
  if (o.ktel) r.ktel = { enc: b64u(o.ktel.enc), ct: b64u(o.ktel.ct) };
  return JSON.stringify(r);
}

/** Rechazo sin huella: firmaLectura = ECDSA P-256 (P1363) de la llave de lectura sobre el challenge (32 bytes). */
export function armarRespuestaRechazar(o: { id: Bytes; firmaLectura: Bytes }): string {
  if (o.id.length !== 16 || o.firmaLectura.length !== 64) throw new Error('respuesta no valida');
  return JSON.stringify({ t: 'respuesta', id: b64u(o.id), decision: 'rechazar', firmaLectura: b64u(o.firmaLectura) });
}

export type TipoControl = 'bloquear' | 'revocar';

/** "SyS v1 relevo" ‖ uint64_be(ts) ‖ campo(t) ‖ campo(alias); alias vacio en bloquear (11.8). */
export function bytesControl(t: TipoControl, alias: string, ts: number): Bytes {
  if (t === 'bloquear' && alias !== '') throw new Error('bloquear no lleva alias');
  return concatenar(utf8(ETIQUETA_RELEVO), u64(ts), campo(utf8(t)), campo(utf8(alias)));
}

export function armarControl(t: TipoControl, alias: string, ts: number, firmaLectura: Bytes): string {
  if (firmaLectura.length !== 64) throw new Error('firma no valida');
  if (t === 'bloquear') return JSON.stringify({ t, ts, firmaLectura: b64u(firmaLectura) });
  return JSON.stringify({ t, alias, ts, firmaLectura: b64u(firmaLectura) });
}

// ---------- mensajes que llegan al buzon del telefono ----------

export type MensajeEntrante =
  | { t: 'solicitud'; enc: Bytes; ct: Bytes }
  | { t: 'estado'; enc: Bytes; ct: Bytes }
  | { t: 'ktel'; sesion: Bytes; idTel: string; enc: Bytes; ct: Bytes }
  | { t: 'generada'; id: Bytes; enc: Bytes; ct: Bytes }
  | { t: 'resuelta'; id: Bytes }
  | { t: 'r-panel'; enc: Bytes; ct: Bytes }
  | { t: 'aviso'; enc: Bytes; ct: Bytes };

const TOPE_CT = 65536;

function bytesDe(x: unknown, min: number, max: number): Bytes | null {
  if (typeof x !== 'string' || x.length > Math.ceil((max * 4) / 3) + 1) return null;
  try {
    const b = deB64u(x);
    if (b.length < min || b.length > max || b64u(b) !== x) return null;
    return b;
  } catch {
    return null;
  }
}

/** Valida la forma de un mensaje del buzon. Lo que no encaja se descarta (null). */
export function leerMensajeEntrante(x: unknown): MensajeEntrante | null {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null;
  const m = x as Record<string, unknown>;
  if (m.t === 'resuelta') {
    const id = bytesDe(m.id, 16, 16);
    return id ? { t: 'resuelta', id } : null;
  }
  const enc = bytesDe(m.enc, 32, 32);
  const ct = bytesDe(m.ct, 16, TOPE_CT);
  if (!enc || !ct) return null;
  if (m.t === 'solicitud' || m.t === 'estado' || m.t === 'r-panel' || m.t === 'aviso') return { t: m.t, enc, ct };
  if (m.t === 'generada') {
    const id = bytesDe(m.id, 16, 16);
    return id ? { t: 'generada', id, enc, ct } : null;
  }
  if (m.t === 'ktel') {
    const sesion = bytesDe(m.sesion, 16, 16);
    const idTel = m.idTel;
    if (!sesion || typeof idTel !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(idTel)) return null;
    return { t: 'ktel', sesion, idTel, enc, ct };
  }
  return null;
}

export type Permiso = { alias: string; vence: string | null };
export type Estado = { desbloqueada: boolean; permisos: Permiso[] };

/** Texto plano de un `estado` (11.8). null si no tiene la forma exacta o si su `t` no es `estado`. */
export function leerEstado(texto: string): Estado | null {
  let v: unknown;
  try {
    v = JSON.parse(texto);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  if (e.t !== 'estado' || typeof e.desbloqueada !== 'boolean' || !Array.isArray(e.permisos)) return null;
  const permisos: Permiso[] = [];
  for (const p of e.permisos as unknown[]) {
    if (typeof p !== 'object' || p === null) return null;
    const q = p as Record<string, unknown>;
    if (typeof q.alias !== 'string') return null;
    if (q.vence !== null && (typeof q.vence !== 'string' || Number.isNaN(Date.parse(q.vence)))) return null;
    permisos.push({ alias: q.alias, vence: q.vence as string | null });
  }
  return { desbloqueada: e.desbloqueada, permisos };
}

// ---------- textos ----------

/** La solicitud se fue sin que este telefono la contestara: la contesto otro, la cancelo quien la pidio, o vencio. */
export const AVISO_RESUELTA = 'Esa solicitud ya no está esperando';
export const AVISO_SIN_PRF =
  'Este teléfono o navegador no sirve para aprobar. Prueba con Chrome en Android o con un iPhone con iOS 18 o más reciente.';

const SIN_DATO = '(sin dato)';

// en pantalla podrian dar vuelta o esconder parte del texto que la persona aprueba (lista en nucleo)
const ENGANOSOS = new RegExp(CARACTERES_ENGANOSOS.source, 'g');

/** Cambia cada caracter enganoso por U+FFFD, que se ve. */
export function neutralizar(t: string): string {
  return t.replace(ENGANOSOS, '\uFFFD');
}

/** Un dato del detalle para mostrar: lo escribe quien pide, sale neutralizado. */
export function texto(d: Record<string, unknown>, k: string): string {
  const v = d[k];
  return typeof v === 'string' && v !== '' ? neutralizar(v) : SIN_DATO;
}

export function detalleDe(s: Solicitud): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(s.detalle);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // decodificarSolicitud ya lo valida; por si acaso
  }
  return {};
}

export type TextoSolicitud = {
  titulo: string;
  lineas: Array<[string, string]>;
  /** una advertencia que va aparte, bajo las lineas */
  nota?: string;
  /** false: la forma del detalle no es la esperada; no se explica y no se deja aprobar */
  entendida: boolean;
};

export const NO_ENTIENDE = 'Solicitud que este teléfono no entiende';
const NO_ENTENDIDA: TextoSolicitud = { titulo: NO_ENTIENDE, lineas: [], entendida: false };

// ---------- detalles de la puerta (13.2): forma estricta, igual a lo que valida el agente ----------

const RE_ID_PERSONA = /^[A-Za-z0-9_-]{11}$/;
const RE_ID_SISTEMA = /^[a-z0-9-]{1,32}$/;
const RE_HORA = /^([01]\d|2[0-3]):([0-5]\d)$/;
const RE_METODO = /^[A-Z]{1,16}$/;
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

const esObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const esTxt = (x: unknown, min: number, max: number): x is string => typeof x === 'string' && x.length >= min && x.length <= max;
const mismas = (o: Record<string, unknown>, claves: string[]): boolean => {
  const k = Object.keys(o);
  return k.length === claves.length && claves.every((c) => k.includes(c));
};
const esIdSis = (x: unknown): x is string => typeof x === 'string' && RE_ID_SISTEMA.test(x) && x !== 'portal';
const esListaSis = (x: unknown, min: number): x is string[] =>
  Array.isArray(x) && x.length >= min && x.length <= 32 && x.every(esIdSis) && new Set(x).size === x.length;
const esListaTxt = (x: unknown, maxN: number, maxL: number): x is string[] =>
  Array.isArray(x) && x.length <= maxN && x.every((t) => esTxt(t, 1, maxL));

export function horarioOk(h: unknown): h is { dias: number[]; desde: string; hasta: string } {
  if (!esObj(h) || !mismas(h, ['dias', 'desde', 'hasta'])) return false;
  const { dias, desde, hasta } = h;
  if (!Array.isArray(dias) || dias.length < 1 || dias.length > 7) return false;
  if (!dias.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) || new Set(dias).size !== dias.length) return false;
  return typeof desde === 'string' && typeof hasta === 'string' && RE_HORA.test(desde) && RE_HORA.test(hasta) && desde !== hasta;
}

/** "lun, mar de 08:00 a 18:00" o "Sin horario". Texto de cosas ya validadas. */
export function textoHorario(h: { dias: number[]; desde: string; hasta: string } | null): string {
  if (h === null) return 'Sin horario';
  return `${[...h.dias].sort((x, y) => x - y).map((d) => DIAS[d] ?? '?').join(', ')} de ${h.desde} a ${h.hasta}`;
}

export function textoDuracion(m: number | null): string {
  return m === null ? 'Sin tope' : `${m} minutos`;
}

const textoSistemas = (ids: string[]): string => (ids.length === 0 ? 'Ninguno' : ids.join(', '));

function reglasOk(r: unknown): r is Record<string, unknown> & { sensibles: string[]; descargas: string; ritmoPorMin: number; salir: string | null } {
  if (!esObj(r) || !mismas(r, ['sensibles', 'descargas', 'ritmoPorMin', 'salir'])) return false;
  if (!esListaTxt(r.sensibles, 16, 64)) return false;
  if (r.descargas !== 'permitir' && r.descargas !== 'pedir' && r.descargas !== 'bloquear') return false;
  if (!Number.isInteger(r.ritmoPorMin) || (r.ritmoPorMin as number) < 30 || (r.ritmoPorMin as number) > 6000) return false;
  return r.salir === null || esTxt(r.salir, 1, 512);
}

function recetaOk(r: unknown): boolean {
  if (r === null) return true;
  return esObj(r) && mismas(r, ['usuario', 'clave', 'boton', 'totp']) && esTxt(r.usuario, 1, 256) && esTxt(r.clave, 1, 256) &&
    esTxt(r.boton, 1, 256) && (r.totp === null || esTxt(r.totp, 1, 256));
}

/** Forma exacta de un `SistemaGuardado` (13.1); lo que no encaja no se muestra. */
export function sistemaGuardadoOk(x: unknown): x is Record<string, unknown> & {
  id: string; nombre: string; inicio: string; alias: string; permitidos: string[]; plantilla: string | null; entrada: string;
  reglas: { sensibles: string[]; descargas: string; ritmoPorMin: number; salir: string | null }; receta: { usuario: string; clave: string; boton: string; totp: string | null } | null;
} {
  if (!esObj(x) || !mismas(x, ['id', 'nombre', 'inicio', 'alias', 'permitidos', 'plantilla', 'entrada', 'reglas', 'receta'])) return false;
  return esIdSis(x.id) && esTxt(x.nombre, 1, 64) && esTxt(x.inicio, 9, 2048) && x.inicio.startsWith('https://') && esTxt(x.alias, 1, 64) &&
    esListaTxt(x.permitidos, 64, 253) && (x.plantilla === null || x.plantilla === 'cpanel' || x.plantilla === 'whm' || x.plantilla === 'wordpress') &&
    (x.entrada === 'puerta' || x.entrada === 'persona') && reglasOk(x.reglas) && recetaOk(x.receta);
}

const TEXTO_ENTRADA: Record<string, string> = { puerta: 'Tu servidor escribe la clave', persona: 'La persona pasa el CAPTCHA' };
const TEXTO_DESCARGAS: Record<string, string> = { permitir: 'Permitidas', pedir: 'Piden tu permiso', bloquear: 'Bloqueadas' };

/** Una `ruta-web` cuyo metodo no es solo de lectura. */
export const enviaCambios = (d: Record<string, unknown>): boolean => d.metodo !== 'GET' && d.metodo !== 'HEAD';

function textoPuerta(tipo: 'persona' | 'sistema' | 'jornada' | 'ruta-web', d: Record<string, unknown>): TextoSolicitud {
  switch (tipo) {
    case 'jornada':
      if (!mismas(d, ['sistemas']) || !esListaSis(d.sistemas, 1)) return NO_ENTENDIDA;
      return {
        titulo: 'Abrir por hoy tu negocio',
        lineas: d.sistemas.map((id): [string, string] => ['Sistema', id]),
        nota: 'La puerta podrá pedir la clave de estos sistemas hasta que la bóveda se cierre.',
        entendida: true,
      };
    case 'ruta-web': {
      if (!mismas(d, ['persona', 'idPersona', 'sistema', 'idSistema', 'metodo', 'ruta', 'clase'])) return NO_ENTENDIDA;
      if (!esTxt(d.persona, 1, 64) || !esTxt(d.idPersona, 11, 11) || !RE_ID_PERSONA.test(d.idPersona) || !esTxt(d.sistema, 1, 64) || !esIdSis(d.idSistema)) return NO_ENTENDIDA;
      if (!esTxt(d.metodo, 1, 16) || !RE_METODO.test(d.metodo) || !esTxt(d.ruta, 1, 2048) || !d.ruta.startsWith('/')) return NO_ENTENDIDA;
      if (d.clase !== 'sensible' && d.clase !== 'descarga') return NO_ENTENDIDA;
      return {
        titulo: `${neutralizar(d.persona)} quiere ${d.clase === 'descarga' ? 'descargar' : enviaCambios(d) ? 'enviar cambios' : 'abrir'} en ${neutralizar(d.sistema)}`,
        lineas: [['Método', d.metodo], ['Dirección', neutralizar(d.ruta)]],
        nota: 'Si apruebas, esa ruta queda abierta para esa persona durante 10 minutos.',
        entendida: true,
      };
    }
    case 'sistema':
      if (d.accion === 'quitar') {
        if (!mismas(d, ['accion', 'id', 'nombre']) || !esIdSis(d.id) || !esTxt(d.nombre, 1, 64)) return NO_ENTENDIDA;
        return {
          titulo: `Quitar el sistema «${neutralizar(d.nombre)}»`,
          lineas: [['Id', d.id]],
          nota: 'Se borra el sistema y todas las personas lo pierden. Su clave guardada también se borra si ningún otro sistema la usa.',
          entendida: true,
        };
      }
      if (d.accion === 'guardar' && mismas(d, ['accion', 'sistema']) && sistemaGuardadoOk(d.sistema)) {
        const x = d.sistema;
        const lineas: Array<[string, string]> = [
          ['Id', x.id],
          ['Dirección', neutralizar(x.inicio)],
          ['Clave', neutralizar(x.alias)],
          ['Entrada', TEXTO_ENTRADA[x.entrada] ?? '?'],
          ['Plantilla', x.plantilla ?? 'Ninguna'],
          ['Otros dominios', x.permitidos.length === 0 ? 'Ninguno' : x.permitidos.map(neutralizar).join(', ')],
          ['Rutas sensibles', x.reglas.sensibles.length === 0 ? 'Ninguna' : x.reglas.sensibles.map(neutralizar).join(', ')],
          ['Descargas', TEXTO_DESCARGAS[x.reglas.descargas] ?? '?'],
          ['Ritmo máximo', `${x.reglas.ritmoPorMin} por minuto`],
          ['Ruta de salida', x.reglas.salir === null ? 'Ninguna' : neutralizar(x.reglas.salir)],
        ];
        if (x.receta) {
          lineas.push(['Campo del usuario', neutralizar(x.receta.usuario)], ['Campo de la clave', neutralizar(x.receta.clave)], ['Botón', neutralizar(x.receta.boton)]);
          if (x.receta.totp) lineas.push(['Campo del código del autenticador', neutralizar(x.receta.totp)]);
        }
        return { titulo: `Guardar el sistema «${neutralizar(x.nombre)}»`, lineas, entendida: true };
      }
      return NO_ENTENDIDA;
    case 'persona':
      if (d.accion === 'confirmar') {
        if (!mismas(d, ['accion', 'nombre', 'codigo']) || !esTxt(d.nombre, 1, 64) || typeof d.codigo !== 'string' || !/^\d{6}$/.test(d.codigo)) return NO_ENTENDIDA;
        const n = neutralizar(d.nombre);
        return { titulo: `Dar de alta a ${n}`, lineas: [['Código', d.codigo]], nota: `Aprueba solo si ${n} te dijo este mismo código.`, entendida: true };
      }
      if (d.accion === 'quitar') {
        if (!mismas(d, ['accion', 'id', 'nombre']) || !esTxt(d.id, 11, 11) || !RE_ID_PERSONA.test(d.id) || !esTxt(d.nombre, 1, 64)) return NO_ENTENDIDA;
        return { titulo: `Quitar a ${neutralizar(d.nombre)}`, lineas: [['Id', d.id]], nota: 'Pierde el acceso a todos los sistemas.', entendida: true };
      }
      if (d.accion === 'cambiar') {
        if (!mismas(d, ['accion', 'id', 'nombre', 'sistemas', 'horario', 'maxMinutos'])) return NO_ENTENDIDA;
        if (!esTxt(d.id, 11, 11) || !RE_ID_PERSONA.test(d.id) || !esTxt(d.nombre, 1, 64) || !(Array.isArray(d.sistemas) && d.sistemas.length <= 32 && d.sistemas.every(esIdSis))) return NO_ENTENDIDA;
        if (d.horario !== null && !horarioOk(d.horario)) return NO_ENTENDIDA;
        if (d.maxMinutos !== null && !(Number.isInteger(d.maxMinutos) && (d.maxMinutos as number) >= 15 && (d.maxMinutos as number) <= 480)) return NO_ENTENDIDA;
        return {
          titulo: `Cambiar el acceso de ${neutralizar(d.nombre)}`,
          lineas: [
            ['Id', d.id],
            ['Sistemas', textoSistemas(d.sistemas as string[])],
            ['Horario', textoHorario(d.horario as { dias: number[]; desde: string; hasta: string } | null)],
            ['Duración máxima', textoDuracion(d.maxMinutos as number | null)],
          ],
          nota: 'Si esta persona estaba cortada, al aprobar recupera el acceso.',
          entendida: true,
        };
      }
      return NO_ENTENDIDA;
  }
}

export function textoSolicitud(s: Solicitud): TextoSolicitud {
  const d = detalleDe(s);
  switch (s.tipo) {
    case 'desbloquear': {
      const lineas: Array<[string, string]> = [];
      // con jornada, abrir la boveda tambien da el permiso de hoy (13.2): se muestra y se explica
      if ('jornada' in d) {
        if (!esListaSis(d.jornada, 1)) return NO_ENTENDIDA;
        for (const id of d.jornada) lineas.push(['Abrir por hoy', id]);
      }
      if (typeof d.alias === 'string' && d.alias !== '') {
        return { titulo: `Abrir la bóveda y permitir usar «${neutralizar(d.alias)}»`, lineas, entendida: true };
      }
      return { titulo: lineas.length > 0 ? 'Abrir la bóveda y abrir por hoy tu negocio' : 'Abrir la bóveda', lineas, entendida: true };
    }
    case 'permiso':
      return {
        titulo: `Usar «${texto(d, 'alias')}» (${texto(d, 'tipo')} · ${texto(d, 'destino')})`,
        lineas: [['El permiso dura', 'hasta que la bóveda se cierre']],
        entendida: true,
      };
    case 'agregar':
      return {
        titulo: `Guardar «${texto(d, 'alias')}»`,
        lineas: [
          ['Tipo', texto(d, 'tipo')],
          ['Destino', texto(d, 'destino')],
        ],
        // el agente reemplaza una credencial web del mismo nombre que ningun sistema usa (Ruling 50): se dice
        ...(d.reemplaza === true ? { nota: 'Ya había una clave con ese nombre que ningún sistema usa: al aprobar, se reemplaza por esta.' } : {}),
        entendida: true,
      };
    case 'generar':
      return {
        titulo: `Crear el usuario MySQL «${texto(d, 'usuario')}» con ${texto(d, 'permisos')} en «${texto(d, 'base')}»`,
        lineas: [['Con la clave de cPanel', texto(d, 'admin')]],
        entendida: true,
      };
    case 'persona':
    case 'sistema':
    case 'jornada':
    case 'ruta-web':
      return textoPuerta(s.tipo, d);
    case 'politica': {
      if (!mismas(d, ['alias', 'antes', 'despues']) || !esTxt(d.alias, 1, 64)) return NO_ENTENDIDA;
      try {
        const antes = validarPolitica(d.antes);
        const despues = validarPolitica(d.despues);
        return {
          titulo: `Cambiar cuándo se pide permiso para «${neutralizar(d.alias)}»`,
          lineas: [
            ['Queda', politicaEnPalabras(despues)],
            ['Antes', politicaEnPalabras(antes)],
          ],
          entendida: true,
        };
      } catch {
        return NO_ENTENDIDA;
      }
    }
    case 'tope': {
      if (!mismas(d, ['alias', 'tipo', 'destino', 'tope', 'usos']) || !esTxt(d.alias, 1, 64) || !esTxt(d.tipo, 1, 64) || !esTxt(d.destino, 1, 256)) return NO_ENTENDIDA;
      if (!Number.isInteger(d.tope) || (d.tope as number) < TOPE_MIN || (d.tope as number) > TOPE_MAX || !Number.isInteger(d.usos) || (d.usos as number) < 0) return NO_ENTENDIDA;
      return {
        titulo: `«${neutralizar(d.alias)}» pasó de su tope (${neutralizar(d.tipo)} · ${neutralizar(d.destino)})`,
        lineas: [
          ['Tope', `${d.tope} usos por hora`],
          ['Lleva', `${d.usos} en la última hora`],
          ['Al aprobar', `se permiten otros ${d.tope}`],
        ],
        entendida: true,
      };
    }
    case 'uso': {
      if (!mismas(d, ['alias', 'tipo', 'destino']) || !esTxt(d.alias, 1, 64) || !esTxt(d.tipo, 1, 64) || !esTxt(d.destino, 1, 256)) return NO_ENTENDIDA;
      return {
        titulo: `Usar «${neutralizar(d.alias)}» (${neutralizar(d.tipo)} · ${neutralizar(d.destino)})`,
        lineas: [['Vale para', 'solo este uso']],
        entendida: true,
      };
    }
  }
}

/** Aviso del detalle: `quien` lo arma quien pide (la IA puede decir que es la terminal). */
export const AVISO_ORIGEN = 'Esto lo dice quien pide: el teléfono no puede comprobarlo.';

const ORIGENES: Record<string, string> = {
  cli: 'tu servidor', mcp: 'la IA', panel: 'tu teléfono, desde «Mi negocio»', puerta: 'la entrada de tu negocio',
};

/** Quien dice ser el que pide. Lo declara quien pide: nunca se muestra como un hecho. */
export function textoQuien(quien: string): string {
  const m = /^(cli|mcp|panel|puerta)@(.+)$/s.exec(neutralizar(quien));
  if (!m) return `Dice ser «${neutralizar(quien)}»`;
  return `Dice ser ${ORIGENES[m[1]!]} (${m[2]})`;
}

/** Lo que le queda a una solicitud, redondeado hacia arriba. */
export function minutos(ms: number): string {
  const m = Math.ceil(ms / 60_000);
  return m <= 1 ? 'menos de 1 minuto' : `${m} minutos`;
}

/** Hace cuanto, en minutos cumplidos. */
export function hace(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'Hace un momento';
  return m === 1 ? 'Hace 1 minuto' : `Hace ${m} minutos`;
}

/**
 * Lo que de verdad viven en el servidor las que duran menos de lo que dice su `vence`: a los 60 s deja de esperar un
 * `uso` (18.6) y una `ruta-web` (13.7), y aprobarlas despues no hace nada.
 */
const VIDA_CORTA_MS = 60_000;

/** Cuando vence una solicitud para la persona. La unica cuenta: lo que se muestra, lo que se deja contestar y el reloj. */
export function venceEn(s: Solicitud): number {
  return s.tipo === 'uso' || s.tipo === 'ruta-web' ? Math.min(s.vence, s.creada + VIDA_CORTA_MS) : s.vence;
}

export type Vigencia = { viva: true; restanteMs: number } | { viva: false };

/** Viva mientras ahora <= venceEn (reloj del telefono). */
export function vigencia(s: Solicitud, ahora: number): Vigencia {
  const vence = venceEn(s);
  return ahora > vence ? { viva: false } : { viva: true, restanteMs: vence - ahora };
}

/** "14:05" en hora local, para el detalle. */
export function hora(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------- modo miembro: enlaces y textos ----------

export type EnlaceClasificado =
  | { tipo: 'emparejar'; enlace: Enlace }
  | { tipo: 'miembro'; invitacion: { idInv: Bytes; secreto: Bytes; pkAgente: Bytes; dominio: string } }
  | { tipo: 'entrada'; idEntrada: string }
  | { tipo: 'invalido' };

/** Distingue `#p=` (emparejar al dueno), `#m=` (invitacion de miembro) y `#e=` (QR de una entrada). Estricto: lo demas es invalido. */
export function clasificarEnlace(hash: string): EnlaceClasificado {
  try {
    if (hash.startsWith('#e=')) {
      const id = hash.slice(3);
      if (id.length !== 22 || b64u(deB64u(id)) !== id) return { tipo: 'invalido' };
      return { tipo: 'entrada', idEntrada: id };
    }
    if (hash.startsWith('#m=')) {
      const i = leerEnlaceMiembro(hash);
      return i ? { tipo: 'miembro', invitacion: i } : { tipo: 'invalido' };
    }
    if (hash.startsWith('#p=')) return { tipo: 'emparejar', enlace: leerEnlace(hash) };
  } catch {
    // cae abajo
  }
  return { tipo: 'invalido' };
}

/** El enlace entero o solo su fragmento, venga de la barra o pegado, con espacios alrededor. */
export function clasificarTexto(texto: string): EnlaceClasificado {
  const t = texto.trim();
  const i = t.indexOf('#');
  return i < 0 ? { tipo: 'invalido' } : clasificarEnlace(t.slice(i));
}

/**
 * Lo que se pega para conectar: solo el fragmento, o el enlace completo de esta app (`origen`, su location.origin). Un
 * enlace de otro sitio, uno de otra clase o un texto con el enlace dentro no sirven.
 */
export function clasificarPegado(texto: string, origen: string): EnlaceClasificado {
  const invalido = { tipo: 'invalido' } as const;
  const t = texto.trim();
  if (!t.startsWith('#')) {
    if (/\s/.test(t)) return invalido;
    try {
      // ya normalizado: un blob: o un usuario delante del dominio no pasan por la propia app
      if (!new URL(t).href.startsWith(`${origen}/`)) return invalido;
    } catch {
      return invalido;
    }
  }
  const c = clasificarTexto(t);
  return c.tipo === 'emparejar' ? c : invalido;
}

const TEXTO_MOTIVO: Record<string, string> = {
  desconocida: 'Esa entrada ya no existe. Pide otro código en la computadora.',
  cortada: 'Tu acceso fue cortado. Habla con quien administra tu equipo.',
  'fuera-de-horario': 'Ahora estás fuera de tu horario de entrada.',
  boveda: 'La bóveda está bloqueada. Avisa a quien administra tu equipo.',
  'sin-acceso': 'No tienes acceso a ese sistema.',
  vencida: 'Venció. Pide otro código en la computadora.',
  numero: 'No coincidió. Pide otro código en la computadora.',
  firma: 'No se pudo verificar tu huella. Vuelve a intentarlo.',
  resuelta: 'Esa entrada ya se resolvió. Pide otro código en la computadora.',
  limite: 'Demasiados intentos. Espera un minuto y vuelve a intentar.',
  'sin-autoridad': 'La puerta no pudo hablar con el servidor. Intenta de nuevo en un momento.',
  red: 'No se pudo hablar con la puerta. Revisa la conexión y vuelve a intentar.',
};
export const TEXTO_GENERICO = 'No se pudo completar la entrada. Vuelve a intentar.';

/** Texto propio de cada motivo; uno desconocido da el generico (nunca el motivo crudo). */
export function textoMotivo(motivo: string): string {
  return Object.hasOwn(TEXTO_MOTIVO, motivo) ? TEXTO_MOTIVO[motivo]! : TEXTO_GENERICO;
}
