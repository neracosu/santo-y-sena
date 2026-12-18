// La puerta como cliente del agente (spec 13.7): un socket propio del agente que habla NDJSON, una conexion por
// pedido salvo `puerta.escuchar`. La puerta no importa nada de local/ (su build tiene rootDir propio): los tipos del
// pedido y de la respuesta van aqui, copiados de local/src/protocolo.ts y local/src/puerta/socket.ts.
import { connect, type Socket } from 'node:net';
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';
import type { Clave } from './tipos.js';

/** Tope de una linea NDJSON (como el del agente). */
export const TOPE_LINEA = 1024 * 1024;
/** Espera de un pedido corriente. */
export const ESPERA_PEDIDO_MS = 15_000;
/** `puerta.ruta` espera la aprobacion del dueño (el agente espera lo que vive la solicitud). */
export const ESPERA_RUTA_MS = 90_000;
/** Reconexion de `escuchar`: 1 s, doblando hasta 30 s. */
export const RECONEXION_MIN_MS = 1_000;
export const RECONEXION_MAX_MS = 30_000;

/** Motivo de un fallo de transporte: no se pudo hablar con el agente. */
export const SIN_AUTORIDAD = 'sin-autoridad';
/** Motivo de un rechazo sin motivo fijo (el agente dijo «Pedido inválido» u otro texto). */
export const INVALIDO = 'invalido';

/** Asercion WebAuthn del miembro, en base64url sin relleno (13.5). */
export type AsercionPuerta = { credId: string; authenticatorData: string; clientDataJSON: string; firma: string };

export type ParaTelefono = {
  persona: string; sistema: string | null; idSistema: string | null; desde: string; creada: number; vence: number;
  opciones: number[] | null;
};
export type ResultadoEntradaPuerta = {
  idPersona: string; nombre: string; tope: number; sistemas: Array<{ id: string; nombre: string }>; vf: string;
};

export type ClaseAviso = 'ritmo' | 'clave-cambiada' | 'entrada-fallida' | 'salud';
export type FiltroRegistro = { persona?: string; sistema?: string; limite: number };

/** Eventos de `puerta.escuchar` (13.7). El `n` es una cadena al azar (16 caracteres base64url). */
export type EventoPuerta =
  | { t: 'config' }
  | { t: 'cortar'; idPersona: string; idSistema?: string }
  | { t: 'bloqueada' }
  | { t: 'registro'; n: string; filtro: FiltroRegistro }
  | { t: 'campos'; n: string; inicio: string }
  | { t: 'probar'; n: string; idSistema: string };

/**
 * `puerta.vigentes` (13.7): quien sigue adentro, solo ids. `personas` es null con la boveda bloqueada (solo se saben
 * las cortadas, que viven fuera de ella); `todas` si cortadas.json no se pudo leer (todos cortados).
 */
export type Vigentes = {
  personas: Array<{ id: string; sistemas: string[]; cortada: boolean }> | null;
  cortadas: string[];
  todas: boolean;
};

/** Pedidos del socket de la puerta: copia de `PedidoPuerta` de local/src/protocolo.ts, con los que este no trae. */
export type PedidoPuerta =
  | { op: 'puerta.hola'; dominio: string }
  | { op: 'puerta.sistemas' }
  | { op: 'puerta.entrada.crear'; modo: 'qr' | 'telefono'; idSistema: string | null; ip: string; navegador: string }
  | { op: 'puerta.entrada.abrir'; id: string; credId: string }
  | { op: 'puerta.entrada.aprobar'; id: string; asercion: AsercionPuerta; elegido: number | null; host?: string; ip?: string }
  | { op: 'puerta.vale'; idEntrada: string; idSistema: string | null; host: string; ip: string }
  | { op: 'puerta.alta'; inv: string; enc: string; ct: string }
  | { op: 'puerta.alta-estado'; inv: string }
  | { op: 'puerta.clave'; idSistema: string; idPersona: string }
  | { op: 'puerta.clave'; idSistema: string; n: string }
  | { op: 'puerta.ruta'; idPersona: string; idSistema: string; metodo: string; ruta: string; clase: 'sensible' | 'descarga' }
  | { op: 'puerta.aviso'; clase: ClaseAviso; idPersona?: string; idSistema?: string }
  | { op: 'puerta.resultado'; n: string; datos: unknown }
  | { op: 'puerta.escuchar' }
  | { op: 'puerta.vigentes' };

export type RespuestaAgente =
  | { t: 'respuesta'; ok: true; datos?: unknown }
  | { t: 'respuesta'; ok: false; mensaje: string; motivo?: string };

