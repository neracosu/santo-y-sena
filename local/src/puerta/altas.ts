// Alta de un miembro (spec 13.4): invitaciones en memoria y altas selladas para el agente. La puerta solo pasa
// {inv, enc, ct}; el agente abre el sello, comprueba todo y le pide al dueño que confirme el codigo.
import { azar, b64u, deB64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { igualesTiempoConstante, puntoDeSpki, tieneEnganosos } from '@santo-y-sena/nucleo/aprobacion-local';
import { abrirAlta, codigoAlta, enlaceMiembro, macAlta } from '@santo-y-sena/nucleo/puerta';
import type { Persona } from '../boveda.js';
import type { Respuesta } from '../protocolo.js';

export const VIGENCIA_INVITACION_MS = 72 * 3600_000;
export const MAX_INVITACIONES = 8;

export const PUERTA_APAGADA = 'La puerta no está encendida';
export const DEMASIADAS_INVITACIONES = `Ya hay ${MAX_INVITACIONES} invitaciones abiertas; espera a que se usen o venzan.`;
const NOMBRE_INVALIDO = 'El nombre debe tener de 1 a 64 caracteres, sin caracteres engañosos.';

export type MotivoAlta = 'desconocida' | 'vencida' | 'resuelta' | 'firma' | 'boveda';
export type EstadoAlta = 'esperando' | 'lista' | 'vencida';

type Invitacion = {
  idInv: Bytes;
  secreto: Bytes;
  nombre: string;
  vence: number;
  /** la primera transcripcion valida queda fijada (13.4 paso 3) */
  fijada: { spki: Bytes; credId: Bytes } | null;
  /** hay una solicitud persona/confirmar viva para ella */
  pendiente: boolean;
  /** lista: aprobada (consumida); muerta: el dueño rechazo su codigo */
  estado: 'esperando' | 'lista' | 'muerta';
  /** levantar la solicitud al dueño fallo en el acto (sin telefono, relevo...): se dice «vencida» hasta un nuevo intento */
  fallo: boolean;
};

// por que no se obtuvo respuesta del dueño: la solicitud si llego a sus manos y sigue siendo la misma alta
const SIN_RESPUESTA_DEL_DUENO = new Set(['vencida', 'sin-respuesta', 'fallo', 'cancelada']);

export type OpcionesAltas = {
  reloj: () => number;
  /** X25519 del agente (la misma de 11.4) */
  agente: () => Promise<{ pkAgente: Bytes; parAgente: CryptoKeyPair }>;
  /** dominio que la puerta declaro en puerta.hola; null si no hay */
  dominio: () => string | null;
  /** hay una conexion `puerta.escuchar` viva */
  encendida: () => boolean;
  abierta: () => boolean;
  personas: () => Promise<Persona[]>;
  /** levanta la solicitud persona/confirmar y espera su resultado */
  solicitar: (p: { tipo: 'persona'; detalle: Record<string, unknown>; datos: unknown }) => Promise<Respuesta>;
};

const iguales = (a: Bytes, b: Bytes): boolean => igualesTiempoConstante(a, b);

/** base64url canonico o null */
function bytesCanonicos(s: string, max: number): Bytes | null {
  try {
    const b = deB64u(s);
    return b.length >= 1 && b.length <= max && b64u(b) === s ? b : null;
  } catch {
    return null;
  }
}

export class Altas {
  private readonly invs = new Map<string, Invitacion>();

  constructor(private readonly o: OpcionesAltas) {}

  private purgar(): void {
    const t = this.o.reloj();
    for (const [k, i] of this.invs) {
      if (t > i.vence) {
        i.secreto.fill(0);
        this.invs.delete(k);
      }
    }
  }

  /** Invitaciones que todavia esperan su alta, para el panel. */
  invitaciones(): Array<{ nombre: string; vence: string }> {
    this.purgar();
    return [...this.invs.values()].filter((i) => i.estado === 'esperando').map((i) => ({ nombre: i.nombre, vence: new Date(i.vence).toISOString() }));
  }

  /** Crea una invitacion (no pide huella: no da nada hasta que el dueño confirme). */
  async invitar(nombre: string): Promise<{ enlace: string; vence: string } | string> {
    if (typeof nombre !== 'string' || nombre.length < 1 || nombre.length > 64 || tieneEnganosos(nombre) || nombre.trim() === '') return NOMBRE_INVALIDO;
    const dominio = this.o.dominio();
    if (dominio === null || !this.o.encendida()) return PUERTA_APAGADA;
    const { pkAgente } = await this.o.agente();
    this.purgar();
    if ([...this.invs.values()].filter((i) => i.estado === 'esperando').length >= MAX_INVITACIONES) return DEMASIADAS_INVITACIONES;
    const idInv = azar(16);
    const secreto = azar(32);
    const vence = this.o.reloj() + VIGENCIA_INVITACION_MS;
    this.invs.set(b64u(idInv), { idInv, secreto, nombre, vence, fijada: null, pendiente: false, estado: 'esperando', fallo: false });
    return { enlace: enlaceMiembro(idInv, secreto, pkAgente, dominio), vence: new Date(vence).toISOString() };
  }

  estado(inv: string): EstadoAlta {
    this.purgar();
    const i = this.invs.get(inv);
    if (!i || i.estado === 'muerta' || i.fallo) return 'vencida';
    return i.estado === 'lista' ? 'lista' : 'esperando';
  }

  // la invitacion en el estado en que se puede recibir un alta, o el motivo
  private viva(inv: string): Invitacion | MotivoAlta {
    const i = this.invs.get(inv);
    if (!i) return 'desconocida';
    if (this.o.reloj() > i.vence || i.estado === 'muerta') return 'vencida';
    if (i.estado === 'lista') return 'resuelta';
    return i;
  }

  /** Recibe un alta sellada. true si quedo (o ya estaba) la solicitud al dueño; si no, el motivo. */
  async recibir(m: { inv: string; enc: string; ct: string }): Promise<true | MotivoAlta> {
    this.purgar();
    let i = this.viva(m.inv);
    if (typeof i === 'string') return i;
    const enc = bytesCanonicos(m.enc, 32);
    const ct = bytesCanonicos(m.ct, 4096);
    if (!enc || enc.length !== 32 || !ct) return 'firma';
    const { parAgente } = await this.o.agente();
    const a = await abrirAlta(parAgente, i.idInv, enc, ct);
    if (!a) return 'firma';
    // abrirAlta mide los largos; el prefijo P-256 lo exige el agente (13.4)
    if (puntoDeSpki(a.spki) === null) return 'firma';
    if (!iguales(macAlta(i.secreto, i.idInv, a.spki, a.credId), a.mac)) return 'firma';
    const dominio = this.o.dominio();
    if (dominio === null || a.dominio !== dominio) return 'firma';
    if (i.fijada && !(iguales(i.fijada.spki, a.spki) && iguales(i.fijada.credId, a.credId))) return 'firma';
    if (!this.o.abierta()) return 'boveda';
    let personas: Persona[];
    try {
      personas = await this.o.personas();
    } catch {
      return 'boveda';
    }
    const credId = b64u(a.credId);
    if (personas.some((p) => p.credId === credId)) return 'firma';

    // sin esperas desde aqui: lo que se mira y lo que se fija van juntos
    i = this.viva(m.inv);
    if (typeof i === 'string') return i;
    if (i.fijada && !(iguales(i.fijada.spki, a.spki) && iguales(i.fijada.credId, a.credId))) return 'firma';
    i.fijada = { spki: a.spki, credId: a.credId };
    // la misma transcripcion con la solicitud viva: no se pide otra
    if (i.pendiente) return true;
    const inv = i;
    inv.pendiente = true;
    inv.fallo = false;
    const codigo = codigoAlta(inv.secreto, inv.idInv, a.spki, a.credId);
    void this.o
      .solicitar({
        tipo: 'persona',
        detalle: { accion: 'confirmar', nombre: inv.nombre, codigo },
        datos: { idInv: m.inv, credId, spki: b64u(a.spki) },
      })
      .catch((): Respuesta => ({ t: 'respuesta', ok: false, mensaje: 'fallo' }))
      .then((r) => {
        inv.pendiente = false;
        if (r.ok) {
          // consumida: un solo uso
          inv.estado = 'lista';
          inv.secreto.fill(0);
        } else if (r.motivo === 'rechazada') {
          // el dueño no reconocio el codigo: la invitacion no sirve mas
          inv.estado = 'muerta';
          inv.secreto.fill(0);
        } else if (r.motivo === undefined || !SIN_RESPUESTA_DEL_DUENO.has(r.motivo)) {
          // no se pudo ni levantar la solicitud (sin telefono, relevo, pausa, bloqueo...): el miembro no debe
          // seguir viendo «esperando»; la misma transcripcion puede volver a pedirla
          inv.fallo = true;
        }
        // vencida o sin respuesta: la misma transcripcion puede volver a pedirla
      });
    return true;
  }
}
