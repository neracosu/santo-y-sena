// Rutas HTTP de S para los archivos adjuntos: E pregunta su tope, declara un archivo sobre una invitacion suya, sube
// los trozos cifrados y consulta cuales llegaron. Todas van firmadas con IK_E. Nunca registra cuerpos.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { leerCuerpo, objetoJson, Ritmo } from './comun.js';
import { ErrorEnlaces, type Enlaces, type PlanArchivos, type TopesArchivos } from './enlaces.js';
import { fallo, responder } from './rutas-enlaces.js';

/** Un trozo cifrado entero: 256 KiB mas la etiqueta. */
const TOPE_TROZO = 262_160;
const TOPE_DECLARACION = 2048;
/** Decimal, sin ceros a la izquierda, hasta 6 digitos. */
const RE_N = /^(?:0|[1-9][0-9]{0,5})$/;

/** Firma de E sobre la peticion. `memoria` es donde se recuerda como usada: `t` para los trozos, `e` para lo demas. */
export type FirmaDeE = (
  req: IncomingMessage, ikE: string, metodo: string, ruta: string, cuerpo: Buffer, recordar?: boolean, memoria?: 'e' | 't',
) => boolean;

export interface OpcionesRutasArchivos {
  almacen: Enlaces;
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
  purgar(): void;
}

export function crearRutasArchivos(o: OpcionesRutasArchivos): RutasArchivos {
  const { almacen, reloj } = o;
  const declaraciones = new Ritmo(o.topes.porIpHora, 3_600_000);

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
    almacen.declararArchivo(id, d, { claveIp: ip, plan, vetado: false });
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
    purgar() {
      declaraciones.limpiar(reloj());
    },
  };
}
