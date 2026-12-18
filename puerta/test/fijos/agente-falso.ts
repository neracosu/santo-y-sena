// Agente de mentira para las pruebas de la puerta: una Autoridad en memoria con las reglas visibles de 13.5 a 13.7
// (vale firmado de verdad con Ed25519, asercion verificada de verdad, motivos fijos), y `servir`, que la expone por
// un socket Unix propio hablando el mismo NDJSON que local/src/puerta/socket.ts. Nunca toca /run/santo.
import { randomBytes, randomInt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { azar, b64u, deB64u, firmaNueva } from '@santo-y-sena/nucleo/primitivas';
import { ORIGEN, RP_ID, verificarAsercion } from '@santo-y-sena/nucleo/aprobacion-local';
import {
  firmarVale, retoEntrada, VIGENCIA_ENTRADA_MS, VIGENCIA_VALE_MS, type SistemaGuardado,
} from '@santo-y-sena/nucleo/puerta';
import {
  ErrorAutoridad, lectorDeLineas, type AsercionPuerta, type Autoridad, type ClaseAviso, type EventoPuerta,
  type ParaTelefono, type PedidoPuerta, type ResultadoEntradaPuerta, type Vigentes,
} from '../../src/agente.js';
import type { Clave } from '../../src/tipos.js';

export type PersonaFalsa = {
  id: string; // 11 caracteres base64url
  nombre: string;
  sistemas: string[];
  credId?: string;
  spki?: string;
  contador?: number;
  maxMinutos?: number | null;
};

type EntradaFalsa = {
  id: Uint8Array;
  modo: 'qr' | 'telefono';
  idSistema: string;
  ip: string;
  desde: string;
  creada: number;
  vence: number;
  credId: Uint8Array | null;
  numero: number | null;
  estado: 'abierta' | 'resuelta' | 'aprobada';
  idPersona?: string;
  tope?: number;
  ipVale?: string;
};

export const idPersonaAlAzar = (): string => b64u(randomBytes(8));

export function sistemaGuardado(id: string, inicio: string, extra: Partial<SistemaGuardado> = {}): SistemaGuardado {
  return {
    id, nombre: `Sistema ${id}`, inicio, alias: id, permitidos: [], plantilla: null, entrada: 'puerta',
    reglas: { sensibles: [], descargas: 'permitir', ritmoPorMin: 600, salir: null }, receta: null, ...extra,
  };
}

const rechazo = (motivo: string): never => {
  throw new ErrorAutoridad(motivo);
};

export class AgenteFalso implements Autoridad {
  readonly sistemasGuardados: SistemaGuardado[] = [];
  readonly personas = new Map<string, PersonaFalsa>();
  readonly claves = new Map<string, Clave>(); // por alias
  readonly jornada = new Set<string>();
  readonly cortadas = new Set<string>();
  abierta = true;
  /** si se pone, toda puerta.clave lo devuelve como motivo */
  falloClave: string | null = null;
  /** si se pone, puerta.vigentes lo devuelve como motivo (un agente viejo, por ejemplo) */
  vigentesFalla: string | null = null;
  /** respuesta de puerta.ruta */
  respuestaRuta: true | string = true;
  /** si se pone, puerta.ruta espera esta promesa (para probar la espera de la aprobacion) */
  esperaRuta: Promise<true | string> | null = null;
  /** cada puerta.ruta recibida, con sus campos */
  readonly rutas: Array<{ idPersona: string; idSistema: string; metodo: string; ruta: string; clase: 'sensible' | 'descarga' }> = [];
  readonly avisos: Array<{ clase: ClaseAviso; idPersona?: string; idSistema?: string }> = [];
  readonly resultados: Array<{ n: string; datos: unknown }> = [];
  /** cuantas veces se pidio cada operacion */
  readonly cuentas = new Map<string, number>();
  readonly dominios: string[] = [];
  private readonly firma = firmaNueva();
  private readonly oyentes = new Set<(e: EventoPuerta) => void>();
  private readonly entradas = new Map<string, EntradaFalsa>();
  private readonly pruebas = new Map<string, { idSistema: string; vence: number }>();
  private readonly altas = new Map<string, string>();

  constructor(readonly reloj: () => number = Date.now) {}

  get pkVales(): Uint8Array {
    return this.firma.publica.slice();
  }

  cuenta(op: string): number {
    return this.cuentas.get(op) ?? 0;
  }

  private contar(op: string): void {
    this.cuentas.set(op, this.cuenta(op) + 1);
  }

  // ---- control desde la prueba ----

  emitir(e: EventoPuerta): void {
    for (const f of [...this.oyentes]) f(e);
  }

  ponerSistema(s: SistemaGuardado, clave: Clave): void {
    const i = this.sistemasGuardados.findIndex((x) => x.id === s.id);
    if (i >= 0) this.sistemasGuardados[i] = s;
    else this.sistemasGuardados.push(s);
    this.claves.set(s.alias, clave);
    this.emitir({ t: 'config' });
  }

  quitarSistema(id: string): void {
    const i = this.sistemasGuardados.findIndex((x) => x.id === id);
    if (i >= 0) this.sistemasGuardados.splice(i, 1);
    for (const p of this.personas.values()) p.sistemas = p.sistemas.filter((x) => x !== id);
    this.emitir({ t: 'config' });
  }

  ponerPersona(p: PersonaFalsa): void {
    this.personas.set(p.id, p);
  }

  cortar(idPersona: string, idSistema?: string): void {
    if (idSistema === undefined) this.cortadas.add(idPersona);
    else {
      const p = this.personas.get(idPersona);
      if (p) p.sistemas = p.sistemas.filter((x) => x !== idSistema);
    }
    this.emitir({ t: 'cortar', idPersona, ...(idSistema !== undefined ? { idSistema } : {}) });
  }

  bloquear(): void {
    this.abierta = false;
    this.jornada.clear();
    this.emitir({ t: 'bloqueada' });
  }

  /** Una entrada ya aprobada (sin pasar por el telefono), para que `clave` y `vale` sirvan. Devuelve su id. */
  darEntrada(idPersona: string, ip: string, tope = this.reloj() + 8 * 3600_000): string {
    const id = azar(16);
    const t = this.reloj();
    this.entradas.set(b64u(id), {
      id, modo: 'qr', idSistema: '', ip, desde: `Otro navegador · ${ip}`, creada: t, vence: t + VIGENCIA_ENTRADA_MS,
      credId: new Uint8Array([1]), numero: null, estado: 'aprobada', idPersona, tope, ipVale: ip,
    });
    return b64u(id);
  }

  /** Firma un vale como lo haria el agente (o con otra clave, para probar el rechazo). */
  firmarVale(v: { host: string; idPersona: string; idSistema: string; ip: string; tope: number; vence?: number }, privada = this.firma.privada): string {
    return firmarVale(privada, { id: azar(16), ...v, vence: v.vence ?? this.reloj() + VIGENCIA_VALE_MS });
  }

  /** Emite un evento `probar` y devuelve su n (5 minutos, un solo uso para claveDePrueba). */
  probar(idSistema: string): string {
    const n = b64u(randomBytes(12));
    this.pruebas.set(n, { idSistema, vence: this.reloj() + 5 * 60_000 });
    this.emitir({ t: 'probar', n, idSistema });
    return n;
  }

  // ---- la Autoridad ----

  async hola(dominio: string): Promise<{ pkVales: Uint8Array; abierta: boolean }> {
    this.contar('puerta.hola');
    this.dominios.push(dominio);
    return { pkVales: this.pkVales, abierta: this.abierta };
  }

  async sistemas(): Promise<SistemaGuardado[]> {
    this.contar('puerta.sistemas');
    if (!this.abierta) rechazo('boveda');
    return structuredClone(this.sistemasGuardados);
  }

  private viva(idPersona: string): boolean {
    const t = this.reloj();
    return [...this.entradas.values()].some((e) => e.estado === 'aprobada' && e.idPersona === idPersona && t <= e.tope!);
  }

  async clave(idSistema: string, idPersona: string): Promise<Clave> {
    this.contar('puerta.clave');
    if (this.falloClave !== null) rechazo(this.falloClave);
    if (!this.abierta) rechazo('boveda');
    const p = this.personas.get(idPersona);
    const s = this.sistemasGuardados.find((x) => x.id === idSistema);
    if (!p || !s || !p.sistemas.includes(idSistema) || this.cortadas.has(idPersona) || !this.viva(idPersona)) rechazo('sin-acceso');
    if (!this.jornada.has(idSistema)) rechazo('jornada');
    const c = this.claves.get(s!.alias);
    if (!c) rechazo('sin-acceso');
    return { ...c! };
  }

  async claveDePrueba(idSistema: string, n: string): Promise<Clave> {
    this.contar('puerta.clave');
    if (!this.abierta) rechazo('boveda');
    const p = this.pruebas.get(n);
    this.pruebas.delete(n);
    if (!p || p.idSistema !== idSistema || this.reloj() > p.vence) rechazo('sin-acceso');
    const s = this.sistemasGuardados.find((x) => x.id === idSistema);
    const c = s ? this.claves.get(s.alias) : undefined;
    if (!c) rechazo('sin-acceso');
    return { ...c! };
  }

  async ruta(idPersona: string, idSistema: string, metodo: string, ruta: string, clase: 'sensible' | 'descarga'): Promise<true | string> {
    this.contar('puerta.ruta');
    this.rutas.push({ idPersona, idSistema, metodo, ruta, clase });
    if (!this.abierta) return 'boveda';
    if (this.esperaRuta) return this.esperaRuta;
    return this.respuestaRuta;
  }

  aviso(clase: ClaseAviso, idPersona?: string, idSistema?: string): void {
    this.contar('puerta.aviso');
    this.avisos.push({ clase, ...(idPersona !== undefined ? { idPersona } : {}), ...(idSistema !== undefined ? { idSistema } : {}) });
  }

  readonly entrada = {
    crear: async (p: { modo: 'qr' | 'telefono'; idSistema: string | null; ip: string; navegador: string }): Promise<{ id: string; creada: number; vence: number }> => {
      this.contar('puerta.entrada.crear');
      const id = azar(16);
      const creada = this.reloj();
      const e: EntradaFalsa = {
        id, modo: p.modo, idSistema: p.idSistema ?? '', ip: p.ip, desde: `${p.navegador} · ${p.ip}`, creada,
        vence: creada + VIGENCIA_ENTRADA_MS, credId: null, numero: null, estado: 'abierta',
      };
      this.entradas.set(b64u(id), e);
      return { id: b64u(id), creada, vence: e.vence };
    },
    abrir: async (id: string, credId: string): Promise<{ paraTelefono: ParaTelefono; numero: number | null }> => {
      this.contar('puerta.entrada.abrir');
      const e = this.abierta_(id);
      if (e.credId !== null) rechazo('resuelta');
      if (!this.abierta) rechazo('boveda');
      const p = [...this.personas.values()].find((x) => x.credId === credId);
      if (!p) rechazo('desconocida');
      if (this.cortadas.has(p!.id)) rechazo('cortada');
      const s = e.idSistema === '' ? null : this.sistemasGuardados.find((x) => x.id === e.idSistema);
      if (s === undefined || (s && !p!.sistemas.includes(s.id))) rechazo('sin-acceso');
      e.credId = deB64u(credId);
      let opciones: number[] | null = null;
      if (e.modo === 'qr') {
        e.numero = randomInt(10, 100);
        const set = new Set([e.numero]);
        while (set.size < 3) set.add(randomInt(10, 100));
        opciones = [...set].sort(() => randomInt(0, 3) - 1);
      }
      return {
        paraTelefono: {
          persona: p!.nombre, sistema: s ? s.nombre : null, idSistema: s ? s.id : null, desde: e.desde, creada: e.creada, vence: e.vence, opciones,
        },
        numero: e.numero,
      };
    },
    aprobar: async (id: string, a: AsercionPuerta, elegido: number | null, host?: string, ip?: string): Promise<ResultadoEntradaPuerta> => {
      this.contar('puerta.entrada.aprobar');
      const e = this.abierta_(id);
      if (e.credId === null || host === undefined) rechazo('desconocida');
      if ((e.modo === 'telefono') !== (elegido === null)) rechazo('firma');
      const ipVale = e.modo === 'qr' ? e.ip : ip;
      if (ipVale === undefined) rechazo('desconocida');
      const p = [...this.personas.values()].find((x) => x.credId === b64u(e.credId!));
      if (!p || !p.spki) rechazo('desconocida');
      let v: ReturnType<typeof verificarAsercion>;
      try {
        v = verificarAsercion(
          { credId: deB64u(a.credId), authenticatorData: deB64u(a.authenticatorData), clientDataJSON: deB64u(a.clientDataJSON), firma: deB64u(a.firma) },
          {
            spki: deB64u(p!.spki!), rpId: RP_ID, origen: ORIGEN, contadorPrevio: p!.contador ?? 0,
            reto: retoEntrada({ id: e.id, credId: e.credId!, idSistema: e.idSistema, desde: e.desde, elegido, creada: e.creada, vence: e.vence }),
          },
        );
      } catch {
        return rechazo('firma');
      }
      if (!v.ok) rechazo('firma');
      e.estado = 'resuelta';
      if (v.ok) p!.contador = v.contador;
      if (e.modo === 'qr' && elegido !== e.numero) rechazo('numero');
      if (this.cortadas.has(p!.id)) rechazo('cortada');
      if (!this.abierta) rechazo('boveda');
      const tope = Math.min(e.creada + 8 * 3600_000, p!.maxMinutos ? e.creada + p!.maxMinutos * 60_000 : Infinity);
      const vf = this.firmarVale({ host: host!, idPersona: p!.id, idSistema: e.idSistema, ip: ipVale!, tope });
      Object.assign(e, { estado: 'aprobada', idPersona: p!.id, tope, ipVale });
      const sistemas = p!.sistemas.flatMap((x) => {
        const s = this.sistemasGuardados.find((y) => y.id === x);
        return s ? [{ id: s.id, nombre: s.nombre }] : [];
      });
      return { idPersona: p!.id, nombre: p!.nombre, tope, sistemas, vf };
    },
  };

  private abierta_(id: string): EntradaFalsa {
    const e = this.entradas.get(id);
    if (!e) return rechazo('desconocida');
    if (e.estado !== 'abierta') rechazo('resuelta');
    if (this.reloj() > e.vence) rechazo('vencida');
    return e;
  }

  async alta(m: { inv: string; enc: string; ct: string }): Promise<true | string> {
    this.contar('puerta.alta');
    if (!this.abierta) return 'boveda';
    this.altas.set(m.inv, 'esperando');
    return true;
  }

  async altaEstado(inv: string): Promise<string> {
    this.contar('puerta.alta-estado');
    return this.altas.get(inv) ?? 'vencida';
  }

  async vale(idEntrada: string, idSistema: string | null, host: string, ip: string): Promise<string> {
    this.contar('puerta.vale');
    const e = this.entradas.get(idEntrada);
    if (!e || e.estado !== 'aprobada') rechazo('desconocida');
    if (this.reloj() > e!.tope!) rechazo('vencida');
    if (ip !== e!.ipVale) rechazo('sin-acceso');
    if (!this.abierta) rechazo('boveda');
    const p = this.personas.get(e!.idPersona!);
    if (!p) rechazo('desconocida');
    if (this.cortadas.has(p!.id)) rechazo('cortada');
    const id = idSistema ?? '';
    if (id !== '' && !p!.sistemas.includes(id)) rechazo('sin-acceso');
    return this.firmarVale({ host, idPersona: p!.id, idSistema: id, ip, tope: e!.tope! });
  }

  escuchar(alEvento: (e: EventoPuerta) => void, alConectar?: () => void): { cerrar(): void } {
    this.contar('puerta.escuchar');
    this.oyentes.add(alEvento);
    queueMicrotask(() => alConectar?.());
    return { cerrar: () => void this.oyentes.delete(alEvento) };
  }

  async vigentes(): Promise<Vigentes> {
    this.contar('puerta.vigentes');
    if (this.vigentesFalla !== null) rechazo(this.vigentesFalla);
    return {
      personas: this.abierta
        ? [...this.personas.values()].map((p) => ({ id: p.id, sistemas: [...p.sistemas], cortada: this.cortadas.has(p.id) }))
        : null,
      cortadas: [...this.cortadas],
      todas: false,
    };
  }

  async resultado(n: string, datos: unknown): Promise<void> {
    this.contar('puerta.resultado');
    this.resultados.push({ n, datos });
    this.pruebas.delete(n);
  }
}

// ---- por socket ----

export interface AgentePorSocket {
  ruta: string;
  /** cuantas conexiones puerta.escuchar hay vivas */
  escuchas(): number;
  /** cierra el socket y todas sus conexiones (incluida la escucha) */
  cerrar(): Promise<void>;
}

async function operar(a: AgenteFalso, p: PedidoPuerta): Promise<unknown> {
  switch (p.op) {
    case 'puerta.hola': {
      const r = await a.hola(p.dominio);
      return { pkVales: b64u(r.pkVales), abierta: r.abierta };
    }
    case 'puerta.sistemas':
      return { sistemas: await a.sistemas() };
    case 'puerta.entrada.crear':
      return a.entrada.crear(p);
    case 'puerta.entrada.abrir':
      return a.entrada.abrir(p.id, p.credId);
    case 'puerta.entrada.aprobar':
      return a.entrada.aprobar(p.id, p.asercion, p.elegido, p.host, p.ip);
    case 'puerta.vale':
      return { vf: await a.vale(p.idEntrada, p.idSistema, p.host, p.ip) };
    case 'puerta.alta': {
      const r = await a.alta(p);
      if (r !== true) rechazo(r);
      return {};
    }
    case 'puerta.alta-estado':
      return { estado: await a.altaEstado(p.inv) };
    case 'puerta.clave':
      return 'n' in p ? a.claveDePrueba(p.idSistema, p.n) : a.clave(p.idSistema, p.idPersona);
    case 'puerta.ruta': {
      const r = await a.ruta(p.idPersona, p.idSistema, p.metodo, p.ruta, p.clase);
      if (r !== true) rechazo(r);
      return {};
    }
    case 'puerta.aviso':
      a.aviso(p.clase, p.idPersona, p.idSistema);
      return {};
    case 'puerta.resultado':
      await a.resultado(p.n, p.datos);
      return {};
    case 'puerta.vigentes':
      return a.vigentes();
    default:
      throw new Error('op');
  }
}

/** Expone el agente falso por un socket Unix en `ruta` (una carpeta temporal de la prueba). */
export async function servir(a: AgenteFalso, ruta: string, alPedido?: (m: unknown) => void): Promise<AgentePorSocket> {
  rmSync(ruta, { force: true });
  const conexiones = new Set<Socket>();
  const escuchas = new Set<Socket>();
  const srv: Server = createServer((s) => {
    conexiones.add(s);
    s.on('error', () => undefined);
    s.once('close', () => {
      conexiones.delete(s);
      escuchas.delete(s);
    });
    let atendido = false;
    lectorDeLineas(
      s,
      (m) => {
        if (atendido) return;
        atendido = true;
        alPedido?.(m);
        const p = m as PedidoPuerta;
        if (p.op === 'puerta.escuchar') {
          // una sola escucha a la vez, como el agente
          for (const v of escuchas) v.destroy();
          escuchas.add(s);
          const oyente = (e: EventoPuerta): void => {
            if (!s.destroyed) s.write(JSON.stringify(e) + '\n');
          };
          const h = a.escuchar(oyente);
          s.once('close', () => h.cerrar());
          return;
        }
        operar(a, p).then(
          (datos) => s.end(JSON.stringify({ t: 'respuesta', ok: true, datos }) + '\n'),
          (e: unknown) => {
            const motivo = e instanceof ErrorAutoridad ? e.motivo : undefined;
            s.end(JSON.stringify({ t: 'respuesta', ok: false, mensaje: 'No.', ...(motivo ? { motivo } : {}) }) + '\n');
          },
        );
      },
      () => undefined,
    );
  });
  await new Promise<void>((res, rej) => {
    srv.once('error', rej);
    srv.listen(ruta, () => res());
  });
  return {
    ruta,
    escuchas: () => escuchas.size,
    cerrar: () =>
      new Promise<void>((res) => {
        for (const s of conexiones) s.destroy();
        srv.close(() => res());
      }),
  };
}
