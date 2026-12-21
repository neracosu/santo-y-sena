import { leerHorario, politicaEnPalabras, ErrorPolitica, TOPE_MAX, TOPE_MIN, type Politica } from '@santo-y-sena/nucleo/politica';
import type { CambioPolitica } from '../protocolo.js';
import { ErrorCli, hayTelefono, linea, pedirAgente, pedirConTelefono, pedirOk, validarAlias, type IoCompleta } from './comun.js';
import type { FilaLista } from './operaciones.js';

const USO =
  'santo politica <alias> [--horario "<días> HH:MM-HH:MM"] [--tope N] [--siempre-telefono] [--sin-horario] [--sin-tope] [--sin-siempre] [--quitar]';

type Opciones = {
  horario?: string;
  tope?: string;
  siempre: boolean;
  sinHorario: boolean;
  sinTope: boolean;
  sinSiempre: boolean;
  quitar: boolean;
};

function leerOpciones(args: string[]): Opciones {
  const o: Opciones = { siempre: false, sinHorario: false, sinTope: false, sinSiempre: false, quitar: false };
  const repetida = (n: string) => new ErrorCli(`${n} está repetida. Uso: ${USO}`, 2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--horario' || a === '--tope') {
      const v = args[++i];
      if (v === undefined) throw new ErrorCli(`${a} necesita un valor. Uso: ${USO}`, 2);
      const clave = a === '--horario' ? 'horario' : 'tope';
      if (o[clave] !== undefined) throw repetida(a);
      o[clave] = v;
    } else if (a === '--siempre-telefono' || a === '--sin-horario' || a === '--sin-tope' || a === '--sin-siempre' || a === '--quitar') {
      const clave = a === '--siempre-telefono' ? 'siempre' : a === '--sin-horario' ? 'sinHorario' : a === '--sin-tope' ? 'sinTope' : a === '--sin-siempre' ? 'sinSiempre' : 'quitar';
      if (o[clave]) throw repetida(a);
      o[clave] = true;
    } else {
      throw new ErrorCli(`Opción no reconocida: «${a}». Uso: ${USO}`, 2);
    }
  }
  return o;
}

// Valida todo antes de mandar nada al agente. Devuelve el cambio, o undefined si no hay opciones (solo ver).
function armarCambio(o: Opciones): CambioPolitica | undefined {
  const otras = o.horario !== undefined || o.tope !== undefined || o.siempre || o.sinHorario || o.sinTope || o.sinSiempre;
  if (o.quitar) {
    if (otras) throw new ErrorCli('--quitar va solo: quita toda la política y no se combina con otras opciones.', 2);
    return { quitar: true };
  }
  if (o.horario !== undefined && o.sinHorario) throw new ErrorCli('--horario y --sin-horario se contradicen; usa solo una.', 2);
  if (o.tope !== undefined && o.sinTope) throw new ErrorCli('--tope y --sin-tope se contradicen; usa solo una.', 2);
  if (o.siempre && o.sinSiempre) throw new ErrorCli('--siempre-telefono y --sin-siempre se contradicen; usa solo una.', 2);
  const c: CambioPolitica = {};
  if (o.horario !== undefined) {
    try {
      c.horario = leerHorario(o.horario);
    } catch (e) {
      if (e instanceof ErrorPolitica) throw new ErrorCli(`--horario no es válido: ${e.message}`, 2);
      throw e;
    }
  }
  if (o.sinHorario) c.horario = null;
  if (o.tope !== undefined) {
    const n = Number(o.tope);
    if (!/^[0-9]+$/.test(o.tope) || n < TOPE_MIN || n > TOPE_MAX) {
      throw new ErrorCli(`--tope debe ser un número entero entre ${TOPE_MIN} y ${TOPE_MAX} (usos por hora).`, 2);
    }
    c.tope = n;
  }
  if (o.sinTope) c.tope = null;
  if (o.siempre) c.siempre = true;
  if (o.sinSiempre) c.siempre = false;
  return Object.keys(c).length === 0 ? undefined : c;
}

const cuenta = (alias: string, p: Politica | null | undefined) => `Política de «${alias}»: ${politicaEnPalabras(p ?? {})}`;

export async function politica(args: string[], io: IoCompleta): Promise<number> {
  const alias = validarAlias(args[0], USO);
  const resto = args.slice(1);
  if (resto.length > 0 && !resto[0]!.startsWith('--')) throw new ErrorCli(`Sobran argumentos: «${resto[0]}». Uso: ${USO}`, 2);
  const cambio = armarCambio(leerOpciones(resto));

  // sin opciones: solo muestra la que tiene (no pide nada)
  if (cambio === undefined) {
    const filas = (await pedirOk({ op: 'lista' })) as FilaLista[];
    const f = filas.find((x) => x.alias === alias);
    if (!f) throw new ErrorCli(`No hay ninguna credencial con el alias «${alias}». Mira las disponibles con: santo lista`);
    linea(io.salida, cuenta(alias, f.politica));
    return 0;
  }

  // con un telefono lo aprueba el telefono (sin frase); sin telefono, o si el telefono no esta, la frase
  let d: { politica?: Politica } | undefined;
  const pedido = { op: 'politica' as const, alias, cambio };
  if (await hayTelefono({ abierta: true })) {
    if (await pedirConTelefono(pedido, io)) {
      // el telefono aprobo: el cambio ya esta hecho; se relee la lista solo para mostrar lo que quedo
      const r = await pedirAgente({ op: 'lista' });
      const fila = r.ok ? (r.datos as FilaLista[]).find((x) => x.alias === alias) : undefined;
      if (r.ok && fila) linea(io.salida, cuenta(alias, fila.politica));
      else linea(io.salida, `Política de «${alias}» cambiada, pero no se pudo leer la que quedó. Míralo con: santo politica ${alias}`);
      return 0;
    }
  }
  const frase = await io.leerOculto('Frase de la bóveda: ');
  d = (await pedirOk({ ...pedido, frase })) as { politica?: Politica } | undefined;
  linea(io.salida, cuenta(alias, d?.politica));
  return 0;
}
