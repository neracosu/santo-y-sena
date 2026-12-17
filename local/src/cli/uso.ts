import { readFile, open, type FileHandle } from 'node:fs/promises';
import type { Duplex, Readable, Writable } from 'node:stream';
import { abrirUso, ESPERANDO_TELEFONO, lineas, type Mensaje, type UsoTipo } from '../protocolo.js';
import { ErrorCli, linea, noConecta, rutaSocket, validarAlias, type IoCompleta } from './comun.js';

// trozo maximo de entrada por mensaje: en base64 queda muy por debajo del tope de linea (1 MiB)
const TROZO = 256 * 1024;

const USOS: Record<UsoTipo, string> = {
  ssh: 'santo ssh <alias> [comando remoto]',
  'ssh-envoltura': 'santo ssh-envoltura <alias> [opciones] <host> [comando]',
  mysql: 'santo mysql <alias> [opciones] [base]',
  mysqldump: 'santo mysqldump <alias> [opciones] <base>',
  http: 'santo http <alias> <MÉTODO> <ruta> [--cuerpo archivo|-] [--salida archivo] [--cabecera Nombre:valor]',
};

type Plan = {
  args: string[];
  // de donde sale la entrada del uso
  entrada: 'nada' | 'stdin' | { bytes: Buffer };
  salidaArchivo?: string;
};

/** ¿Se retransmite la entrada estandar? En una terminal no (fin-entrada de una), salvo ssh interactivo. */
export function retransmiteStdin(uso: UsoTipo, args: string[], esTerminal: boolean): boolean {
  if (!esTerminal) return true;
  return uso === 'ssh' && args.length === 0;
}

// --cuerpo archivo: lo lee la CLI y manda «--cuerpo -» con el contenido como entrada.
// --salida archivo: manda «--salida» sin ruta (el agente no tacha) y la CLI escribe el archivo.
async function planHttp(args: string[]): Promise<Plan> {
  const fuera: string[] = [];
  let entrada: Plan['entrada'] = 'nada';
  let salidaArchivo: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--cuerpo') {
      const v = args[++i];
      if (v === undefined || v === '') throw new ErrorCli('--cuerpo necesita un archivo o «-».', 2);
      if (v === '-') entrada = 'stdin';
      else {
        try {
          entrada = { bytes: await readFile(v) };
        } catch {
          throw new ErrorCli(`No se pudo leer el archivo ${v}.`);
        }
      }
      fuera.push('--cuerpo', '-');
    } else if (a === '--salida') {
      const v = args[++i];
      if (v === undefined || v === '' || v === '-') throw new ErrorCli('--salida necesita la ruta de un archivo.', 2);
      salidaArchivo = v;
      fuera.push('--salida');
    } else {
      fuera.push(a);
    }
  }
  return { args: fuera, entrada, ...(salidaArchivo !== undefined ? { salidaArchivo } : {}) };
}

export function mandar(s: Duplex, msg: object): boolean {
  if (s.destroyed || !s.writable) return true;
  return s.write(JSON.stringify(msg) + '\n');
}

export function mandarBytes(s: Duplex, b: Buffer): boolean {
  let ok = true;
  for (let i = 0; i < b.length; i += TROZO) ok = mandar(s, { t: 'entrada', d: b.subarray(i, i + TROZO).toString('base64') }) && ok;
  return ok;
}

// Retransmite la entrada al agente con contrapresion. Al terminar manda fin-entrada; nunca
// cierra el socket (el agente toma el cierre como abandono y aborta el uso).
function retransmitir(entrada: Readable, s: Duplex): () => void {
  let fin = false;
  const terminar = () => {
    if (fin) return;
    fin = true;
    mandar(s, { t: 'fin-entrada' });
  };
  const alDato = (d: Buffer | string) => {
    const b = typeof d === 'string' ? Buffer.from(d) : d;
    if (!mandarBytes(s, b) && !s.destroyed) {
      entrada.pause();
      s.once('drain', () => entrada.resume());
    }
  };
  entrada.on('data', alDato);
  entrada.once('end', terminar);
  entrada.once('error', terminar);
  entrada.resume();
  return () => {
    entrada.off('data', alDato);
    entrada.off('end', terminar);
    entrada.off('error', terminar);
    entrada.pause();
  };
}

function escribirEsperando(w: Writable, b: Buffer): Promise<void> | undefined {
  if (b.length === 0 || w.write(b)) return undefined;
  return new Promise<void>((r) => {
    const listo = () => {
      w.off('drain', listo);
      w.off('close', listo);
      w.off('error', listo);
      r();
    };
    w.on('drain', listo);
    w.on('close', listo);
    w.on('error', listo);
  });
}

