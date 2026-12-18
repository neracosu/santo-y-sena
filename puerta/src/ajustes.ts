// Ajustes automaticos por sistema: lo que la puerta aprende de sus propios fallos y cambia sola, durante un rato.
// Solo en memoria. Nunca guarda datos de la persona ni del sistema: ids de sistema y contadores.
//
// - `descompresion`: dos respuestas SEGUIDAS que no se pudieron descomprimir dejan el sistema en `sinComprimir`
//   durante 1 h: las peticiones salen con `accept-encoding: identity`. Una respuesta bien descomprimida corta la racha.
// - `csp`: se anota y se muestra en `resumen`, sin efecto propio (la puerta no relaja nunca la CSP del sistema).

export type ClaseFallo = 'descompresion' | 'csp';

const SEGUIDOS = 2;
const DURA_MS = 3_600_000;
const TOPE_SISTEMAS = 256;

interface Estado {
  rachas: Record<ClaseFallo, number>;
  hasta: Record<ClaseFallo, number>; // 0 = sin ajuste
}

export class Ajustes {
  private readonly por = new Map<string, Estado>();

  constructor(private readonly reloj: () => number = Date.now) {}

  private estado(id: string, crear: boolean): Estado | undefined {
    let e = this.por.get(id);
    if (!e && crear) {
      if (this.por.size >= TOPE_SISTEMAS) this.podar();
      if (this.por.size >= TOPE_SISTEMAS) return undefined; // lleno de ajustes vivos: este sistema no se ajusta
      this.por.set(id, (e = { rachas: { descompresion: 0, csp: 0 }, hasta: { descompresion: 0, csp: 0 } }));
    }
    return e;
  }

  // quita los sistemas sin ajuste vivo ni racha en curso
  private podar(): void {
    const t = this.reloj();
    for (const [id, e] of this.por) {
      if (e.hasta.descompresion <= t && e.hasta.csp <= t && e.rachas.descompresion === 0 && e.rachas.csp === 0) this.por.delete(id);
    }
  }

  private activo(id: string, clase: ClaseFallo): boolean {
    return (this.por.get(id)?.hasta[clase] ?? 0) > this.reloj();
  }

  /** true si las peticiones a ese sistema deben salir sin pedir compresion. */
  sinComprimir(idSistema: string): boolean {
    return this.activo(idSistema, 'descompresion');
  }

  anotarFallo(idSistema: string, clase: ClaseFallo): void {
    const e = this.estado(idSistema, true);
    if (!e) return;
    if (this.activo(idSistema, clase)) return;
    if (++e.rachas[clase] >= SEGUIDOS) {
      e.rachas[clase] = 0;
      e.hasta[clase] = this.reloj() + DURA_MS;
    }
  }

  /** Una respuesta buena de esa clase corta la racha de fallos seguidos. */
  anotarBien(idSistema: string, clase: ClaseFallo): void {
    const e = this.por.get(idSistema);
    if (e) e.rachas[clase] = 0;
  }

  // Los sistemas quitados no dejan ajustes.
  olvidar(idSistema: string): void {
    this.por.delete(idSistema);
  }

  /** Lineas para el panel: que se ajusto en ese sistema y hasta cuando. Texto fijo. */
  resumen(idSistema: string): string[] {
    const e = this.por.get(idSistema);
    if (!e) return [];
    const salida: string[] = [];
    const t = this.reloj();
    const hasta = (ms: number): string => new Date(ms).toISOString();
    if (e.hasta.descompresion > t) salida.push(`Sin compresión hasta ${hasta(e.hasta.descompresion)}: el sistema mandó dos respuestas que no se pudieron descomprimir.`);
    if (e.hasta.csp > t) salida.push(`Política de seguridad del sistema anotada hasta ${hasta(e.hasta.csp)}.`);
    return salida;
  }
}
