import {
  AVISO_NIVEL, ErrorCli, duracionAMinutos, hayTelefono, hora, linea, pedirConTelefono, pedirOk, validarAlias, type IoCompleta,
} from './comun.js';
import { politicaCorta, type Politica } from '@santo-y-sena/nucleo/politica';
import type { FilaRegistro } from '../registro.js';

// Operaciones de la persona que no son usos ni agregar.

export async function iniciar(io: IoCompleta): Promise<number> {
  const frase = await io.leerOculto('Frase nueva de la bóveda (12 caracteres o más): ');
  const otra = await io.leerOculto('Repite la frase: ');
  if (frase !== otra) throw new ErrorCli('Las frases no coinciden; no se creó nada.');
  await pedirOk({ op: 'iniciar', frase });
  linea(io.salida, 'Bóveda creada. Ábrela con: santo desbloquear');
  return 0;
}

// Con un telefono emparejado lo aprueba el telefono (sin frase); --frase o un relevo caido piden la frase.
export async function desbloquear(args: string[], io: IoCompleta): Promise<number> {
  const conFrase = args[0] === '--frase';
  if (args.length > (conFrase ? 1 : 0)) throw new ErrorCli('Uso: santo desbloquear [--frase]', 2);
  if (!conFrase && (await hayTelefono()) && (await pedirConTelefono({ op: 'desbloquear' }, io))) {
    linea(io.salida, 'Bóveda desbloqueada.');
    return 0;
  }
  const frase = await io.leerOculto('Frase de la bóveda: ');
  await pedirOk({ op: 'desbloquear', frase });
  linea(io.salida, 'Bóveda desbloqueada.');
  return 0;
}

export async function bloquear(io: IoCompleta): Promise<number> {
  await pedirOk({ op: 'bloquear' });
  linea(io.salida, 'Bóveda bloqueada; los permisos se borraron.');
  return 0;
}

export async function permitir(args: string[], io: IoCompleta): Promise<number> {
  const uso = 'santo permitir <alias> [duración]';
  const alias = validarAlias(args[0], uso);
  if (args.length > 2) throw new ErrorCli(`Sobran argumentos. Uso: ${uso}`, 2);
  let minutos: number | undefined;
  if (args[1] !== undefined) {
    minutos = duracionAMinutos(args[1]);
    if (minutos === undefined) throw new ErrorCli('La duración debe estar entre 1 minuto y 12 h (por ejemplo 30m, 2h o 90m).', 2);
  }
  const frase = await io.leerOculto('Frase de la bóveda: ');
  const d = (await pedirOk({ op: 'permitir', frase, alias, ...(minutos !== undefined ? { minutos } : {}) })) as { vence?: string } | undefined;
  linea(io.salida, `Permiso para «${alias}»${d?.vence ? ` hasta ${hora(d.vence)}` : ''}.`);
  return 0;
}

export async function revocar(args: string[], io: IoCompleta): Promise<number> {
  const alias = validarAlias(args[0], 'santo revocar <alias>');
  await pedirOk({ op: 'revocar', alias });
  linea(io.salida, `Permiso de «${alias}» revocado.`);
  return 0;
}

export async function quitar(args: string[], io: IoCompleta): Promise<number> {
  const alias = validarAlias(args[0], 'santo quitar <alias>');
  const frase = await io.leerOculto('Frase de la bóveda: ');
  await pedirOk({ op: 'quitar', frase, alias });
  linea(io.salida, `Credencial «${alias}» quitada.`);
  return 0;
}

// la columna de la politica solo aparece si hay algo que decir
const aparte = (t: string): string => (t === '' ? '' : `  ${t}`);

export type FilaLista = { alias: string; tipo: string; destino: string; vence: string | null; pausada?: boolean; politica?: Politica | null };

export function textoLista(filas: FilaLista[]): string {
  if (filas.length === 0) return 'No hay credenciales. Agrega una con: santo agregar <ssh|mysql|http|web> <alias>';
  return filas
    .map((f) =>
      // una credencial de programa no lleva permiso: se entrega a los programas de este usuario salvo en pausa
      f.tipo === 'programa'
        ? `${f.alias}  programa  ${f.pausada ? 'pausada' : 'activa'}`
        : `${f.alias}  ${f.tipo}  ${f.destino}  ${f.vence ? `permiso hasta ${hora(f.vence)}` : 'sin permiso'}${f.politica ? aparte(politicaCorta(f.politica)) : ''}`,
    )
    .join('\n');
}

export async function lista(io: IoCompleta): Promise<number> {
  const filas = (await pedirOk({ op: 'lista' })) as FilaLista[];
  linea(io.salida, textoLista(filas));
  return 0;
}

