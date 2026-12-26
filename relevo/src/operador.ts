// La orden del operador sobre los archivos adjuntos (bin/archivos.mjs): lista las denuncias y escribe vetos.json.
// El relevo lo vuelve a leer solo: no hace falta reiniciarlo. Nunca escribe denuncias.json, que es del relevo.
import { join } from 'node:path';
import { escribirAtomico, leerDenuncias, leerVetos, type ArchivoVetos, type Denuncia } from './vetos.js';

const DIA_MS = 86_400_000;
const VETO_RED_MS = 30 * DIA_MS;
/** Ningun enlace vive mas de 7 dias: pasados 8 ya no queda nada que borrar. */
const GUARDAR_BORRAR_MS = 8 * DIA_MS;
const RE_ID = /^[A-Za-z0-9_-]{22}$/;

const USO = `Uso:
  archivos.mjs denuncias                             lista las denuncias, la más nueva primero
  archivos.mjs vetar emisor <n>                      veta la llave de la denuncia <n>, y su red por 30 días
  archivos.mjs vetar equipo <cuenta>                 veta un equipo, con la cuenta tal como sale en la lista
  archivos.mjs quitar-veto llave|red|equipo <valor>  quita un veto
  archivos.mjs borrar <id>                           destruye ese enlace y su archivo, si todavía existe
  archivos.mjs vetos                                 lista los vetos y los borrados pedidos`;

export interface EntornoOperador {
  /** La carpeta del archivo de enlaces: ahi estan denuncias.json y vetos.json. */
  dir: string;
  ahora(): number;
  decir(s: string): void;
  error(s: string): void;
}

const CLASES = { llave: 'llaves', red: 'redes', equipo: 'cuentas' } as const;
const fecha = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
const linea = (d: Denuncia): string =>
  `${d.n}  ${fecha(d.hora)}  enlace ${d.id}  llave ${d.ik_e}  red ${d.red}  ${d.cuenta ?? 'sin cuenta'}  ${d.motivo === '' ? 'sin motivo' : `«${d.motivo}»`}`;

/** Corre una orden. 0 si salio bien; 1 si el uso o un dato no vale, o un archivo no se pudo leer o escribir. */
export function ejecutar(argv: string[], io: EntornoOperador): number {
  const rutaVetos = join(io.dir, 'vetos.json');
  const mal = (texto: string): number => {
    io.error(texto);
    return 1;
  };
  const abrir = <T>(nombre: string, leer: (ruta: string) => T): T => {
    try {
      return leer(join(io.dir, nombre));
    } catch (e) {
      throw new Error(`No se pudo leer ${nombre} (${(e as NodeJS.ErrnoException).code ?? 'está dañado'}); no se cambió nada.`);
    }
  };
  const denuncias = (): Denuncia[] => abrir('denuncias.json', leerDenuncias).denuncias;
  const vetos = (): ArchivoVetos => abrir('vetos.json', leerVetos);
  const guardar = (v: ArchivoVetos): void => {
    const ahora = io.ahora();
    const solo = (o: Record<string, number>, vale: (ms: number) => boolean) => Object.fromEntries(Object.entries(o).filter(([, ms]) => vale(ms)));
    try {
      escribirAtomico(rutaVetos, { ...v, redes: solo(v.redes, (ms) => ms > ahora), borrar: solo(v.borrar, (ms) => ahora - ms <= GUARDAR_BORRAR_MS) });
    } catch (e) {
      throw new Error(`No se pudo escribir vetos.json (${(e as NodeJS.ErrnoException).code ?? 'error'}); no se cambió nada.`);
    }
  };

  const correr = (): number => {
    // con los argumentos que hagan falta, ni mas ni menos, y ninguno vacio
    const orden = argv.includes('') ? '' : `${argv[0] ?? ''} ${argv.length}`;
    const [, a, b] = argv as [string, string, string];

    if (orden === 'denuncias 1') {
      const filas = denuncias();
      if (filas.length === 0) io.decir('No hay denuncias.');
      for (const d of filas.reverse()) io.decir(linea(d));
      return 0;
    }

    if (orden === 'vetar 3' && a === 'emisor') {
      const d = denuncias().find((x) => String(x.n) === b);
      if (!d) return mal(`No hay ninguna denuncia ${b}.`);
      const v = vetos();
      const ahora = io.ahora();
      v.llaves[d.ik_e] = ahora;
      v.redes[d.red] = ahora + VETO_RED_MS;
      guardar(v);
      io.decir(`Vetada la llave ${d.ik_e}, sin vencimiento.`);
      io.decir(`Vetada la red ${d.red} hasta ${fecha(ahora + VETO_RED_MS)}.`);
      return 0;
    }

    if (orden === 'vetar 3' && a === 'equipo') {
      const v = vetos();
      v.cuentas[b] = io.ahora();
      guardar(v);
      io.decir(`Vetado el equipo ${b}, sin vencimiento.`);
      return 0;
    }

    if (orden === 'quitar-veto 3' && Object.hasOwn(CLASES, a)) {
      const v = vetos();
      const grupo = v[CLASES[a as keyof typeof CLASES]];
      if (!Object.hasOwn(grupo, b)) return mal('Ese veto no existe.');
      delete grupo[b];
      guardar(v);
      io.decir(`Quitado el veto: ${a} ${b}.`);
      return 0;
    }

    if (orden === 'borrar 2') {
      if (!RE_ID.test(a)) return mal('El id de un enlace son 22 caracteres (letras, números, «-» y «_»).');
      const v = vetos();
      v.borrar[a] = io.ahora();
      guardar(v);
      io.decir(`Pedido: el relevo destruye el enlace ${a} y su archivo en cosa de un minuto, si todavía existe.`);
      return 0;
    }

    if (orden === 'vetos 1') {
      const v = vetos();
      const ahora = io.ahora();
      const filas = [
        ...Object.entries(v.llaves).map(([k, ms]) => `llave   ${k}  desde ${fecha(ms)}`),
        ...Object.entries(v.redes).filter(([, ms]) => ms > ahora).map(([k, ms]) => `red     ${k}  hasta ${fecha(ms)}`),
        ...Object.entries(v.cuentas).map(([k, ms]) => `equipo  ${k}  desde ${fecha(ms)}`),
        ...Object.entries(v.borrar).map(([k, ms]) => `borrar  ${k}  pedido ${fecha(ms)}`),
      ];
      if (filas.length === 0) io.decir('No hay vetos.');
      for (const f of filas) io.decir(f);
      return 0;
    }

    return mal(USO);
  };

  try {
    return correr();
  } catch (e) {
    return mal((e as Error).message);
  }
}
