// Politica por credencial: horario de uso, tope de usos por hora y "pedir siempre al telefono".
// Logica pura (sin disco ni red). La hora es la local del proceso.

import type { Horario } from "./puerta.js";

export type Politica = { horario?: Horario; tope?: number; siempre?: true };
export const TOPE_MIN = 1;
export const TOPE_MAX = 1000;

export class ErrorPolitica extends Error {
  readonly motivo: "horario" | "tope" | "forma";
  constructor(motivo: "horario" | "tope" | "forma", mensaje: string) {
    super(mensaje);
    this.name = "ErrorPolitica";
    this.motivo = motivo;
  }
}

const ABREV = ["dom", "lun", "mar", "mie", "jue", "vie", "sab"] as const;
const LARGO = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"] as const;
const HORA = /^([01]\d|2[0-3]):([0-5]\d)$/;

function errHorario(m: string): ErrorPolitica {
  return new ErrorPolitica("horario", m);
}

function validarHorario(x: unknown): Horario {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw errHorario("El horario no tiene la forma esperada.");
  const o = x as Record<string, unknown>;
  const { dias, desde, hasta } = o;
  if (!Array.isArray(dias) || dias.length === 0) throw errHorario("El horario necesita al menos un día.");
  for (const d of dias) {
    if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6) throw errHorario("Los días van de 0 (domingo) a 6 (sábado).");
  }
  if (typeof desde !== "string" || typeof hasta !== "string" || !HORA.test(desde) || !HORA.test(hasta)) {
    throw errHorario("Las horas van como HH:MM, de 00:00 a 23:59.");
  }
  if (desde >= hasta) throw errHorario("La hora de inicio debe ser anterior a la de fin.");
  return { dias: [...new Set(dias as number[])].sort((a, b) => a - b), desde, hasta };
}

/** Copia normalizada (dias ordenados y sin repetir, sin campos de mas). Lanza ErrorPolitica. */
export function validarPolitica(x: unknown): Politica {
  if (typeof x !== "object" || x === null || Array.isArray(x)) throw new ErrorPolitica("forma", "La política no tiene la forma esperada.");
  const o = x as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (k !== "horario" && k !== "tope" && k !== "siempre") throw new ErrorPolitica("forma", `La política tiene un campo desconocido: ${k}.`);
  }
  const p: Politica = {};
  if (o.horario !== undefined) p.horario = validarHorario(o.horario);
  if (o.tope !== undefined) {
    const t = o.tope;
    if (typeof t !== "number" || !Number.isInteger(t) || t < TOPE_MIN || t > TOPE_MAX) {
      throw new ErrorPolitica("tope", `El tope debe ser un entero de ${TOPE_MIN} a ${TOPE_MAX} usos por hora.`);
    }
    p.tope = t;
  }
  if (o.siempre !== undefined) {
    if (o.siempre !== true) throw new ErrorPolitica("forma", "«siempre» solo puede ser verdadero.");
    p.siempre = true;
  }
  return p;
}

export function politicaVacia(p: Politica | undefined): boolean {
  return p === undefined || (p.horario === undefined && p.tope === undefined && p.siempre !== true);
}

/** "lun-vie 08:00-18:00" | "lun,mie,vie 09:00-13:00" | "todos 07:00-22:00". Lanza ErrorPolitica. */
export function leerHorario(texto: string): Horario {
  const m = /^(\S+) (\d\d:\d\d)-(\d\d:\d\d)$/.exec(texto.trim());
  if (!m) throw errHorario("Escribe el horario así: lun-vie 08:00-18:00.");
  const diasTxt = m[1]!;
  const desde = m[2]!;
  const hasta = m[3]!;
  const idx = (n: string): number => {
    const i = ABREV.indexOf(n as (typeof ABREV)[number]);
    if (i < 0) throw errHorario(`Día desconocido: ${n}. Usa dom, lun, mar, mie, jue, vie o sab.`);
    return i;
  };
  let dias: number[];
  if (diasTxt === "todos") dias = [0, 1, 2, 3, 4, 5, 6];
  else if (diasTxt.includes(",")) dias = diasTxt.split(",").map(idx);
  else if (diasTxt.includes("-")) {
    const partes = diasTxt.split("-");
    if (partes.length !== 2) throw errHorario("Un rango de días lleva dos extremos: lun-vie.");
    const a = idx(partes[0]!);
    const b = idx(partes[1]!);
    dias = [];
    for (let d = a; ; d = (d + 1) % 7) {
      dias.push(d);
      if (d === b) break;
    }
  } else dias = [idx(diasTxt)];
  return validarHorario({ dias, desde, hasta });
}

const minutos = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

/** desde inclusive, hasta exclusive; dia y hora locales de `ahora`. */
export function dentroDeHorario(h: Horario, ahora: Date): boolean {
  if (!h.dias.includes(ahora.getDay())) return false;
  const m = ahora.getHours() * 60 + ahora.getMinutes();
  // los segundos cuentan: 07:59:59 sigue fuera y 17:59:59 sigue dentro, porque se compara por minuto entero
  return m >= minutos(h.desde) && m < minutos(h.hasta);
}

/** ms Unix en que termina la franja en curso; null si `ahora` esta fuera. */
export function finDeFranja(h: Horario, ahora: Date): number | null {
  if (!dentroDeHorario(h, ahora)) return null;
  const fin = minutos(h.hasta);
  return new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), Math.floor(fin / 60), fin % 60, 0, 0).getTime();
}

/** Si los dias (ordenados) forman un solo tramo de 3 o mas consecutivos, devuelve [primero, ultimo]. */
function rango(dias: number[]): [number, number] | null {
  const a = dias[0]!;
  const z = dias[dias.length - 1]!;
  return dias.length >= 3 && z - a === dias.length - 1 ? [a, z] : null;
}

function diasEnPalabras(dias: number[]): string {
  if (dias.length === 7) return "todos los días";
  const r = rango(dias);
  if (r) return `${LARGO[r[0]]} a ${LARGO[r[1]]}`;
  const nombres = dias.map((d) => LARGO[d]!);
  return nombres.length === 1 ? nombres[0]! : `${nombres.slice(0, -1).join(", ")} y ${nombres[nombres.length - 1]}`;
}

function diasCortos(dias: number[]): string {
  if (dias.length === 7) return "todos";
  const r = rango(dias);
  if (r) return `${ABREV[r[0]]}-${ABREV[r[1]]}`;
  return dias.map((d) => ABREV[d]).join(",");
}

/** «lunes a viernes, de 08:00 a 18:00, hora del servidor · hasta 30 usos por hora · pide siempre al teléfono»; vacia: «sin política». */
export function politicaEnPalabras(p: Politica): string {
  if (politicaVacia(p)) return "sin política";
  const partes: string[] = [];
  if (p.horario) partes.push(`${diasEnPalabras(p.horario.dias)}, de ${p.horario.desde} a ${p.horario.hasta}, hora del servidor`);
  if (p.tope !== undefined) partes.push(`hasta ${p.tope} usos por hora`);
  if (p.siempre) partes.push("pide siempre al teléfono");
  return partes.join(" · ");
}

/** «lun-vie 08:00-18:00 · 30 usos/h · siempre teléfono»; vacia: cadena vacia. */
export function politicaCorta(p: Politica): string {
  const partes: string[] = [];
  if (p.horario) partes.push(`${diasCortos(p.horario.dias)} ${p.horario.desde}-${p.horario.hasta}`);
  if (p.tope !== undefined) partes.push(`${p.tope} usos/h`);
  if (p.siempre) partes.push("siempre teléfono");
  return partes.join(" · ");
}
