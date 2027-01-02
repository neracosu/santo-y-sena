// Almacen de buzones: JSON en disco (escritura atomica, modo 600), cargado en memoria al arrancar.
// Los mensajes son opacos: el relevo nunca los interpreta.
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { suscripcionValida } from './push.js';
import { dirname, basename, join } from 'node:path';
import { azar, b64u } from '@santo-y-sena/nucleo/primitivas';

export const VENCE_MAX_MS = 86_400_000;

/**
 * Topes del almacen: el relevo es publico y puede compartir servidor con otros sitios, asi que el disco que puede ocupar
 * queda acotado (64 x 256 KiB = 16 MiB). Un buzon que su dueno no lee en 30 dias se borra.
 */
export interface TopesBuzones {
  buzones: number;
  mensajes: number;
  bytesBuzon: number;
  bytesTotal: number;
  inactivoMs: number;
}
export const TOPES_BUZONES: TopesBuzones = {
  buzones: 64,
  mensajes: 50,
  bytesBuzon: 262_144,
  bytesTotal: 16_777_216,
  inactivoMs: 30 * 86_400_000,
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
}

function epocaNueva(): string {
  return b64u(azar(8));
}

// lo que ocupa en el archivo: el texto ya escapado (un caracter de control cuenta 6 bytes, no 1)
function bytesDe(cuerpo: unknown): number {
  return Buffer.byteLength(JSON.stringify(cuerpo));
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

export class Buzones {
  private mapa = new Map<string, Buzon>();
  private total = 0;
  private readonly topes: TopesBuzones;

  constructor(
    private ruta: string,
    private reloj: () => number,
    topes: Partial<TopesBuzones> = {},
  ) {
    this.topes = { ...TOPES_BUZONES, ...topes };
    if (existsSync(ruta)) {
      let j: { buzones?: Record<string, unknown> };
      try {
        const leido: unknown = JSON.parse(readFileSync(ruta, 'utf8'));
        if (typeof leido !== 'object' || leido === null) throw new Error('forma');
        j = leido as { buzones?: Record<string, unknown> };
        if (j.buzones !== undefined && (typeof j.buzones !== 'object' || j.buzones === null)) throw new Error('forma');
      } catch {
        // un archivo dañado no impide arrancar (systemd reiniciaria en bucle): se aparta y se empieza vacio;
        // los dueños vuelven a registrar su buzon con su llave
        const malo = `${ruta}.malo-${this.reloj()}`;
        renameSync(ruta, malo);
        console.error(`relevo: el archivo de buzones no se pudo leer; se aparto como ${basename(malo)} y se empieza vacio`);
        return;
      }
      const ahora = this.reloj();
      let descartados = 0;
      let sinEpoca = false;
      for (const [id, b] of Object.entries(j.buzones ?? {})) {
        if (!buzonValido(b)) {
          descartados++;
          continue;
        }
        if (b.push && !suscripcionValida(b.push)) b.push = null;
        // archivos de antes de los topes: sin hora de lectura cuenta desde ahora
        if (typeof b.leido !== 'number') b.leido = ahora;
        // archivos de antes del acuse
        if (typeof b.epoca !== 'string') {
          b.epoca = epocaNueva();
          sinEpoca = true;
        }
        for (const m of b.mensajes) if (typeof m.bytes !== 'number') m.bytes = bytesDe(m.cuerpo);
        this.mapa.set(id, b);
      }
      if (descartados > 0) console.error(`relevo: ${descartados} buzon(es) con forma invalida en el archivo se descartaron`);
      this.recontar();
      this.purgar();
      if (sinEpoca) {
        try {
          this.guardar();
        } catch {
          // queda en memoria; se guarda con el proximo cambio (si no, al reiniciar sale otra y se repite la entrega)
        }
      }
    }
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

  /** Si cabe un buzon nuevo. */
  hayLugar(): boolean {
    return this.mapa.size < this.topes.buzones;
  }

  crear(id: string, tipo: Tipo, publica: string, persistir = true): 'creado' | 'conflicto' | 'tope' {
    const b = this.mapa.get(id);
    if (b) {
      if (b.tipo !== tipo || b.publica !== publica) return 'conflicto';
      // volver a registrarlo con su llave cuenta como lectura del dueno
      this.leido(id);
      return 'creado';
    }
    if (this.mapa.size >= this.topes.buzones) return 'tope';
    this.mapa.set(id, { tipo, publica, push: null, siguiente: 1, mensajes: [], leido: this.reloj(), epoca: epocaNueva() });
    if (persistir) {
      try {
        this.guardar();
      } catch (e) {
        this.mapa.delete(id);
        throw e;
      }
    }
    return 'creado';
  }

  dejar(id: string, cuerpo: unknown): 'ok' | 'lleno' | 'lleno-total' | 'nada' {
    const b = this.mapa.get(id);
    if (!b) return 'nada';
    this.vencidos(b);
    const bytes = bytesDe(cuerpo);
    if (b.mensajes.length >= this.topes.mensajes || Buzones.bytesBuzon(b) + bytes > this.topes.bytesBuzon) return 'lleno';
    if (this.total + bytes > this.topes.bytesTotal) {
      // puede que lo ocupado sea de mensajes vencidos de otros buzones
      this.purgarMensajes();
      if (this.total + bytes > this.topes.bytesTotal) return 'lleno-total';
    }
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
    this.recontar();
    try {
      this.guardar();
    } catch (e) {
      this.mapa.set(id, b);
      this.recontar();
      throw e;
    }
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
   * Quita los mensajes vencidos y los buzones que su dueno no lee hace mas de 30 dias. Devuelve los ids de
   * los buzones borrados.
   */
  purgar(): string[] {
    // si guardar falla, lo vencido queda filtrado en memoria (nunca se entrega) y se reintenta luego
    let cambio = this.purgarMensajes();
    const ahora = this.reloj();
    const borrados: string[] = [];
    for (const [id, b] of this.mapa) {
      if (ahora - b.leido > this.topes.inactivoMs) {
        this.mapa.delete(id);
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
    const datos = JSON.stringify({ version: 1, buzones: Object.fromEntries(this.mapa) });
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
