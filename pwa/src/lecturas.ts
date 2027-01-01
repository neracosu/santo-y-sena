// Las lecturas del buzon en marcha. El relevo vacia el buzon al contestar: una lectura cortada puede perder la
// solicitud, asi que un aviso tocado espera a la que ya esta y solo empieza otra si no hay ninguna. Sin DOM.

/** Lo que espera un aviso tocado antes de darse por no leido. */
export const PLAZO_TOQUE_MS = 4000;

export class Lecturas {
  private enVuelo = new Set<Promise<void>>();
  private toques = 0;

  /** Con un toque pendiente el sondeo no empieza lecturas: la siguiente es la del toque. */
  get hayToque(): boolean {
    return this.toques > 0;
  }

  /** Marca un toque pendiente y devuelve como soltarlo. */
  reservar(): () => void {
    this.toques++;
    let suelto = false;
    return () => {
      if (!suelto) this.toques--;
      suelto = true;
    };
  }

  /** Lleva la cuenta de una lectura (con lo que trajo ya procesado) hasta que termina. */
  anotar(lectura: Promise<void>): Promise<void> {
    this.enVuelo.add(lectura);
    const fuera = (): void => void this.enVuelo.delete(lectura);
    lectura.then(fuera, fuera);
    return lectura;
  }

  /**
   * true si el buzon quedo leido dentro del plazo: por las lecturas que ya estaban en marcha o, si no habia ninguna
   * (o fallaron todas), por una nueva. Nada se corta: lo que no llego a tiempo termina por su cuenta.
   */
  async paraUnToque(leer: () => Promise<void>, plazoMs: number): Promise<boolean> {
    let vencido = false;
    let reloj: ReturnType<typeof setTimeout> | undefined;
    const plazo = new Promise<boolean>((ok) => {
      reloj = setTimeout(() => {
        vencido = true;
        ok(false);
      }, plazoMs);
    });
    const lectura = (async (): Promise<boolean> => {
      const antes = await Promise.allSettled([...this.enVuelo]);
      if (antes.some((r) => r.status === 'fulfilled')) return true;
      if (vencido) return false;
      try {
        await this.anotar(leer());
        return true;
      } catch {
        return false;
      }
    })();
    try {
      return await Promise.race([lectura, plazo]);
    } finally {
      clearTimeout(reloj);
    }
  }
}
