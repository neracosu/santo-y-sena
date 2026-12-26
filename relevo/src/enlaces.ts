// Almacen de S para los enlaces persona a persona (ESPECIFICACION.md 7 y 14): JSON en disco (escritura
// atomica, modo 600), cargado en memoria al arrancar. S es el atacante del modelo: estas reglas son defensa
// adicional, no la seguridad. Aqui nunca entran k_enlace, k_aprob ni el codigo.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  largoTrozoCifrado, MAX_INTENTOS, planDesdeCifrado, verificarRevelacion, VIGENCIA_MAXIMA_MS, VIGENCIA_SOLICITUD_MS,
  type CableRegistro, type MotivoRechazo,
} from '@santo-y-sena/nucleo/enlaces';
import { deB64u } from '@santo-y-sena/nucleo/primitivas';
import { MAX_USADAS_POR_BUZON } from './auth.js';
import type { Suscripcion } from './buzones.js';
import { suscripcionValida } from './push.js';
import { ErrorDisco, type Trozos } from './trozos.js';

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
  /** Firmas usadas que se recuerdan por emisor, aparte las de los trozos y las demas; pasado el tope no entra otra. */
  firmasPorLlave: number;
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
  firmasPorLlave: MAX_USADAS_POR_BUZON,
};

/**
 * Topes de los archivos adjuntos. Salvo `archivo` (bytes de relleno de uno solo), en bytes cifrados declarados de los
 * que siguen vivos. Solo `total` cuenta tambien los que van a cargo de un plan; los demas son de los sin cuenta.
 * `porIpHora` es de ritmo y lo aplican las rutas.
 */
export interface TopesArchivos {
  archivo: number;
  vivosPorEmisor: number;
  vivosPorIp: number;
  porIpHora: number;
  total: number;
  totalSinCuenta: number;
  /** Una subida que no termino en este plazo desde que se declaro se cancela. */
  incompletaMs: number;
  /** Solo para las pruebas: otro valor de DESCARGAS_POR_TROZO. El operador no lo cambia (es parte del protocolo). */
  descargasPorTrozo?: number;
}
export const TOPES_ARCHIVOS: TopesArchivos = {
  archivo: 1_048_576,
  vivosPorEmisor: 8_388_608,
  vivosPorIp: 8_388_608,
  porIpHora: 10,
  total: 5_368_709_120,
  totalSinCuenta: 1_073_741_824,
  incompletaMs: 3_600_000,
};

/**
 * Veces que se le sirve cada trozo a quien fue aprobado: de sobra para los cortes de red, y sin que el testigo sirva
 * para repartir bytes sin limite desde el dominio de S.
 */
export const DESCARGAS_POR_TROZO = 8;

/** Lo que una extension concede a un emisor: tope por archivo y cupo de bytes vivos, a cargo de `cuenta`. */
export interface PlanArchivos { tope: number; cuenta: string; cupo: number }
/** Lo que E ve del archivo de una invitacion. `bytes` son los cifrados que declaro. */
export interface ArchivoVisto { trozos: number; bytes: number; completo: boolean }

/** Reloj de E adelantado que S tolera en `creada` (s). */
const HOLGURA_CREADA_S = 300;
/** Cuanto despues del acuse se puede denunciar un archivo. */
const PLAZO_DENUNCIA_MS = 86_400_000;
/** Testigos cerrados que se recuerdan por invitacion, para decirle a R que su solicitud termino. */
const MAX_CERRADAS = 8;

export type CodigoEnlace = 'vencida' | 'ocupada' | 'invalido' | 'limite' | 'orden' | 'existe' | 'lleno' | 'vetado';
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

/** El archivo que cuelga de una invitacion. Sus trozos estan en disco mientras exista c; el campo se queda despues. */
interface Archivo extends ArchivoVisto {
  /** ms */
  declarado: number;
  /** a que cuenta de una extension se le carga; null si es de los sin cuenta */
  cuenta: string | null;
  /** marca de la IP de quien lo declaro */
  red: string;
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
  /** ms del acuse; solo si llevaba archivo (desde ahi se cuenta el plazo para denunciarlo) */
  acusadaEn?: number;
  /** quien fue aprobado ya denuncio su archivo */
  denunciada?: boolean;
  /**
   * Marca de la IP que la creo (resumen con la sal del archivo, nunca la IP): solo para el tope de bytes por IP.
   * Existe mientras exista c.
   */
  ip?: string;
  archivo?: Archivo;
}