// Con --salida, la primera linea («HTTP 200») va a la salida y el resto al archivo.
class SalidaArchivo {
  private fh: FileHandle | undefined;
  private estado: Buffer | undefined = Buffer.alloc(0);
  constructor(
    private readonly ruta: string,
    private readonly salida: Writable,
  ) {}
  async escribir(b: Buffer): Promise<void> {
    if (this.estado !== undefined) {
      const junto = Buffer.concat([this.estado, b]);
      const i = junto.indexOf(0x0a);
      if (i < 0) {
        this.estado = junto;
        return;
      }
      this.estado = undefined;
      await escribirEsperando(this.salida, junto.subarray(0, i + 1));
      b = junto.subarray(i + 1);
    }
    if (b.length === 0) return;
    await this.abrir();
    await this.fh!.write(b);
  }
  private async abrir(): Promise<void> {
    if (this.fh) return;
    try {
      this.fh = await open(this.ruta, 'w', 0o600);
    } catch {
      throw new ErrorCli(`No se pudo escribir el archivo ${this.ruta}.`);
    }
  }
  // al recibir el codigo: crea el archivo aunque el cuerpo venga vacio
  async terminar(exito: boolean): Promise<void> {
    if (this.estado !== undefined && this.estado.length > 0) await escribirEsperando(this.salida, this.estado);
    this.estado = undefined;
    if (exito) await this.abrir();
  }
  async cerrar(): Promise<void> {
    await this.fh?.close();
    this.fh = undefined;
  }
}

/** santo ssh|ssh-envoltura|mysql|mysqldump|http <alias> ...: habla con el agente y retransmite. */
export async function correrUso(uso: UsoTipo, argv: string[], io: IoCompleta, senal: AbortSignal): Promise<number> {
  const alias = validarAlias(argv[0], USOS[uso]);
  const crudos = argv.slice(1);
  const esTerminal = (io.entrada as { isTTY?: boolean }).isTTY === true;
  const plan: Plan =
    uso === 'http'
      ? await planHttp(crudos)
      : { args: crudos, entrada: retransmiteStdin(uso, crudos, esTerminal) ? 'stdin' : 'nada' };
  if (plan.entrada === 'stdin' && uso === 'http' && esTerminal) plan.entrada = 'nada';
  if (senal.aborted) return 130;

  const socket = rutaSocket();
  let s: Duplex;
  try {
    s = await abrirUso(socket, { op: 'usar', alias, uso, args: plan.args, origen: 'cli' });
  } catch {
    throw noConecta(socket);
  }
  // abrirUso no deja oyente de error: un error temprano tumbaria la CLI
  s.on('error', () => {});

  let interrumpido = false;
  const cortar = () => {
    interrumpido = true;
    s.destroy();
  };
  if (senal.aborted) cortar();
  else senal.addEventListener('abort', cortar, { once: true });

  let soltar: (() => void) | undefined;
  if (plan.entrada === 'stdin') soltar = retransmitir(io.entrada, s);
  else {
    if (typeof plan.entrada === 'object') mandarBytes(s, plan.entrada.bytes);
    mandar(s, { t: 'fin-entrada' });
  }

  const archivo = plan.salidaArchivo !== undefined ? new SalidaArchivo(plan.salidaArchivo, io.salida) : undefined;
  let codigo: number | undefined;
  try {
    for await (const m of lineas(s)) {
      const msg = m as Mensaje;
      if (msg.t === 'salida') {
        const b = Buffer.from(msg.d, 'base64');
        if (archivo) await archivo.escribir(b);
        else await escribirEsperando(io.salida, b);
      } else if (msg.t === 'error') {
        await escribirEsperando(io.error, Buffer.from(msg.d, 'base64'));
      } else if (msg.t === 'esperando') {
        linea(io.error, ESPERANDO_TELEFONO);
      } else if (msg.t === 'codigo') {
        codigo = msg.n;
        break;
      } else if (msg.t === 'respuesta') {
        if (msg.ok) codigo = 0;
        else {
          linea(io.error, msg.mensaje);
          codigo = 1;
        }
        break;
      }
    }
    if (archivo && codigo !== undefined) await archivo.terminar(codigo === 0);
  } catch (e) {
    if (e instanceof ErrorCli) {
      s.destroy();
      throw e;
    }
    // el socket se corto: por Ctrl+C o porque el agente se fue
  } finally {
    senal.removeEventListener('abort', cortar);
    soltar?.();
    s.destroy();
    await archivo?.cerrar();
  }
  if (interrumpido) return 130;
  if (codigo === undefined) {
    linea(io.error, 'Se perdió la conexión con el agente.');
    return 1;
  }
  return codigo;
}
