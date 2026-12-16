// Reglas del servidor S en memoria (spec seccion 7, "Defensa adicional en S").
// S es el atacante del modelo: estas reglas son defensa en profundidad. Lo normativo lo hace E (aprobacion.ts).
// S nunca recibe ni expone k_enlace ni k_aprob: ninguna operacion de esta clase los acepta.
import { MAX_INTENTOS, MAX_SECRETO, VIGENCIA_MAXIMA_MS, VIGENCIA_SOLICITUD_MS } from "./constantes.js";
import { ErrorServidor } from "./errores.js";
import type { Entrega } from "./aprobacion.js";
import { idCrudo, type RegistroInvitacion } from "./invitacion.js";
import { azar, b64u, type Bytes } from "./primitivas.js";

export type EstadoInvitacion = "abierta" | "pendiente" | "posiblemente-filtrada" | "usada" | "destruida" | "vencida";

interface Entrada {
  registro: RegistroInvitacion | null; // null cuando el cifrado ya se borro
  datos: Omit<RegistroInvitacion, "cifrado">;
  estado: EstadoInvitacion;
  solicitud: { id: string; compromiso: Bytes; hecha: number } | null;
  fallos: number;
}

export class ServidorMemoria {
  private readonly entradas = new Map<string, Entrada>();

  /** `reloj` devuelve milisegundos (Date.now()); creada/vence del registro son segundos Unix. */
  constructor(private readonly reloj: () => number) {}

  /** Rechaza duplicados, vigencia > 7 dias y |c| fuera de limites (spec seccion 7). */
  registrar(r: RegistroInvitacion): void {
    try { idCrudo(r.id); } catch { throw new ErrorServidor("registro-invalido"); }
    if (this.entradas.has(r.id)) throw new ErrorServidor("duplicado");
    if (
      r.version !== 1 || !Number.isFinite(r.creada) || !Number.isFinite(r.vence) ||
      r.vence <= r.creada || (r.vence - r.creada) * 1000 > VIGENCIA_MAXIMA_MS ||
      r.cifrado.length < 17 || r.cifrado.length > MAX_SECRETO + 16
    ) {
      throw new ErrorServidor("registro-invalido");
    }
    const { cifrado: _c, ...datos } = r;
    // Se guarda la referencia recibida (sin copiar) para poder borrar esos mismos bytes de verdad.
    this.entradas.set(r.id, { registro: r, datos, estado: "abierta", solicitud: null, fallos: 0 });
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

  entregar(id: string, solicitud: string, entrega: Entrega): { registro: RegistroInvitacion; entrega: Entrega } {
    const e = this.viva(id);
    if (e.estado === "posiblemente-filtrada") throw new ErrorServidor("posiblemente-filtrada");
    if (e.estado !== "pendiente" || !e.solicitud || e.solicitud.id !== solicitud || !e.registro) {
      throw new ErrorServidor("solicitud-invalida");
    }
    if (!entrega || entrega.version !== 1) throw new ErrorServidor("entrega-invalida");
    // R recibe una copia; los bytes del almacen se ponen en cero y se suelta la referencia.
    const registro: RegistroInvitacion = { ...e.registro, cifrado: e.registro.cifrado.slice() };
    this.borrarCifrado(e);
    e.solicitud = null;
    e.estado = "usada";
    return { registro, entrega };
  }

  /** El emisor descarta la solicitud sospechosa: vuelve a `abierta`. Lanza en estados no vivos. */
  liberar(id: string): void {
    const e = this.viva(id);
    e.solicitud = null;
    e.estado = "abierta";
  }

  // Devuelve la entrada solo si esta viva (abierta, pendiente o filtrada); si no, lanza ErrorServidor.
  private viva(id: string): Entrada {
    const e = this.entradas.get(id);
    if (!e) throw new ErrorServidor("vencida");
    this.tocar(e);
    if (e.estado === "vencida" || e.estado === "usada" || e.estado === "destruida") throw new ErrorServidor(e.estado);
    return e;
  }

  // Aplica vencimientos: la invitacion (borra el cifrado) y la solicitud pendiente de mas de 24 h.
  private tocar(e: Entrada): void {
    const ahora = this.reloj();
    if (e.estado === "abierta" || e.estado === "pendiente" || e.estado === "posiblemente-filtrada") {
      if (ahora / 1000 >= e.datos.vence) {
        this.borrarCifrado(e);
        e.solicitud = null;
        e.estado = "vencida";
        return;
      }
    }
    if (e.estado === "pendiente" && e.solicitud && ahora - e.solicitud.hecha >= VIGENCIA_SOLICITUD_MS) {
      e.solicitud = null;
      e.estado = "abierta"; // caduca sin contar fallo
    }
  }

  private borrarCifrado(e: Entrada): void {
    if (e.registro) {
      e.registro.cifrado.fill(0);
      e.registro.nonce.fill(0);
      e.registro = null;
    }
  }
}
