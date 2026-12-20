// Bitacora (auditoria) del equipo (fase 3). Ver protocolo/ESPECIFICACION.md, «Equipos», «Bitacora».
// Una entrada dice QUIEN hizo QUE TIPO de cosa y CUANDO; nunca el secreto ni una nota: no hay campo donde ponerlos.
// La firma el aparato que actuo; S le pone numero y hora (el sello) y la encadena. Quien lee lo verifica todo.
//
//   cuerpo  = uint8(version) || equipo(16) || uint8(tipo) || actor(32) || id(16) || sujeto(32) || uint64_be(ts)   (106 bytes)
//   firma   = Ed25519.Sign(actor, "SyS v1 bitacora-entrada" || cuerpo)
//   entrada = cuerpo || firma                                                                                     (170 bytes)
//   hash_n  = SHA-256("SyS v1 bitacora-cadena" || hash_{n-1}(32) || entrada_n || uint64_be(sello_n))
//
// `actor` es la ik del aparato que actuo y firma. `id` es el enlace (o ceros); `sujeto`, la otra llave o el hash
// del que trata (o ceros). `ts` es la hora del aparato en ms; `sello`, la de S. hash_0 son 32 bytes en cero.
import { ErrorEquipo } from "./errores-equipos.js";
import type { IdentidadFirma } from "./nomina.js";
import { b64u, concatenar, deB64u, firmar, sha256, verificar, type Bytes } from "./primitivas.js";

export const ETIQUETA_BITACORA_ENTRADA = "SyS v1 bitacora-entrada";
export const ETIQUETA_BITACORA_CADENA = "SyS v1 bitacora-cadena";
export const VERSION_BITACORA = 1;
const LARGO_CUERPO = 106;
export const LARGO_ENTRADA = LARGO_CUERPO + 64;

/**
 * tipo -> byte del formato, y de que trata:
 *   enlace-respaldo  actor = E, id = el enlace, sujeto = IK_B     (E nombro un respaldo)
 *   aprobar          actor = E o B, id = el enlace
 *   rechazar         actor = E o B, id = el enlace
 *   cancelar         actor = E, id = el enlace
 *   alta             actor = el admin, sujeto = ik del miembro nuevo
 *   baja             actor = el admin (o quien sale), sujeto = ik del que sale
 *   nomina           actor = el admin, sujeto = eslabon de la nomina nueva
 *   plan             actor = el admin, sujeto = SHA-256 del pase
 */
export const TIPOS_BITACORA = {
  "enlace-respaldo": 1, aprobar: 2, rechazar: 3, cancelar: 4, alta: 5, baja: 6, nomina: 7, plan: 8,
} as const;
export type TipoBitacora = keyof typeof TIPOS_BITACORA;

const mal = (motivo: "forma" | "version" | "tipo" | "equipo" | "firma" | "cadena" | "cabeza" | "actor"): ErrorEquipo => new ErrorEquipo(`bitacora:${motivo}`);

export interface DatosEntrada { equipo: Bytes; tipo: TipoBitacora; id?: string | null; sujeto?: Bytes | null; ts: number }
export interface EntradaBitacora { version: 1; equipo: Bytes; tipo: TipoBitacora; actor: Bytes; id: string | null; sujeto: Bytes | null; ts: number; firma: Bytes }
/** Una entrada ya sellada por S, como se guarda y se sirve. Bytes en base64url. */
export interface RegistroBitacora { n: number; anterior: string; entrada: string; sello: number; hash: string }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const esBytes = (b: unknown, largo: number): b is Bytes => b instanceof Uint8Array && b.length === largo;
const uint64 = (n: number): Bytes => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
};
const hex = (b: Bytes): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** El aparato que actua firma la entrada. */
export function firmarEntrada(d: DatosEntrada, actor: IdentidadFirma): Bytes {
  if (!Object.hasOwn(TIPOS_BITACORA, d.tipo)) throw mal("tipo");
  let id: Bytes = new Uint8Array(16);
  if (d.id != null) {
    try {
      id = deB64u(d.id);
    } catch {
      throw mal("forma");
    }
  }
  const sujeto = d.sujeto ?? new Uint8Array(32);
  if (!esBytes(d.equipo, 16) || !esBytes(id, 16) || !esBytes(sujeto, 32) || !Number.isSafeInteger(d.ts) || d.ts < 0 || !esBytes(actor.publica, 32)) {
    throw mal("forma");
  }
  const cuerpo = concatenar(Uint8Array.of(VERSION_BITACORA), d.equipo, Uint8Array.of(TIPOS_BITACORA[d.tipo]), actor.publica, id, sujeto, uint64(d.ts));
  return concatenar(cuerpo, firmar(actor.privada, concatenar(utf8(ETIQUETA_BITACORA_ENTRADA), cuerpo)));
}

/** Lectura estricta. NO verifica la firma ni el equipo. */
export function leerEntrada(e: Bytes): EntradaBitacora {
  if (!esBytes(e, LARGO_ENTRADA)) throw mal("forma");
  if (e[0] !== VERSION_BITACORA) throw mal("version");
  const tipo = (Object.keys(TIPOS_BITACORA) as TipoBitacora[]).find((k) => TIPOS_BITACORA[k] === e[17]);
  if (tipo === undefined) throw mal("tipo");
  const ts = new DataView(e.buffer, e.byteOffset + 98, 8).getBigUint64(0, false);
  if (ts > BigInt(Number.MAX_SAFE_INTEGER)) throw mal("forma");
  const id = e.slice(50, 66);
  const sujeto = e.slice(66, 98);
  return {
    version: 1, equipo: e.slice(1, 17), tipo, actor: e.slice(18, 50),
    id: id.every((b) => b === 0) ? null : b64u(id), sujeto: sujeto.every((b) => b === 0) ? null : sujeto,
    ts: Number(ts), firma: e.slice(LARGO_CUERPO),
  };
}

