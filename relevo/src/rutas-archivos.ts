// Rutas HTTP de S para los archivos adjuntos. E pregunta su tope, declara un archivo sobre una invitacion suya, sube
// los trozos cifrados y consulta cuales llegaron, todo firmado con IK_E. R, con el testigo de su solicitud y solo si
// ya fue aprobada, baja los trozos y puede denunciar el enlace. Nunca registra cuerpos.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { leerCuerpo, objetoJson, Ritmo } from './comun.js';
import { ErrorEnlaces, type Enlaces, type PlanArchivos, type TopesArchivos } from './enlaces.js';
import { fallo, responder } from './rutas-enlaces.js';
import { Denuncias, Vetos } from './vetos.js';

/** Un trozo cifrado entero: 256 KiB mas la etiqueta. */
const TOPE_TROZO = 262_160;
const TOPE_DECLARACION = 2048;
const TOPE_DENUNCIA = 2048;
const MAX_MOTIVO = 500;
const DENUNCIAS_POR_IP_HORA = 5;
/** Decimal, sin ceros a la izquierda, hasta 6 digitos. */
const RE_N = /^(?:0|[1-9][0-9]{0,5})$/;
/** El motivo lo lee el operador en su terminal: sin controles, saltos de linea ni cambios de direccion del texto. */
const RE_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu;

/** Firma de E sobre la peticion. `memoria` es donde se recuerda como usada: `t` para los trozos, `e` para lo demas. */
export type FirmaDeE = (
  req: IncomingMessage, ikE: string, metodo: string, ruta: string, cuerpo: Buffer, recordar?: boolean, memoria?: 'e' | 't',
) => boolean;

export interface OpcionesRutasArchivos {
  almacen: Enlaces;
  /** La carpeta del archivo de enlaces: ahi van denuncias.json y vetos.json. */
  dir: string;
  firmaDeE: FirmaDeE;
  /** Clave de los limites por IP de quien pide. */
  claveIp: (req: IncomingMessage) => string;
  reloj: () => number;
  topes: TopesArchivos;
  /** Lo que una extension le concede a ese emisor; null: los topes sin cuenta. */
  plan: (ikE: string) => PlanArchivos | null;
}

export interface RutasArchivos {
  /** GET /api/enlaces/emisor/<ik_e>/archivos, con la forma de `ikE` ya comprobada. */
  topeVigente(req: IncomingMessage, res: ServerResponse, ruta: string, ikE: string): void;
  /** /api/enlaces/<id>/archivo y lo que cuelga de ahi; `resto` son los segmentos que siguen a `archivo`. */
  manejar(req: IncomingMessage, res: ServerResponse, metodo: string, ruta: string, id: string, resto: string[]): Promise<void>;
  /** GET …/solicitud/<testigo>/archivo/<n>, con la forma de `id` y `testigo` ya comprobada. */
  bajar(res: ServerResponse, id: string, testigo: string, n: string): void;
  /** POST …/solicitud/<testigo>/denuncia, con la forma de `id` y `testigo` ya comprobada. */
  denunciar(req: IncomingMessage, res: ServerResponse, id: string, testigo: string): Promise<void>;
  purgar(): void;
}