/**
 * Lo que queda de una invitacion aprobada con archivo que E cancelo o que vencio: solo para que quien fue aprobado
 * todavia pueda denunciarla. No cuenta en ningun tope ni se le muestra a nadie.
 */
interface Rastro {
  id: string;
  /** el de la solicitud aprobada */
  testigo: string;
  ikE: string;
  cuenta: string | null;
  red: string;
  denunciada: boolean;
  /** ms */
  hasta: number;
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
  archivo?: ArchivoVisto;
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

function archivoValido(x: unknown): x is Archivo {
  if (typeof x !== 'object' || x === null) return false;
  const a = x as Record<string, unknown>;
  return (
    Number.isSafeInteger(a.trozos) && Number.isSafeInteger(a.bytes) && planDesdeCifrado(a.trozos as number, a.bytes as number) !== null &&
    typeof a.completo === 'boolean' && Number.isSafeInteger(a.declarado) &&
    (a.cuenta === null || typeof a.cuenta === 'string') && cadena(a.red, 64)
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
    (i.acusadaEn === undefined || Number.isSafeInteger(i.acusadaEn)) &&
    (i.denunciada === undefined || typeof i.denunciada === 'boolean') &&
    (i.ip === undefined || cadena(i.ip, 64)) &&
    (i.archivo === undefined || archivoValido(i.archivo))
  );
}

function rastroValido(x: unknown): x is Rastro {
  if (typeof x !== 'object' || x === null) return false;
  const r = x as Record<string, unknown>;
  return (
    cadena(r.id, 22) && cadena(r.testigo) && cadena(r.ikE) && (r.cuenta === null || typeof r.cuenta === 'string') && cadena(r.red, 64) &&
    typeof r.denunciada === 'boolean' && Number.isSafeInteger(r.hasta)
  );
}

/** El registro como S se lo sirve a R (14.4). */
export interface RegistroServido { version: 1; id: string; c: string; nonce: string; ik_e: string; vence: number }

function clonar(i: Invitacion): Invitacion {
  return {
    ...i,
    solicitud: i.solicitud ? { ...i.solicitud, ...(i.solicitud.entrega ? { entrega: { ...i.solicitud.entrega } } : {}) } : null,
    cerradas: i.cerradas.map((c) => ({ ...c })),
    ...(i.archivo ? { archivo: { ...i.archivo } } : {}),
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

const archivoVisto = (a: Archivo): ArchivoVisto => ({ trozos: a.trozos, bytes: a.bytes, completo: a.completo });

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
    ...(i.archivo ? { archivo: archivoVisto(i.archivo) } : {}),
  };
}

function cerrar(i: Invitacion, motivo: MotivoCierre): void {
  if (!i.solicitud) return;
  i.cerradas.push({ testigo: i.solicitud.testigo, motivo });
  while (i.cerradas.length > MAX_CERRADAS) i.cerradas.shift();
  i.solicitud = null;
  i.filtrada = false;
}

/** Tiene un archivo que no ha terminado de subir: para R todavia no existe. */
const subiendo = (i: Invitacion): boolean => i.archivo !== undefined && !i.archivo.completo;

function destruir(i: Invitacion): void {
  i.c = null;
  i.nonce = null;
  i.fin = 'destruida';
}

export class Enlaces {
  private mapa = new Map<string, Invitacion>();
  private emisores = new Map<string, Emisor>();
  /** Pueden ser varios del mismo id, si E lo volvio a registrar: los distingue el testigo. */
  private rastros: Rastro[] = [];
  private bytes = 0;
  private readonly topes: TopesEnlaces;
  /** Sal de las marcas de IP: al azar por archivo, se guarda con el. */
  private sal = randomBytes(16).toString('base64url');

  private readonly trozos: Trozos | undefined;
  private readonly topesArchivos: TopesArchivos;
  /** Invitaciones que perdieron sus trozos y aun los tienen en disco: se borran tras el proximo guardado que entre. */
  private readonly sobrantes = new Set<string>();
  /**
   * Veces que se sirvio cada trozo (por su indice) de un enlace aprobado. Solo hay una aprobacion por enlace, asi que
   * basta el id. Solo en memoria: un reinicio la pone en cero. Se olvida cuando el enlace pierde sus trozos.
   */
  private readonly descargas = new Map<string, Map<number, number>>();

