// Los codigos de alta: de un solo uso, con vencimiento y guardados solo como huella. `altas.json` lo escribe unicamente
// la orden del operador (bin/altas.mjs), corrida con el usuario del servicio; el relevo lo lee en cada alta. Lo gastado
// lo anota el relevo en agentes.json, en `gastadas`: aqui solo se lee. Un archivo, un escritor, como vetos.json.
// Sacar a un agente va igual: la orden deja una marca en `quitados.json` y el relevo, que es quien escribe agentes.json y
// buzones.json, la aplica al arrancar y cada minuto. Asi no hay que detenerlo y ningun guardado suyo la deshace.
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { huellaAlta } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';
import { interpretar, type RegistroAgente } from './agentes.js';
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

/** Las marcas de quitados.json: id del agente -> marca, distinta en cada orden. Ninguna si no hay archivo; lanza si esta dañado. */
export function leerQuitados(ruta: string): Map<string, number> {
  const j = leerJson(ruta);
  if (j === undefined) return new Map();
  if (!objeto(j) || j.version !== 1 || !objeto(j.quitados)) throw new Error('forma');
  const marcas = Object.entries(j.quitados);
  if (!marcas.every((m): m is [string, number] => Number.isSafeInteger(m[1]))) throw new Error('forma');
  return new Map(marcas);
}

/** Lo que se le dice a quien corre la orden sin ser el dueño de la carpeta de datos; a root, con la linea a escribir. */
export function rechazoDueno(dir: string, uid: number, guion: string): string {
  const texto = `Córrelo con el usuario del servicio, que es el dueño de ${dir}.`;
  if (uid !== 0) return texto;
  return `${texto}\nEscribe esta línea (en vez de «crear» puede ir «lista», «anular <id>», «agentes» o «quitar-agente <id>», según lo que quieras):\n`
    + `  cd / && runuser -u ${USUARIO_SERVICIO} -- /usr/bin/node ${guion} crear`;
}

const USO = `Uso:
  altas.mjs crear [--horas N] [--nota texto] [--solo-codigo]  crea un código de un solo uso; N de 1 a 168 horas (24)
  altas.mjs lista                                             lista los códigos sin vencer
  altas.mjs anular <id>                                       anula el código con ese id (sale en la lista)
  altas.mjs agentes                                           lista los servidores admitidos
  altas.mjs quitar-agente <id>                                saca a ese servidor del relevo (el id sale en «agentes»)
La nota es de una sola línea y hasta ${MAX_NOTA} caracteres.`;

export interface EntornoAltas {
  /** La carpeta de datos del relevo: ahi estan altas.json, quitados.json, agentes.json y buzones.json. */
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
  const escribir = (nombre: string, contenido: unknown): void => {
    try {
      escribirAtomico(join(io.dir, nombre), contenido);
    } catch (e) {
      throw new Error(`No se pudo escribir ${nombre} (${codigoDe(e) ?? 'error'}); no se cambió nada.`);
    }
  };

  const guardar = (codigos: Alta[]): void => escribir('altas.json', { version: 1, codigos });

  // Una sola orden que escribe a la vez, de la lectura a la escritura: si no, un `crear` a la vez que un `anular`
  // devolvia la validez al codigo anulado. Un cerrojo olvidado no se roba: seria volver a lo mismo.
  const conCerrojo = (nombre: string, f: () => number): number => {
    const cerrojo = join(io.dir, '.altas.lock');
    let fd: number;
    try {
      fd = openSync(cerrojo, 'wx', 0o600);
    } catch (e) {
      throw new Error(
        codigoDe(e) === 'EEXIST'
          ? `Hay otra orden de altas en curso; no se cambió nada. Espera un momento y repite. Si no hay ninguna (una se cortó a medias), borra ${cerrojo} y repite.`
          : `No se pudo escribir ${nombre} (${codigoDe(e) ?? 'error'}); no se cambió nada.`,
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

  const admitidos = () => {
    const { agentes, quitados } = abrir('agentes.json', (r) => {
      const j = leerJson(r);
      return j === undefined ? { agentes: new Map<string, RegistroAgente>(), quitados: new Map<string, number>() } : interpretar(j);
    });
    const marcas = abrir('quitados.json', leerQuitados);
    return { agentes, marcas, pendiente: (id: string) => marcas.has(id) && marcas.get(id) !== quitados.get(id) };
  };

  const agentes = (): number => {
    const { agentes, pendiente } = admitidos();
    const buzones = abrir('buzones.json', (r) => {
      const j = leerJson(r) ?? {};
      const { buzones = {} } = j as { buzones?: unknown };
      if (!objeto(buzones)) throw new Error('forma');
      return buzones;
    });
    if (agentes.size === 0) io.decir('No hay servidores admitidos.');
    for (const [id, r] of agentes) {
      const n = r.telefonos.length;
      const datos = [
        r.probado ? 'probado: sí' : 'probado: no',
        `desde ${fecha(r.desde)}`,
        n === 1 ? '1 teléfono' : `${n} teléfonos`,
        Object.hasOwn(buzones, id) ? 'con buzón' : 'sin buzón',
        ...(pendiente(id) ? ['por quitar'] : []),
      ];
      io.decir(`${id.slice(0, LARGO_ID)}  ${datos.join('  ')}  id completo: ${id}`);
    }
    return 0;
  };

  const quitarAgente = (pedido: string): number => {
    const { agentes, marcas, pendiente } = admitidos();
    const ids = [...agentes.keys()].filter((id) => id === pedido || id.slice(0, LARGO_ID) === pedido);
    if (ids.length === 0) return mal('No hay ningún servidor admitido con ese id. Míralos con «altas.mjs agentes».');
    if (ids.length > 1) return mal('Hay más de un servidor que empieza así. Repite con el id completo.');
    const id = ids[0]!;
    // otra que la anterior aunque el reloj se haya atrasado: si fuera la misma, el relevo la daria por aplicada
    if (!pendiente(id)) {
      const marca = Math.max(io.ahora(), (marcas.get(id) ?? -Infinity) + 1);
      escribir('quitados.json', { version: 1, quitados: Object.fromEntries(new Map(marcas).set(id, marca)) });
    }
    io.decir('Anotado: el relevo saca a ese servidor en un minuto como mucho, o al arrancar si está detenido.');
    io.decir('Sus teléfonos salen del relevo en 24 horas; si ese servidor nunca habló con esta versión, salen cuando pasen 30 días sin usarse.');
    io.decir('Para volver a entrar, ese servidor necesita un código de alta nuevo.');
    return 0;
  };

  const correr = (): number => {
    const [orden, ...resto] = argv;

    if (orden === 'crear') {
      const o = opciones(resto);
      if (!o) return mal(USO);
      return conCerrojo('altas.json', () => crear(o));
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

    if (orden === 'anular' && resto.length === 1) return conCerrojo('altas.json', () => anular(resto[0]!));

    if (orden === 'agentes' && resto.length === 0) return agentes();

    if (orden === 'quitar-agente' && resto.length === 1) return conCerrojo('quitados.json', () => quitarAgente(resto[0]!));

    return mal(USO);
  };

  try {
    return correr();
  } catch (e) {
    return mal((e as Error).message);
  }
}
