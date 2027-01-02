// Almacen de buzones: JSON en disco (escritura atomica, modo 600), cargado en memoria al arrancar.
// Los mensajes son opacos: el relevo nunca los interpreta.
import { chmodSync, closeSync, existsSync, fchmodSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { suscripcionValida } from './push.js';
import { dirname, basename, join } from 'node:path';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import type { RegistroAgente } from './agentes.js';
import { llaveValida } from './auth.js';

export const VENCE_MAX_MS = 86_400_000;
/** Lo que se sigue aceptando de los clientes de antes en los buzones migrados, como maximo. */
export const GRACIA_MS = 14 * 86_400_000;
/** Lo que dura el buzon de un telefono desde que su agente lo saca de la lista. */
export const QUITADO_MS = 86_400_000;
/** Lo que le queda a la gracia cuando ya se vio al cliente nuevo: en el mismo telefono puede seguir abierta la app de antes. */
export const MARGEN_GRACIA_MS = 86_400_000;

/**
 * Topes del almacen: el relevo es publico y puede compartir servidor con otros sitios, asi que el disco que puede ocupar
 * queda acotado: 32 agentes x 512 KiB = 16 MiB, y 32 x 12 = 384 buzones. Un buzon que su dueno no lee en 30 dias se borra.
 */
export interface TopesBuzones {
  buzones: number;
  mensajes: number;
  bytesBuzon: number;
  bytesTotal: number;
  inactivoMs: number;
  /** buzones por agente, contando siempre el suyo */
  buzonesPorAgente: number;
  /** bytes de mensajes por agente: los de su buzon y los de todos sus telefonos */
  bytesAgente: number;
}
export const TOPES_BUZONES: TopesBuzones = {
  buzones: 384,
  mensajes: 50,
  bytesBuzon: 262_144,
  bytesTotal: 16_777_216,
  inactivoMs: 30 * 86_400_000,
  buzonesPorAgente: 12,
  bytesAgente: 524_288,
};
// la hora de lectura se guarda en disco solo si avanzo al menos esto (no se reescribe el archivo en cada sondeo)
const LEIDO_GUARDAR_MS = 3_600_000;

export type Tipo = 'ed25519' | 'p256';

export interface Suscripcion {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
export interface Mensaje {
  n: number;
  cuerpo: unknown;
  creado: number;
  /** bytes del cuerpo en JSON */
  bytes: number;
}
export interface Buzon {
  tipo: Tipo;
  publica: string;
  push: Suscripcion | null;
  siguiente: number;
  mensajes: Mensaje[];
  /** ultima vez que el dueno lo creo o lo leyo (ms) */
  leido: number;
  /** cambia si el buzon se crea de nuevo: un acuse de antes no borra mensajes con el mismo n */
  epoca: string;
  /** buzon del agente que respalda este telefono */
  agente?: string;
  /** sesion de emparejar que respalda este buzon, mientras es provisional */
  sesion?: string;
  /** hora (ms) en que vence un buzon provisional, o uno que su agente quito (ese no tiene `sesion`); leer no la mueve */
  vence?: number;
  /** hasta cuando (ms) se entrega sin `acuse=1`; solo en los buzones migrados */
  lecturaViejaHasta?: number;
  /** hasta cuando (ms) se aceptan mensajes sin firma; solo en los buzones migrados */
  sinFirmaHasta?: number;
  /** su telefono ya leyo con acuse; solo en los buzones migrados */
  leyoConAcuse?: boolean;
}

/** Quien responde por un buzon de telefono. */
export type Respaldo = Pick<Buzon, 'agente' | 'sesion' | 'vence'>;

/** Los ids que la app del telefono elegia al azar. Uno de otro largo es de un agente o de otra llave: no se hace alias. */
const LARGO_ID_VIEJO = 22;

const FORMA_EPOCA = /^[A-Za-z0-9_-]{11}$/;

function epocaNueva(): string {
  return b64u(azar(8));
}

// lo que ocupa en el archivo: el texto ya escapado (un caracter de control cuenta 6 bytes, no 1)
function bytesDe(cuerpo: unknown): number {
  return Buffer.byteLength(JSON.stringify(cuerpo));
}

/** `b`, de la lista de `reg`, queda firme; fuera de ella y sin plazo, recibe uno. El mismo objeto si no cambia nada. */
function segunLista(b: Buzon, reg: RegistroAgente, ahora: number): Buzon {
  if (reg.telefonos.includes(b.publica)) {
    if (b.sesion === undefined && b.vence === undefined) return b;
    const firme = { ...b };
    delete firme.sesion;
    delete firme.vence;
    return firme;
  }
  // quien nunca mando una lista no quito a nadie
  return b.vence === undefined && reg.respaldoTs > 0 ? { ...b, vence: ahora + QUITADO_MS } : b;
}

// Un buzon leido del archivo con la forma que el resto del codigo da por cierta.
function buzonValido(b: unknown): b is Buzon {
  if (typeof b !== 'object' || b === null) return false;
  const x = b as Record<string, unknown>;
  return (
    (x.tipo === 'ed25519' || x.tipo === 'p256') && typeof x.publica === 'string' && Number.isSafeInteger(x.siguiente) &&
    Array.isArray(x.mensajes) &&
    x.mensajes.every((m) => typeof m === 'object' && m !== null && Number.isSafeInteger((m as Mensaje).n) && typeof (m as Mensaje).creado === 'number')
  );
}

/** El relevo no puede arrancar por uno de sus archivos (el de buzones o el de agentes). El mensaje es para el dueno del servidor: una linea, sin traza. */
export class ErrorArchivoBuzones extends Error {
  readonly code: string | undefined;
  constructor(que: string, ruta: string, causa: unknown) {
    const code = (causa as NodeJS.ErrnoException | null)?.code;
    super(
      `No se pudo ${que} (${ruta}). El relevo no arranca para no perder los teléfonos conectados; ese archivo quedó intacto. ` +
        `Revisa que el archivo y su carpeta sean del usuario del servicio, que tenga permiso para leerlos y escribirlos, y que quede espacio en el disco. ` +
        `Código del error: ${code ?? 'desconocido'}.`,
      { cause: causa },
    );
    this.name = 'ErrorArchivoBuzones';
    this.code = code;
  }
}

/** Corre `f`; si falla, lanza el ErrorArchivoBuzones que lo explica. */
export function alArrancar<T>(que: string, ruta: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw new ErrorArchivoBuzones(que, ruta, e);
  }
}

/** Sincroniza la carpeta: un archivo nuevo o un cambio de nombre tambien debe llegar al disco. */
function sincronizarCarpeta(ruta: string): void {
  try {
    const dir = openSync(dirname(ruta), 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // hay sistemas de archivos que no dejan sincronizar un directorio
  }
}

/**
 * Copia identica del archivo v1, modo 600, junto al original: `<archivo>.v1-<AAAAMMDDTHHMMSSZ>`, con `-2`, `-3`... si
 * ya hay una con ese nombre. Se escribe en un temporal y toma su nombre ya entera: un corte no deja una a medias que
 * parezca buena. Lanza si no se pudo.
 */
function copiarV1(ruta: string, datos: Buffer, ahora: number): string {
  const base = `${ruta}.v1-${new Date(ahora).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '')}`;
  const tmp = join(dirname(ruta), `.${basename(ruta)}.v1.tmp`);
  // se quita, no se reescribe: tras un corte puede ser el mismo archivo que una copia ya terminada
  rmSync(tmp, { force: true });
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, datos);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let i = 1; ; i++) {
      const copia = i === 1 ? base : `${base}-${i}`;
      try {
        // a diferencia de rename, no pisa una que ya exista
        linkSync(tmp, copia);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') continue;
        // hay discos sin enlaces duros: ahi se mira antes si el nombre esta libre
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV') throw e;
        if (existsSync(copia)) continue;
        renameSync(tmp, copia);
      }
      return copia;
    }
  } finally {
    quitar(tmp);
    sincronizarCarpeta(ruta);
  }
}