  /**
   * `alCambiar` se llama despues de cada cambio ya guardado (para despertar a quien espera). Sin `archivos` no hay
   * archivos adjuntos: todos sus metodos lanzan `vencida`.
   */
  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
    topes: Partial<TopesEnlaces> = {},
    private readonly alCambiar: (ikE: string, id: string) => void = () => {},
    archivos?: { trozos: Trozos; topes?: Partial<TopesArchivos> },
  ) {
    this.topes = { ...TOPES_ENLACES, ...topes };
    this.trozos = archivos?.trozos;
    this.topesArchivos = { ...TOPES_ARCHIVOS, ...archivos?.topes };
    this.cargar();
    if (this.trozos) this.cuadrarTrozos(this.trozos);
  }

  private cargar(): void {
    const ruta = this.ruta;
    if (!existsSync(ruta)) return;
    let j: { invitaciones?: Record<string, unknown>; emisores?: Record<string, unknown>; sal?: unknown; rastros?: unknown };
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
    if (j.rastros !== undefined) {
      const leidos: unknown[] = Array.isArray(j.rastros) ? j.rastros : [undefined];
      this.rastros = leidos.filter(rastroValido);
      const malos = leidos.length - this.rastros.length;
      if (malos > 0) console.error(`relevo: ${malos} rastro(s) de enlaces con forma invalida en el archivo se descartaron`);
    }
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

  // Un archivo de enlaces dañado que cargar() aparto y nadie ha retirado todavia.
  private hayApartado(): boolean {
    return readdirSync(dirname(this.ruta)).some((x) => x.startsWith(`${basename(this.ruta)}.malo-`));
  }

  // Cuantos trozos de ese archivo estan enteros en disco. Uno de otro largo (cortado) es como si faltara: si la subida
  // sigue abierta se borra, para que E lo vuelva a mandar.
  private trozosEnteros(trozos: Trozos, id: string, a: Archivo): number {
    const plan = planDesdeCifrado(a.trozos, a.bytes)!;
    let enteros = 0;
    for (const n of trozos.presentes(id)) {
      if (n < a.trozos && trozos.tamano(id, n) === largoTrozoCifrado(plan, n)) enteros++;
      else if (!a.completo) trozos.quitar(id, n);
    }
    return enteros;
  }

  // Al arrancar: un archivo completo al que le falta un trozo ya no se puede entregar (se destruye su enlace); uno
  // incompleto que los tiene todos es de un corte entre el ultimo trozo y el JSON (se completa); y los trozos que no
  // son de ninguna invitacion son de un corte entre guardar el JSON y borrarlos. Con un archivo de enlaces apartado
  // pueden ser de los suyos: no se barre hasta que se retire, para que restaurarlo los recupere.
  private cuadrarTrozos(trozos: Trozos): void {
    let rotos = 0;
    let cambios = 0;
    const vivos = new Set<string>();
    for (const [id, i] of this.mapa) {
      if (!i.archivo || i.c === null) continue;
      vivos.add(id);
      let entero: boolean;
      try {
        entero = this.trozosEnteros(trozos, id, i.archivo) === i.archivo.trozos;
      } catch {
        continue; // no poder leer la carpeta no es que falten: ni se destruye el enlace ni se deja de arrancar
      }
      if (entero === i.archivo.completo) continue;
      const copia = clonar(i);
      if (entero) {
        copia.archivo!.completo = true;
      } else {
        cerrar(copia, 'cerrada');
        destruir(copia);
        delete copia.ip;
        this.bytes -= i.c.length;
        this.sobrantes.add(id);
        rotos++;
      }
      this.mapa.set(id, copia);
      this.emisores.get(i.ikE)!.v += 1;
      cambios++;
    }
    if (rotos > 0) console.error(`relevo: ${rotos} enlace(s) con un archivo al que le faltan trozos en disco se destruyeron`);
    if (cambios > 0) {
      try {
        this.guardar();
      } catch {
        // se guarda con el proximo cambio
      }
    }
    try {
      if (this.hayApartado()) {
        console.error(`relevo: los trozos de los archivos adjuntos se conservan mientras exista ${basename(this.ruta)}.malo-*`);
        return;
      }
      trozos.barrer(new Set([...vivos, ...this.sobrantes]));
    } catch (e) {
      console.error(`relevo: no se pudieron barrer los trozos huerfanos (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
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
      this.guardar(antes.c !== null && copia.c === null && antes.archivo ? id : undefined);
    } catch (x) {
      this.mapa.set(id, antes);
      this.bytes = bytesAntes;
      e.v -= 1;
      throw x;
    }
    this.alCambiar(copia.ikE, id);
    return r;
  }

  // Los rastros que quedan al quitar esa invitacion: uno mas si fue aprobada, tenia archivo y aun se puede denunciar.
  private rastrosSin(id: string, i: Invitacion): Rastro[] {
    const testigo = i.solicitud?.entrega ? i.solicitud.testigo : i.acusada;
    if (!i.archivo || testigo === null) return this.rastros;
    const ahora = this.reloj();
    // sin `acusadaEn`, un acuse de antes de que se anotara: no hay plazo que contar
    const hasta = i.solicitud?.entrega ? ahora + PLAZO_DENUNCIA_MS : (i.acusadaEn ?? -PLAZO_DENUNCIA_MS) + PLAZO_DENUNCIA_MS;
    if (hasta <= ahora) return this.rastros;
    const { cuenta, red } = i.archivo;
    return [...this.rastros, { id, testigo, ikE: i.ikE, cuenta, red, denunciada: i.denunciada === true, hasta }];
  }

  private vivasDe(ikE: string): number {
    let n = 0;
    for (const i of this.mapa.values()) if (i.ikE === ikE && i.c !== null && !this.vencida(i)) n++;
    return n;
  }

  /**
   * Marca de una IP para el tope de bytes: un resumen con la sal del archivo, no la IP. Quien tenga el archivo
   * (S) puede probar IPs contra la marca; S ya ve las IP, y asi al menos no quedan escritas. Es la misma que
   * llevan las denuncias y los vetos por red.
   */
  marcaDeIp(claveIp: string): string {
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
    const rastrosAntes = this.rastros;
    if (vieja) this.rastros = this.rastrosSin(r.id, vieja);
    this.mapa.set(r.id, {
      ikE: r.ik_e, c: r.c, nonce: r.nonce, creada: r.creada, vence: r.vence,
      fallos: 0, fin: null, filtrada: false, solicitud: null, cerradas: [], acusada: null,
      ...(claveIp !== undefined ? { ip: this.marcaDeIp(claveIp) } : {}),
    });
    this.bytes += r.c.length - (vieja?.c?.length ?? 0);
    this.emisores.set(r.ik_e, e);
    e.v += 1;
    try {
      this.guardar(vieja?.archivo ? r.id : undefined);
    } catch (x) {
      if (vieja) this.mapa.set(r.id, vieja);
      else this.mapa.delete(r.id);
      this.rastros = rastrosAntes;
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

  /** El registro como se le sirve a R: solo mientras exista c y, si lleva archivo, cuando ya subio entero. */
  registro(id: string): RegistroServido {
    const i = this.viva(id);
    if (i.c === null || i.nonce === null || subiendo(i)) throw new ErrorEnlaces('vencida');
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
    if (i.fin || i.c === null || i.solicitud?.entrega || subiendo(i)) throw new ErrorEnlaces('vencida');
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
      if (c.fallos >= MAX_INTENTOS) destruir(c);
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
      if (c.archivo) c.acusadaEn = this.reloj();
    });
  }

  /** E cancela: S borra todo lo de esa invitacion (si R ya fue aprobado y habia archivo, queda su rastro). */
  cancelar(id: string): void {
    const i = this.viva(id);
    const e = this.emisores.get(i.ikE)!;
    const rastrosAntes = this.rastros;
    this.rastros = this.rastrosSin(id, i);
    this.mapa.delete(id);
    this.bytes -= i.c?.length ?? 0;
    e.v += 1;
    try {
      this.guardar(i.archivo ? id : undefined);
    } catch (x) {
      this.mapa.set(id, i);
      this.rastros = rastrosAntes;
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

  // ---------- archivos adjuntos ----------

  private exigirTrozos(): Trozos {
    if (!this.trozos) throw new ErrorEnlaces('vencida');
    return this.trozos;
  }

  // Bytes declarados de los archivos vivos (con c y sin vencer, subidos o no) de las invitaciones que cumplen `de`.
  private bytesArchivos(de: (i: Invitacion, a: Archivo) => boolean): number {
    let n = 0;
    for (const i of this.mapa.values()) if (i.archivo && i.c !== null && de(i, i.archivo) && !this.vencida(i)) n += i.archivo.bytes;
    return n;
  }

  /** Bytes de relleno que puede medir un archivo con ese plan (o sin ninguno). */
  topeArchivo(plan: PlanArchivos | null): number {
    this.exigirTrozos();
    return plan?.tope ?? this.topesArchivos.archivo;
  }

  /** Bytes vivos que se le cargan a esa cuenta. */
  usoDeCuenta(cuenta: string): number {
    this.exigirTrozos();
    return this.bytesArchivos((_, a) => a.cuenta === cuenta);
  }

  // El tope que se pasaria al sumar `bytes`, o null si cabe.
  private topePasado(ikE: string, red: string, bytes: number, plan: PlanArchivos | null): 'limite' | 'lleno' | null {
    const t = this.topesArchivos;
    const pasa = (tope: number, de: (i: Invitacion, a: Archivo) => boolean): boolean => this.bytesArchivos(de) + bytes > tope;
    const limite = plan
      ? pasa(plan.cupo, (_, a) => a.cuenta === plan.cuenta)
      : pasa(t.vivosPorEmisor, (i, a) => a.cuenta === null && i.ikE === ikE) ||
        pasa(t.vivosPorIp, (_, a) => a.cuenta === null && a.red === red) ||
        pasa(t.totalSinCuenta, (_, a) => a.cuenta === null);
    if (limite) return 'limite';
    return pasa(t.total, () => true) ? 'lleno' : null;
  }

  /**
   * E anuncia el archivo de una invitacion recien creada; desde aqui ocupa su lugar en los topes. `plan` es el que
   * una extension le da a E (null: topes sin cuenta); solo se mira ahora, nunca despues.
   */
  declararArchivo(
    id: string, d: { trozos: number; bytes: number }, o: { claveIp: string; plan: PlanArchivos | null; vetado: boolean },
  ): void {
    const trozos = this.exigirTrozos();
    const i = this.viva(id);
    if (i.c === null || i.fin || i.solicitud || i.archivo) throw new ErrorEnlaces('orden');
    const p = planDesdeCifrado(d.trozos, d.bytes);
    if (!p) throw new ErrorEnlaces('invalido');
    if (o.vetado) throw new ErrorEnlaces('vetado');
    if (p.relleno > this.topeArchivo(o.plan)) throw new ErrorEnlaces('limite');
    const red = this.marcaDeIp(o.claveIp);
    if (this.topePasado(i.ikE, red, d.bytes, o.plan)) {
      // puede que lo ocupado sea de subidas abandonadas que la purga aun no quito
      try {
        this.purgar();
      } catch {
        // se reintenta en la purga periodica
      }
      const pasado = this.topePasado(i.ikE, red, d.bytes, o.plan);
      if (pasado) throw new ErrorEnlaces(pasado);
    }
    trozos.borrar(id); // si un borrado anterior fallo, lo que quedo no cuenta como subido
    this.sobrantes.delete(id); // ni ese borrado pendiente se lleva los trozos nuevos
    this.cambiar(id, (c) => {
      c.archivo = {
        trozos: d.trozos, bytes: d.bytes, completo: false, declarado: this.reloj(), cuenta: o.plan?.cuenta ?? null, red,
      };
    });
  }

  /**
   * Guarda un trozo cifrado y dice cuantos faltan; con el ultimo, el enlace queda disponible para R. Repetir uno
   * igual no cambia nada (E reintenta). Uno distinto lo reemplaza mientras falte alguno; despues es `orden`.
   */
  guardarTrozo(id: string, n: number, datos: Buffer): { faltan: number } {
    const trozos = this.exigirTrozos();
    const i = this.viva(id);
    const a = i.archivo;
    if (!a || i.c === null) throw new ErrorEnlaces('orden');
    const enRango = Number.isInteger(n) && n >= 0 && n < a.trozos;
    const igualAlGuardado = enRango && trozos.leer(id, n)?.equals(datos) === true;
    if (!igualAlGuardado) {
      if (a.completo) throw new ErrorEnlaces('orden');
      const plan = planDesdeCifrado(a.trozos, a.bytes)!;
      if (!enRango || datos.length !== largoTrozoCifrado(plan, n)) throw new ErrorEnlaces('invalido');
      try {
        trozos.escribir(id, n, datos);
      } catch (e) {
        if (e instanceof ErrorDisco) throw new ErrorEnlaces('lleno');
        throw e;
      }
    }
    const faltan = a.trozos - trozos.presentes(id).length;
    // tambien al repetir el ultimo: puede que la vez anterior no se pudiera guardar el JSON
    if (faltan === 0 && !a.completo) this.cambiar(id, (c) => { c.archivo!.completo = true; });
    return { faltan };
  }

  /** El archivo de una invitacion viva y los trozos que ya estan en disco; undefined si no hay. */
  archivoDe(id: string): (ArchivoVisto & { tiene: number[] }) | undefined {
    const trozos = this.exigirTrozos();
    const i = this.mapa.get(id);
    if (!i?.archivo || this.vencida(i)) return undefined;
    return { ...archivoVisto(i.archivo), tiene: trozos.presentes(id) };
  }

  /** Un trozo para R: solo con la entrega ya guardada para ese testigo, y cada uno hasta DESCARGAS_POR_TROZO veces. */
  trozoPara(id: string, testigo: string, n: number): Buffer {
    const trozos = this.exigirTrozos();
    const i = this.viva(id);
    if (!this.deTestigo(i, testigo).entrega) throw new ErrorEnlaces('orden');
    if (!i.archivo || !Number.isInteger(n) || n < 0 || n >= i.archivo.trozos) throw new ErrorEnlaces('vencida');
    const veces = this.descargas.get(id) ?? new Map<number, number>();
    const van = veces.get(n) ?? 0;
    if (van >= (this.topesArchivos.descargasPorTrozo ?? DESCARGAS_POR_TROZO)) throw new ErrorEnlaces('vencida');
    const datos = trozos.leer(id, n);
    if (!datos) throw new ErrorEnlaces('vencida');
    this.descargas.set(id, veces.set(n, van + 1));
    return datos;
  }

  /**
   * De quien es el archivo que denuncia ese testigo: solo quien fue aprobado, hasta 24 h despues de su acuse, aunque
   * E ya la haya cancelado o haya vencido (entonces responde su rastro); si no, `vencida`. Queda marcada, y `anotar` se llama solo la primera vez, antes de guardar la marca: si lanza, la
   * denuncia no cuenta y se puede repetir. No borra nada, ni cambia la version que ve E: no tiene por que enterarse.
   */
  denunciar(
    id: string, testigo: string, anotar: (d: { ikE: string; cuenta: string | null; red: string }) => void = () => {},
  ): { ikE: string; cuenta: string | null; red: string } {
    this.exigirTrozos();
    // una vencida que la purga aun no quito vale igual: al quitarla quedaria su rastro
    const i = this.mapa.get(id);
    const suya = i !== undefined && this.denunciable(i, testigo);
    let rastro: Rastro | undefined;
    if (!suya) for (const r of this.rastros) if (r.id === id && igual(r.testigo, testigo) && this.reloj() < r.hasta) rastro = r;
    const de = suya ? { ikE: i.ikE, cuenta: i.archivo!.cuenta, red: i.archivo!.red, ya: i.denunciada } : rastro && { ...rastro, ya: rastro.denunciada };
    if (!de) throw new ErrorEnlaces('vencida');
    const d = { ikE: de.ikE, cuenta: de.cuenta, red: de.red };
    if (de.ya) return d;
    anotar(d);
    const rastrosAntes = this.rastros;
    if (suya) this.mapa.set(id, { ...clonar(i), denunciada: true });
    else this.rastros = this.rastros.map((r) => (r === rastro ? { ...r, denunciada: true } : r));
    try {
      this.guardar();
    } catch (x) {
      if (suya) this.mapa.set(id, i);
      this.rastros = rastrosAntes;
      throw x;
    }
    return d;
  }

  // Ese testigo fue aprobado en esa invitacion, tenia archivo y, si ya mando el acuse, fue hace menos de 24 h.
  private denunciable(i: Invitacion, testigo: string): boolean {
    if (!i.archivo) return false;
    const aprobado = i.solicitud?.entrega !== undefined && igual(i.solicitud.testigo, testigo);
    const acusado =
      i.acusada !== null && igual(i.acusada, testigo) && i.acusadaEn !== undefined && this.reloj() - i.acusadaEn < PLAZO_DENUNCIA_MS;
    return aprobado || acusado;
  }

  /** Orden del operador: destruye el enlace y borra sus trozos. false si no hay un archivo vivo con ese id. */
  quitarArchivo(id: string): boolean {
    this.exigirTrozos();
    const i = this.mapa.get(id);
    if (!i?.archivo || i.c === null || this.vencida(i)) return false;
    this.cambiar(id, (c) => {
      cerrar(c, 'cerrada');
      destruir(c);
    });
    return true;
  }

  private abandonada(i: Invitacion): boolean {
    return i.c !== null && subiendo(i) && this.reloj() - i.archivo!.declarado >= this.topesArchivos.incompletaMs;
  }

  /**
   * Borra las invitaciones vencidas (con su c, su nonce y sus trozos) y las que tienen una subida abandonada, cierra
   * las solicitudes de 24 h o mas y olvida a los emisores que se quedaron sin invitaciones y los rastros que ya no
   * sirven. Avisa de cada cambio.
   */
  purgar(): void {
    const cambios: Array<[string, string]> = [];
    for (const [id, i] of this.mapa) {
      if (this.vencida(i) || this.abandonada(i)) {
        this.mapa.delete(id);
        this.rastros = this.rastrosSin(id, i);
        if (i.archivo) this.sobrantes.add(id);
        this.bytes -= i.c?.length ?? 0;
        cambios.push([i.ikE, id]);
      } else if (i.solicitud && !i.solicitud.entrega && !i.filtrada && this.caduca(i.solicitud)) {
        const copia = clonar(i);
        cerrar(copia, 'cerrada');
        this.mapa.set(id, copia);
        cambios.push([i.ikE, id]);
      }
    }
    const rastros = this.rastros.filter((r) => this.reloj() < r.hasta);
    const caidos = this.rastros.length - rastros.length;
    this.rastros = rastros;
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
    // con borrados de trozos pendientes tambien se guarda: es lo que los reintenta
    if (cambios.length === 0 && olvidados === 0 && caidos === 0 && this.sobrantes.size === 0) return;
    // si guardar falla, lo vencido ya no se sirve (queda fuera de la memoria) y el disco se pone al dia con el proximo cambio
    try {
      this.guardar();
    } finally {
      for (const [ikE, id] of cambios) this.alCambiar(ikE, id);
    }
  }

  /**
   * Temporal + fsync + rename, modo 600. `sinTrozos` es una invitacion que con este cambio pierde sus trozos: se
   * borran despues de guardar, nunca antes (un corte en medio deja huerfanos, que se barren al arrancar).
   */
  guardar(sinTrozos?: string): void {
    this.escribirJson();
    if (sinTrozos !== undefined) this.sobrantes.add(sinTrozos);
    for (const id of this.sobrantes) {
      this.descargas.delete(id);
      try {
        this.trozos?.borrar(id);
        this.sobrantes.delete(id);
      } catch {
        // queda pendiente para el proximo guardado o la proxima purga
      }
    }
    if (this.sobrantes.size > 0) console.error(`relevo: no se pudieron borrar los trozos de ${this.sobrantes.size} archivo(s); se reintenta`);
  }

  private escribirJson(): void {
    const tmp = join(dirname(this.ruta), `.${basename(this.ruta)}.tmp`);
    const datos = JSON.stringify({
      version: 1, sal: this.sal, invitaciones: Object.fromEntries(this.mapa), emisores: Object.fromEntries(this.emisores),
      ...(this.rastros.length > 0 ? { rastros: this.rastros } : {}),
    });
    try {
      const fd = openSync(tmp, 'w', 0o600);
      try {
        // no writeSync: con el disco casi lleno escribe una parte y no lanza
        writeFileSync(fd, datos);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.ruta);
    } catch (e) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // el proximo guardado lo reescribe
      }
      throw e;
    }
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
