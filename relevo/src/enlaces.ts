// Almacen de S para los enlaces persona a persona (ESPECIFICACION.md 7 y 14): JSON en disco (escritura
// atomica, modo 600), cargado en memoria al arrancar. S es el atacante del modelo: estas reglas son defensa
// adicional, no la seguridad. Aqui nunca entran k_enlace, k_aprob ni el codigo.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  MAX_INTENTOS, verificarRevelacion, VIGENCIA_MAXIMA_MS, VIGENCIA_SOLICITUD_MS, type CableRegistro, type MotivoRechazo,
} from '@santo-y-sena/nucleo/enlaces';
import { deB64u } from '@santo-y-sena/nucleo/primitivas';
import type { Suscripcion } from './buzones.js';
import { suscripcionValida } from './push.js';

/**
 * Topes de S (defensa contra abuso). `bytesTotal` acota lo que ocupan los cifrados en el archivo (en
 * caracteres de base64url): el archivo se reescribe entero en cada cambio. `bytesPorEmisor` y `bytesPorIp` acotan
 * lo mismo por IK_E y por la IP que creo cada invitacion, para que uno solo no llene el total.
 */
export interface TopesEnlaces {
  total: number;
  porEmisor: number;
  bytesTotal: number;
  bytesPorEmisor: number;
  bytesPorIp: number;
  creacionesPorIpHora: number;
  solicitudesPorIpMin: number;
  /** Cambios de la suscripcion push por hora, por IP y por emisor (cada cambio reescribe el archivo). */
  cambiosPushPorHora: number;
}
export const TOPES_ENLACES: TopesEnlaces = {
  total: 20_000,
  porEmisor: 50,
  bytesTotal: 33_554_432,
  bytesPorEmisor: 2_097_152,
  bytesPorIp: 2_097_152,
  creacionesPorIpHora: 20,
  solicitudesPorIpMin: 10,
  cambiosPushPorHora: 20,
};

/** Reloj de E adelantado que S tolera en `creada` (s). */
const HOLGURA_CREADA_S = 300;
/** Testigos cerrados que se recuerdan por invitacion, para decirle a R que su solicitud termino. */
const MAX_CERRADAS = 8;

export type CodigoEnlace = 'vencida' | 'ocupada' | 'invalido' | 'limite' | 'orden' | 'existe';
export class ErrorEnlaces extends Error {
  constructor(readonly codigo: CodigoEnlace) {
    super(codigo);
    this.name = 'ErrorEnlaces';
  }
}

export type EstadoEnlace = 'abierta' | 'pendiente' | 'posiblemente-filtrada' | 'aprobada' | 'usada' | 'destruida';
export type MotivoCierre = MotivoRechazo | 'cerrada';

export interface CableEntrega {
  aprobado: string;
  firma: string;
  enc: string;
  ct: string;
  /** Solo en la aprobacion de un respaldo («Aprobadores de respaldo»): D y la firma de IK_E sobre D. */
  delegacion?: string;
  firma_delegacion?: string;
}

interface Solicitud {
  /** al azar, 16 bytes: lo unico que autentica a R ante S */
  testigo: string;
  compromiso: string;
  /** ms */
  desde: number;
  navegador: string;
  nE?: string;
  /** IK_B del respaldo que mando el reto; sin el, la atiende E. Quien hizo el reto es quien puede aprobar. */
  respaldo?: string;
  pkR?: string;
  nR?: string;
  entrega?: CableEntrega;
}

interface Invitacion {
  ikE: string;
  /** null cuando S ya lo borro (acuse o quinto fallo) */
  c: string | null;
  nonce: string | null;
  creada: number;
  vence: number;
  fallos: number;
  fin: 'usada' | 'destruida' | null;
  /** llego otra solicitud con una abierta */
  filtrada: boolean;
  solicitud: Solicitud | null;
  cerradas: Array<{ testigo: string; motivo: MotivoCierre }>;
  /** testigo que mando el acuse: repetirlo no rompe nada */
  acusada: string | null;
  /**
   * Marca de la IP que la creo (resumen con la sal del archivo, nunca la IP): solo para el tope de bytes por IP.
   * Existe mientras exista c.
   */
  ip?: string;
}