function quitar(ruta: string): void {
  try {
    rmSync(ruta, { force: true });
  } catch {
    // sobra un archivo, no falta ninguno
  }
}

/** Junta los buzones de una misma llave. `grupo[0]` es el que ya estaba en el id derivado, si lo habia. */
function juntar(grupo: Buzon[]): Buzon {
  if (grupo.length === 1) return grupo[0]!;
  const porLectura = [...grupo].sort((a, b) => b.leido - a.leido);
  // orden estable: con la misma hora de llegada, los de un mismo buzon no se desordenan
  const mensajes = grupo
    .flatMap((b) => b.mensajes)
    .sort((a, b) => a.creado - b.creado)
    .map((m, i) => ({ ...m, n: i + 1 }));
  return {
    ...porLectura[0]!,
    push: porLectura.find((b) => b.push)?.push ?? null,
    siguiente: mensajes.length + 1,
    mensajes,
    // los `n` de antes ya no valen: un acuse o una marca de la otra numeracion no debe tocar estos
    epoca: epocaNueva(),
  };
}

export class Buzones {
  private mapa = new Map<string, Buzon>();
  /** id viejo de un telefono -> su id derivado */
  private alias = new Map<string, string>();
  private total = 0;
  private readonly topes: TopesBuzones;
  /** true si este arranque migro un archivo v1 */
  readonly migrado: boolean = false;

