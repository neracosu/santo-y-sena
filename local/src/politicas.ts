// La copia de los horarios (Task 4): alias -> horario de las credenciales que lo tienen, fuera de la boveda,
// para que el horario valga tambien con la boveda bloqueada. No lleva secretos ni el resto de la politica.
// Si falta o no valida entera, no se usa: el agente se porta como sin copia (pide desbloquear), nunca da mas.

import { readFile } from 'node:fs/promises';
import { politicaEnPalabras, validarPolitica } from '@santo-y-sena/nucleo/politica';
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
