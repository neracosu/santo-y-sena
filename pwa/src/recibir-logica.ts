// Quien recibe (R): la logica de la pagina /i/<id> (protocolo/ESPECIFICACION.md secciones 5 y 14.4). Sin DOM.
// Todo queda en memoria: sk_R, el fragmento y el secreto se pierden al cerrar la pagina. Nada de lo que manda S
// se da por bueno: la huella, el reto y la aprobacion se comprueban con el nucleo antes de mostrar algo.
import {
  codificarAcuse, codificarRevelacion, codificarSolicitud, codigoReceptor, ErrorAprobacion, huella, iniciarApertura, leerAprobacion, leerEnlace,
  leerRegistroServido, leerReto, type FragmentoEnlace, type RegistroInvitacion,
} from '@santo-y-sena/nucleo/enlaces';
import { abrirAprobada, leerAprobacionRespaldo } from '@santo-y-sena/nucleo/equipos';

export type PasoR =
  | { t: 'cargando' }
  /** el enlace no tiene la forma de un enlace completo */
  | { t: 'invalido' }
  /** vencio, no existe, se cancelo o ya se uso: no se distingue */
  | { t: 'no-disponible' }
  /** el registro que sirve S no es de quien dice la huella del enlace */
  | { t: 'ajeno' }
  /** ya hay otra solicitud abierta para este enlace */
  | { t: 'ocupado' }
  /** solicitud enviada: falta el reto del telefono de quien envia */
  | { t: 'esperando' }
  | { t: 'codigo'; codigo: string }
  /** `porRespaldo`: lo aprobo un companero de quien envia, con su delegacion firmada (verificada aqui) */
  | { t: 'abierto'; secreto: string; borrado: boolean; porRespaldo: boolean }
  | { t: 'rechazado' }
  | { t: 'fallo'; motivo: 'limite' | 'servidor' | 'aprobacion' };

/**
 * Lee la direccion completa (con el fragmento) y quita el fragmento de la barra y del historial. El fragmento
 * solo queda en memoria; nunca viaja a ningun sitio.
 */
export function tomarEnlace(
  lugar: { href: string; pathname: string },
  historial: { replaceState(datos: unknown, titulo: string, url: string): void },
): string {
  const enlace = lugar.href;
  historial.replaceState(null, '', lugar.pathname);
  return enlace;
}

export interface OpcionesReceptor {
  enlace: string;
  /** '' en el navegador (mismo origen); http://127.0.0.1:<puerto> en las pruebas. */
  base?: string;
  fetch?: typeof fetch;
  reloj?: () => number;
  alCambiar: (p: PasoR) => void;
  /** Segundos de cada espera larga (0 a 25). */
  esperaS?: number;
  /** Pausa tras un corte de red, en ms (crece hasta 8 veces). */
  pausaMs?: number;
  /**
   * Como se manda el aviso de que la pagina se va (por omision: `navigator.sendBeacon`, y si no hay o no lo
   * acepta, `fetch` con `keepalive`).
   */
  despedir?: (url: string, cuerpo: string) => void;
  /** Tiempo minimo entre dos preguntas por el estado cuando S contesta sin cambio antes de lo pedido, en ms. */
  pausaSondeoMs?: number;
}

/** Sale del recorrido con el paso final que hay que mostrar. */
class Fin extends Error {
  constructor(readonly paso: PasoR) {
    super(paso.t);
  }
}

