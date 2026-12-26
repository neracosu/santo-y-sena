// Extensiones del relevo: modulos aparte que atienden las rutas bajo /api/equipos/ (y solo esas). El relevo les
// presta lo que ya tiene (reloj, limites, lectura del cuerpo, respuestas, verificacion de x-santo-firma, esperas
// largas) y, si ofrece enlaces, una puerta minima a su almacen para los aprobadores de respaldo. Sin extensiones
// el relevo se comporta exactamente igual que antes.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ErrorMensaje } from '@santo-y-sena/nucleo/enlaces';
import { b64u, sha256 } from '@santo-y-sena/nucleo/primitivas';
import { bytesFirmados, firmaValida, leerCabecera, Usadas, VENTANA_MS } from './auth.js';
import { Excede, leerCuerpo, objetoJson, Ritmo } from './comun.js';
import { ErrorEnlaces, type ItemEmisor, type PlanArchivos, type RegistroServido } from './enlaces.js';
import { Esperas, fallo, responder, type Codigo } from './rutas-enlaces.js';

export type { ItemEmisor, PlanArchivos, RegistroServido } from './enlaces.js';
export type { Ritmo } from './comun.js';
export type CodigoError = Codigo;

/**
 * Lo que una extension puede hacer con los enlaces. Las reglas de 7 y 14 (una sola solicitud, el orden de los
 * pasos, el contador de fallos, una sola aprobacion) las sigue aplicando el almacen del relevo: la extension solo
 * decide QUIEN puede llamar (para un respaldo: que exista su custodia). Los errores salen como ErrorEnlaces o
 * ErrorMensaje; si la extension los deja pasar, el relevo responde con la forma de 14.1.
 */
export interface EnlacesParaExtensiones {
  /** IK_E de una invitacion que existe y no vencio. */
  emisorDe(id: string): string | undefined;
  /** Estado de una invitacion viva, como lo ve su emisor. */
  item(id: string): ItemEmisor | undefined;
  /** El registro como se le sirve a R; lanza `vencida` si ya no hay cifrado. */
  registro(id: string): RegistroServido;
  /** El `reto` (con `compromiso`, 14.3) de un respaldo. `cuerpo` es el JSON ya leido. */
  reto(id: string, ikB: string, cuerpo: Record<string, unknown>): void;
  /** La `aprobacion-respaldo` de ese respaldo: se guarda solo si su delegacion es de ese IK_E, ese id y ese IK_B. */
  aprobacion(id: string, ikB: string, cuerpo: Record<string, unknown>): void;
  /** El `rechazo` de un respaldo: cuenta en el mismo contador de la invitacion. Devuelve los fallos. */
  rechazo(id: string, ikB: string, cuerpo: Record<string, unknown>): number;
  /** Avisa despues de cada cambio ya guardado de una invitacion (tambien cuando se borra o vence). */
  alCambiar(f: (ikE: string, id: string) => void): void;
}

export interface ServiciosExtension {
  reloj(): number;
  /** Un contador por clave en ventana movil; el relevo lo limpia en su purga. */
  ritmo(tope: number, ventanaMs: number): Ritmo;
  /** Lanza si el cuerpo pasa de `tope` bytes (el relevo responde `grande`). */
  leerCuerpo(req: IncomingMessage, tope: number): Promise<Buffer>;
  objetoJson(cuerpo: Buffer): Record<string, unknown>;
  json(res: ServerResponse, estado: number, obj?: unknown): void;
  /** Un error con la forma y los textos de 14.1. */
  error(res: ServerResponse, codigo: CodigoError, texto?: string): void;
  /**
   * x-santo-firma Ed25519 de `ik` (base64url) sobre ese metodo, ruta y cuerpo, dentro de la ventana. Con
   * `recordar` (por omision) la firma queda usada y no vale otra vez; con `false` solo se verifica.
   */
  firma(req: IncomingMessage, ik: string, metodo: string, ruta: string, cuerpo: Buffer, recordar?: boolean): boolean;
  /** Espera larga con los topes del relevo; false si la conexion se cerro. */
  esperar(clave: string, ms: number, res: ServerResponse, listo: () => boolean): Promise<boolean>;
  despertar(clave: string): void;
  /** Solo si el relevo ofrece enlaces. */
  enlaces?: EnlacesParaExtensiones;
}

/** Lo de una peticion, ya resuelto por el relevo, mas los servicios. */
export interface ContextoExtension extends ServiciosExtension {
  metodo: string;
  /** Sin la consulta. */
  ruta: string;
  query: string;
  ip: string;
  /** Clave de los limites por IP (una IPv6 cuenta por su /64). */
  claveIp: string;
}

/** Devuelve true si atendio la peticion; false deja que el relevo responda 404. */
export type ManejadorExtension = (req: IncomingMessage, res: ServerResponse, contexto: ContextoExtension) => Promise<boolean>;

