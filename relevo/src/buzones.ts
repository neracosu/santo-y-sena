// Almacen de buzones: JSON en disco (escritura atomica, modo 600), cargado en memoria al arrancar.
// Los mensajes son opacos: el relevo nunca los interpreta.
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';

export const VENCE_MAX_MS = 86_400_000;
export const TOPE_BUZONES = 10_000;
export const TOPE_PENDIENTES = 200;

export type Tipo = 'ed25519' | 'p256';

export interface Suscripcion {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
export interface Mensaje {
  n: number;
  cuerpo: unknown;
  creado: number;
}
export interface Buzon {
  tipo: Tipo;
  publica: string;
  push: Suscripcion | null;
  siguiente: number;
  mensajes: Mensaje[];
}

export class Buzones {
  private mapa = new Map<string, Buzon>();

  constructor(
    private ruta: string,
    private reloj: () => number,
  ) {
    if (existsSync(ruta)) {
      const j = JSON.parse(readFileSync(ruta, 'utf8')) as { buzones?: Record<string, Buzon> };
      for (const [id, b] of Object.entries(j.buzones ?? {})) this.mapa.set(id, b);
      this.purgar();
    }
  }

  obtener(id: string): Buzon | undefined {
    return this.mapa.get(id);
  }

  crear(id: string, tipo: Tipo, publica: string, persistir = true): 'creado' | 'conflicto' | 'tope' {
    const b = this.mapa.get(id);
    if (b) return b.tipo === tipo && b.publica === publica ? 'creado' : 'conflicto';
    if (this.mapa.size >= TOPE_BUZONES) return 'tope';
    this.mapa.set(id, { tipo, publica, push: null, siguiente: 1, mensajes: [] });
    if (persistir) this.guardar();
    return 'creado';
  }

  dejar(id: string, cuerpo: unknown): 'ok' | 'lleno' | 'nada' {
    const b = this.mapa.get(id);
    if (!b) return 'nada';
    this.vencidos(b);
    if (b.mensajes.length >= TOPE_PENDIENTES) return 'lleno';
    b.mensajes.push({ n: b.siguiente++, cuerpo, creado: this.reloj() });
    this.guardar();
    return 'ok';
  }

  /** Entrega y borra lo vigente. */
  tomar(id: string): Array<{ n: number; cuerpo: unknown }> {
    const b = this.mapa.get(id);
    if (!b) return [];
    this.vencidos(b);
    const salida = b.mensajes.map((m) => ({ n: m.n, cuerpo: m.cuerpo }));
    if (b.mensajes.length > 0) {
      b.mensajes = [];
      this.guardar();
    }
    return salida;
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
    b.push = s;
    this.guardar();
  }

  borrar(id: string): void {
    if (this.mapa.delete(id)) this.guardar();
  }

  purgar(): void {
    let cambio = false;
    for (const b of this.mapa.values()) {
      const antes = b.mensajes.length;
      this.vencidos(b);
      if (b.mensajes.length !== antes) cambio = true;
    }
    if (cambio) this.guardar();
  }

  private vencidos(b: Buzon): void {
    const ahora = this.reloj();
    b.mensajes = b.mensajes.filter((m) => ahora - m.creado <= VENCE_MAX_MS);
  }

  /** Temporal + fsync + rename, modo 600. */
  guardar(): void {
    const tmp = join(dirname(this.ruta), `.${basename(this.ruta)}.tmp`);
    const datos = JSON.stringify({ version: 1, buzones: Object.fromEntries(this.mapa) });
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, datos);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.ruta);
  }
}
