// Los codigos de alta: de un solo uso, con vencimiento y guardados solo como huella. `altas.json` lo escribe unicamente
// la orden del operador (bin/altas.mjs), corrida con el usuario del servicio; el relevo lo lee en cada alta. Lo gastado
// lo anota el relevo en agentes.json, en `gastadas`: aqui solo se lee. Un archivo, un escritor, como vetos.json.
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { huellaAlta } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';
import { escribirAtomico } from './vetos.js';

const HORA_MS = 3_600_000;
const HORAS_POR_OMISION = 24;
const MAX_HORAS = 168;
/** Codigos sin vencer y sin usar a la vez. Los usados no cuentan. */
const MAX_VIGENTES = 32;
const LARGO_ID = 8;
const MAX_NOTA = 80;
/** El usuario con el que corre el servicio del relevo. */
const USUARIO_SERVICIO = 'santo-relevo';

export interface Alta { huella: string; creado: number; vence: number; nota: string }

const objeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const codigoDe = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

// El JSON de ese archivo; undefined si no existe. Lanza si no se deja leer.
function leerJson(ruta: string): unknown {
  let texto: string;
  try {
    texto = readFileSync(ruta, 'utf8');
  } catch (e) {
    if (codigoDe(e) === 'ENOENT') return undefined;
    throw e;
  }
  return JSON.parse(texto);
}

function altaValida(x: unknown): x is Alta {
  return (
    objeto(x) && typeof x.huella === 'string' && Number.isSafeInteger(x.creado) && Number.isSafeInteger(x.vence) &&
    typeof x.nota === 'string'
  );
}

// Los codigos guardados, vencidos o no; ninguno si no hay archivo. Lanza si esta dañado.
function leerAltas(ruta: string): Alta[] {
  const j = leerJson(ruta);
  if (j === undefined) return [];
  if (!objeto(j) || j.version !== 1 || !Array.isArray(j.codigos) || !j.codigos.every(altaValida)) throw new Error('forma');
  return j.codigos;
}

// Las huellas que el relevo ya gasto y, si alguna vez empezo sin lista, la hora: los codigos creados hasta ella ya no
// valen. Lanza si agentes.json esta dañado.
function leerGastadas(ruta: string): { gastadas: Set<string>; apartado: number } {
  const j = leerJson(ruta);
  if (j === undefined) return { gastadas: new Set(), apartado: -Infinity };
  if (!objeto(j)) throw new Error('forma');
  const { gastadas = {}, apartado } = j;
  if (!objeto(gastadas) || (apartado !== undefined && !Number.isSafeInteger(apartado))) throw new Error('forma');
  return { gastadas: new Set(Object.keys(gastadas)), apartado: (apartado as number | undefined) ?? -Infinity };
}

/**
 * El alta de ese codigo si esta guardada y no vencio; null si no, si el codigo esta mal formado o si el archivo no se
 * lee. No dice si ya se gasto: eso lo sabe quien lleva agentes.json. Se comparan huellas, nunca el codigo.
 * Con el archivo dañado o ilegible llama a `avisar`, sin el codigo; frenar la repeticion es de quien llama.
 */
export function buscarAlta(ruta: string, codigo: string, ahora: number, avisar?: (texto: string) => void): Alta | null {
  let huella: string;
  try {
    huella = huellaAlta(codigo);
  } catch {
    return null;
  }
  try {
    return leerAltas(ruta).find((a) => a.huella === huella && ahora < a.vence) ?? null;
  } catch (e) {
    // del error solo su codigo: el mensaje de JSON.parse repite trozos del archivo
    avisar?.(`relevo: altas.json no se pudo leer (${codigoDe(e) ?? 'dañado'}); no vale ningun codigo de alta`);
    return null;
  }
}

