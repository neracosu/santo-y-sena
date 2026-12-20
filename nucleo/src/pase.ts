// Pase de plan (fase 3). Ver protocolo/ESPECIFICACION.md, «Equipos: nomina y pase de plan (fase 3)».
// Lo firma la llave de emision del servicio (la privada vive fuera del servidor); S solo verifica.
//
//   cuerpo = uint8(version) || equipo(16) || uint8(plan) || uint32_be(cupo) || uint64_be(desde) || uint64_be(hasta)
//            (1 + 16 + 1 + 4 + 8 + 8 = 38 bytes)
//   firma  = Ed25519.Sign(llave de emision, "SyS v1 pase-plan" || cuerpo)
//   pase   = cuerpo || firma      (102 bytes)
//
// `desde` y `hasta` son segundos Unix; el pase vale en [desde, hasta).
import { ErrorEquipo } from "./errores-equipos.js";
import { concatenar, firmar, verificar, type Bytes } from "./primitivas.js";

export const ETIQUETA_PASE = "SyS v1 pase-plan";
export const VERSION_PASE = 1;
export const LARGO_PASE = 102;

const LARGO_CUERPO = 38;
const LARGO_EQUIPO = 16;
const MAX_CUPO = 2 ** 32 - 1;

/** Planes que un pase puede activar. El plan gratis no lleva pase. El numero es el byte del formato. */
const PLANES = { equipo: 1 } as const;
export type Plan = keyof typeof PLANES;

export interface DatosPase { equipo: Bytes; plan: Plan; cupo: number; desde: number; hasta: number }
export interface Pase extends DatosPase { version: 1 }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const esBytes = (b: unknown, largo: number): b is Bytes => b instanceof Uint8Array && b.length === largo;
const esTiempo = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function exigirDatos(p: { cupo: number; desde: number; hasta: number }): void {
  if (!Number.isInteger(p.cupo) || p.cupo < 1 || p.cupo > MAX_CUPO) throw new ErrorEquipo("pase:cupo");
  if (!esTiempo(p.desde) || !esTiempo(p.hasta) || p.hasta <= p.desde) throw new ErrorEquipo("pase:vigencia");
}

/** Emite un pase. `privadaEmision` es la semilla Ed25519 de la llave de emision. */
export function emitirPase(datos: DatosPase, privadaEmision: Bytes): Bytes {
  if (!esBytes(datos.equipo, LARGO_EQUIPO) || !esBytes(privadaEmision, 32)) throw new ErrorEquipo("pase:forma");
  if (!Object.hasOwn(PLANES, datos.plan)) throw new ErrorEquipo("pase:plan");
  exigirDatos(datos);
  const cuerpo = new Uint8Array(LARGO_CUERPO);
  const v = new DataView(cuerpo.buffer);
  cuerpo[0] = VERSION_PASE;
  cuerpo.set(datos.equipo, 1);
  cuerpo[17] = PLANES[datos.plan];
  v.setUint32(18, datos.cupo, false);
  v.setBigUint64(22, BigInt(datos.desde), false);
  v.setBigUint64(30, BigInt(datos.hasta), false);
  return concatenar(cuerpo, firmar(privadaEmision, concatenar(utf8(ETIQUETA_PASE), cuerpo)));
}

/** Lectura estricta de los campos. NO verifica la firma, el equipo ni la vigencia: eso es verificarPase. */
export function leerPase(pase: Bytes): Pase {
  if (!esBytes(pase, LARGO_PASE)) throw new ErrorEquipo("pase:forma");
  if (pase[0] !== VERSION_PASE) throw new ErrorEquipo("pase:version");
  const plan = (Object.keys(PLANES) as Plan[]).find((k) => PLANES[k] === pase[17]);
  if (plan === undefined) throw new ErrorEquipo("pase:plan");
  const v = new DataView(pase.buffer, pase.byteOffset, LARGO_CUERPO);
  const desde = v.getBigUint64(22, false);
  const hasta = v.getBigUint64(30, false);
  const tope = BigInt(Number.MAX_SAFE_INTEGER);
  if (desde > tope || hasta > tope) throw new ErrorEquipo("pase:vigencia");
  const datos = { cupo: v.getUint32(18, false), desde: Number(desde), hasta: Number(hasta) };
  exigirDatos(datos);
  return { version: 1, equipo: pase.slice(1, 17), plan, ...datos };
}

/**
 * Verifica un pase para `equipo` con la llave publica de emision. `ahora` en milisegundos (reloj inyectado).
 * Lanza ErrorEquipo('pase:...'): forma, firma, version, plan, cupo, vigencia, equipo, aun-no-vigente o vencido.
 */
export function verificarPase(pase: Bytes, p: { emision: Bytes; equipo: Bytes; ahora: number }): Pase {
  if (!esBytes(pase, LARGO_PASE) || !esBytes(p.emision, 32) || !esBytes(p.equipo, LARGO_EQUIPO)) throw new ErrorEquipo("pase:forma");
  if (!verificar(p.emision, concatenar(utf8(ETIQUETA_PASE), pase.subarray(0, LARGO_CUERPO)), pase.subarray(LARGO_CUERPO))) {
    throw new ErrorEquipo("pase:firma");
  }
  const leido = leerPase(pase);
  if (!leido.equipo.every((b, i) => b === p.equipo[i])) throw new ErrorEquipo("pase:equipo");
  if (!Number.isFinite(p.ahora)) throw new ErrorEquipo("pase:reloj");
  const segundos = p.ahora / 1000;
  if (segundos < leido.desde) throw new ErrorEquipo("pase:aun-no-vigente");
  if (segundos >= leido.hasta) throw new ErrorEquipo("pase:vencido");
  return leido;
}
