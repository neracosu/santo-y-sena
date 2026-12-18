// Logica pura del telefono: leer el enlace, armar los mensajes al agente, leer los que llegan y los textos.
// Sin DOM ni WebAuthn: se prueba en Node. Formatos segun protocolo/ESPECIFICACION.md seccion 11.
import { b64u, concatenar, deB64u, sha256, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { CARACTERES_ENGANOSOS, type Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { leerEnlaceMiembro } from '@santo-y-sena/nucleo/puerta';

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
  | { t: 'resuelta'; id: Bytes };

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
  if (m.t === 'solicitud' || m.t === 'estado') return { t: m.t, enc, ct };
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

export const AVISO_VENCIDA = 'Venció; vuelve a pedirla';
export const AVISO_RESUELTA = 'Esa solicitud ya se resolvió';
export const AVISO_SIN_PRF =
  'Este teléfono no da la extensión PRF que hace falta; prueba con Chrome en Android o con iOS 18 o superior';

const SIN_DATO = '(sin dato)';

// en pantalla podrian dar vuelta o esconder parte del texto que la persona aprueba (lista en nucleo)
const ENGANOSOS = new RegExp(CARACTERES_ENGANOSOS.source, 'g');

/** Cambia cada caracter enganoso por U+FFFD, que se ve. */
export function neutralizar(t: string): string {
  return t.replace(ENGANOSOS, '\uFFFD');
}

function texto(d: Record<string, unknown>, k: string): string {
  const v = d[k];
  return typeof v === 'string' && v !== '' ? neutralizar(v) : SIN_DATO;
}

function detalleDe(s: Solicitud): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(s.detalle);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // decodificarSolicitud ya lo valida; por si acaso
  }
  return {};
}

export type TextoSolicitud = { titulo: string; lineas: Array<[string, string]> };

export function textoSolicitud(s: Solicitud): TextoSolicitud {
  const d = detalleDe(s);
  switch (s.tipo) {
    case 'desbloquear':
      if (typeof d.alias === 'string' && d.alias !== '') {
        return { titulo: `Abrir la bóveda y permitir usar «${neutralizar(d.alias)}»`, lineas: [] };
      }
      return { titulo: 'Abrir la bóveda', lineas: [] };
    case 'permiso':
      return {
        titulo: `Usar «${texto(d, 'alias')}» (${texto(d, 'tipo')} · ${texto(d, 'destino')})`,
        lineas: [['El permiso dura', 'hasta que la bóveda se bloquee']],
      };
    case 'agregar':
      return {
        titulo: `Guardar «${texto(d, 'alias')}»`,
        lineas: [
          ['Tipo', texto(d, 'tipo')],
          ['Destino', texto(d, 'destino')],
        ],
      };
    case 'generar':
      return {
        titulo: `Crear el usuario MySQL «${texto(d, 'usuario')}» con ${texto(d, 'permisos')} en «${texto(d, 'base')}»`,
        lineas: [['Con la credencial de cPanel', texto(d, 'admin')]],
      };
    // provisional: una tarea posterior los explica
    case 'persona':
    case 'sistema':
    case 'jornada':
    case 'ruta-web':
      return { titulo: 'Solicitud que este teléfono no entiende', lineas: [] };
  }
}

/** Aviso del detalle: `quien` lo arma quien pide (la IA puede decir que es la terminal). */
export const AVISO_ORIGEN = 'Este origen lo declara quien pide; si no lo esperabas, rechaza.';

/** De donde dice venir la solicitud. Lo declara quien pide: nunca se muestra como un hecho. */
export function textoQuien(quien: string): string {
  const m = /^(cli|mcp)@(.+)$/s.exec(neutralizar(quien));
  if (!m) return `Dice venir de «${neutralizar(quien)}»`;
  return m[1] === 'mcp' ? `Dice venir de la IA (${m[2]})` : `Dice venir de la terminal en ${m[2]}`;
}

export type Vigencia = { viva: true; restanteMs: number } | { viva: false; aviso: string };

/** Viva mientras ahora <= vence (reloj del telefono). */
export function vigencia(s: Solicitud, ahora: number): Vigencia {
  if (ahora > s.vence) return { viva: false, aviso: AVISO_VENCIDA };
  return { viva: true, restanteMs: s.vence - ahora };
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
