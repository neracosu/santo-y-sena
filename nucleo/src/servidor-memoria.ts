// Reglas del servidor S en memoria (spec seccion 7, "Defensa adicional en S").
// S es el atacante del modelo: estas reglas son defensa en profundidad. Lo normativo lo hace E (aprobacion.ts).
// S nunca recibe ni expone k_enlace ni k_aprob: ninguna operacion de esta clase los acepta.
import { MAX_INTENTOS, MAX_SECRETO, VIGENCIA_MAXIMA_MS, VIGENCIA_SOLICITUD_MS } from "./constantes.js";
import { ErrorServidor } from "./errores.js";
import type { Entrega } from "./aprobacion.js";
import { idCrudo, type RegistroInvitacion } from "./invitacion.js";
import { azar, b64u, type Bytes } from "./primitivas.js";

export type EstadoInvitacion = "abierta" | "pendiente" | "posiblemente-filtrada" | "usada" | "destruida" | "vencida";

interface Almacen { cifrado: Bytes; nonce: Bytes; emisorPublica: Bytes }

interface Entrada {
  almacen: Almacen | null; // copia propia de S; null cuando ya se borro
  datos: { version: 1; id: string; creada: number; vence: number };
  estado: EstadoInvitacion;
  solicitud: { id: string; compromiso: Bytes; hecha: number } | null;
  entregada: { solicitud: string; entrega: Entrega } | null; // para reintentos de R hasta el acuse
  fallos: number;
}

const copiaEntrega = (e: Entrega): Entrega => ({
  version: 1, aprobado: e.aprobado.slice(), firma: e.firma.slice(), enc: e.enc.slice(), ct: e.ct.slice(),
});

/**
 * Reglas de S en memoria. S COPIA el registro al registrar y solo borra (pone en cero) su propia copia.
 * Nota para la capa de red (fuera del alcance de esta clase): solo E, autenticado, debe poder llamar
 * registrarFallo, liberar y acusar, y no debe exponerse el `motivo` crudo de los errores a R.
 * Una solicitud `posiblemente-filtrada` no caduca por tiempo: solo liberar() la limpia (o vence la invitacion).
 */
export class ServidorMemoria {
  private readonly entradas = new Map<string, Entrada>();

  /** `reloj` devuelve milisegundos (Date.now()); creada/vence del registro son segundos Unix. */
  constructor(private readonly reloj: () => number) {}

  /** Rechaza duplicados, vigencia > 7 dias, vence pasado, |c|, nonce o clave fuera de limites (spec seccion 7). */
  registrar(r: RegistroInvitacion): void {
    try { idCrudo(r.id); } catch { throw new ErrorServidor("registro-invalido"); }
    if (this.entradas.has(r.id)) throw new ErrorServidor("duplicado");
    if (
      r.version !== 1 || !Number.isFinite(r.creada) || !Number.isFinite(r.vence) ||
      r.vence <= r.creada || (r.vence - r.creada) * 1000 > VIGENCIA_MAXIMA_MS ||
      this.reloj() / 1000 >= r.vence ||
      r.cifrado.length < 17 || r.cifrado.length > MAX_SECRETO + 16 ||
      r.nonce.length !== 24 || r.emisorPublica.length !== 32
    ) {
      throw new ErrorServidor("registro-invalido");
    }
    this.entradas.set(r.id, {
      almacen: { cifrado: r.cifrado.slice(), nonce: r.nonce.slice(), emisorPublica: r.emisorPublica.slice() },
      datos: { version: 1, id: r.id, creada: r.creada, vence: r.vence },
      estado: "abierta", solicitud: null, entregada: null, fallos: 0,
    });
  }

  /** @internal Solo pruebas: referencia interna de los bytes almacenados, o undefined si ya se borraron. */
  _bytesAlmacenados(id: string): { cifrado: Bytes; nonce: Bytes; emisorPublica: Bytes } | undefined {
    return this.entradas.get(id)?.almacen ?? undefined;
  }

  /** Un id inexistente se informa exactamente como uno vencido. */
  estado(id: string): EstadoInvitacion {
    const e = this.entradas.get(id);
    if (!e) return "vencida";
    this.tocar(e);
    return e.estado;
  }

  solicitar(id: string, compromiso: Bytes): { solicitud: string } {
    const e = this.viva(id);
    if (e.estado === "pendiente" || e.estado === "posiblemente-filtrada") {
      e.estado = "posiblemente-filtrada";
      throw new ErrorServidor("posiblemente-filtrada");
    }
    const solicitud = b64u(azar(16));
    e.solicitud = { id: solicitud, compromiso: compromiso.slice(), hecha: this.reloj() };
    e.estado = "pendiente";
    return { solicitud };
  }