interface Emisor {
  v: number;
  push: Suscripcion | null;
}

/** Lo que E ve de cada invitacion suya. `desde` en segundos Unix. */
export interface ItemEmisor {
  id: string;
  creada: number;
  vence: number;
  estado: EstadoEnlace;
  fallos: number;
  solicitud?: { compromiso: string; desde: number; navegador: string; pk_r?: string; n_r?: string; respaldo?: string };
}

export type PasoSolicitud =
  | { paso: 0 }
  | { paso: 1; n_e: string }
  | { paso: 2 }
  | ({ paso: 3 } & CableEntrega)
  | { paso: 9; motivo: MotivoCierre };

const cadena = (x: unknown, max = 256): x is string => typeof x === 'string' && x.length <= max;
const opcional = (x: unknown): boolean => x === undefined || cadena(x);

function solicitudValida(x: unknown): x is Solicitud {
  if (typeof x !== 'object' || x === null) return false;
  const s = x as Record<string, unknown>;
  const e = s.entrega as Record<string, unknown> | undefined;
  return (
    cadena(s.testigo) && cadena(s.compromiso) && typeof s.desde === 'number' && cadena(s.navegador) &&
    opcional(s.nE) && opcional(s.respaldo) && opcional(s.pkR) && opcional(s.nR) &&
    (e === undefined ||
      (typeof e === 'object' && e !== null && cadena(e.aprobado) && cadena(e.firma) && cadena(e.enc) && cadena(e.ct) &&
        opcional(e.delegacion) && opcional(e.firma_delegacion) && (e.delegacion === undefined) === (e.firma_delegacion === undefined)))
  );
}

// Una invitacion leida del archivo con la forma que el resto del codigo da por cierta.
function invitacionValida(x: unknown): x is Invitacion {
  if (typeof x !== 'object' || x === null) return false;
  const i = x as Record<string, unknown>;
  return (
    cadena(i.ikE) && (i.c === null || typeof i.c === 'string') && (i.nonce === null || cadena(i.nonce)) &&
    (i.c === null) === (i.nonce === null) &&
    Number.isSafeInteger(i.creada) && Number.isSafeInteger(i.vence) && Number.isSafeInteger(i.fallos) &&
    (i.fin === null || i.fin === 'usada' || i.fin === 'destruida') && typeof i.filtrada === 'boolean' &&
    (i.solicitud === null || solicitudValida(i.solicitud)) &&
    Array.isArray(i.cerradas) &&
    i.cerradas.every((c) => typeof c === 'object' && c !== null && cadena((c as { testigo?: unknown }).testigo) && cadena((c as { motivo?: unknown }).motivo)) &&
    (i.acusada === null || cadena(i.acusada)) &&
    (i.ip === undefined || cadena(i.ip, 64))
  );
}

/** El registro como S se lo sirve a R (14.4). */
export interface RegistroServido { version: 1; id: string; c: string; nonce: string; ik_e: string; vence: number }

function clonar(i: Invitacion): Invitacion {
  return {
    ...i,
    solicitud: i.solicitud ? { ...i.solicitud, ...(i.solicitud.entrega ? { entrega: { ...i.solicitud.entrega } } : {}) } : null,
    cerradas: i.cerradas.map((c) => ({ ...c })),
  };
}

/** Compara sin salida anticipada (el testigo es un secreto de R). */
function igual(a: string, b: string): boolean {
  let d = a.length ^ b.length;
  for (let k = 0; k < Math.min(a.length, b.length); k++) d |= a.charCodeAt(k) ^ b.charCodeAt(k);
  return d === 0;
}

function estadoDe(i: Invitacion): EstadoEnlace {
  if (i.fin) return i.fin;
  if (!i.solicitud) return 'abierta';
  if (i.solicitud.entrega) return 'aprobada';
  return i.filtrada ? 'posiblemente-filtrada' : 'pendiente';
}