type Estado = {
  hayBoveda: boolean;
  desbloqueada: boolean;
  bloqueaA: string | null;
  permisos: { alias: string; vence: string | null; politica?: Politica | null }[];
  secretosCortos: string[];
  creada?: string | null;
  pausaHasta?: string | null;
  programasDisponible?: boolean;
  programas?: number;
  puerta?: { conectada: boolean; dominio: string | null; jornada: number };
};

export async function estado(io: IoCompleta): Promise<number> {
  const e = (await pedirOk({ op: 'estado' })) as Estado;
  if (!e.hayBoveda) linea(io.salida, 'Bóveda: todavía no existe. Créala con: santo iniciar');
  else if (!e.desbloqueada) linea(io.salida, 'Bóveda: bloqueada. Ábrela con: santo desbloquear');
  else linea(io.salida, `Bóveda: desbloqueada${e.bloqueaA ? `; se bloquea sola a más tardar ${hora(e.bloqueaA)}` : ''}.`);
  // si no la creaste tu a esa hora, la creo otro programa de este usuario: hay que borrarla (root)
  if (e.hayBoveda && e.creada) linea(io.salida, `Bóveda creada el ${hora(e.creada)}.`);
  if (e.permisos.length === 0) linea(io.salida, 'Permisos vigentes: ninguno.');
  else {
    linea(io.salida, 'Permisos vigentes:');
    for (const p of e.permisos) {
      linea(io.salida, `  ${p.alias}${p.vence ? ` hasta ${hora(p.vence)}` : ''}`);
      const corta = p.politica ? politicaCorta(p.politica) : '';
      if (corta !== '') linea(io.salida, `    ${corta}`);
    }
  }
  if (e.pausaHasta) linea(io.salida, `Aprobaciones del teléfono en pausa hasta ${hora(e.pausaHasta)} (se rechazaron 3 seguidas).`);
  if (e.secretosCortos.length > 0) {
    linea(io.salida, `Aviso: estos secretos tienen menos de 8 caracteres y no se tachan de la salida: ${e.secretosCortos.join(', ')}.`);
  }
  if (e.programasDisponible === false) linea(io.salida, 'Aviso: la caja de programas no se pudo abrir; ningún programa recibe su clave. Revisa el registro del servicio (journalctl -u santo-agente).');
  linea(io.salida, AVISO_NIVEL);
  // la excepcion al aviso de nivel: las de programa si llegan a este usuario
  if (typeof e.programas === 'number' && e.programas > 0) {
    linea(io.salida, `Credenciales de programa: ${e.programas}. Su valor SÍ se entrega a cualquier programa que corra como este usuario (santo lista las muestra).`);
  }
  return 0;
}

export async function registro(args: string[], io: IoCompleta): Promise<number> {
  let n = 20;
  if (args[0] !== undefined) {
    if (!/^[0-9]{1,6}$/.test(args[0]) || Number(args[0]) < 1 || Number(args[0]) > 100_000)
      throw new ErrorCli('Uso: santo registro [n] (n entre 1 y 100000)', 2);
    n = Number(args[0]);
  }
  const filas = (await pedirOk({ op: 'registro', ultimos: n })) as FilaRegistro[];
  if (filas.length === 0) linea(io.salida, 'El registro está vacío.');
  for (const f of filas) {
    // una fila con `veces` resume las entregas del mismo alias que siguieron a la anterior, en el mismo minuto
    const mas = typeof f.veces === 'number' ? `  (${f.veces} ${f.veces === 1 ? 'entrega' : 'entregas'} más hasta esa hora)` : '';
    linea(io.salida, `${hora(f.hora)}  ${f.alias}  ${f.uso}  ${f.destino || '-'}  código ${f.codigo ?? '-'}  ${f.origen}  ${f.resultado}${mas}`);
  }
  return 0;
}

// Solo lectura y sin frase: lo mismo que ya da `estado` (sin tocar la bóveda).
export async function puerta(args: string[], io: IoCompleta): Promise<number> {
  if (args.length > 0) throw new ErrorCli('Uso: santo puerta', 2);
  const p = ((await pedirOk({ op: 'estado' })) as Estado).puerta;
  if (!p || !p.conectada) linea(io.salida, 'Puerta: no conectada.');
  else linea(io.salida, `Puerta: conectada${p.dominio ? ` en ${p.dominio}` : ''}.`);
  linea(io.salida, !p || p.jornada === 0 ? 'Jornada: ninguna' : `Jornada: ${p.jornada} sistema${p.jornada === 1 ? '' : 's'} con permiso vigente`);
  return 0;
}