const INTENTOS_ACUSE = 6;
const igual = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export class Receptor {
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly reloj: () => number;
  private readonly esperaS: number;
  private readonly pausaMs: number;
  private readonly pausaSondeoMs: number;
  private corte = new AbortController();
  private vuelta = 0;
  /** La solicitud abierta en S y todavia sin aprobar: lo que hay que soltar si la pagina se va. */
  private pendiente: { raiz: string; testigo: string; id: string } | null = null;

  constructor(private readonly o: OpcionesReceptor) {
    this.base = o.base ?? '';
    this.f = o.fetch ?? ((...a) => fetch(...a));
    this.reloj = o.reloj ?? (() => Date.now());
    this.esperaS = Math.max(0, Math.min(o.esperaS ?? 25, 25));
    this.pausaMs = o.pausaMs ?? 1000;
    this.pausaSondeoMs = o.pausaSondeoMs ?? 1000;
  }

  /** Corta lo que este en curso (la pagina se va o empieza otro intento). */
  detener(): void {
    this.vuelta++;
    this.corte.abort();
  }

  /**
   * Un intento completo, desde cero: registro, huella, compromiso, reto, revelacion, codigo, aprobacion, apertura y
   * acuse. Cada llamada usa un par de llaves nuevo. Devuelve el paso final (que tambien paso por `alCambiar`).
   */
  async abrir(): Promise<PasoR> {
    this.detener();
    this.corte = new AbortController();
    const vuelta = this.vuelta;
    const decir = (p: PasoR): void => {
      if (vuelta === this.vuelta) this.o.alCambiar(p);
    };
    // si quedo una solicitud propia abierta (un intento cortado a medias), se suelta antes de pedir otra: si no,
    // la nueva chocaria con ella y quien envia veria un aviso falso de «posiblemente filtrada»
    const previa = this.pendiente;
    this.pendiente = null;
    if (previa) {
      try {
        await this.f(this.urlSoltar(previa), { method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer', body: JSON.stringify(codificarAcuse(previa.id)) });
      } catch {
        // sin red: la solicitud vieja queda en S y el intento nuevo lo dira
      }
      if (vuelta !== this.vuelta) return { t: 'cargando' };
    }
    let fin: PasoR;
    try {
      fin = await this.recorrer(decir, vuelta);
    } catch (e) {
      if (!(e instanceof Fin)) throw e;
      fin = e.paso;
    }
    // en estos finales la solicitud ya no esta abierta en S
    if (vuelta === this.vuelta && (fin.t === 'rechazado' || fin.t === 'no-disponible' || fin.t === 'abierto')) this.pendiente = null;
    decir(fin);
    return fin;
  }

  private urlSoltar(p: { raiz: string; testigo: string }): string {
    return `${this.base}${p.raiz}/solicitud/${p.testigo}/soltar`;
  }

  /**
   * La pagina se va (pagehide) sin haber llegado al secreto: corta lo que este en curso y le avisa a S que suelte
   * la solicitud (14.4), para que al volver a abrir el enlace quien envia no vea un aviso falso de «posiblemente
   * filtrada». Devuelve true si habia una solicitud que soltar. Con la aprobacion ya recibida no hace nada.
   */
  soltar(): boolean {
    const p = this.pendiente;
    if (!p) return false;
    this.pendiente = null;
    this.detener();
    const url = this.urlSoltar(p);
    const cuerpo = JSON.stringify(codificarAcuse(p.id));
    try {
      if (this.o.despedir) this.o.despedir(url, cuerpo);
      else if (!(typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && navigator.sendBeacon(url, cuerpo))) {
        void this.f(url, { method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer', keepalive: true, body: cuerpo }).catch(() => undefined);
      }
    } catch {
      // no se pudo avisar: la solicitud caduca sola en S
    }
    return true;
  }

  private async pedir(ruta: string, metodo: 'GET' | 'POST', cuerpo?: object): Promise<Response> {
    return this.f(this.base + ruta, {
      method: metodo,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: this.corte.signal,
      ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo), headers: { 'content-type': 'application/json' } }),
    });
  }

  private dormir(ms: number): Promise<void> {
    return new Promise((ok) => {
      const t = setTimeout(ok, ms);
      this.corte.signal.addEventListener('abort', () => {
        clearTimeout(t);
        ok();
      });
    });
  }

  /** Repite la peticion mientras falle la red o S responda 5xx. */
  private async insistir(ruta: string, metodo: 'GET' | 'POST', cuerpo?: object): Promise<Response> {
    for (let n = 0; ; n++) {
      if (this.corte.signal.aborted) throw new Fin({ t: 'cargando' });
      try {
        const r = await this.pedir(ruta, metodo, cuerpo);
        if (r.status < 500) return r;
      } catch {
        // sin red: se reintenta
      }
      await this.dormir(this.pausaMs * Math.min(2 ** n, 8));
    }
  }

  private static async json(r: Response): Promise<Record<string, unknown>> {
    try {
      const j: unknown = await r.json();
      if (typeof j === 'object' && j !== null && !Array.isArray(j)) return j as Record<string, unknown>;
    } catch {
      // no es JSON
    }
    throw new Fin({ t: 'fallo', motivo: 'servidor' });
  }

  /** Espera a que la solicitud pase de `paso`. Un testigo que ya no sirve o un enlace que ya no esta: no disponible. */
  private async esperarPaso(raiz: string, testigo: string, paso: number): Promise<Record<string, unknown>> {
    for (;;) {
      // tiempo real transcurrido (no el reloj del protocolo, que en las pruebas esta quieto)
      const desde = Date.now();
      const r = await this.insistir(`${raiz}/solicitud/${testigo}?paso=${paso}&espera=${this.esperaS}`, 'GET');
      if (r.status === 404) throw new Fin({ t: 'no-disponible' });
      if (r.status !== 200) throw new Fin({ t: 'fallo', motivo: 'servidor' });
      const j = await Receptor.json(r);
      if (typeof j.paso !== 'number') throw new Fin({ t: 'fallo', motivo: 'servidor' });
      if (j.paso === 9) throw new Fin({ t: 'rechazado' });
      if (j.paso > paso) return j;
      // S puede contestar sin esperar (su tope de esperas, un reinicio, o porque quiere): no se le pregunta sin parar
      const falta = (this.esperaS === 0 ? this.pausaMs : this.pausaSondeoMs) - (Date.now() - desde);
      if (falta > 0) await this.dormir(falta);
      if (this.corte.signal.aborted) throw new Fin({ t: 'cargando' });
    }
  }

  private async recorrer(decir: (p: PasoR) => void, vuelta: number): Promise<PasoR> {
    // 1. el enlace, estricto. Si no vale, no se pide nada.
    let id: string;
    let fragmento: FragmentoEnlace;
    try {
      ({ id, fragmento } = leerEnlace(this.o.enlace));
    } catch {
      return { t: 'invalido' };
    }
    decir({ t: 'cargando' });
    const raiz = `/api/enlaces/${id}`;

    // 2. el registro, y la huella de quien envia ANTES de mandar o mostrar nada
    const rr = await this.insistir(raiz, 'GET');
    if (rr.status === 404) return { t: 'no-disponible' };
    if (rr.status !== 200) return { t: 'fallo', motivo: 'servidor' };
    let registro: RegistroInvitacion;
    try {
      registro = leerRegistroServido(await Receptor.json(rr));
    } catch (e) {
      if (e instanceof Fin) throw e;
      return { t: 'fallo', motivo: 'servidor' };
    }
    if (registro.id !== id || !igual(huella(registro.emisorPublica), fragmento.huellaEmisor)) return { t: 'ajeno' };
    if (this.reloj() / 1000 >= registro.vence) return { t: 'no-disponible' };

    // 3. compromiso con un par de llaves de un solo uso
    const { compromiso, estado } = await iniciarApertura();
    const rs = await this.insistir(`${raiz}/solicitud`, 'POST', codificarSolicitud(id, compromiso));
    if (rs.status === 404) return { t: 'no-disponible' };
    if (rs.status === 409) return { t: 'ocupado' };
    if (rs.status === 429) return { t: 'fallo', motivo: 'limite' };
    if (rs.status !== 201) return { t: 'fallo', motivo: 'servidor' };
    const testigo = (await Receptor.json(rs)).solicitud;
    if (typeof testigo !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(testigo)) return { t: 'fallo', motivo: 'servidor' };
    if (vuelta === this.vuelta) this.pendiente = { raiz, testigo, id };
    decir({ t: 'esperando' });

    // 4. el reto de E; solo entonces se revela y se calcula el codigo
    const p1 = await this.esperarPaso(raiz, testigo, 0);
    let codigo: string;
    try {
      if (p1.paso !== 1) throw new Error('paso');
      const reto = leerReto(p1);
      if (reto.id !== id) throw new Error('id');
      codigo = codigoReceptor(registro, fragmento, estado, reto.nE);
    } catch (e) {
      return e instanceof ErrorAprobacion ? { t: 'ajeno' } : { t: 'fallo', motivo: 'servidor' };
    }
    const rv = await this.insistir(`${raiz}/solicitud/${testigo}/revelacion`, 'POST', codificarRevelacion(id, estado.publica, estado.nR));
    if (rv.status === 404) return (await this.cerrada(raiz, testigo)) ?? { t: 'no-disponible' };
    if (rv.status !== 204) return { t: 'fallo', motivo: 'servidor' };
    decir({ t: 'codigo', codigo });

    // 5. la aprobacion: se verifica y se abre con el nucleo; ante cualquier fallo no se muestra nada
    const p3 = await this.esperarPaso(raiz, testigo, 2);
    // ya hay aprobacion: desde aqui no se suelta nada (S tampoco lo aceptaria)
    if (vuelta === this.vuelta) this.pendiente = null;
    let secreto: string;
    let porRespaldo: boolean;
    try {
      if (p3.paso !== 3) throw new Error('paso');
      // la aprobacion de un respaldo trae la delegacion firmada por quien envia; la de quien envia, no. El nucleo
      // verifica una u otra entera: aqui solo se elige como leerla.
      const ap = 'delegacion' in p3 ? leerAprobacionRespaldo(p3) : leerAprobacion(p3);
      if (ap.id !== id) throw new Error('id');
      const apertura = await abrirAprobada({ registro, fragmento, estado, entrega: ap.entrega, ahora: this.reloj() });
      secreto = apertura.secreto;
      porRespaldo = apertura.aprobador === 'respaldo';
    } catch {
      return { t: 'fallo', motivo: 'aprobacion' };
    }

    // 6. el acuse: S borra el cifrado. Si no llega a la primera, el secreto ya se muestra y se insiste.
    return this.acusar(raiz, testigo, id, { secreto, porRespaldo }, decir);
  }

  /** Tras un 404 en la revelacion: si la solicitud se cerro (rechazo), lo dice; si no, null. */
  private async cerrada(raiz: string, testigo: string): Promise<PasoR | null> {
    try {
      const r = await this.pedir(`${raiz}/solicitud/${testigo}`, 'GET');
      if (r.status === 200 && (await Receptor.json(r)).paso === 9) return { t: 'rechazado' };
    } catch {
      // se queda con «no disponible»
    }
    return null;
  }

  private async acusar(raiz: string, testigo: string, id: string, a: { secreto: string; porRespaldo: boolean }, decir: (p: PasoR) => void): Promise<PasoR> {
    for (let n = 0; n < INTENTOS_ACUSE; n++) {
      if (this.corte.signal.aborted) break;
      try {
        const r = await this.pedir(`${raiz}/solicitud/${testigo}/acuse`, 'POST', codificarAcuse(id));
        // 404: S ya no lo tiene (vencio o se cancelo entre tanto): tampoco queda nada que borrar
        if (r.status === 204 || r.status === 404) return { t: 'abierto', ...a, borrado: true };
      } catch {
        // sin red
      }
      if (n === 0) decir({ t: 'abierto', ...a, borrado: false });
      await this.dormir(this.pausaMs * Math.min(2 ** n, 8));
    }
    return { t: 'abierto', ...a, borrado: false };
  }
}