export interface Extension {
  manejar: ManejadorExtension;
  /**
   * Los topes de archivos adjuntos que esta extension le concede a un emisor, o null si no le toca ninguno. `usado`
   * dice cuantos bytes vivos lleva ya una cuenta. Se pregunta al consultar el tope y al declarar un archivo, nunca
   * despues. Responde en el momento (no una promesa); si lanza, cuenta como null.
   */
  planArchivos?(ikE: string, usado: (cuenta: string) => number): PlanArchivos | null;
  /** Una vez, al crear el relevo. */
  iniciar?(servicios: ServiciosExtension): void;
  /** En cada purga del relevo (cada minuto). */
  purgar?(): void;
  cerrar?(): void;
}

/** Lo que recibe `crearExtension` de un modulo cargado por RELEVO_EXTENSIONES. */
export interface OpcionesExtension {
  env: Record<string, string | undefined>;
}

export interface Extensiones {
  /** true si alguna extension atendio la peticion. */
  manejar(req: IncomingMessage, res: ServerResponse, p: { metodo: string; ruta: string; query: string; ip: string; claveIp: string }): Promise<boolean>;
  /** El plan de la primera extension que conceda uno, en orden; null si ninguna. */
  planArchivos(ikE: string, usado: (cuenta: string) => number): PlanArchivos | null;
  purgar(): void;
  cerrar(): void;
}

/** true para /api/equipos y todo lo que cuelga de ahi. */
export function esRutaDeExtension(ruta: string): boolean {
  return ruta === '/api/equipos' || ruta.startsWith('/api/equipos/');
}

// Un plan sin forma (un tope que no es numero, una promesa) dejaria pasar cualquier tamano: no cuenta como plan.
function planValido(x: unknown): x is PlanArchivos {
  const p = x as Partial<PlanArchivos> | null | undefined;
  const entero = (x: unknown): boolean => Number.isSafeInteger(x) && (x as number) >= 0;
  return typeof p === 'object' && p !== null && typeof p.cuenta === 'string' && entero(p.tope) && entero(p.cupo);
}

export function crearExtensiones(lista: Extension[], o: { reloj: () => number; enlaces?: EnlacesParaExtensiones }): Extensiones {
  const usadas = new Usadas();
  const esperas = new Esperas();
  const ritmos: Ritmo[] = [];
  const servicios: ServiciosExtension = {
    reloj: o.reloj,
    ritmo(tope, ventanaMs) {
      const r = new Ritmo(tope, ventanaMs);
      ritmos.push(r);
      return r;
    },
    leerCuerpo,
    objetoJson,
    json: responder,
    error: fallo,
    firma(req, ik, metodo, ruta, cuerpo, recordar = true) {
      const f = leerCabecera(req.headers['x-santo-firma'] as string | undefined);
      const ahora = o.reloj();
      if (!f || Math.abs(ahora - f.ts) > VENTANA_MS || !firmaValida('ed25519', ik, f, metodo, ruta, cuerpo)) return false;
      return !recordar || usadas.usar(`x:${ik}`, b64u(sha256(bytesFirmados(metodo, ruta, f.ts, cuerpo))), ahora);
    },
    esperar: (clave, ms, res, listo) => esperas.esperar(clave, ms, res, listo),
    despertar: (clave) => esperas.despertar(clave),
    ...(o.enlaces ? { enlaces: o.enlaces } : {}),
  };
  for (const e of lista) e.iniciar?.(servicios);

  return {
    async manejar(req, res, p) {
      const contexto: ContextoExtension = { ...servicios, ...p };
      try {
        for (const e of lista) if (await e.manejar(req, res, contexto)) return true;
      } catch (e) {
        if (e instanceof ErrorEnlaces) fallo(res, e.codigo);
        else if (e instanceof ErrorMensaje) fallo(res, 'invalido');
        else if (e instanceof Excede) fallo(res, 'grande');
        else throw e;
        return true;
      }
      return false;
    },
    planArchivos(ikE, usado) {
      for (const e of lista) {
        try {
          const p: unknown = e.planArchivos?.(ikE, usado);
          if (typeof (p as PromiseLike<unknown> | null | undefined)?.then === 'function') {
            // se descarta, pero atendida: un rechazo suelto terminaria el proceso
            Promise.resolve(p).catch(() => {});
            continue;
          }
          if (planValido(p)) return p;
        } catch {
          // no opina: se pregunta a la siguiente
        }
      }
      return null;
    },
    purgar() {
      const ahora = o.reloj();
      usadas.limpiar(ahora);
      for (const r of ritmos) r.limpiar(ahora);
      for (const e of lista) {
        try {
          e.purgar?.();
        } catch {
          // se reintenta en la siguiente vuelta
        }
      }
    },
    cerrar() {
      esperas.despertarTodas();
      for (const e of lista) e.cerrar?.();
    },
  };
}