  /**
   * Cuenta un fallo de codigo y devuelve los intentos usados. Al llegar a MAX_INTENTOS borra el cifrado
   * y la invitacion pasa a `destruida`. Consume la solicitud pendiente (R debe pedir otra).
   * Sobre una invitacion destruida, usada, vencida o inexistente NO cuenta ni resucita nada: lanza
   * ErrorServidor con el estado ('destruida' | 'usada' | 'vencida'; inexistente = 'vencida').
   */
  registrarFallo(id: string): number {
    const e = this.viva(id);
    e.fallos += 1;
    if (e.fallos >= MAX_INTENTOS) {
      this.borrarCifrado(e);
      e.solicitud = null;
      e.estado = "destruida";
    } else if (e.estado === "pendiente") {
      e.solicitud = null;
      e.estado = "abierta";
    }
    return e.fallos;
  }

  /**
   * Pasa a `usada` (ninguna solicitud nueva) pero conserva el cifrado hasta acusar() o hasta que venza (spec seccion 7).
   * Repetir el mismo par (id, solicitud) antes del acuse devuelve la misma entrega (reintento de red de R).
   * Todo lo devuelto es copia profunda.
   */
  entregar(id: string, solicitud: string, entrega: Entrega): { registro: RegistroInvitacion; entrega: Entrega } {
    const e0 = this.entradas.get(id);
    if (!e0) throw new ErrorServidor("vencida");
    this.tocar(e0);
    if (e0.estado === "usada") {
      if (e0.entregada && e0.entregada.solicitud === solicitud && e0.almacen) {
        return this.salida(e0, e0.entregada.entrega);
      }
      throw new ErrorServidor("usada");
    }
    const e = this.viva(id);
    if (e.estado === "posiblemente-filtrada") throw new ErrorServidor("posiblemente-filtrada");
    if (e.estado !== "pendiente" || !e.solicitud || e.solicitud.id !== solicitud || !e.almacen) {
      throw new ErrorServidor("solicitud-invalida");
    }
    if (!entrega || entrega.version !== 1) throw new ErrorServidor("entrega-invalida");
    e.entregada = { solicitud, entrega: copiaEntrega(entrega) };
    e.solicitud = null;
    e.estado = "usada";
    return this.salida(e, e.entregada.entrega);
  }

  /** Acuse de R: borra el cifrado (cero y suelta). Idempotente para el mismo par (id, solicitud). */
  acusar(id: string, solicitud: string): void {
    const e = this.entradas.get(id);
    if (!e) throw new ErrorServidor("vencida");
    this.tocar(e);
    if (e.estado !== "usada" || !e.entregada || e.entregada.solicitud !== solicitud) {
      throw new ErrorServidor(e.estado === "vencida" || e.estado === "usada" || e.estado === "destruida" ? e.estado : "solicitud-invalida");
    }
    this.borrarCifrado(e);
  }

  /** El emisor descarta la solicitud sospechosa: vuelve a `abierta`. Lanza en estados no vivos. */
  liberar(id: string): void {
    const e = this.viva(id);
    e.solicitud = null;
    e.estado = "abierta";
  }

  private salida(e: Entrada, entrega: Entrega): { registro: RegistroInvitacion; entrega: Entrega } {
    const a = e.almacen!;
    return {
      registro: {
        version: 1, id: e.datos.id, cifrado: a.cifrado.slice(), nonce: a.nonce.slice(),
        emisorPublica: a.emisorPublica.slice(), creada: e.datos.creada, vence: e.datos.vence,
      },
      entrega: copiaEntrega(entrega),
    };
  }

  // Devuelve la entrada solo si esta viva (abierta, pendiente o filtrada); si no, lanza ErrorServidor.
  private viva(id: string): Entrada {
    const e = this.entradas.get(id);
    if (!e) throw new ErrorServidor("vencida");
    this.tocar(e);
    if (e.estado === "vencida" || e.estado === "usada" || e.estado === "destruida") throw new ErrorServidor(e.estado);
    return e;
  }

  // Aplica vencimientos: la invitacion (borra el cifrado, tambien de una usada sin acuse) y la solicitud de mas de 24 h.
  private tocar(e: Entrada): void {
    const ahora = this.reloj();
    if (ahora / 1000 >= e.datos.vence) {
      this.borrarCifrado(e);
      if (e.estado === "abierta" || e.estado === "pendiente" || e.estado === "posiblemente-filtrada") {
        e.solicitud = null;
        e.estado = "vencida";
      }
      return;
    }
    if (e.estado === "pendiente" && e.solicitud && ahora - e.solicitud.hecha >= VIGENCIA_SOLICITUD_MS) {
      e.solicitud = null;
      e.estado = "abierta"; // caduca sin contar fallo
    }
  }

  private borrarCifrado(e: Entrada): void {
    if (e.almacen) {
      e.almacen.cifrado.fill(0);
      e.almacen.nonce.fill(0);
      e.almacen.emisorPublica.fill(0);
      e.almacen = null;
    }
  }
}
