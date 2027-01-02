// Las lecturas del buzon en marcha. El relevo no borra nada hasta que se acusa, asi que una lectura cortada se repite y
// no pierde la solicitud; pero dos a la vez traerian lo mismo. Ninguna se corta y va una a la vez: el sondeo, un aviso
// tocado y el panel esperan a la que ya esta y solo empiezan otra si no hay ninguna. Sin DOM.

/** Lo que espera un aviso tocado antes de darse por no leido. */
export const PLAZO_TOQUE_MS = 4000;

/**
 * Hasta cuando una lectura cuenta como en marcha. El relevo contesta a los 25 s como mucho: pasado esto la conexion se
 * murio sin avisar (el telefono durmio, cambio de red) y lo que trajera sigue en el relevo. Se deja de esperarla, sin
 * cortarla: si aun asi llega algo, se guarda lo que no se haya visto ya.
 * Una lectura sana tambien puede pasarse, si antes espera un acuse colgado (15 s, y otros 15 al repetirlo): entonces
 * puede empezar otra a la vez. El telefono salta lo que la otra ya haya marcado.
 */
export const PLAZO_LECTURA_MS = 45_000;

export class Lecturas {
  /** cada lectura y hasta cuando cuenta */
  private enVuelo = new Map<Promise<void>, number>();
  private toques = 0;

  private vivas(): Array<[Promise<void>, number]> {
    const ahora = Date.now();
    return [...this.enVuelo].filter(([, hasta]) => ahora < hasta);
  }

  get hayEnMarcha(): boolean {
    return this.vivas().length > 0;
  }

  /** Vuelve cuando no queda ninguna en marcha, hayan terminado bien o mal. */
  async libre(): Promise<void> {
    for (let vivas = this.vivas(); vivas.length > 0; vivas = this.vivas()) {
      let reloj: ReturnType<typeof setTimeout> | undefined;
      const ultimo = Math.max(...vivas.map(([, hasta]) => hasta));
      const vencidas = new Promise<void>((ok) => (reloj = setTimeout(ok, ultimo - Date.now())));
      await Promise.race([Promise.allSettled(vivas.map(([p]) => p)), vencidas]);
      clearTimeout(reloj);
    }
  }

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
    this.enVuelo.set(lectura, Date.now() + PLAZO_LECTURA_MS);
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
      for (let vivas = this.vivas(); vivas.length > 0; vivas = this.vivas()) {
        const antes = await Promise.allSettled(vivas.map(([p]) => p));
        if (antes.some((r) => r.status === 'fulfilled')) return true;
      }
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

/**
 * El sondeo del buzon: lee una y otra vez mientras la app esta a la vista. Lo devuelto lo arranca; llamarlo otra vez
 * (al volver a la app) releva al anterior sin cortar su lectura: la espera y sigue desde ahi. Con la app oculta la
 * lectura en marcha termina sola y no empieza otra.
 */
export function crearSondeo(o: {
  lecturas: Lecturas;
  aLaVista: () => boolean;
  hayBuzon: () => Promise<boolean>;
  /** una lectura, ya anotada en `lecturas` */
  leer: (espera: number) => Promise<void>;
}): () => Promise<void> {
  let actual: object | null = null;
  return async () => {
    if (o.lecturas.hayToque) return;
    const este = {};
    actual = este;
    const sigue = (): boolean => actual === este && o.aLaVista() && !o.lecturas.hayToque;
    let pausa = 0;
    // la primera no espera: lo que ya este en el buzon llega enseguida, y un aviso tocado puede contar con ella
    let espera = 0;
    while (sigue()) {
      if (!(await o.hayBuzon()) || !sigue()) return;
      // entre mirar y leer no hay esperas: nunca son dos
      if (o.lecturas.hayEnMarcha) {
        await o.lecturas.libre();
        continue;
      }
      try {
        await o.leer(espera);
        espera = 25;
        pausa = 0;
      } catch {
        if (!sigue()) return;
        pausa = Math.min(pausa ? pausa * 2 : 2000, 30_000);
        await new Promise((ok) => setTimeout(ok, pausa));
      }
    }
  };
}