/** Un rechazo del agente (con su motivo fijo de 13.5 a 13.7) o un fallo al hablar con el (`sin-autoridad`). */
export class ErrorAutoridad extends Error {
  constructor(readonly motivo: string) {
    // el mensaje es el motivo: nunca un texto del agente
    super(motivo);
    this.name = 'ErrorAutoridad';
  }
}

/** Lo que la puerta necesita del agente; las pruebas usan test/fijos/agente-falso.ts. */
export interface Autoridad {
  hola(dominio: string): Promise<{ pkVales: Uint8Array; abierta: boolean }>;
  /** lanza ErrorAutoridad('boveda') con la boveda bloqueada */
  sistemas(): Promise<SistemaGuardado[]>;
  /** la clave de un sistema para una persona con una entrada viva; motivos `boveda`, `jornada`, `sin-acceso` */
  clave(idSistema: string, idPersona: string): Promise<Clave>;
  /** la clave para una prueba de entrada, con el `n` de un evento `probar` pendiente (un solo uso) */
  claveDePrueba(idSistema: string, n: string): Promise<Clave>;
  /** true tras la aprobacion del dueño, o el motivo (`rechazada`, `sin-respuesta`, `boveda`, `sin-autoridad`) */
  ruta(idPersona: string, idSistema: string, metodo: string, ruta: string, clase: 'sensible' | 'descarga'): Promise<true | string>;
  /** sin esperar respuesta; un fallo se pierde */
  aviso(clase: ClaseAviso, idPersona?: string, idSistema?: string): void;
  entrada: {
    crear(p: { modo: 'qr' | 'telefono'; idSistema: string | null; ip: string; navegador: string }): Promise<{ id: string; creada: number; vence: number }>;
    abrir(id: string, credId: string): Promise<{ paraTelefono: ParaTelefono; numero: number | null }>;
    aprobar(id: string, asercion: AsercionPuerta, elegido: number | null, host?: string, ip?: string): Promise<ResultadoEntradaPuerta>;
  };
  /** true o el motivo */
  alta(m: { inv: string; enc: string; ct: string }): Promise<true | string>;
  altaEstado(inv: string): Promise<string>;
  /** idSistema null o '' = portal */
  vale(idEntrada: string, idSistema: string | null, host: string, ip: string): Promise<string>;
  /**
   * Flujo de eventos; reconecta solo (1 s doblando hasta 30 s). `alConectar` corre en cada conexion nueva
   * (la primera y cada reconexion): quien escucha vuelve a pedir `hola` y `sistemas` ahi.
   */
  escuchar(alEvento: (e: EventoPuerta) => void, alConectar?: () => void): { cerrar(): void };
  resultado(n: string, datos: unknown): Promise<void>;
  /** quien sigue adentro (para los cortes que se perdieron sin escucha) */
  vigentes(): Promise<Vigentes>;
}

// ---- cliente NDJSON ----

/** Parte un flujo en lineas JSON; una linea de mas de TOPE_LINEA corta el socket. */
export function lectorDeLineas(s: Socket, alMensaje: (m: unknown) => void, alMalo: () => void): void {
  let pendiente: Buffer = Buffer.alloc(0);
  s.on('data', (t: Buffer) => {
    pendiente = pendiente.length === 0 ? t : Buffer.concat([pendiente, t]);
    let i: number;
    while ((i = pendiente.indexOf(0x0a)) >= 0) {
      const linea = pendiente.subarray(0, i);
      pendiente = pendiente.subarray(i + 1);
      if (linea.length > TOPE_LINEA) return void (s.destroy(), alMalo());
      if (linea.length === 0) continue;
      let m: unknown;
      try {
        m = JSON.parse(linea.toString('utf8'));
      } catch {
        s.destroy();
        return alMalo();
      }
      alMensaje(m);
      if (s.destroyed) return;
    }
    if (pendiente.length > TOPE_LINEA) {
      s.destroy();
      alMalo();
    }
  });
}

// Una conexion por pedido: manda la linea y espera la primera `respuesta`.
function pedirPor(ruta: string, p: PedidoPuerta, esperaMs: number): Promise<RespuestaAgente> {
  return new Promise((resolver, rechazar) => {
    let listo = false;
    const fin = (f: () => void): void => {
      if (listo) return;
      listo = true;
      clearTimeout(reloj);
      s.destroy();
      f();
    };
    const caido = (): void => fin(() => rechazar(new ErrorAutoridad(SIN_AUTORIDAD)));
    const reloj = setTimeout(caido, esperaMs);
    reloj.unref();
    const s = connect(ruta);
    s.on('error', caido);
    s.on('close', caido);
    s.once('connect', () => s.write(JSON.stringify(p) + '\n'));
    lectorDeLineas(
      s,
      (m) => {
        if (typeof m === 'object' && m !== null && (m as { t?: unknown }).t === 'respuesta') fin(() => resolver(m as RespuestaAgente));
      },
      caido,
    );
  });
}