  constructor(
    private ruta: string,
    private reloj: () => number,
    topes: Partial<TopesBuzones> = {},
  ) {
    this.topes = { ...TOPES_BUZONES, ...topes };
    // solo ENOENT es «no hay archivo»: si no se puede leer (permisos, tambien de la carpeta, o disco) lanza y queda donde esta
    const crudo = alArrancar('leer el archivo de buzones', ruta, () => {
      try {
        return readFileSync(ruta);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    });
    if (crudo === null) return;
    let j: { version?: unknown; buzones?: Record<string, unknown>; alias?: unknown };
    try {
      const leido: unknown = JSON.parse(crudo.toString('utf8'));
      if (typeof leido !== 'object' || leido === null) throw new Error('forma');
      j = leido as typeof j;
      if (j.buzones !== undefined && (typeof j.buzones !== 'object' || j.buzones === null)) throw new Error('forma');
    } catch {
      // un archivo dañado no impide arrancar (systemd reiniciaria en bucle): se aparta y se empieza vacio;
      // los dueños vuelven a registrar su buzon con su llave
      const malo = `${ruta}.malo-${this.reloj()}`;
      alArrancar('apartar el archivo de buzones, que está dañado', ruta, () => renameSync(ruta, malo));
      console.error(`relevo: el archivo de buzones no se pudo leer; se aparto como ${basename(malo)} y se empieza vacio`);
      return;
    }
    // sin copia no se migra ni se arranca: esto lanza y el archivo queda intacto
    const copia = j.version === 2 ? null : alArrancar('hacer la copia del archivo de buzones', ruta, () => copiarV1(ruta, crudo, this.reloj()));
    const epocaCambiada = this.cargar(j.buzones ?? {}, copia !== null);
    if (copia === null) this.cargarAlias(j.alias);
    // nunca se reutiliza un `n`: un archivo restaurado de una copia vieja retrocede la numeracion con la misma epoca, y
    // el lector tomaria un mensaje nuevo por uno que ya vio. La hora en ms siempre va por delante (60 mensajes/min)
    for (const b of this.mapa.values()) b.siguiente = Math.max(b.siguiente, this.reloj());
    this.recontar();
    if (copia !== null) {
      this.migrado = true;
      // en el acto: si no, cada reinicio volveria a contar la gracia
      alArrancar('guardar el archivo de buzones en su formato nuevo', ruta, () => {
        try {
          this.guardar();
        } catch (e) {
          // el original sigue en su sitio; sin esto, cada reintento de systemd dejaria otra copia
          quitar(copia);
          throw e;
        }
      });
      console.error(`relevo: el archivo de buzones paso a la version 2; el de antes quedo en ${basename(copia)}`);
    }
    alArrancar('guardar el archivo de buzones', ruta, () => this.purgar());
    if (epocaCambiada && copia === null) {
      try {
        this.guardar();
      } catch {
        // queda en memoria; se guarda con el proximo cambio (si no, al reiniciar sale otra y se repite la entrega)
      }
    }
  }

  /** Pasa a memoria los buzones del archivo; con `migrar`, como v1. Devuelve true si alguno recibio una epoca nueva. */
  private cargar(buzones: Record<string, unknown>, migrar: boolean): boolean {
    const ahora = this.reloj();
    let descartados = 0;
    let epocaCambiada = false;
    // solo al migrar: los telefonos por su id derivado, con el id que tenia cada uno
    const telefonos = new Map<string, Array<{ id: string; b: Buzon }>>();
    for (const [id, b] of Object.entries(buzones)) {
      if (!buzonValido(b) || (migrar && b.tipo === 'p256' && !llaveValida('p256', b.publica))) {
        descartados++;
        continue;
      }
      if (b.push && !suscripcionValida(b.push)) b.push = null;
      // archivos de antes de los topes: sin hora de lectura cuenta desde ahora
      if (typeof b.leido !== 'number') b.leido = ahora;
      // archivos de antes del acuse, o una epoca que los clientes no aceptarian
      if (typeof b.epoca !== 'string' || !FORMA_EPOCA.test(b.epoca)) {
        b.epoca = epocaNueva();
        epocaCambiada = true;
      }
      if (typeof b.agente !== 'string') delete b.agente;
      if (typeof b.sesion !== 'string') delete b.sesion;
      if (!Number.isSafeInteger(b.vence)) delete b.vence;
      // sin cuerpo no se puede medir ni entregar, y el relevo no arrancaria
      b.mensajes = b.mensajes.filter((m) => m.cuerpo !== undefined);
      for (const m of b.mensajes) if (typeof m.bytes !== 'number') m.bytes = bytesDe(m.cuerpo);
      if (migrar) {
        // restos de una migracion anterior (volvio el relevo viejo y guardo como v1): no valen para esta
        delete b.leyoConAcuse;
        delete b.sesion;
        delete b.vence;
      }
      if (!migrar || b.tipo !== 'p256') {
        this.mapa.set(id, b);
        continue;
      }
      const nuevo = idBuzonTelefono(deB64u(b.publica));
      const grupo = telefonos.get(nuevo) ?? [];
      telefonos.set(nuevo, grupo);
      if (id === nuevo) grupo.unshift({ id, b });
      else grupo.push({ id, b });
    }
    for (const [nuevo, grupo] of telefonos) {
      // el id derivado es de quien tiene esa llave: si otro dueño lo ocupaba, sale
      if (this.mapa.has(nuevo)) descartados++;
      this.mapa.set(nuevo, juntar(grupo.map((x) => x.b)));
      for (const { id } of grupo) if (id !== nuevo && id.length === LARGO_ID_VIEJO) this.alias.set(id, nuevo);
    }
    // un id que tiene buzon propio no es alias de otro
    for (const id of this.mapa.keys()) this.alias.delete(id);
    if (migrar) {
      for (const b of this.mapa.values()) {
        b.lecturaViejaHasta = ahora + GRACIA_MS;
        b.sinFirmaHasta = ahora + GRACIA_MS;
      }
    }
    if (descartados > 0) console.error(`relevo: ${descartados} buzon(es) con forma invalida en el archivo se descartaron`);
    return epocaCambiada;
  }

  private cargarAlias(alias: unknown): void {
    if (typeof alias !== 'object' || alias === null) return;
    for (const [viejo, nuevo] of Object.entries(alias)) {
      if (typeof nuevo === 'string' && this.mapa.has(nuevo) && !this.mapa.has(viejo)) this.alias.set(viejo, nuevo);
    }
  }

  /** El id del buzon que responde por `id`: el derivado si `id` es el de antes de un telefono, o el mismo. */
  resolver(id: string): string {
    return this.mapa.has(id) ? id : (this.alias.get(id) ?? id);
  }

  /** Quita los alias que llevan a un buzon borrado y los devuelve. */
  private quitarAlias(id: string): string[] {
    const viejos = [...this.alias].filter(([, nuevo]) => nuevo === id).map(([viejo]) => viejo);
    for (const v of viejos) this.alias.delete(v);
    return viejos;
  }

  private recontar(): void {
    this.total = 0;
    for (const b of this.mapa.values()) for (const m of b.mensajes) this.total += m.bytes;
  }

  private static bytesBuzon(b: Buzon): number {
    return b.mensajes.reduce((a, m) => a + m.bytes, 0);
  }

  obtener(id: string): Buzon | undefined {
    return this.mapa.get(id);
  }

  /** Los buzones de agente, con la llave que los firma. */
  agentes(): Array<{ id: string; publica: string }> {
    return [...this.mapa].filter(([, b]) => b.tipo === 'ed25519').map(([id, b]) => ({ id, publica: b.publica }));
  }

  /** Si cabe un buzon nuevo. */
  hayLugar(): boolean {
    return this.mapa.size < this.topes.buzones;
  }

  private vencio(b: Buzon): boolean {
    return b.vence !== undefined && this.reloj() >= b.vence;
  }

  /** Si su plazo ya paso, aunque la purga no lo haya borrado todavia. */
  vencido(id: string): boolean {
    const b = this.mapa.get(id);
    return b !== undefined && this.vencio(b);
  }

  /** Los buzones vivos de los telefonos de un agente. */
  private deAgente(mapa: Map<string, Buzon>, idAgente: string): Array<[string, Buzon]> {
    return [...mapa].filter(([, b]) => b.tipo === 'p256' && b.agente === idAgente && !this.vencio(b));
  }

  /**
   * Los que se pueden borrar para hacer lugar, en orden: los que su agente quito, del mas antiguo al mas nuevo, y para uno
   * de la lista (`enLista`) tambien los provisionales, el que vence antes primero.
   */
  private static desalojables(suyos: Array<[string, Buzon]>, enLista: boolean): Array<[string, Buzon]> {
    const conPlazo = suyos.filter(([, b]) => b.vence !== undefined).sort((a, b) => a[1].vence! - b[1].vence!);
    const quitados = conPlazo.filter(([, b]) => b.sesion === undefined);
    return enLista ? [...quitados, ...conPlazo.filter(([, b]) => b.sesion !== undefined)] : quitados;
  }

  /** Si todavia se le entrega a quien lee sin acusar. */
  aceptaLecturaVieja(id: string): boolean {
    return this.reloj() < (this.mapa.get(id)?.lecturaViejaHasta ?? 0);
  }

  /** Si todavia recibe mensajes sin firma. */
  aceptaSinFirma(id: string): boolean {
    return this.reloj() < (this.mapa.get(id)?.sinFirmaHasta ?? 0);
  }

  /**
   * Un telefono leyo con acuse: a la app de antes le quedan 24 h para leer, y quiza tambien a los depositos sin firma de los
   * agentes que lo tienen en su lista. Solo cuenta la primera vez. Si no se puede guardar, se repite en la lectura siguiente.
   */
  leidoConAcuse(id: string, agentes: Array<[string, RegistroAgente]>): void {
    const b = this.mapa.get(id);
    if (b?.tipo !== 'p256' || b.lecturaViejaHasta === undefined || b.leyoConAcuse) return;
    const mapa = new Map(this.mapa);
    mapa.set(id, { ...b, leyoConAcuse: true, lecturaViejaHasta: Math.min(b.lecturaViejaHasta, this.reloj() + MARGEN_GRACIA_MS) });
    for (const [idAgente, reg] of agentes) if (reg.telefonos.includes(b.publica)) this.acortarSinFirma(mapa, idAgente, reg);
    this.intentarReemplazar(mapa);
  }

  /** El agente presento su prueba: es el nuevo, y ese lee con acuse. */
  cerrarLecturaVieja(id: string): void {
    const b = this.mapa.get(id);
    if (b?.lecturaViejaHasta) this.intentarReemplazar(new Map(this.mapa).set(id, { ...b, lecturaViejaHasta: 0 }));
  }

  /**
   * Cuando todos los telefonos de la lista que tienen buzon ya leyeron con acuse (uno creado despues de migrar nace asi), al
   * buzon del agente le quedan 24 h de depositos sin firma. La fecha solo baja. Devuelve si cambio.
   */
  private acortarSinFirma(mapa: Map<string, Buzon>, idAgente: string, reg: RegistroAgente): boolean {
    const b = mapa.get(idAgente);
    if (b?.sinFirmaHasta === undefined || b.publica !== reg.ed25519) return false;
    const hasta = this.reloj() + MARGEN_GRACIA_MS;
    if (b.sinFirmaHasta <= hasta) return false;
    const falta = reg.telefonos.some((publica) => {
      const t = mapa.get(idBuzonTelefono(deB64u(publica)));
      return t?.lecturaViejaHasta !== undefined && !t.leyoConAcuse;
    });
    if (falta) return false;
    mapa.set(idAgente, { ...b, sinFirmaHasta: hasta });
    return true;
  }

  provisionalesVivos(idAgente: string, sesion: string): number {
    return this.deAgente(this.mapa, idAgente).filter(([, b]) => b.sesion === sesion).length;
  }

  /**
   * Si un alta que nombra a ese agente une el buzon a el: solo si lo tiene en su lista, tambien uno migrado que no tiene
   * ninguno. Si no, cualquiera llenaria la cuenta de otro con sus buzones.
   */
  private static cambiaA(b: Buzon, idAgente: string, enLista: boolean): boolean {
    return b.agente !== idAgente && enLista;
  }

  /**
   * Si el agente tiene lugar para el buzon `id` que lo nombra, aunque sea desalojando. Siempre true si el buzon
   * ya existe y no cambia de agente.
   */
  hayLugarDe(idAgente: string, id: string, enLista: boolean): boolean {
    const b = this.mapa.get(id);
    if (b && !Buzones.cambiaA(b, idAgente, enLista)) return true;
    const suyos = this.deAgente(this.mapa, idAgente);
    const sobran = 2 + suyos.length - this.topes.buzonesPorAgente;
    return sobran <= Buzones.desalojables(suyos, enLista).length;
  }

  /** Saca de `mapa` los desalojables hasta que, con `nuevos` mas, el agente no pase de su tope. */
  private desalojar(mapa: Map<string, Buzon>, idAgente: string, nuevos = 0, enLista = false): void {
    const suyos = this.deAgente(mapa, idAgente);
    const sobran = 1 + suyos.length + nuevos - this.topes.buzonesPorAgente;
    if (sobran > 0) for (const [id] of Buzones.desalojables(suyos, enLista).slice(0, sobran)) mapa.delete(id);
  }

  /** Cambia el mapa entero y lo guarda; si no se puede, todo queda como estaba. */
  private reemplazar(mapa: Map<string, Buzon>, persistir = true): void {
    const antes = { mapa: this.mapa, alias: this.alias };
    this.mapa = mapa;
    this.alias = new Map([...antes.alias].filter(([, id]) => mapa.has(id)));
    this.recontar();
    if (!persistir) return;
    try {
      this.guardar();
    } catch (e) {
      this.mapa = antes.mapa;
      this.alias = antes.alias;
      this.recontar();
      throw e;
    }
  }

  /** Lo mismo para lo que puede esperar: si no se guarda, no cambia nada y no falla la peticion. */
  private intentarReemplazar(mapa: Map<string, Buzon>): void {
    try {
      this.reemplazar(mapa);
    } catch {
      // se repite en la proxima ocasion
    }
  }

  /**
   * Pone los buzones de acuerdo con la lista que mando un agente: los de la lista quedan firmes, y los suyos que no estan
   * vencen en 24 h. Solo toma los que no tienen agente: nunca le quita uno a otro, y no crea ninguno. Quien manda una lista
   * firma lo que deja: sus telefonos ya no reciben nada sin firma.
   */
  aplicarRespaldo(idAgente: string, reg: RegistroAgente): void {
    this.aplicarRespaldos([[idAgente, reg]], true);
  }

  /**
   * Lo mismo con varios agentes, en una sola escritura. Al arrancar: un corte pudo caer entre los dos archivos. Ahi no se
   * toca la gracia (`recibida`): la lista puede ser de antes de volver al relevo viejo, y el agente que corre, el viejo.
   */
  aplicarRespaldos(lista: Array<[string, RegistroAgente]>, recibida = false): void {
    const ahora = this.reloj();
    const mapa = new Map(this.mapa);
    let cambio = false;
    for (const [idAgente, reg] of lista) {
      for (const [id, b] of mapa) {
        if (b.tipo !== 'p256') continue;
        const toma = b.agente === undefined && reg.telefonos.includes(b.publica);
        if (!toma && b.agente !== idAgente) continue;
        let n = segunLista(toma ? { ...b, agente: idAgente } : b, reg, ahora);
        if (recibida && n.sinFirmaHasta && reg.telefonos.includes(n.publica)) n = { ...n, sinFirmaHasta: 0 };
        if (n === b) continue;
        mapa.set(id, n);
        cambio = true;
      }
      const habia = mapa.size;
      this.desalojar(mapa, idAgente);
      if (mapa.size !== habia) cambio = true;
      if (recibida && this.acortarSinFirma(mapa, idAgente, reg)) cambio = true;
    }
    if (cambio) this.reemplazar(mapa);
  }

  /**
   * El telefono, en un alta firmada, nombra a su agente: pasa a el solo si lo tiene en su lista (ver cambiaA). Uno migrado
   * no necesita esto: lo toma la lista (ver aplicarRespaldo). `cupo`: el agente no tiene lugar, y el buzon queda como estaba.
   */
  nombrarAgente(id: string, idAgente: string, reg: RegistroAgente | undefined): 'ok' | 'cupo' {
    const b = this.mapa.get(id);
    if (!b || b.tipo !== 'p256') return 'ok';
    const enLista = reg?.telefonos.includes(b.publica) ?? false;
    const cambia = Buzones.cambiaA(b, idAgente, enLista);
    if (!cambia && b.agente !== idAgente) return 'ok';
    if (!this.hayLugarDe(idAgente, id, enLista)) return 'cupo';
    const con = cambia ? { ...b, agente: idAgente } : b;
    const n = reg ? segunLista(con, reg, this.reloj()) : con;
    if (n === b) return 'ok';
    const mapa = new Map(this.mapa);
    if (cambia) this.desalojar(mapa, idAgente, 1, enLista);
    this.reemplazar(mapa.set(id, n));
    return 'ok';
  }

  /** `respaldo` y `enLista` (si su agente lo tiene en ella): de un telefono nuevo; en uno que ya existe no cambian nada (ver nombrarAgente). */
  crear(id: string, tipo: Tipo, publica: string, persistir = true, respaldo: Respaldo = {}, enLista = false): 'creado' | 'conflicto' | 'tope' {
    const b = this.mapa.get(id);
    if (b) {
      if (b.tipo !== tipo || b.publica !== publica) return 'conflicto';
      // volver a registrarlo con su llave cuenta como lectura del dueno
      this.leido(id);
      return 'creado';
    }
    if (this.mapa.size >= this.topes.buzones) return 'tope';
    const mapa = new Map(this.mapa);
    if (respaldo.agente !== undefined) {
      if (!this.hayLugarDe(respaldo.agente, id, enLista)) return 'tope';
      this.desalojar(mapa, respaldo.agente, 1, enLista);
    }
    mapa.set(id, { tipo, publica, push: null, siguiente: 1, mensajes: [], leido: this.reloj(), epoca: epocaNueva(), ...respaldo });
    this.reemplazar(mapa, persistir);
    return 'creado';
  }

  /**
   * Los bytes que ya ocupa el agente de ese buzon, entre el suyo y los de sus telefonos; tambien los vencidos que falta
   * purgar, que siguen en el total. Los telefonos migrados que aun no tienen agente cuentan juntos, como si fueran de uno.
   */
  private bytesDelAgente(id: string, b: Buzon): number {
    const idAgente = b.tipo === 'ed25519' ? id : b.agente;
    let suma = 0;
    for (const [otro, x] of this.mapa) {
      if ((x.tipo === 'ed25519' ? otro : x.agente) !== idAgente) continue;
      this.vencidos(x);
      suma += Buzones.bytesBuzon(x);
    }
    return suma;
  }

  /** Si ese mensaje cabe ahora en el buzon, sin dejarlo. `cupo`: su agente ya ocupa todo lo suyo. */
  cabe(id: string, cuerpo: unknown): 'ok' | 'lleno' | 'cupo' | 'lleno-total' | 'nada' {
    const b = this.mapa.get(id);
    if (!b) return 'nada';
    this.vencidos(b);
    const bytes = bytesDe(cuerpo);
    if (b.mensajes.length >= this.topes.mensajes || Buzones.bytesBuzon(b) + bytes > this.topes.bytesBuzon) return 'lleno';
    if (this.bytesDelAgente(id, b) + bytes > this.topes.bytesAgente) return 'cupo';
    if (this.total + bytes > this.topes.bytesTotal) {
      // puede que lo ocupado sea de mensajes vencidos de otros buzones
      this.purgarMensajes();
      if (this.total + bytes > this.topes.bytesTotal) return 'lleno-total';
    }
    return 'ok';
  }

  dejar(id: string, cuerpo: unknown): ReturnType<Buzones['cabe']> {
    const cabe = this.cabe(id, cuerpo);
    if (cabe !== 'ok') return cabe;
    const b = this.mapa.get(id)!;
    const bytes = bytesDe(cuerpo);
    const antes = b.mensajes;
    const sig = b.siguiente;
    b.mensajes = [...antes, { n: b.siguiente++, cuerpo, creado: this.reloj(), bytes }];
    this.total += bytes;
    try {
      this.guardar();
    } catch (e) {
      b.mensajes = antes;
      b.siguiente = sig;
      this.total -= bytes;
      throw e;
    }
    return 'ok';
  }

  /** El dueno se presento (lectura firmada o registro): el buzon no vence por inactividad. */
  leido(id: string): void {
    const b = this.mapa.get(id);
    if (!b) return;
    const antes = b.leido;
    b.leido = this.reloj();
    if (b.leido - antes < LEIDO_GUARDAR_MS) return;
    try {
      this.guardar();
    } catch {
      // queda en memoria; se guarda con el proximo cambio
    }
  }

  /** Entrega y borra lo vigente. */
  tomar(id: string): Array<{ n: number; cuerpo: unknown }> {
    const b = this.mapa.get(id);
    if (!b) return [];
    this.vencidos(b);
    const salida = b.mensajes.map((m) => ({ n: m.n, cuerpo: m.cuerpo }));
    if (b.mensajes.length > 0) {
      const antes = b.mensajes;
      const liberados = Buzones.bytesBuzon(b);
      b.mensajes = [];
      this.total -= liberados;
      try {
        this.guardar();
      } catch (e) {
        b.mensajes = antes;
        this.total += liberados;
        throw e;
      }
    }
    return salida;
  }

  /** Entrega lo vigente sin borrarlo: se borra cuando el dueno lo acusa. */
  pendientes(id: string): { epoca: string; mensajes: Array<{ n: number; cuerpo: unknown }> } {
    const b = this.mapa.get(id);
    if (!b) return { epoca: '', mensajes: [] };
    this.vencidos(b);
    return { epoca: b.epoca, mensajes: b.mensajes.map((m) => ({ n: m.n, cuerpo: m.cuerpo })) };
  }

  /** Borra lo entregado hasta `hasta` (incluido). Repetirlo no hace nada. */
  acusar(id: string, epoca: string, hasta: number): 'ok' | 'epoca' | 'invalido' {
    const b = this.mapa.get(id);
    if (!b || b.epoca !== epoca) return 'epoca';
    if (!Number.isSafeInteger(hasta) || hasta < 0 || hasta >= b.siguiente) return 'invalido';
    this.vencidos(b);
    const antes = b.mensajes;
    const quedan = antes.filter((m) => m.n > hasta);
    if (quedan.length === antes.length) return 'ok';
    const bytes = Buzones.bytesBuzon(b);
    b.mensajes = quedan;
    const liberados = bytes - Buzones.bytesBuzon(b);
    this.total -= liberados;
    try {
      this.guardar();
    } catch (e) {
      b.mensajes = antes;
      this.total += liberados;
      throw e;
    }
    return 'ok';
  }

  hayPendientes(id: string): boolean {
    const b = this.mapa.get(id);
    if (!b) return false;
    this.vencidos(b);
    return b.mensajes.length > 0;
  }

  fijarPush(id: string, s: Suscripcion | null): void {
    const b = this.mapa.get(id);
    if (!b) return;
    const antes = b.push;
    b.push = s;
    try {
      this.guardar();
    } catch (e) {
      b.push = antes;
      throw e;
    }
  }

  borrar(id: string): void {
    const b = this.mapa.get(id);
    if (!b) return;
    this.mapa.delete(id);
    const viejos = this.quitarAlias(id);
    this.recontar();
    try {
      this.guardar();
    } catch (e) {
      this.mapa.set(id, b);
      for (const v of viejos) this.alias.set(v, id);
      this.recontar();
      throw e;
    }
  }

  /** Borra el buzon de un agente que saco el operador; los de sus telefonos vencen en 24 h, como los que un agente quita. */
  quitarAgente(id: string): void {
    const mapa = new Map(this.mapa);
    if (mapa.get(id)?.tipo === 'ed25519') mapa.delete(id);
    for (const [otro, b] of mapa) {
      if (b.tipo === 'p256' && b.agente === id && b.vence === undefined) mapa.set(otro, { ...b, vence: this.reloj() + QUITADO_MS });
    }
    this.reemplazar(mapa);
  }

  // quita los mensajes vencidos de todos los buzones; true si quito alguno
  private purgarMensajes(): boolean {
    let cambio = false;
    for (const b of this.mapa.values()) {
      const antes = b.mensajes.length;
      this.vencidos(b);
      if (b.mensajes.length !== antes) cambio = true;
    }
    return cambio;
  }

  /**
   * Quita los mensajes vencidos, los buzones con plazo (`vence`) cuando les llega, y los demas si su dueno no los lee hace
   * mas de 30 dias. Devuelve los ids de los buzones borrados.
   */
  purgar(): string[] {
    // si guardar falla, lo vencido queda filtrado en memoria (nunca se entrega) y se reintenta luego
    let cambio = this.purgarMensajes();
    const ahora = this.reloj();
    const borrados: string[] = [];
    for (const [id, b] of this.mapa) {
      if (b.vence !== undefined ? ahora >= b.vence : ahora - b.leido > this.topes.inactivoMs) {
        this.mapa.delete(id);
        this.quitarAlias(id);
        borrados.push(id);
      }
    }
    if (borrados.length > 0) {
      cambio = true;
      this.recontar();
    }
    if (cambio) this.guardar();
    return borrados;
  }

  private vencidos(b: Buzon): void {
    const ahora = this.reloj();
    const quedan = b.mensajes.filter((m) => ahora - m.creado <= VENCE_MAX_MS);
    if (quedan.length === b.mensajes.length) return;
    for (const m of b.mensajes) if (ahora - m.creado > VENCE_MAX_MS) this.total -= m.bytes;
    b.mensajes = quedan;
  }

  /** Temporal + fsync + rename, modo 600. */
  guardar(): void {
    const tmp = join(dirname(this.ruta), `.${basename(this.ruta)}.tmp`);
    const datos = JSON.stringify({ version: 2, buzones: Object.fromEntries(this.mapa), alias: Object.fromEntries(this.alias) });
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
    sincronizarCarpeta(this.ruta);
  }
}