export function crearRutasArchivos(o: OpcionesRutasArchivos): RutasArchivos {
  const { almacen, reloj } = o;
  const declaraciones = new Ritmo(o.topes.porIpHora, 3_600_000);
  const denunciasPorIp = new Ritmo(DENUNCIAS_POR_IP_HORA, 3_600_000);
  const denuncias = new Denuncias(join(o.dir, 'denuncias.json'), reloj);
  const vetos = new Vetos(join(o.dir, 'vetos.json'), reloj);

  /** El IK_E de esa invitacion si firmo esta peticion; si no, `vencida`: igual que un id que no existe. */
  const duenoDe = (req: IncomingMessage, metodo: string, ruta: string, id: string, cuerpo: Buffer, memoria: 'e' | 't' = 'e'): string => {
    const ikE = almacen.emisorDe(id);
    if (ikE === undefined || !o.firmaDeE(req, ikE, metodo, ruta, cuerpo, true, memoria)) throw new ErrorEnlaces('vencida');
    return ikE;
  };

  /** {version, id, trozos, bytes}; si esas medidas salen de algun archivo lo decide el almacen. */
  const leerDeclaracion = (cuerpo: Buffer, id: string): { trozos: number; bytes: number } => {
    let j: Record<string, unknown>;
    try {
      j = objetoJson(cuerpo);
    } catch {
      throw new ErrorEnlaces('invalido');
    }
    const { trozos, bytes } = j;
    if (j.version !== 1 || j.id !== id || typeof trozos !== 'number' || typeof bytes !== 'number') throw new ErrorEnlaces('invalido');
    return { trozos, bytes };
  };

  const declarar = async (req: IncomingMessage, res: ServerResponse, ruta: string, id: string): Promise<void> => {
    const cuerpo = await leerCuerpo(req, TOPE_DECLARACION);
    const ikE = duenoDe(req, 'POST', ruta, id, cuerpo);
    const d = leerDeclaracion(cuerpo, id);
    const plan = o.plan(ikE);
    const ip = o.claveIp(req);
    const ahora = reloj();
    if (!plan && !declaraciones.puede(ip, ahora)) return fallo(res, 'limite', 'Demasiados archivos desde tu conexión; espera una hora.');
    vetos.recargar();
    const vetado = vetos.vetado({ ikE, red: almacen.marcaDeIp(ip), cuenta: plan?.cuenta ?? null });
    almacen.declararArchivo(id, d, { claveIp: ip, plan, vetado });
    if (!plan) declaraciones.contar(ip, ahora);
    responder(res, 201, { version: 1, id });
  };

  const consultar = (req: IncomingMessage, res: ServerResponse, ruta: string, id: string): void => {
    duenoDe(req, 'GET', ruta, id, Buffer.alloc(0));
    const a = almacen.archivoDe(id);
    if (!a) return fallo(res, 'vencida');
    responder(res, 200, { version: 1, id, trozos: a.trozos, bytes: a.bytes, completo: a.completo, tiene: a.tiene });
  };

  const subir = async (req: IncomingMessage, res: ServerResponse, ruta: string, id: string, n: number): Promise<void> => {
    const datos = await leerCuerpo(req, TOPE_TROZO);
    duenoDe(req, 'PUT', ruta, id, datos, 't');
    responder(res, 200, { version: 1, id, faltan: almacen.guardarTrozo(id, n, datos).faltan });
  };

  /** {version, id, motivo?}: el motivo, sin caracteres de control. */
  const leerMotivo = (cuerpo: Buffer, id: string): string => {
    let j: Record<string, unknown>;
    try {
      j = objetoJson(cuerpo);
    } catch {
      throw new ErrorEnlaces('invalido');
    }
    const { motivo = '' } = j;
    if (j.version !== 1 || j.id !== id || typeof motivo !== 'string' || motivo.length > MAX_MOTIVO) throw new ErrorEnlaces('invalido');
    return motivo.replace(RE_CONTROL, '');
  };

  return {
    topeVigente(req, res, ruta, ikE) {
      // sin recordar la firma: de un emisor que S no conoce no se guarda nada
      if (!o.firmaDeE(req, ikE, 'GET', ruta, Buffer.alloc(0), false)) return fallo(res, 'vencida');
      const plan = o.plan(ikE);
      responder(res, 200, { version: 1, tope: almacen.topeArchivo(plan), con_plan: plan !== null });
    },
    async manejar(req, res, metodo, ruta, id, resto) {
      const noPermitido = () => responder(res, 405, { error: 'Método no permitido.' });
      if (resto.length === 0) {
        if (metodo === 'POST') return declarar(req, res, ruta, id);
        return metodo === 'GET' ? consultar(req, res, ruta, id) : noPermitido();
      }
      if (resto.length > 1 || !RE_N.test(resto[0]!)) return responder(res, 404, { error: 'No encontrado.' });
      return metodo === 'PUT' ? subir(req, res, ruta, id, Number(resto[0])) : noPermitido();
    },
    bajar(res, id, testigo, n) {
      if (!RE_N.test(n)) return responder(res, 404, { error: 'No encontrado.' });
      const datos = almacen.trozoPara(id, testigo, Number(n));
      res.writeHead(200, {
        'content-type': 'application/octet-stream', 'content-length': datos.length, 'content-disposition': 'attachment',
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      });
      res.end(datos);
    },
    async denunciar(req, res, id, testigo) {
      const motivo = leerMotivo(await leerCuerpo(req, TOPE_DENUNCIA), id);
      const ip = o.claveIp(req);
      // solo se llama con una denuncia que vale y es la primera: ni repetirla ni un testigo malo gastan el cupo
      almacen.denunciar(id, testigo, (d) => {
        const ahora = reloj();
        if (!denunciasPorIp.puede(ip, ahora)) throw new ErrorEnlaces('limite');
        const fila = denuncias.anotar({ id, ik_e: d.ikE, cuenta: d.cuenta, red: d.red, motivo });
        denunciasPorIp.contar(ip, ahora);
        // sin fila, el registro esta lleno o no se pudo leer: a R se le responde igual
        if (fila) console.error('relevo: denuncia', fila.n, id);
      });
      responder(res, 204);
    },
    purgar() {
      declaraciones.limpiar(reloj());
      denunciasPorIp.limpiar(reloj());
      // lo que falle en el disco se reintenta en la siguiente vuelta, sin frenar lo demas
      const intentar = (f: () => void): void => {
        try {
          f();
        } catch (e) {
          console.error(`relevo: la purga de los archivos adjuntos no pudo terminar (${(e as NodeJS.ErrnoException).code ?? 'error'}); se reintenta`);
        }
      };
      vetos.recargar();
      for (const id of vetos.porBorrar()) intentar(() => almacen.quitarArchivo(id));
      intentar(() => denuncias.purgar());
    },
  };
}