const esObjeto = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// datos de una respuesta buena, o lanza ErrorAutoridad con el motivo
function datosDe(r: RespuestaAgente): Record<string, unknown> {
  if (!r.ok) throw new ErrorAutoridad(typeof r.motivo === 'string' && /^[a-z-]{1,32}$/.test(r.motivo) ? r.motivo : INVALIDO);
  return esObjeto(r.datos) ? r.datos : {};
}

function claveDe(d: Record<string, unknown>): Clave {
  if (typeof d.usuario !== 'string' || typeof d.clave !== 'string') throw new ErrorAutoridad(INVALIDO);
  return d.totp !== undefined
    ? { usuario: d.usuario, clave: d.clave, ...(typeof d.totp === 'string' ? { totp: d.totp } : {}) }
    : { usuario: d.usuario, clave: d.clave };
}

function deB64u(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new ErrorAutoridad(INVALIDO);
  return new Uint8Array(Buffer.from(s, 'base64url'));
}

const esEvento = (m: unknown): m is EventoPuerta => {
  if (!esObjeto(m)) return false;
  switch (m.t) {
    case 'config':
    case 'bloqueada':
      return true;
    case 'cortar':
      return typeof m.idPersona === 'string' && (m.idSistema === undefined || typeof m.idSistema === 'string');
    case 'registro':
      return typeof m.n === 'string' && esObjeto(m.filtro);
    case 'campos':
      return typeof m.n === 'string' && typeof m.inicio === 'string';
    case 'probar':
      return typeof m.n === 'string' && typeof m.idSistema === 'string';
    default:
      return false;
  }
};

export interface OpcionesSocket {
  esperaMs?: number; // pedidos corrientes (15 s)
  esperaRutaMs?: number; // puerta.ruta (90 s)
  reconexionMinMs?: number; // 1 s
  reconexionMaxMs?: number; // 30 s
}

