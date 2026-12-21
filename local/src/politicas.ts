// La copia de los horarios (Task 4): alias -> horario de las credenciales que lo tienen, fuera de la boveda,
// para que el horario valga tambien con la boveda bloqueada. No lleva secretos ni el resto de la politica.
// Si falta o no valida entera, no se usa: el agente se porta como sin copia (pide desbloquear), nunca da mas.

import { readFile } from 'node:fs/promises';
import { politicaEnPalabras, TOPE_MAX, validarPolitica } from '@santo-y-sena/nucleo/politica';
import type { Horario } from '@santo-y-sena/nucleo/puerta';
import type { Entrada } from './boveda.js';
import { escribirAtomico600 } from './telefonos.js';

// tope generoso: la copia solo trae alias y franjas
const TOPE_COPIA = 1024 * 1024;

/** Los horarios de las entradas que lo tienen (las web no llevan politica). */
export function horariosDe(entradas: readonly Entrada[]): Map<string, Horario> {
  const m = new Map<string, Horario>();
  for (const e of entradas) {
    if (e.tipo !== 'web' && e.politica?.horario) m.set(e.alias, structuredClone(e.politica.horario));
  }
  return m;
}

/** Escribe {alias: Horario} de las entradas que tienen horario; modo 600, escritura atomica. */
export async function guardarHorarios(ruta: string, entradas: readonly Entrada[]): Promise<void> {
  const o: Record<string, Horario> = {};
  for (const [alias, h] of horariosDe(entradas)) o[alias] = h;
  await escribirAtomico600(ruta, new TextEncoder().encode(JSON.stringify(o, null, 2) + '\n'));
}

/** null si falta, no se puede leer o no valida entera. */
export async function leerHorarios(ruta: string): Promise<Map<string, Horario> | null> {
  let j: unknown;
  try {
    const texto = await readFile(ruta, 'utf8');
    if (texto.length > TOPE_COPIA) return null;
    j = JSON.parse(texto);
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null;
  const m = new Map<string, Horario>();
  for (const [alias, h] of Object.entries(j as Record<string, unknown>)) {
    if (alias === '' || typeof h !== 'object' || h === null || Array.isArray(h)) return null;
    // solo los tres campos del horario: algo de mas es una copia que no escribio este agente
    if (Object.keys(h).some((k) => k !== 'dias' && k !== 'desde' && k !== 'hasta')) return null;
    try {
      const p = validarPolitica({ horario: h });
      m.set(alias, p.horario!);
    } catch {
      return null;
    }
  }
  return m;
}

/**
 * El rechazo de un uso fuera de su franja: dice la franja y que es la hora del servidor. Dice que no se pidio nada al
 * telefono salvo con `preguntado` (el rechazo llega despues de una aprobacion: desbloquear, permiso o generar).
 */
export const mensajeFueraDeHorario = (alias: string, h: Horario, preguntado = false): string =>
  `«${alias}» solo se puede usar ${politicaEnPalabras({ horario: h })}. Ahora está fuera de ese horario` +
  (preguntado ? '.' : '; no se pidió aprobación al teléfono.');

/** Cambiar la politica sin frase fuera del horario: no se le pide al telefono, hace falta la frase. */
export const mensajePoliticaFueraDeHorario = (alias: string, h: Horario): string =>
  `«${alias}» solo se puede usar ${politicaEnPalabras({ horario: h })} y ahora está fuera de su horario: ` +
  'fuera de él no se le pide al teléfono cambiar su política. Hace falta la frase de la bóveda.';

// ---- tope de usos por hora (Task 5) ----

export const VENTANA_TOPE_MS = 60 * 60_000;

/**
 * Los usos aceptados de cada alias en los ultimos VENTANA_TOPE_MS (ventana que se desliza), solo en memoria. Cuenta
 * tambien los de credenciales sin tope: el tope puede ponerse despues. Bloquear, desbloquear o cambiar la politica
 * no lo tocan; lo reinicia una tanda nueva aprobada o quitar la credencial.
 */
export class ContadorUsos {
  private readonly marcas = new Map<string, number[]>();

  constructor(private readonly ahora: () => number) {}

  // saca las marcas que ya salieron de la ventana; un alias sin marcas se olvida
  private vigentes(alias: string): number[] {
    const m = this.marcas.get(alias);
    if (!m) return [];
    const desde = this.ahora() - VENTANA_TOPE_MS;
    let i = 0;
    while (i < m.length && m[i]! <= desde) i++;
    if (i > 0) m.splice(0, i);
    if (m.length === 0) this.marcas.delete(alias);
    return m;
  }

  /** Un uso aceptado. */
  anotar(alias: string): void {
    const m = this.vigentes(alias);
    if (m.length === 0) this.marcas.set(alias, m);
    m.push(this.ahora());
    // ningun tope pasa de TOPE_MAX: mas marcas no cambian ninguna comparacion y solo ocuparian memoria
    if (m.length > TOPE_MAX) m.splice(0, m.length - TOPE_MAX);
  }

  /** Los usos en los ultimos VENTANA_TOPE_MS (a lo sumo TOPE_MAX). */
  usos(alias: string): number {
    return this.vigentes(alias).length;
  }

  /** Tanda nueva o credencial quitada. */
  reiniciar(alias: string): void {
    this.marcas.delete(alias);
  }
}

const usosPorHora = (n: number): string => `${n} ${n === 1 ? 'uso' : 'usos'} por hora`;

/** Como subir el tope (respaldo cuando el telefono no puede dar otra tanda). */
export const respaldoTope = (alias: string): string => `Para subirlo: santo politica ${alias} --tope N`;

/** El rechazo de un uso que llego a su tope sin telefono emparejado: dice como subirlo. */
export const mensajeTopeSinTelefono = (alias: string, tope: number): string =>
  `«${alias}» llegó a su tope de ${usosPorHora(tope)} y no hay teléfono emparejado para pedir otra tanda. ${respaldoTope(alias)}`;

/** El rechazo en el telefono de otra tanda de usos. */
export const mensajeTopeRechazado = (alias: string): string => `Rechazaste otra tanda de usos de «${alias}» en el teléfono.`;

/** Aprobada otra tanda, otros usos la llenaron antes que este. */
export const mensajeTopeOtraVez = (alias: string, tope: number): string =>
  `«${alias}» volvió a llegar a su tope de ${usosPorHora(tope)} antes de este uso; vuelve a intentar.`;

/** Aprobado un permiso o un desbloqueo con el tope ya alcanzado: eso no da otra tanda; el siguiente intento pide el tope. */
export const mensajeTopeTrasAprobar = (alias: string, tope: number): string =>
  `«${alias}» llegó a su tope de ${usosPorHora(tope)} y este uso no corrió: lo aprobado no da otra tanda. ` +
  'Vuelve a intentar en unos segundos para que se le pregunte al teléfono por el tope.';