function entregasIguales(a: CableEntrega, b: CableEntrega): boolean {
  return (
    a.aprobado === b.aprobado && a.firma === b.firma && a.enc === b.enc && a.ct === b.ct &&
    a.delegacion === b.delegacion && a.firma_delegacion === b.firma_delegacion
  );
}

function itemDe(id: string, i: Invitacion): ItemEmisor {
  const s = i.solicitud;
  return {
    id, creada: i.creada, vence: i.vence, estado: estadoDe(i), fallos: i.fallos,
    ...(s
      ? {
          solicitud: {
            compromiso: s.compromiso, desde: Math.floor(s.desde / 1000), navegador: s.navegador,
            ...(s.pkR !== undefined && s.nR !== undefined ? { pk_r: s.pkR, n_r: s.nR } : {}),
            ...(s.respaldo !== undefined ? { respaldo: s.respaldo } : {}),
          },
        }
      : {}),
  };
}

function cerrar(i: Invitacion, motivo: MotivoCierre): void {
  if (!i.solicitud) return;
  i.cerradas.push({ testigo: i.solicitud.testigo, motivo });
  while (i.cerradas.length > MAX_CERRADAS) i.cerradas.shift();
  i.solicitud = null;
  i.filtrada = false;
}

export class Enlaces {
  private mapa = new Map<string, Invitacion>();
  private emisores = new Map<string, Emisor>();
  private bytes = 0;
  private readonly topes: TopesEnlaces;
  /** Sal de las marcas de IP: al azar por archivo, se guarda con el. */
  private sal = randomBytes(16).toString('base64url');

