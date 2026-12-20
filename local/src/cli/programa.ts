import { unlinkSync, readFileSync } from 'node:fs';
import { ALIAS_PROGRAMA } from '../programas.js';
import { ErrorCli, esSi, hayTelefono, linea, pedirConTelefono, pedirOk, type IoCompleta } from './comun.js';

// Credenciales de tipo `programa` (fase 4): las unicas que la caja entrega con su valor, a quien las pida por el
// socket. Ningun comando de aqui imprime el valor.

const USO_AGREGAR = 'santo agregar programa <alias> [--archivo ruta]';
const USO_ROTAR = 'santo rotar <alias> [--archivo ruta]';

/** Lo que se muestra, y hay que confirmar, antes de pedir el valor (el limite que se declara). */
export const AVISO_PROGRAMA = `Una credencial de tipo «programa» es distinta de las demás: la caja SÍ entrega su valor.
  - La puede pedir cualquier programa que corra con tu usuario: tus sitios y servicios, y también la IA
    y un sitio comprometido de esta cuenta. Nadie la aprueba cada vez: tiene que servir tras un reinicio.
  - Protege contra el repositorio publicado, el respaldo de la carpeta, el archivo leído por error y el
    historial; no contra código plantado en tu mismo usuario.
  - En el servidor queda cifrada con una llave que guarda el usuario «santo»: root y «santo» pueden leerla.
  - Lo que solo usas tú o la IA (un servidor por SSH, una base, una API) guárdalo como ssh, mysql o http:
    esos nunca se revelan.`;

function aliasPrograma(alias: string | undefined, uso: string): string {
  if (alias === undefined) throw new ErrorCli(`Falta el alias. Uso: ${uso}`, 2);
  if (!ALIAS_PROGRAMA.test(alias)) {
    throw new ErrorCli(`Alias no válido para una credencial de programa: «${alias}» (minúsculas, números, guion y guion bajo; hasta 64).`, 2);
  }
  return alias;
}

// <alias> [--archivo ruta]
function argumentos(args: string[], uso: string): { alias: string; archivo: string | undefined } {
  let archivo: string | undefined;
  const resto: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--archivo') {
      archivo = args[++i];
      if (archivo === undefined) throw new ErrorCli(`--archivo necesita una ruta. Uso: ${uso}`, 2);
    } else resto.push(args[i]!);
  }
  const alias = aliasPrograma(resto[0], uso);
  if (resto.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${uso}`, 2);
  return { alias, archivo };
}

// El valor: del archivo (sin el salto de linea final) o de la terminal sin eco.
async function leerValor(io: IoCompleta, archivo: string | undefined, pregunta: string): Promise<string> {
  let t: string;
  if (archivo !== undefined) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(archivo);
    } catch {
      throw new ErrorCli(`No se pudo leer el archivo ${archivo}.`);
    }
    try {
      // fatal: un archivo binario se rechaza en vez de guardarse con sus bytes cambiados por U+FFFD (la marca BOM
      // del principio, si la hay, no forma parte del valor)
      t = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r?\n$/, '');
    } catch {
      throw new ErrorCli(
        `El archivo ${archivo} no es texto UTF-8 válido (¿es binario?). Una credencial de programa es texto; si necesitas guardar bytes, conviértelos antes (por ejemplo a base64). No se guardó nada.`,
      );
    } finally {
      bytes.fill(0);
    }
  } else t = await io.leerOculto(pregunta);
  if (t === '') throw new ErrorCli('El valor está vacío; no se guardó nada.');
  return t;
}

async function ofrecerBorrar(io: IoCompleta, archivo: string | undefined): Promise<void> {
  if (archivo === undefined || !esSi(await io.preguntar(`¿Borro el archivo original ${archivo}? (s/n): `))) return;
  try {
    unlinkSync(archivo);
    linea(io.salida, 'Archivo original borrado.');
  } catch {
    // la credencial ya quedo guardada: es un aviso, no un fallo
    linea(io.error, `Aviso: no se pudo borrar ${archivo}; bórralo tú.`);
  }
}

/** santo agregar programa <alias> [--archivo ruta] */
export async function agregarPrograma(args: string[], io: IoCompleta): Promise<number> {
  const { alias, archivo } = argumentos(args, USO_AGREGAR);
  linea(io.salida, AVISO_PROGRAMA);
  if (!esSi(await io.preguntar('¿Lo entiendes y quieres seguir? (s/n): '))) throw new ErrorCli('No se confirmó el aviso. No se agregó nada.');
  const secreto = await leerValor(io, archivo, 'Valor de la clave (no se mostrará): ');
  const entrada = { alias, tipo: 'programa' as const, secreto };
  // como cualquier agregar: con la boveda abierta y un telefono lo aprueba el telefono; si no, la frase
  if (!(await hayTelefono({ abierta: true })) || !(await pedirConTelefono({ op: 'agregar', entrada }, io))) {
    const frase = await io.leerOculto('Frase de la bóveda: ');
    await pedirOk({ op: 'agregar', frase, entrada });
  }
  linea(io.salida, `Credencial de programa «${alias}» agregada. Tus programas la piden con Secreto::get('${alias}') (ver /opt/santo/librerias/LEEME.md).`);
  await ofrecerBorrar(io, archivo);
  return 0;
}

/** santo rotar <alias> [--archivo ruta] */
export async function rotar(args: string[], io: IoCompleta): Promise<number> {
  const { alias, archivo } = argumentos(args, USO_ROTAR);
  const secreto = await leerValor(io, archivo, `Valor nuevo de «${alias}» (no se mostrará): `);
  if (!(await hayTelefono({ abierta: true })) || !(await pedirConTelefono({ op: 'rotar', alias, secreto }, io))) {
    const frase = await io.leerOculto('Frase de la bóveda: ');
    await pedirOk({ op: 'rotar', frase, alias, secreto });
  }
  linea(io.salida, `Credencial de programa «${alias}» rotada. Los programas reciben el valor nuevo en su siguiente petición (los que ya la tienen en memoria, al reiniciarse).`);
  await ofrecerBorrar(io, archivo);
  return 0;
}

/** santo pausar <alias>: sin frase (cerrar siempre es facil) */
export async function pausar(args: string[], io: IoCompleta): Promise<number> {
  const uso = 'santo pausar <alias>';
  const alias = aliasPrograma(args[0], uso);
  if (args.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${uso}`, 2);
  await pedirOk({ op: 'pausar', alias });
  linea(io.salida, `Credencial «${alias}» pausada: ningún programa la recibe hasta que corras: santo reanudar ${alias}`);
  return 0;
}

/** santo reanudar <alias>: pide la frase */
export async function reanudar(args: string[], io: IoCompleta): Promise<number> {
  const uso = 'santo reanudar <alias>';
  const alias = aliasPrograma(args[0], uso);
  if (args.length > 1) throw new ErrorCli(`Sobran argumentos. Uso: ${uso}`, 2);
  const frase = await io.leerOculto('Frase de la bóveda: ');
  await pedirOk({ op: 'reanudar', frase, alias });
  linea(io.salida, `Credencial «${alias}» reanudada.`);
  return 0;
}