/** Lo que se le dice a quien corre la orden sin ser el dueño de la carpeta de datos; a root, con la linea a escribir. */
export function rechazoDueno(dir: string, uid: number, guion: string): string {
  const texto = `Córrelo con el usuario del servicio, que es el dueño de ${dir}.`;
  if (uid !== 0) return texto;
  return `${texto}\nEscribe esta línea (con «lista» o «anular <id>» en vez de «crear», según lo que quieras):\n`
    + `  cd / && runuser -u ${USUARIO_SERVICIO} -- /usr/bin/node ${guion} crear`;
}

const USO = `Uso:
  altas.mjs crear [--horas N] [--nota texto] [--solo-codigo]  crea un código de un solo uso; N de 1 a 168 horas (24)
  altas.mjs lista                                             lista los códigos sin vencer
  altas.mjs anular <id>                                       anula el código con ese id (sale en la lista)
La nota es de una sola línea y hasta ${MAX_NOTA} caracteres.`;

export interface EntornoAltas {
  /** La carpeta de datos del relevo: ahi estan altas.json y agentes.json. */
  dir: string;
  ahora(): number;
  decir(s: string): void;
  error(s: string): void;
}

const fecha = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;

// Las opciones de `crear`; null si alguna sobra, se repite, falta su valor o no vale.
function opciones(argv: string[]): { horas: number; nota: string; soloCodigo: boolean } | null {
  const vistas = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const opcion = argv[i]!;
    if (vistas.has(opcion)) return null;
    if (opcion === '--solo-codigo') {
      vistas.set(opcion, '');
      continue;
    }
    const valor = argv[++i];
    // un valor que empieza por «--» es casi siempre un valor olvidado
    if ((opcion !== '--horas' && opcion !== '--nota') || !valor || valor.startsWith('--')) return null;
    vistas.set(opcion, valor);
  }
  const texto = vistas.get('--horas') ?? String(HORAS_POR_OMISION);
  const horas = /^[0-9]+$/.test(texto) ? Number(texto) : 0;
  if (horas < 1 || horas > MAX_HORAS) return null;
  const nota = vistas.get('--nota') ?? '';
  // sale tal cual en la lista: un salto de linea fingiria una fila y un escape llegaria a la terminal
  if ([...nota].length > MAX_NOTA || /\p{Cc}/u.test(nota)) return null;
  return { horas, nota, soloCodigo: vistas.has('--solo-codigo') };
}

/**
 * Corre una orden. 0 si salio bien; 1 si el uso o un dato no vale, o un archivo no se pudo leer o escribir. Los
 * mensajes de error no repiten lo que se escribio: podria ser un codigo.
 */
