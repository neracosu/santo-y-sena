// Entradas de miembros (spec 13.5) y vales (13.6), solo en memoria: un reinicio las borra.
// La puerta crea la entrada, el telefono del miembro la abre con su credId y la aprueba con su passkey.
import { randomInt } from 'node:crypto';
import { azar, b64u, deB64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { ORIGEN, RP_ID, verificarAsercion } from '@santo-y-sena/nucleo/aprobacion-local';
import { retoEntrada, VIGENCIA_ENTRADA_MS } from '@santo-y-sena/nucleo/puerta';
import type { Persona, SistemaGuardado } from '../boveda.js';
import { dentroDeHorario, finDeHorario } from './registros.js';
import type { DatosVale } from './vales.js';

export const MAX_ENTRADAS = 64;
export const DEMASIADAS_ENTRADAS = 'Demasiadas entradas a la vez';
/** tope de una entrada aprobada: 8 h desde que se creo */
export const TOPE_ENTRADA_MS = 8 * 3600_000;
// lo vencido se recuerda un rato para contestar `vencida` y no `desconocida`
const GRACIA_MS = 10 * 60_000;

export type MotivoEntrada =
  | 'desconocida' | 'cortada' | 'fuera-de-horario' | 'boveda' | 'sin-acceso' | 'vencida' | 'numero' | 'firma' | 'resuelta';

export type Resultado<T> = { ok: true; datos: T } | { ok: false; motivo: MotivoEntrada } | { ok: false; invalido: string };

export type ParaTelefono = {
  persona: string; sistema: string | null; idSistema: string | null; desde: string; creada: number; vence: number;
  opciones: number[] | null;
};
export type ResultadoEntrada = { idPersona: string; nombre: string; tope: number; sistemas: Array<{ id: string; nombre: string }>; vf: string };
export type AsercionTexto = { credId: string; authenticatorData: string; clientDataJSON: string; firma: string };

type Entrada = {
  id: Bytes;
  modo: 'qr' | 'telefono';
  idSistema: string; // '' = portal
  ip: string;
  desde: string;
  creada: number;
  vence: number;
  credId: Bytes | null;
  numero: number | null;
  estado: 'abierta' | 'resuelta' | 'aprobada';
  // al aprobar
  idPersona?: string;
  tope?: number;
  ipVale?: string;
};

export type OpcionesEntradas = {
  reloj: () => number;
  abierta: () => boolean;
  registros: () => Promise<{ personas: Persona[]; sistemas: SistemaGuardado[] }>;
  cortada: (idPersona: string) => boolean;
  /** pide un desbloquear al dueño (antifatiga de 11.7) */
  pedirDesbloqueo: () => void;
  guardarContador: (idPersona: string, contador: number) => Promise<void>;
  firmar: (d: DatosVale) => Promise<string>;
};

const no = (motivo: MotivoEntrada): { ok: false; motivo: MotivoEntrada } => ({ ok: false, motivo });
const invalido = (m: string): { ok: false; invalido: string } => ({ ok: false, invalido: m });

/** base64url canonico con largo acotado, o null */
function bytesDe(s: string, min: number, max: number): Bytes | null {
  try {
    const b = deB64u(s);
    return b.length >= min && b.length <= max && b64u(b) === s ? b : null;
  } catch {
    return null;
  }
}

function porCredId(personas: Persona[], credId: Bytes): Persona | undefined {
  const c = b64u(credId);
  return personas.find((p) => p.credId === c);
}

/** ¿la persona puede entrar a ese sistema ('' = portal)? */
function tieneSistema(p: Persona, sistemas: SistemaGuardado[], idSistema: string): SistemaGuardado | null | false {
  if (idSistema === '') return null;
  const s = sistemas.find((x) => x.id === idSistema);
  return s && p.sistemas.includes(idSistema) ? s : false;
}

/** El numero y otros dos distintos de el, entre 10 y 99, en orden al azar. */
function numeros(): { numero: number; opciones: number[] } {
  const numero = randomInt(10, 100);
  const set = new Set([numero]);
  while (set.size < 3) set.add(randomInt(10, 100));
  const opciones = [...set];
  for (let i = opciones.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [opciones[i], opciones[j]] = [opciones[j]!, opciones[i]!];
  }
  return { numero, opciones };
}

export class Entradas {
  private readonly vivas = new Map<string, Entrada>();
  // las aprobaciones van de una en una: el contador de la persona se lee y se guarda sin cruzarse
  private cola: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: OpcionesEntradas) {}

  private ahora(): number {
    return this.o.reloj();
  }

  private purgar(): void {
    const t = this.ahora();
    for (const [k, e] of this.vivas) {
      if (t > (e.estado === 'aprobada' ? e.tope! : e.vence) + GRACIA_MS) this.vivas.delete(k);
    }
  }

  /** ¿tiene esa persona una entrada aprobada y dentro de su tope? */
  sesionViva(idPersona: string): boolean {
    this.purgar();
    const t = this.ahora();
    for (const e of this.vivas.values()) if (e.estado === 'aprobada' && e.idPersona === idPersona && t <= e.tope!) return true;
    return false;
  }

  crear(p: { modo: 'qr' | 'telefono'; idSistema: string | null; ip: string; navegador: string }): Resultado<{ id: string; creada: number; vence: number }> {
    this.purgar();
    const t = this.ahora();
    const abiertas = [...this.vivas.values()].filter((e) => e.estado === 'abierta' && t <= e.vence).length;
    if (abiertas >= MAX_ENTRADAS) return invalido(DEMASIADAS_ENTRADAS);
    const desde = `${p.navegador} · ${p.ip}`;
    if (new TextEncoder().encode(desde).length > 255) return invalido('Pedido inválido');
    const id = azar(16);
    const creada = this.ahora();
    const e: Entrada = {
      id, modo: p.modo, idSistema: p.idSistema ?? '', ip: p.ip, desde, creada, vence: creada + VIGENCIA_ENTRADA_MS,
      credId: null, numero: null, estado: 'abierta',
    };
    this.vivas.set(b64u(id), e);
    return { ok: true, datos: { id: b64u(id), creada: e.creada, vence: e.vence } };
  }

  // la entrada si sigue abierta y viva, o el motivo
  private abierta(id: string): Entrada | MotivoEntrada {
    const e = this.vivas.get(id);
    if (!e) return 'desconocida';
    if (e.estado !== 'abierta') return 'resuelta';
    if (this.ahora() > e.vence) return 'vencida';
    return e;
  }

  async abrir(id: string, credIdTexto: string): Promise<Resultado<{ paraTelefono: ParaTelefono; numero: number | null }>> {
    this.purgar();
    let e = this.abierta(id);
    if (typeof e === 'string') return no(e);
    // el credId se fija una sola vez (13.5)
    if (e.credId !== null) return no('resuelta');
    const credId = bytesDe(credIdTexto, 1, 1023);
    if (!credId) return no('desconocida');
    if (!this.o.abierta()) {
      this.o.pedirDesbloqueo();
      return no('boveda');
    }
    let r: { personas: Persona[]; sistemas: SistemaGuardado[] };
    try {
      r = await this.o.registros();
    } catch {
      return no('boveda');
    }
    const p = porCredId(r.personas, credId);
    if (!p) return no('desconocida');
    if (this.o.cortada(p.id)) return no('cortada');
    if (!dentroDeHorario(p.horario, this.ahora())) return no('fuera-de-horario');
    const s = tieneSistema(p, r.sistemas, (e as Entrada).idSistema);
    if (s === false) return no('sin-acceso');
    // se miro la boveda: la entrada pudo cambiar mientras tanto
    e = this.abierta(id);
    if (typeof e === 'string') return no(e);
    if (e.credId !== null) return no('resuelta');
    e.credId = credId;
    let opciones: number[] | null = null;
    if (e.modo === 'qr') {
      const n = numeros();
      e.numero = n.numero;
      opciones = n.opciones;
    }
    return {
      ok: true,
      datos: {
        paraTelefono: {
          persona: p.nombre, sistema: s ? s.nombre : null, idSistema: e.idSistema === '' ? null : e.idSistema,
          desde: e.desde, creada: e.creada, vence: e.vence, opciones,
        },
        numero: e.numero,
      },
    };
  }

  aprobar(id: string, a: AsercionTexto, elegido: number | null, host: string | undefined, ip: string | undefined): Promise<Resultado<ResultadoEntrada>> {
    const p = this.cola.then(() => this.aprobarEnSerie(id, a, elegido, host, ip));
    this.cola = p.catch(() => undefined);
    return p;
  }

  private async aprobarEnSerie(
    id: string, a: AsercionTexto, elegido: number | null, host: string | undefined, ipPedida: string | undefined,
  ): Promise<Resultado<ResultadoEntrada>> {
    this.purgar();
    let e = this.abierta(id);
    if (typeof e === 'string') return no(e);
    if (e.credId === null) return no('desconocida');
    // el vale va al host y la ip que manda la puerta; en qr, los de la computadora que creo la entrada
    if (host === undefined) return invalido('Pedido inválido');
    let ip: string;
    if (e.modo === 'qr') {
      if (ipPedida !== undefined && ipPedida !== e.ip) return invalido('Pedido inválido');
      ip = e.ip;
    } else {
      if (ipPedida === undefined) return invalido('Pedido inválido');
      ip = ipPedida;
    }
    // en telefono el elegido va vacio; en qr es obligatorio (13.5): si no, la firma no puede ser buena
    if ((e.modo === 'telefono') !== (elegido === null)) return no('firma');
    const credId = bytesDe(a.credId, 1, 1023);
    const authenticatorData = bytesDe(a.authenticatorData, 37, 4096);
    const clientDataJSON = bytesDe(a.clientDataJSON, 1, 8192);
    const firma = bytesDe(a.firma, 8, 80);
    if (!credId || !authenticatorData || !clientDataJSON || !firma) return no('firma');
    if (b64u(credId) !== b64u(e.credId)) return no('firma');
    if (!this.o.abierta()) {
      this.o.pedirDesbloqueo();
      return no('boveda');
    }
    let r: { personas: Persona[]; sistemas: SistemaGuardado[] };
    try {
      r = await this.o.registros();
    } catch {
      return no('boveda');
    }
    const p = porCredId(r.personas, e.credId);
    if (!p) return no('desconocida');
    let spki: Bytes;
    try {
      spki = deB64u(p.spki);
    } catch {
      return no('firma');
    }
    const reto = retoEntrada({ id: e.id, credId: e.credId, idSistema: e.idSistema, desde: e.desde, elegido, creada: e.creada, vence: e.vence });
    const v = verificarAsercion({ credId, authenticatorData, clientDataJSON, firma }, { spki, reto, rpId: RP_ID, origen: ORIGEN, contadorPrevio: p.contador });
    // invalida: la entrada sigue abierta
    if (!v.ok) return no('firma');
    e = this.abierta(id);
    if (typeof e === 'string') return no(e);
    // un solo intento: la primera asercion valida resuelve la entrada, acierte o no
    e.estado = 'resuelta';
    if (v.contador !== p.contador) {
      try {
        await this.o.guardarContador(p.id, v.contador);
      } catch (err) {
        console.error('agente: no se pudo guardar el contador del miembro:', (err as Error).message);
      }
    }
    const ahora = this.ahora();
    if (e.modo === 'qr' && elegido !== e.numero) return no('numero');
    if (this.o.cortada(p.id)) return no('cortada');
    if (!dentroDeHorario(p.horario, ahora)) return no('fuera-de-horario');
    if (tieneSistema(p, r.sistemas, e.idSistema) === false) return no('sin-acceso');
    const tope = Math.min(
      e.creada + TOPE_ENTRADA_MS,
      p.maxMinutos !== null ? e.creada + p.maxMinutos * 60_000 : Infinity,
      finDeHorario(p.horario, ahora),
    );
    // la boveda pudo bloquearse durante las esperas de arriba: con ella cerrada no se firma nada nuevo
    if (!this.o.abierta()) {
      this.o.pedirDesbloqueo();
      return no('boveda');
    }
    const vf = await this.o.firmar({ host, idPersona: p.id, idSistema: e.idSistema, ip, tope });
    e.estado = 'aprobada';
    e.idPersona = p.id;
    e.tope = tope;
    e.ipVale = ip;
    const sistemas = p.sistemas.flatMap((x) => {
      const s = r.sistemas.find((y) => y.id === x);
      return s ? [{ id: s.id, nombre: s.nombre }] : [];
    });
    return { ok: true, datos: { idPersona: p.id, nombre: p.nombre, tope, sistemas, vf } };
  }

  /** Un vale nuevo de una entrada aprobada, para un sistema de la persona ('' = portal). */
  async vale(idEntrada: string, idSistema: string, host: string, ip: string): Promise<Resultado<{ vf: string }>> {
    this.purgar();
    const e = this.vivas.get(idEntrada);
    if (!e || e.estado !== 'aprobada') return no('desconocida');
    if (this.ahora() > e.tope!) return no('vencida');
    // el vale va a la misma ip a la que fue el de la entrada
    if (ip !== e.ipVale) return no('sin-acceso');
    if (!this.o.abierta()) {
      this.o.pedirDesbloqueo();
      return no('boveda');
    }
    let r: { personas: Persona[]; sistemas: SistemaGuardado[] };
    try {
      r = await this.o.registros();
    } catch {
      return no('boveda');
    }
    const p = r.personas.find((x) => x.id === e.idPersona);
    if (!p || p.credId !== b64u(e.credId!)) return no('desconocida');
    if (this.o.cortada(p.id)) return no('cortada');
    if (!dentroDeHorario(p.horario, this.ahora())) return no('fuera-de-horario');
    if (tieneSistema(p, r.sistemas, idSistema) === false) return no('sin-acceso');
    // se miro la boveda: el tope pudo pasar mientras tanto
    if (this.ahora() > e.tope!) return no('vencida');
    // y la boveda pudo bloquearse mientras se leia
    if (!this.o.abierta()) {
      this.o.pedirDesbloqueo();
      return no('boveda');
    }
    return { ok: true, datos: { vf: await this.o.firmar({ host, idPersona: p.id, idSistema, ip, tope: e.tope! }) } };
  }
}