  /** `alCambiar` se llama despues de cada cambio ya guardado (para despertar a quien espera). */
  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
    topes: Partial<TopesEnlaces> = {},
    private readonly alCambiar: (ikE: string, id: string) => void = () => {},
  ) {
    this.topes = { ...TOPES_ENLACES, ...topes };
    if (!existsSync(ruta)) return;
    let j: { invitaciones?: Record<string, unknown>; emisores?: Record<string, unknown>; sal?: unknown };
    try {
      const leido: unknown = JSON.parse(readFileSync(ruta, 'utf8'));
      if (typeof leido !== 'object' || leido === null) throw new Error('forma');
      j = leido as typeof j;
      for (const parte of [j.invitaciones, j.emisores]) {
        if (parte !== undefined && (typeof parte !== 'object' || parte === null)) throw new Error('forma');
      }
    } catch {
      // un archivo dañado no impide arrancar (el servicio reiniciaria en bucle): se aparta y se empieza vacio
      const malo = `${ruta}.malo-${this.reloj()}`;
      renameSync(ruta, malo);
      console.error(`relevo: el archivo de enlaces no se pudo leer; se aparto como ${basename(malo)} y se empieza vacio`);
      return;
    }
    // sin la sal de antes las marcas guardadas no coinciden con ninguna IP: solo dejan de contar
    if (typeof j.sal === 'string' && /^[A-Za-z0-9_-]{22}$/.test(j.sal)) this.sal = j.sal;
    let descartadas = 0;
    for (const [id, i] of Object.entries(j.invitaciones ?? {})) {
      if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !invitacionValida(i)) {
        descartadas++;
        continue;
      }
      this.mapa.set(id, i);
      this.bytes += i.c?.length ?? 0;
    }
    if (descartadas > 0) console.error(`relevo: ${descartadas} invitacion(es) con forma invalida en el archivo se descartaron`);
    const vivos = new Set([...this.mapa.values()].map((i) => i.ikE));
    for (const ikE of vivos) {
      const e = (j.emisores ?? {})[ikE] as Partial<Emisor> | undefined;
      this.emisores.set(ikE, {
        v: Number.isSafeInteger(e?.v) ? (e!.v as number) : this.versionInicial(),
        push: e?.push && suscripcionValida(e.push) ? e.push : null,
      });
    }
    try {
      this.purgar();
    } catch {
      // se reintenta en la purga periodica
    }
  }

  // Un emisor nuevo no empieza en 0: si S lo olvido y vuelve, su version no repite las de antes.
  private versionInicial(): number {
    return Math.floor(this.reloj() / 1000);
  }

  private vencida(i: Invitacion): boolean {
    return this.reloj() / 1000 >= i.vence;
  }

  // La invitacion si existe y no vencio; si no, `vencida` (un id inexistente es igual que uno vencido).
  private viva(id: string): Invitacion {
    const i = this.mapa.get(id);
    if (!i || this.vencida(i)) throw new ErrorEnlaces('vencida');
    return i;
  }

  // Aplica `f` a una copia y la guarda; si `f` lanza o el disco falla, no cambia nada.
  private cambiar<T>(id: string, f: (i: Invitacion) => T): T {
    const antes = this.viva(id);
    const copia = clonar(antes);
    const r = f(copia);
    if (copia.c === null) delete copia.ip; // sin cifrado ya no ocupa: la marca de la IP no hace falta
    const e = this.emisores.get(copia.ikE)!;
    const bytesAntes = this.bytes;
    this.bytes += (copia.c?.length ?? 0) - (antes.c?.length ?? 0);
    this.mapa.set(id, copia);
    e.v += 1;
    try {
      this.guardar();
    } catch (x) {
      this.mapa.set(id, antes);
      this.bytes = bytesAntes;
      e.v -= 1;
      throw x;
    }
    this.alCambiar(copia.ikE, id);
    return r;
  }

  private vivasDe(ikE: string): number {
    let n = 0;
    for (const i of this.mapa.values()) if (i.ikE === ikE && i.c !== null && !this.vencida(i)) n++;
    return n;
  }

  /**
   * Marca de una IP para el tope de bytes: un resumen con la sal del archivo, no la IP. Quien tenga el archivo
   * (S) puede probar IPs contra la marca; S ya ve las IP, y asi al menos no quedan escritas.
   */
  private marcaDeIp(claveIp: string): string {
    return createHash('sha256').update(this.sal).update('\0').update(claveIp).digest('base64url').slice(0, 22);
  }

  // Caracteres de cifrado vivos (con c y sin vencer) de las invitaciones que cumplen `de`.
  private bytesVivos(de: (i: Invitacion) => boolean): number {
    let n = 0;
    for (const i of this.mapa.values()) if (i.c !== null && de(i) && !this.vencida(i)) n += i.c.length;
    return n;
  }

  /**
   * Lanza `existe`, `invalido` o `limite` si ese registro no entraria; no cambia nada. `claveIp` es la clave de
   * los limites por IP de quien lo crea (sin ella no se aplica el tope de bytes por IP).
   */
  comprobarRegistro(r: CableRegistro, claveIp?: string): void {
    const previa = this.mapa.get(r.id);
    if (previa && !this.vencida(previa)) throw new ErrorEnlaces('existe');
    const ahora = this.reloj() / 1000;
    if (
      r.vence <= r.creada || (r.vence - r.creada) * 1000 > VIGENCIA_MAXIMA_MS || ahora >= r.vence ||
      r.creada > ahora + HOLGURA_CREADA_S
    ) {
      throw new ErrorEnlaces('invalido');
    }
    if (this.mapa.size >= this.topes.total || this.bytes + r.c.length > this.topes.bytesTotal) {
      // puede que lo ocupado sea de invitaciones vencidas que la purga aun no quito
      try {
        this.purgar();
      } catch {
        // se reintenta en la purga periodica
      }
      if (this.mapa.size >= this.topes.total || this.bytes + r.c.length > this.topes.bytesTotal) throw new ErrorEnlaces('limite');
    }
    if (this.vivasDe(r.ik_e) >= this.topes.porEmisor) throw new ErrorEnlaces('limite');
    // una sola llave o una sola IP no llenan el tope global
    if (this.bytesVivos((i) => i.ikE === r.ik_e) + r.c.length > this.topes.bytesPorEmisor) throw new ErrorEnlaces('limite');
    if (claveIp !== undefined) {
      const marca = this.marcaDeIp(claveIp);
      if (this.bytesVivos((i) => i.ip === marca) + r.c.length > this.topes.bytesPorIp) throw new ErrorEnlaces('limite');
    }
  }

  /** Guarda el registro de E (ya leido de forma estricta). Lanza lo mismo que comprobarRegistro. */
  registrar(r: CableRegistro, claveIp?: string): void {
    this.comprobarRegistro(r, claveIp);
    const vieja = this.mapa.get(r.id); // solo puede ser una vencida sin purgar
    const emisorAntes = this.emisores.get(r.ik_e);
    const e = emisorAntes ?? { v: this.versionInicial(), push: null };
    const bytesAntes = this.bytes;
    this.mapa.set(r.id, {
      ikE: r.ik_e, c: r.c, nonce: r.nonce, creada: r.creada, vence: r.vence,
      fallos: 0, fin: null, filtrada: false, solicitud: null, cerradas: [], acusada: null,
      ...(claveIp !== undefined ? { ip: this.marcaDeIp(claveIp) } : {}),
    });
    this.bytes += r.c.length - (vieja?.c?.length ?? 0);
    this.emisores.set(r.ik_e, e);
    e.v += 1;
    try {
      this.guardar();
    } catch (x) {
      if (vieja) this.mapa.set(r.id, vieja);
      else this.mapa.delete(r.id);
      this.bytes = bytesAntes;
      e.v -= 1;
      if (!emisorAntes) this.emisores.delete(r.ik_e);
      throw x;
    }
    this.alCambiar(r.ik_e, r.id);
  }

  /** IK_E de una invitacion que existe y no vencio (aunque ya no tenga c). */
  emisorDe(id: string): string | undefined {
    const i = this.mapa.get(id);
    return i && !this.vencida(i) ? i.ikE : undefined;
  }

  /** true si ese IK_E tiene alguna invitacion guardada. */
  conoce(ikE: string): boolean {
    return this.emisores.has(ikE);
  }

  /** Contador de cambios de ese IK_E; 0 si S no lo conoce. */
  version(ikE: string): number {
    return this.emisores.get(ikE)?.v ?? 0;
  }

  /** El registro como se le sirve a R: solo mientras exista c. */
  registro(id: string): RegistroServido {
    const i = this.viva(id);
    if (i.c === null || i.nonce === null) throw new ErrorEnlaces('vencida');
    return { version: 1, id, c: i.c, nonce: i.nonce, ik_e: i.ikE, vence: i.vence };
  }

  /** Estado de todas las invitaciones de un emisor (las vencidas no salen). */
  estadoEmisor(ikE: string): { version: 1; v: number; invitaciones: ItemEmisor[] } {
    const invitaciones: ItemEmisor[] = [];
    for (const [id, i] of this.mapa) {
      if (i.ikE !== ikE || this.vencida(i)) continue;
      invitaciones.push(itemDe(id, i));
    }
    invitaciones.sort((a, b) => a.creada - b.creada || (a.id < b.id ? -1 : 1));
    return { version: 1, v: this.version(ikE), invitaciones };
  }

  /** Estado de una invitacion viva, como lo ve su emisor; undefined si no existe o vencio. */
  item(id: string): ItemEmisor | undefined {
    const i = this.mapa.get(id);
    return i && !this.vencida(i) ? itemDe(id, i) : undefined;
  }

  private caduca(s: Solicitud): boolean {
    return this.reloj() - s.desde >= VIGENCIA_SOLICITUD_MS;
  }

  /**
   * Paso 1 de R. Una sola solicitud abierta: con otra, marca «posiblemente filtrada» y lanza `ocupada`.
   * Una pendiente de 24 h o mas (sin ese aviso y sin aprobar) caduca y se reemplaza sin contar fallo.
   */
  solicitar(id: string, compromiso: string, navegador: string): { testigo: string; ikE: string } {
    const i = this.viva(id);
    if (i.fin || i.c === null || i.solicitud?.entrega) throw new ErrorEnlaces('vencida');
    if (i.solicitud && (i.filtrada || !this.caduca(i.solicitud))) {
      if (!i.filtrada) this.cambiar(id, (c) => { c.filtrada = true; });
      throw new ErrorEnlaces('ocupada');
    }
    const testigo = randomBytes(16).toString('base64url');
    this.cambiar(id, (c) => {
      cerrar(c, 'cerrada');
      c.solicitud = { testigo, compromiso, desde: this.reloj(), navegador };
    });
    return { testigo, ikE: i.ikE };
  }

  // La solicitud abierta de una invitacion sin terminar ni aprobar; si no, `orden`.
  private abiertaDe(i: Invitacion): Solicitud {
    if (i.fin || !i.solicitud || i.solicitud.entrega) throw new ErrorEnlaces('orden');
    return i.solicitud;
  }

  /**
   * Paso 2 de E. `compromiso` es el C de la solicitud que E vio: si la abierta ahora es otra, `orden` y no se
   * guarda nada (el n_E de una solicitud no se le entrega a otra). Repetir el mismo n_E no cambia nada; otro
   * distinto es `orden`. `respaldo` es el IK_B de un respaldo que la atiende en lugar de E: el primer reto gana,
   * y solo quien lo mando puede repetirlo.
   */
  reto(id: string, nE: string, compromiso: string, respaldo?: string): void {
    const s = this.abiertaDe(this.viva(id));
    if (s.compromiso !== compromiso) throw new ErrorEnlaces('orden');
    if (s.nE !== undefined) {
      if (s.nE === nE && s.respaldo === respaldo) return;
      throw new ErrorEnlaces('orden');
    }
    this.cambiar(id, (c) => {
      c.solicitud!.nE = nE;
      if (respaldo !== undefined) c.solicitud!.respaldo = respaldo;
    });
  }

  // La solicitud de ese testigo; si no es la abierta, `vencida` (el testigo no sirve).
  private deTestigo(i: Invitacion, testigo: string): Solicitud {
    if (!i.solicitud || !igual(i.solicitud.testigo, testigo)) throw new ErrorEnlaces('vencida');
    return i.solicitud;
  }

  /** Lo que R ve de su solicitud. Un testigo cerrado ve `paso: 9`; uno desconocido, `vencida`. */
  estadoSolicitud(id: string, testigo: string): PasoSolicitud {
    const i = this.viva(id);
    const s = i.solicitud;
    if (s && igual(s.testigo, testigo)) {
      if (s.entrega) return { paso: 3, ...s.entrega };
      if (s.pkR !== undefined) return { paso: 2 };
      if (s.nE !== undefined) return { paso: 1, n_e: s.nE };
      return { paso: 0 };
    }
    let motivo: MotivoCierre | undefined;
    for (const c of i.cerradas) if (igual(c.testigo, testigo)) motivo = c.motivo;
    if (motivo === undefined) throw new ErrorEnlaces('vencida');
    return { paso: 9, motivo };
  }

  /**
   * Paso 3 de R: solo despues del reto. Repetir lo mismo no cambia nada. Una revelacion que no corresponde al
   * compromiso de esa solicitud es `invalido` y no se guarda: asi E no llega a verla ni cuenta un fallo por ella
   * (quien solo tiene el id no gasta los intentos de un enlace ajeno). E la comprueba igual por su cuenta.
   */
  revelar(id: string, testigo: string, pkR: string, nR: string): void {
    const s = this.deTestigo(this.viva(id), testigo);
    if (s.nE === undefined) throw new ErrorEnlaces('orden');
    if (s.pkR !== undefined) {
      if (s.pkR === pkR && s.nR === nR) return;
      throw new ErrorEnlaces('orden');
    }
    let corresponde = false;
    try {
      corresponde = verificarRevelacion(deB64u(s.compromiso), deB64u(pkR), deB64u(nR));
    } catch {
      // base64url que no se deja leer: no corresponde
    }
    if (!corresponde) throw new ErrorEnlaces('invalido');
    this.cambiar(id, (c) => {
      c.solicitud!.pkR = pkR;
      c.solicitud!.nR = nR;
    });
  }

  /**
   * Paso 5: solo despues de la revelacion, y solo de quien mando el reto de esa solicitud (E, o el respaldo
   * `respaldo`). Una sola aprobacion por invitacion, sea de quien sea. Repetir la misma no cambia nada.
   */
  aprobar(id: string, entrega: CableEntrega, respaldo?: string): void {
    const i = this.viva(id);
    const s = i.solicitud;
    if (i.fin || !s || s.pkR === undefined || s.respaldo !== respaldo) throw new ErrorEnlaces('orden');
    const nueva: CableEntrega = {
      aprobado: entrega.aprobado, firma: entrega.firma, enc: entrega.enc, ct: entrega.ct,
      ...(entrega.delegacion !== undefined && entrega.firma_delegacion !== undefined
        ? { delegacion: entrega.delegacion, firma_delegacion: entrega.firma_delegacion }
        : {}),
    };
    // la aprobacion de un respaldo lleva la delegacion; la de E, no
    if ((respaldo !== undefined) !== (nueva.delegacion !== undefined)) throw new ErrorEnlaces('invalido');
    if (s.entrega) {
      if (entregasIguales(s.entrega, nueva)) return;
      throw new ErrorEnlaces('orden');
    }
    this.cambiar(id, (c) => { c.solicitud!.entrega = nueva; });
  }

  /**
   * Rechazo: cuenta un fallo y cierra la solicitud; al quinto borra c y nonce. Devuelve los fallos. El contador
   * es uno solo por invitacion, rechace E o un respaldo. Un respaldo solo rechaza una solicitud que nadie atiende
   * todavia o que atiende el mismo; E, cualquiera de las suyas.
   */
  rechazar(id: string, motivo: MotivoRechazo, respaldo?: string): number {
    const s = this.abiertaDe(this.viva(id));
    if (respaldo !== undefined && s.nE !== undefined && s.respaldo !== respaldo) throw new ErrorEnlaces('orden');
    return this.cambiar(id, (c) => {
      cerrar(c, motivo);
      c.fallos += 1;
      if (c.fallos >= MAX_INTENTOS) {
        c.c = null;
        c.nonce = null;
        c.fin = 'destruida';
      }
      return c.fallos;
    });
  }

  /** E descarta la solicitud abierta (y el aviso de filtrada) sin contar fallo. */
  liberar(id: string): void {
    const i = this.viva(id);
    if (i.fin || i.solicitud?.entrega) throw new ErrorEnlaces('orden');
    if (!i.solicitud && !i.filtrada) return;
    this.cambiar(id, (c) => {
      cerrar(c, 'cerrada');
      c.filtrada = false;
    });
  }

  /**
   * R suelta su propia solicitud (cerro o recargo la pagina) antes de la aprobacion: la invitacion queda abierta
   * y no cuenta fallo. Ya aprobada, o con el aviso de «posiblemente filtrada» puesto (ese solo lo quita E), es
   * `orden`. Repetirlo con un testigo ya cerrado no cambia nada.
   */
  soltar(id: string, testigo: string): void {
    const i = this.viva(id);
    const s = i.solicitud;
    if (!s || !igual(s.testigo, testigo)) {
      let cerrada = false;
      for (const c of i.cerradas) if (igual(c.testigo, testigo)) cerrada = true;
      if (cerrada) return;
      throw new ErrorEnlaces('vencida');
    }
    if (i.fin || s.entrega || i.filtrada) throw new ErrorEnlaces('orden');
    this.cambiar(id, (c) => cerrar(c, 'cerrada'));
  }

  /** Acuse de R: solo tras la aprobacion. S borra c, nonce y la entrega. Repetirlo no cambia nada. */
  acusar(id: string, testigo: string): void {
    const i = this.viva(id);
    if (i.acusada !== null && igual(i.acusada, testigo)) return;
    const s = this.deTestigo(i, testigo);
    if (!s.entrega) throw new ErrorEnlaces('orden');
    this.cambiar(id, (c) => {
      cerrar(c, 'cerrada');
      c.c = null;
      c.nonce = null;
      c.fin = 'usada';
      c.acusada = testigo;
    });
  }

  /** E cancela: S borra todo lo de esa invitacion. */
  cancelar(id: string): void {
    const i = this.viva(id);
    const e = this.emisores.get(i.ikE)!;
    this.mapa.delete(id);
    this.bytes -= i.c?.length ?? 0;
    e.v += 1;
    try {
      this.guardar();
    } catch (x) {
      this.mapa.set(id, i);
      this.bytes += i.c?.length ?? 0;
      e.v -= 1;
      throw x;
    }
    this.alCambiar(i.ikE, id);
  }

  pushDe(ikE: string): Suscripcion | null {
    return this.emisores.get(ikE)?.push ?? null;
  }

  /** true si esa es la suscripcion que ya esta guardada (o null y no hay ninguna). */
  pushIgual(ikE: string, s: Suscripcion | null): boolean {
    const a = this.pushDe(ikE);
    if (a === null || s === null) return a === s;
    return a.endpoint === s.endpoint && a.keys.p256dh === s.keys.p256dh && a.keys.auth === s.keys.auth;
  }

  /**
   * Solo para un emisor con invitaciones: si no, `vencida` (S no guarda nada de quien no tiene enlaces). Si la
   * suscripcion es la que ya esta, no se escribe nada. Devuelve true si cambio.
   */
  fijarPush(ikE: string, s: Suscripcion | null): boolean {
    const e = this.emisores.get(ikE);
    if (!e) throw new ErrorEnlaces('vencida');
    if (this.pushIgual(ikE, s)) return false;
    const antes = e.push;
    e.push = s;
    try {
      this.guardar();
    } catch (x) {
      e.push = antes;
      throw x;
    }
    return true;
  }

  /**
   * Borra las invitaciones vencidas (con su c y su nonce), cierra las solicitudes de 24 h o mas y olvida a
   * los emisores que se quedaron sin invitaciones. Avisa de cada cambio.
   */
  purgar(): void {
    const cambios: Array<[string, string]> = [];
    for (const [id, i] of this.mapa) {
      if (this.vencida(i)) {
        this.mapa.delete(id);
        this.bytes -= i.c?.length ?? 0;
        cambios.push([i.ikE, id]);
      } else if (i.solicitud && !i.solicitud.entrega && !i.filtrada && this.caduca(i.solicitud)) {
        const copia = clonar(i);
        cerrar(copia, 'cerrada');
        this.mapa.set(id, copia);
        cambios.push([i.ikE, id]);
      }
    }
    const conInvitaciones = new Set([...this.mapa.values()].map((i) => i.ikE));
    let olvidados = 0;
    for (const ikE of this.emisores.keys()) {
      if (!conInvitaciones.has(ikE)) {
        this.emisores.delete(ikE);
        olvidados++;
      }
    }
    for (const [ikE] of cambios) {
      const e = this.emisores.get(ikE);
      if (e) e.v += 1;
    }
    if (cambios.length === 0 && olvidados === 0) return;
    // si guardar falla, lo vencido ya no se sirve (queda fuera de la memoria) y el disco se pone al dia con el proximo cambio
    try {
      this.guardar();
    } finally {
      for (const [ikE, id] of cambios) this.alCambiar(ikE, id);
    }
  }

  /** Temporal + fsync + rename, modo 600. */
  guardar(): void {
    const tmp = join(dirname(this.ruta), `.${basename(this.ruta)}.tmp`);
    const datos = JSON.stringify({ version: 1, sal: this.sal, invitaciones: Object.fromEntries(this.mapa), emisores: Object.fromEntries(this.emisores) });
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, datos);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.ruta);
    // el cambio de nombre tambien debe llegar al disco
    try {
      const dir = openSync(dirname(this.ruta), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch {
      // hay sistemas de archivos que no dejan sincronizar un directorio
    }
  }
}