export function ejecutarAltas(argv: string[], io: EntornoAltas): number {
  const ruta = join(io.dir, 'altas.json');
  const mal = (texto: string): number => {
    io.error(texto);
    return 1;
  };
  const abrir = <T>(nombre: string, leer: (ruta: string) => T): T => {
    try {
      return leer(join(io.dir, nombre));
    } catch (e) {
      throw new Error(`No se pudo leer ${nombre} (${codigoDe(e) ?? 'está dañado'}); no se cambió nada.`);
    }
  };
  // los vencidos no se muestran, no se anulan y salen del archivo en la proxima escritura
  const vigentes = (ahora: number): Alta[] => abrir('altas.json', leerAltas).filter((a) => ahora < a.vence);
  const guardar = (codigos: Alta[]): void => {
    try {
      escribirAtomico(ruta, { version: 1, codigos });
    } catch (e) {
      throw new Error(`No se pudo escribir altas.json (${codigoDe(e) ?? 'error'}); no se cambió nada.`);
    }
  };

  // Una sola orden que escribe a la vez, de la lectura a la escritura: si no, un `crear` a la vez que un `anular`
  // devolvia la validez al codigo anulado. Un cerrojo olvidado no se roba: seria volver a lo mismo.
  const conCerrojo = (f: () => number): number => {
    const cerrojo = join(io.dir, '.altas.lock');
    let fd: number;
    try {
      fd = openSync(cerrojo, 'wx', 0o600);
    } catch (e) {
      throw new Error(
        codigoDe(e) === 'EEXIST'
          ? `Hay otra orden de altas en curso; no se cambió nada. Espera un momento y repite. Si no hay ninguna (una se cortó a medias), borra ${cerrojo} y repite.`
          : `No se pudo escribir altas.json (${codigoDe(e) ?? 'error'}); no se cambió nada.`,
      );
    }
    try {
      return f();
    } finally {
      try {
        closeSync(fd);
        rmSync(cerrojo, { force: true });
      } catch {
        // la proxima orden dice como borrarlo
      }
    }
  };

  const crear = (o: NonNullable<ReturnType<typeof opciones>>): number => {
    const ahora = io.ahora();
    const codigos = vigentes(ahora);
    const { gastadas, apartado } = abrir('agentes.json', leerGastadas);
    if (codigos.filter((a) => !gastadas.has(a.huella) && a.creado > apartado).length >= MAX_VIGENTES) {
      return mal(`Ya hay ${MAX_VIGENTES} códigos sin usar. Anula alguno o espera a que venza.`);
    }
    const codigo = b64u(azar(16));
    // es posterior a la marca aunque caiga en su mismo ms o el reloj se haya atrasado: si no, naceria muerto
    const creado = Math.max(ahora, apartado + 1);
    const alta: Alta = { huella: huellaAlta(codigo), creado, vence: ahora + o.horas * HORA_MS, nota: o.nota };
    // primero se guarda: nunca se entrega un codigo que el relevo no va a reconocer
    guardar([...codigos, alta]);
    if (o.soloCodigo) {
      io.decir(codigo);
      return 0;
    }
    io.decir(`Código de alta: ${codigo}`);
    io.decir(`Sirve una sola vez, hasta ${fecha(alta.vence)} (id ${alta.huella.slice(0, LARGO_ID)}).`);
    io.decir('Anótalo ahora: no se vuelve a mostrar.');
    return 0;
  };

  const anular = (id: string): number => {
    const codigos = vigentes(io.ahora());
    const anulados = codigos.filter((a) => a.huella.slice(0, LARGO_ID) === id);
    if (anulados.length === 0) return mal('No hay ningún código con ese id. Míralos con «altas.mjs lista».');
    guardar(codigos.filter((a) => !anulados.includes(a)));
    io.decir('Anulado: ese código ya no sirve.');
    // agentes.json dañado no impide anular
    try {
      const { gastadas } = abrir('agentes.json', leerGastadas);
      if (anulados.some((a) => gastadas.has(a.huella))) {
        io.decir('Ojo: ya se había usado; el servidor que entró con él sigue admitido. Anular el código no lo saca.');
      }
    } catch {
      io.decir('No se pudo comprobar en agentes.json si ya se había usado; si se usó, ese servidor sigue admitido.');
    }
    return 0;
  };

  const correr = (): number => {
    const [orden, ...resto] = argv;

    if (orden === 'crear') {
      const o = opciones(resto);
      if (!o) return mal(USO);
      return conCerrojo(() => crear(o));
    }

    if (orden === 'lista' && resto.length === 0) {
      const codigos = vigentes(io.ahora());
      const { gastadas, apartado } = abrir('agentes.json', leerGastadas);
      if (codigos.length === 0) io.decir('No hay códigos.');
      for (const a of codigos) {
        const uso = gastadas.has(a.huella) ? 'ya se usó' : a.creado <= apartado ? 'ya no sirve' : 'sin usar';
        const nota = a.nota === '' ? 'sin nota' : `«${a.nota}»`;
        io.decir(`${a.huella.slice(0, LARGO_ID)}  vale hasta ${fecha(a.vence)}  ${uso}  ${nota}`);
      }
      return 0;
    }

    if (orden === 'anular' && resto.length === 1) return conCerrojo(() => anular(resto[0]!));

    return mal(USO);
  };

  try {
    return correr();
  } catch (e) {
    return mal((e as Error).message);
  }
}
