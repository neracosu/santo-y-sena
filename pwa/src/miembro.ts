// El modo miembro del telefono: darse de alta con una invitacion y aprobar sus propias entradas con la huella
// (spec 13.4 y 13.5). Habla DIRECTO con la puerta por HTTPS; no usa el relevo ni PRF ni la clave 'tel' del almacen.
import { azar, b64u, deB64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { codigoAlta, macAlta, retoEntrada, sellarAlta } from '@santo-y-sena/nucleo/puerta';
import type { Almacen } from './almacen.js';
import { afirmarSinPrf, crearPasskeySinPrf, ErrorPasskey, type Credenciales } from './passkey.js';
import { ClientePuerta, ErrorMiembro, leerParaTelefono, RE_DOMINIO, urlDelDominio, type ParaTelefono } from './puerta.js';

export { ErrorMiembro, urlDelDominio, type ParaTelefono };

const CLAVE = 'miembro';
const CLAVE_ALTA = 'miembroAlta';
/** Las unicas claves del almacen que toca el modo miembro. */
export const CLAVES_MIEMBRO = [CLAVE, CLAVE_ALTA] as const;

const ID_ENTRADA = /^[A-Za-z0-9_-]{22}$/;

type DatosMiembro = { version: 1; credId: string; dominio: string; creado: number };
/**
 * El alta de este telefono mientras no quede lista. `enc` y `ct` son el alta sellada para el agente (no llevan el
 * secreto de la invitacion): con ellos la MISMA alta se puede volver a pedir si la solicitud vencio (13.4), sin crear
 * otra llave. `estado`: `esperando` (se sondea), `vencida` (se puede volver a pedir) o `muerta` (la invitacion ya no
 * sirve: se recuerda para que reabrir ese enlace no cree otra llave).
 */
type AltaPendiente = {
  version: 1; idInv: string; dominio: string; credId: string; codigo: string; creado: number;
  enc?: string; ct?: string; estado?: 'esperando' | 'vencida' | 'muerta';
};

/** Textos propios del alta (no los de una entrada). */
export const TEXTO_ALTA_VENCIDA = 'La invitación venció sin que te confirmaran. Pide a quien te invitó una invitación nueva.';
export const TEXTO_ALTA_SIN_CONFIRMAR = 'No te confirmaron a tiempo. Avísale a quien te invitó (que tenga la bóveda abierta) y toca «Volver a pedir».';
const TEXTO_ALTA_FIRMA = 'Esta invitación no sirve para este teléfono. Pide a quien te invitó una invitación nueva.';
const TEXTO_ALTA_BOVEDA = 'La bóveda de tu equipo está bloqueada. Avísale a quien te invitó y vuelve a intentarlo.';

// un fallo de la puerta al recibir el alta, con el texto del alta
function errorDeAlta(e: unknown): unknown {
  if (!(e instanceof ErrorMiembro)) return e;
  if (e.motivo === 'vencida' || e.motivo === 'desconocida' || e.motivo === 'resuelta') return new ErrorMiembro('alta-vencida', TEXTO_ALTA_VENCIDA);
  if (e.motivo === 'firma') return new ErrorMiembro('alta-vencida', TEXTO_ALTA_FIRMA);
  if (e.motivo === 'boveda') return new ErrorMiembro('boveda', TEXTO_ALTA_BOVEDA);
  return e;
}

export type Dependencias = {
  almacen: Almacen;
  credenciales: Credenciales;
  reloj?: () => number;
  fetch?: typeof fetch;
};

/**
 * Tras un fallo al aprobar una entrada: una huella cancelada o fallida deja reintentar en la misma pantalla mientras la
 * entrada no venza. Lo demas (la puerta dijo que no, ya vencio) termina en el resultado.
 */
export function sePuedeReintentar(e: unknown, p: Pick<ParaTelefono, 'vence'>, ahora: number): boolean {
  return e instanceof ErrorPasskey && ahora < p.vence;
}

export class Miembro {
  private readonly reloj: () => number;

  constructor(private readonly d: Dependencias) {
    this.reloj = d.reloj ?? (() => Date.now());
  }

  private async datos(): Promise<DatosMiembro | null> {
    const g = await this.d.almacen.leer<DatosMiembro>(CLAVE);
    if (!g || g.version !== 1 || typeof g.credId !== 'string' || typeof g.dominio !== 'string' || !RE_DOMINIO.test(g.dominio)) return null;
    return g;
  }

  private async pendiente(): Promise<AltaPendiente | null> {
    const g = await this.d.almacen.leer<AltaPendiente>(CLAVE_ALTA);
    if (!g || g.version !== 1 || typeof g.idInv !== 'string' || !RE_DOMINIO.test(g.dominio)) return null;
    return g;
  }

  private async miembroListo(): Promise<DatosMiembro> {
    const g = await this.datos();
    if (!g) throw new ErrorMiembro('sin-equipo', 'Este teléfono todavía no es de ningún equipo.');
    return g;
  }

  async fase(): Promise<'nuevo' | 'esperando' | 'vencida' | 'listo'> {
    if (await this.datos()) return 'listo';
    const p = await this.pendiente();
    if (!p || p.estado === 'muerta') return 'nuevo';
    return p.estado === 'vencida' ? 'vencida' : 'esperando';
  }

  /** Dominio de la puerta de este miembro (el de la invitacion), o null si todavia no lo es. */
  async dominio(): Promise<string | null> {
    return (await this.datos())?.dominio ?? null;
  }

  /** El codigo de 6 digitos de un alta que espera al dueno (o que se puede volver a pedir), o null. */
  async codigoPendiente(): Promise<string | null> {
    const p = await this.pendiente();
    return p && p.estado !== 'muerta' ? p.codigo : null;
  }

  /** Alta (13.4 paso 2): passkey sin PRF, sello para el agente y aviso a la puerta. Devuelve el codigo de 6 digitos. */
  async darseDeAlta(e: { idInv: Bytes; secreto: Bytes; pkAgente: Bytes; dominio: string }): Promise<{ codigo: string }> {
    if (!(e.idInv instanceof Uint8Array) || e.idInv.length !== 16 || !(e.secreto instanceof Uint8Array) || e.secreto.length !== 32 ||
      !(e.pkAgente instanceof Uint8Array) || e.pkAgente.length !== 32 || typeof e.dominio !== 'string' || !RE_DOMINIO.test(e.dominio)) {
      throw new ErrorMiembro('invalido', 'Este enlace no es válido.');
    }
    if (await this.datos()) throw new ErrorMiembro('ya-es', 'Este teléfono ya es de un equipo.');
    // el mismo enlace otra vez: nunca otra llave. Se sigue esperando, se vuelve a pedir la misma alta o se explica
    const previa = await this.pendiente();
    if (previa && previa.idInv === b64u(e.idInv)) {
      if (previa.estado === 'muerta') throw new ErrorMiembro('alta-vencida', TEXTO_ALTA_VENCIDA);
      if (previa.estado === 'vencida') await this.volverAPedir();
      return { codigo: previa.codigo };
    }
    const cliente = new ClientePuerta(e.dominio, this.d.fetch);
    const fecha = new Date(this.reloj()).toLocaleDateString('es-VE');
    const pk = await crearPasskeySinPrf(this.d.credenciales, { userId: azar(16), nombre: `Santo y Seña, equipo (${fecha})`, challenge: azar(32) });
    const mac = macAlta(e.secreto, e.idInv, pk.spki, pk.credId);
    const codigo = codigoAlta(e.secreto, e.idInv, pk.spki, pk.credId);
    const { enc, ct } = await sellarAlta(e.pkAgente, { idInv: e.idInv, spki: pk.spki, credId: pk.credId, mac, dominio: e.dominio });
    const p: AltaPendiente = {
      version: 1, idInv: b64u(e.idInv), dominio: e.dominio, credId: b64u(pk.credId), codigo, creado: this.reloj(), enc: b64u(enc), ct: b64u(ct), estado: 'esperando',
    };
    try {
      await cliente.alta({ inv: p.idInv, enc: p.enc!, ct: p.ct! });
    } catch (x) {
      // la llave ya existe: el alta se recuerda (vencida) para volver a pedirla sin crear otra, o (muerta) para explicarlo
      const propio = errorDeAlta(x);
      const muerta = propio instanceof ErrorMiembro && propio.motivo === 'alta-vencida';
      await this.d.almacen.guardar(CLAVE_ALTA, { ...p, estado: muerta ? 'muerta' : 'vencida' });
      throw propio;
    }
    await this.d.almacen.guardar(CLAVE_ALTA, p);
    return { codigo };
  }

  /**
   * Vuelve a mandar la MISMA alta (13.4: la misma transcripcion puede reenviarse si la solicitud vencio), sin crear otra
   * llave. Si la puerta dice que la invitacion ya no sirve, el alta queda muerta y se explica.
   */
  async volverAPedir(): Promise<void> {
    const p = await this.pendiente();
    if (!p || p.estado === 'muerta' || p.enc === undefined || p.ct === undefined) throw new ErrorMiembro('alta-vencida', TEXTO_ALTA_VENCIDA);
    try {
      await new ClientePuerta(p.dominio, this.d.fetch).alta({ inv: p.idInv, enc: p.enc, ct: p.ct });
    } catch (x) {
      const propio = errorDeAlta(x);
      if (propio instanceof ErrorMiembro && propio.motivo === 'alta-vencida') {
        // `resuelta`: quiza ya la aprobaron; lo dice el sondeo
        if (x instanceof ErrorMiembro && x.motivo === 'resuelta' && (await this.revisarAlta()) === 'lista') return;
        await this.d.almacen.guardar(CLAVE_ALTA, { ...p, estado: 'muerta' });
      }
      throw propio;
    }
    await this.d.almacen.guardar(CLAVE_ALTA, { ...p, estado: 'esperando' });
  }

  /**
   * Pregunta a la puerta si el dueno ya aprobo (13.4 paso 4). Con `lista` queda como miembro. Con `vencida` el alta se
   * conserva para volver a pedirla (`volverAPedir`) si se guardo sellada; si no, queda muerta.
   */
  async revisarAlta(): Promise<'esperando' | 'lista' | 'vencida'> {
    const p = await this.pendiente();
    if (!p || p.estado === 'muerta') return (await this.datos()) ? 'lista' : 'vencida';
    const estado = await new ClientePuerta(p.dominio, this.d.fetch).altaEstado(p.idInv);
    if (estado === 'lista') {
      const g: DatosMiembro = { version: 1, credId: p.credId, dominio: p.dominio, creado: this.reloj() };
      await this.d.almacen.guardar(CLAVE, g);
      await this.d.almacen.borrar(CLAVE_ALTA);
    } else if (estado === 'vencida') {
      await this.d.almacen.guardar(CLAVE_ALTA, { ...p, estado: p.enc !== undefined && p.ct !== undefined ? 'vencida' : 'muerta' });
    }
    return estado;
  }

  /** Modo qr: abre la entrada del QR. Exige exactamente tres opciones. */
  async abrirEntrada(idEntrada: string): Promise<ParaTelefono> {
    const p = await this.abrirComo(idEntrada);
    if (p.opciones === null) throw new ErrorMiembro('invalido');
    return p;
  }

  private async abrirComo(idEntrada: string): Promise<ParaTelefono> {
    const g = await this.miembroListo();
    if (!ID_ENTRADA.test(idEntrada)) throw new ErrorMiembro('invalido');
    return new ClientePuerta(g.dominio, this.d.fetch).abrir(idEntrada, g.credId);
  }

  /**
   * Firma el reto de la entrada con la passkey y manda la aprobacion. `elegido` es el numero tocado (modo qr, una de las
   * tres opciones) o null (modo telefono, sin opciones). Devuelve `url` solo si la puerta la mando y es de este dominio.
   */
  async aprobar(idEntrada: string, p: ParaTelefono, elegido: number | null): Promise<{ url?: string }> {
    const g = await this.miembroListo();
    if (!ID_ENTRADA.test(idEntrada)) throw new ErrorMiembro('invalido');
    const para = leerParaTelefono(p);
    if (this.reloj() >= para.vence) throw new ErrorMiembro('vencida');
    if (elegido === null ? para.opciones !== null : para.opciones === null || !para.opciones.includes(elegido)) throw new ErrorMiembro('invalido');
    let reto: Bytes;
    try {
      reto = retoEntrada({
        id: deB64u(idEntrada), credId: deB64u(g.credId), idSistema: para.idSistema ?? '', desde: para.desde, elegido, creada: para.creada, vence: para.vence,
      });
    } catch {
      throw new ErrorMiembro('invalido');
    }
    const a = await afirmarSinPrf(this.d.credenciales, deB64u(g.credId), reto);
    const asercion = { credId: b64u(a.credId), authenticatorData: b64u(a.authenticatorData), clientDataJSON: b64u(a.clientDataJSON), firma: b64u(a.firma) };
    const r = await new ClientePuerta(g.dominio, this.d.fetch).aprobar(idEntrada, { asercion, ...(elegido !== null ? { elegido } : {}) });
    if (r.url === undefined) return {};
    const url = urlDelDominio(r.url, g.dominio);
    if (url === null) throw new ErrorMiembro('invalido');
    return { url };
  }

  /** Modo telefono: crea la entrada, la abre y la aprueba con una huella. La url es del dominio guardado. */
  async entrarAqui(): Promise<{ url: string }> {
    const g = await this.miembroListo();
    const id = await new ClientePuerta(g.dominio, this.d.fetch).crearEntradaTelefono();
    const p = await this.abrirComo(id);
    if (p.opciones !== null) throw new ErrorMiembro('invalido');
    const { url } = await this.aprobar(id, p, null);
    if (url === undefined) throw new ErrorMiembro('invalido');
    return { url };
  }

  /** Borra solo las claves del miembro; el emparejamiento del dueno ('tel' y lo suyo) queda. */
  async olvidar(): Promise<void> {
    for (const k of CLAVES_MIEMBRO) await this.d.almacen.borrar(k);
  }
}

export { ErrorPasskey };