/** Forma, equipo y firma del actor. */
export function verificarEntrada(e: Bytes, equipo: Bytes): EntradaBitacora {
  const l = leerEntrada(e);
  if (!esBytes(equipo, 16) || !l.equipo.every((b, i) => b === equipo[i])) throw mal("equipo");
  if (!verificar(l.actor, concatenar(utf8(ETIQUETA_BITACORA_ENTRADA), e.subarray(0, LARGO_CUERPO)), l.firma)) throw mal("firma");
  return l;
}

export function eslabonBitacora(anterior: Bytes, entrada: Bytes, sello: number): Bytes {
  return sha256(utf8(ETIQUETA_BITACORA_CADENA), anterior, entrada, uint64(sello));
}

/** S sella una entrada: le pone numero, hora y la encadena con la anterior. */
export function sellarEntrada(n: number, anterior: Bytes, entrada: Bytes, sello: number): RegistroBitacora {
  return { n, anterior: b64u(anterior), entrada: b64u(entrada), sello, hash: b64u(eslabonBitacora(anterior, entrada, sello)) };
}

/** El ultimo registro que quien lee ya verifico: su numero y su hash. Lo guarda el aparato de quien lee, no S. */
export interface CabezaBitacora { n: number; hash: string }
export interface OpcionesBitacora {
  /** La cabeza que quien lee ya habia visto: lo que S entregue ahora tiene que contenerla o colgar de ella. */
  cabeza?: CabezaBitacora | null;
  /** true si esa llave figuro en alguna nomina VERIFICADA del equipo. Sin esto no se sabe de quien es una firma. */
  esMiembro?: (actor: Bytes) => boolean;
}

/**
 * Lo que comprueba quien lee (un administrador): numeros seguidos, cada `anterior` igual al hash del registro
 * previo, cada hash recalculado, y cada entrada del equipo y con la firma de su actor. Un tramo puede empezar en
 * cualquier numero (lo anterior esta oculto o borrado): su primer `anterior` se toma como viene.
 *
 * OJO: `hash_n` lo calcula S sin ningun secreto, asi que la cadena SOLA no impide que S quite, repita o reordene
 * entradas y la recalcule. Lo que lo impide es lo que aporta quien lee:
 *  - `cabeza`: el ultimo registro que ya habia verificado. Si el tramo trae ese numero, su hash tiene que ser el
 *    mismo; si empieza justo despues, tiene que colgar de el; y no puede terminar antes. Lanza `bitacora:cabeza`.
 *    Un tramo vacio, o que empieza mas alla de la cabeza dejando un hueco, pasa: decidir si ese hueco se explica
 *    (por la retencion) le toca a quien llama, que sabe cuanto guarda el plan.
 *  - `esMiembro`: una entrada con una firma valida de una llave que nunca fue del equipo lanza `bitacora:actor`.
 */
export function verificarBitacora(registros: RegistroBitacora[], equipo: Bytes, o: OpcionesBitacora = {}): EntradaBitacora[] {
  const entradas: EntradaBitacora[] = [];
  const cabeza = o.cabeza ?? null;
  let previo: RegistroBitacora | undefined;
  for (const r of registros) {
    let entrada: Bytes;
    let anterior: Bytes;
    try {
      entrada = deB64u(r.entrada);
      anterior = deB64u(r.anterior);
    } catch {
      throw mal("forma");
    }
    if (!Number.isSafeInteger(r.n) || !Number.isSafeInteger(r.sello) || anterior.length !== 32) throw mal("forma");
    if (previo && (r.n !== previo.n + 1 || r.anterior !== previo.hash)) throw mal("cadena");
    if (r.hash !== b64u(eslabonBitacora(anterior, entrada, r.sello))) throw mal("cadena");
    if (cabeza && ((r.n === cabeza.n && r.hash !== cabeza.hash) || (r.n === cabeza.n + 1 && r.anterior !== cabeza.hash))) throw mal("cabeza");
    const leida = verificarEntrada(entrada, equipo);
    if (o.esMiembro && !o.esMiembro(leida.actor)) throw mal("actor");
    entradas.push(leida);
    previo = r;
  }
  // lo que ya se vio no puede desaparecer del final
  if (cabeza && previo && previo.n < cabeza.n) throw mal("cabeza");
  return entradas;
}

/**
 * CSV para exportar. Los bytes van en hexadecimal: ninguna celda empieza por un caracter que una hoja de calculo
 * tome por formula (tampoco «fecha inválida», lo que va si una hora no cabe en una fecha). La columna `entrada` trae la entrada firmada completa, para verificar fuera.
 */
export function bitacoraACsv(registros: RegistroBitacora[]): string {
  // una hora que no cabe en una fecha (la pone S, o un aparato con el reloj roto) no tumba la exportacion
  const fecha = (ms: number): string => {
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? "fecha inválida" : d.toISOString();
  };
  const filas = ["n,sello,tipo,actor,enlace,sujeto,hora_aparato,anterior,hash,entrada"];
  for (const r of registros) {
    const bytes = deB64u(r.entrada);
    const e = leerEntrada(bytes);
    filas.push([
      String(r.n), fecha(r.sello), e.tipo, hex(e.actor), e.id === null ? "" : hex(deB64u(e.id)),
      e.sujeto === null ? "" : hex(e.sujeto), fecha(e.ts), hex(deB64u(r.anterior)), hex(deB64u(r.hash)), hex(bytes),
    ].join(","));
  }
  return `${filas.join("\r\n")}\r\n`;
}