/** La autoridad por el socket de la puerta del agente (/run/santo/puerta.sock en produccion). */
export function autoridadPorSocket(ruta: string, o: OpcionesSocket = {}): Autoridad {
  const espera = o.esperaMs ?? ESPERA_PEDIDO_MS;
  const pedir = (p: PedidoPuerta, ms = espera): Promise<RespuestaAgente> => pedirPor(ruta, p, ms);
  const pedirDatos = async (p: PedidoPuerta, ms?: number): Promise<Record<string, unknown>> => datosDe(await pedir(p, ms));
  // true o el motivo, sin lanzar
  const siONo = async (p: PedidoPuerta, ms?: number): Promise<true | string> => {
    try {
      datosDe(await pedir(p, ms));
      return true;
    } catch (e) {
      return e instanceof ErrorAutoridad ? e.motivo : SIN_AUTORIDAD;
    }
  };

  return {
    async hola(dominio) {
      const d = await pedirDatos({ op: 'puerta.hola', dominio });
      if (typeof d.pkVales !== 'string') throw new ErrorAutoridad(INVALIDO);
      const pkVales = deB64u(d.pkVales);
      if (pkVales.length !== 32) throw new ErrorAutoridad(INVALIDO);
      return { pkVales, abierta: d.abierta === true };
    },
    async sistemas() {
      const d = await pedirDatos({ op: 'puerta.sistemas' });
      if (!Array.isArray(d.sistemas)) throw new ErrorAutoridad(INVALIDO);
      return d.sistemas as SistemaGuardado[];
    },
    async clave(idSistema, idPersona) {
      return claveDe(await pedirDatos({ op: 'puerta.clave', idSistema, idPersona }));
    },
    async claveDePrueba(idSistema, n) {
      return claveDe(await pedirDatos({ op: 'puerta.clave', idSistema, n }));
    },
    ruta(idPersona, idSistema, metodo, r, clase) {
      return siONo({ op: 'puerta.ruta', idPersona, idSistema, metodo, ruta: r, clase }, o.esperaRutaMs ?? ESPERA_RUTA_MS);
    },
    aviso(clase, idPersona, idSistema) {
      void pedir({
        op: 'puerta.aviso', clase, ...(idPersona !== undefined ? { idPersona } : {}), ...(idSistema !== undefined ? { idSistema } : {}),
      }).catch(() => undefined);
    },
    entrada: {
      async crear(p) {
        const d = await pedirDatos({ op: 'puerta.entrada.crear', ...p });
        if (typeof d.id !== 'string' || typeof d.creada !== 'number' || typeof d.vence !== 'number') throw new ErrorAutoridad(INVALIDO);
        return { id: d.id, creada: d.creada, vence: d.vence };
      },
      async abrir(id, credId) {
        const d = await pedirDatos({ op: 'puerta.entrada.abrir', id, credId });
        if (!esObjeto(d.paraTelefono) || (d.numero !== null && typeof d.numero !== 'number')) throw new ErrorAutoridad(INVALIDO);
        return { paraTelefono: d.paraTelefono as ParaTelefono, numero: d.numero as number | null };
      },
      async aprobar(id, asercion, elegido, host, ip) {
        const d = await pedirDatos({
          op: 'puerta.entrada.aprobar', id, asercion, elegido, ...(host !== undefined ? { host } : {}), ...(ip !== undefined ? { ip } : {}),
        });
        if (typeof d.idPersona !== 'string' || typeof d.vf !== 'string' || typeof d.tope !== 'number') throw new ErrorAutoridad(INVALIDO);
        return d as unknown as ResultadoEntradaPuerta;
      },
    },
    alta(m) {
      return siONo({ op: 'puerta.alta', ...m });
    },
    async altaEstado(inv) {
      const d = await pedirDatos({ op: 'puerta.alta-estado', inv });
      if (typeof d.estado !== 'string') throw new ErrorAutoridad(INVALIDO);
      return d.estado;
    },
    async vale(idEntrada, idSistema, host, ip) {
      const d = await pedirDatos({ op: 'puerta.vale', idEntrada, idSistema, host, ip });
      if (typeof d.vf !== 'string') throw new ErrorAutoridad(INVALIDO);
      return d.vf;
    },
    escuchar(alEvento, alConectar) {
      const min = o.reconexionMinMs ?? RECONEXION_MIN_MS;
      const max = o.reconexionMaxMs ?? RECONEXION_MAX_MS;
      let cerrada = false;
      let actual: Socket | null = null;
      let espera = min;
      let reloj: NodeJS.Timeout | null = null;
      const reintentar = (): void => {
        if (cerrada || reloj) return;
        reloj = setTimeout(() => {
          reloj = null;
          abrir();
        }, espera);
        reloj.unref();
        espera = Math.min(espera * 2, max);
      };
      const abrir = (): void => {
        if (cerrada) return;
        const s = connect(ruta);
        actual = s;
        s.on('error', () => undefined);
        s.once('close', () => {
          if (actual === s) actual = null;
          reintentar();
        });
        s.once('connect', () => {
          s.write(JSON.stringify({ op: 'puerta.escuchar' }) + '\n');
          // el agente no manda acuse: conectar basta para dar la escucha por viva
          espera = min;
          try {
            alConectar?.();
          } catch {
            // el oyente es de otro
          }
        });
        lectorDeLineas(
          s,
          (m) => {
            if (!esEvento(m)) return;
            try {
              alEvento(m);
            } catch {
              // un oyente que falla no corta la escucha
            }
          },
          () => undefined,
        );
      };
      abrir();
      return {
        cerrar() {
          cerrada = true;
          if (reloj) clearTimeout(reloj);
          reloj = null;
          actual?.destroy();
          actual = null;
        },
      };
    },
    async resultado(n, datos) {
      datosDe(await pedir({ op: 'puerta.resultado', n, datos }));
    },
    async vigentes() {
      const d = await pedirDatos({ op: 'puerta.vigentes' });
      const ids = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string');
      if (!ids(d.cortadas) || typeof d.todas !== 'boolean') throw new ErrorAutoridad(INVALIDO);
      let personas: Vigentes['personas'] = null;
      if (d.personas !== null) {
        if (!Array.isArray(d.personas)) throw new ErrorAutoridad(INVALIDO);
        personas = d.personas.map((p: unknown) => {
          if (!esObjeto(p) || typeof p.id !== 'string' || !ids(p.sistemas) || typeof p.cortada !== 'boolean') throw new ErrorAutoridad(INVALIDO);
          return { id: p.id, sistemas: [...p.sistemas], cortada: p.cortada };
        });
      }
      return { personas, cortadas: [...d.cortadas], todas: d.todas };
    },
  };
}
