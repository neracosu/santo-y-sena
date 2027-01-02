// Aprobaciones del telefono del lado del agente (ESPECIFICACION.md 11.5 a 11.8): crea las solicitudes, las
// manda a los telefonos emparejados, verifica sus respuestas y los mensajes de control, y lleva la
// antifatiga. Las solicitudes viven solo en memoria: tras un reinicio no queda ninguna (11.7 regla 1).
import { createPublicKey, verify } from 'node:crypto';
import {
  azar, b64u, concatenar, deB64u, hpkeAbrir, hpkeNuevoDesde, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import {
  codificarSolicitud, igualesTiempoConstante, ORIGEN, PREFIJO_SPKI_P256, retoDeCanonica, RP_ID, VIGENCIA_LOCAL_MS,
  verificarAsercion, type TipoSolicitud,
} from '@santo-y-sena/nucleo/aprobacion-local';
import { bytesPanel } from '@santo-y-sena/nucleo/puerta';
import { ErrorRelevo, motivoRelevo, type ClienteRelevo, type Dispositivo } from './relevo-cliente.js';
import { buzonDe, type TelefonoGuardado } from './telefonos.js';
import { infoRelevo } from './emparejamiento.js';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const vacio = new Uint8Array(0);

// ---- constantes (11.7) ----

export const MAX_PENDIENTES = 3;
export const ENTRE_ALIAS_MS = 20_000;
export const RECHAZOS_PARA_PAUSA = 3;
export const PAUSA_MS = 10 * 60_000;
/** ventana de `ts` de los mensajes de control (11.8) */
export const VENTANA_CONTROL_MS = 120_000;
/** largo maximo (en caracteres) del `cuerpo` de un `panel` */
export const TOPE_CUERPO_PANEL = 16 * 1024;
// lo resuelto se recuerda un rato para contestar `resuelta` a una respuesta tardia
const GRACIA_RESUELTAS_MS = 10 * 60_000;

// ---- tipos ----

/**
 * Por que no se obtuvo la aprobacion. `sin-respuesta`: paso la espera de quien pidio y la solicitud
 * sigue pendiente (si se aprueba despues, igual vale); `vencida`: pasaron los 5 minutos sin respuesta;
 * `relevo`: no salio hacia ningun telefono (`detalle`: el codigo del relevo, si contesto con uno);
 * `fallo`: se aprobo pero la accion no se pudo completar; `cancelada`: quien pidio se fue (solo agregar).
 */
export type Motivo =
  | 'rechazada' | 'vencida' | 'sin-respuesta' | 'sin-telefono' | 'relevo' | 'pausa' | 'freno' | 'fallo' | 'cancelada';

export type ResultadoPedir =
  | { ok: true; telId: string }
  | { ok: false; motivo: Motivo; detalle?: string };

/** Una solicitud pendiente, en memoria. */
export type Viva = {
  id: Bytes;
  clave: string; // b64u(id)
  tipo: TipoSolicitud;
  detalle: Record<string, unknown>;
  quien: string;
  creada: number;
  vence: number;
  /** si vence antes aca que en el telefono (vence sigue siendo el de la solicitud canonica): el uso unico, 60 s */
  venceAntes?: number;
  reto: Bytes;
  /** ikm de la X25519 efimera (solo en desbloquear); en cero al resolver */
  ikmEfimera: Bytes | null;
  /** lo que la accion necesita y no viaja al telefono (la entrada de un agregar) */
  datos: unknown;
  /** alias para la regla de 20 s (vacio en un desbloquear sin alias) */
  alias: string;
  /** todavia se esta mandando a los telefonos */
  enviando: boolean;
  /** generacion de la boveda al crearla: si hubo un bloqueo despues, aprobarla no actua (ver agente.ts) */
  generacion: number;
  esperas: Array<(r: ResultadoPedir) => void>;
  /** aprobada y ejecutandose: quien espera no se cansa hasta que llegue el resultado */
  ejecutando?: boolean;
  timer: NodeJS.Timeout | undefined;
};

/** Lo que hace el agente al aceptar: true si salio bien, o el mensaje de por que no. */
export type Accion = (s: Viva, tel: TelefonoGuardado, ktel: Bytes | null) => Promise<true | string>;

export type FilaAprobacion = {
  uso: string;
  alias: string;
  destino: string;
  origen: string;
  resultado: 'aprobada' | 'rechazada' | 'vencida' | 'pausa' | 'rechazado' | 'ok';
};

export type OpcionesAprobaciones = {
  reloj: () => number;
  relevo: () => Promise<{ disp: Dispositivo; cliente: ClienteRelevo }>;
  telefonos: () => TelefonoGuardado[];
  /** persiste el contador de firmas aceptado (11.7 regla 5) */
  guardarContador: (idTel: string, contador: number) => Promise<void>;
  actuar: Accion;
  anotar: (f: FilaAprobacion) => void;
  /** cambio la cantidad de pendientes (para escuchar o soltar el buzon) */
  alCambiar: () => void;
  /** aviso para la terminal del agente (la pausa) */
  avisar?: (m: string) => void;
  /** generacion actual de la boveda (sube en cada bloqueo) */
  generacion?: () => number;
};

export type Control = { tel: TelefonoGuardado; t: 'bloquear' } | { tel: TelefonoGuardado; t: 'revocar'; alias: string };

// ---- utilidades de bytes ----

function u64(n: number): Bytes {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

function campo(x: Bytes): Bytes {
  return concatenar(Uint8Array.of(x.length >> 8, x.length & 255), x);
}

/** "SyS v1 relevo" ‖ uint64_be(ts) ‖ campo(t) ‖ campo(alias) (11.8). */
export function bytesControl(t: 'bloquear' | 'revocar', alias: string, ts: number): Bytes {
  return concatenar(utf8('SyS v1 relevo'), u64(ts), campo(utf8(t)), campo(utf8(alias)));
}

/** Bytes de base64url estricto con largo acotado, o null. */
function bytesDe(x: unknown, min: number, max: number): Bytes | null {
  if (typeof x !== 'string' || x.length > Math.ceil((max * 4) / 3) + 1) return null;
  try {
    const b = deB64u(x);
    return b.length >= min && b.length <= max ? b : null;
  } catch {
    return null;
  }
}

function clavesExactas(o: Record<string, unknown>, claves: string[]): boolean {
  const k = Object.keys(o);
  return k.length === claves.length && claves.every((c) => Object.prototype.hasOwnProperty.call(o, c));
}

function esObjeto(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** ECDSA P-256 con SHA-256, firma IEEE P1363 (r ‖ s), con la llave de lectura (65 bytes, sin comprimir). */
export function verificarLectura(pkLecturaP256: Bytes, mensaje: Bytes, firma: Bytes): boolean {
  if (pkLecturaP256.length !== 65 || firma.length !== 64) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(concatenar(PREFIJO_SPKI_P256, pkLecturaP256)), format: 'der', type: 'spki' });
    return verify('sha256', mensaje, { key, dsaEncoding: 'ieee-p1363' }, firma);
  } catch {
    return false;
  }
}

/**
 * Abre un `{t, enc, ct}` del buzon del agente con info = "SyS v1 relevo" ‖ t y exige que el JSON interior
 * tenga el mismo `t` (11.8). null si no abre o no tiene la forma.
 */
export async function abrirDelBuzon(par: CryptoKeyPair, cuerpo: Record<string, unknown>, t: string): Promise<Record<string, unknown> | null> {
  if (!clavesExactas(cuerpo, ['t', 'enc', 'ct']) || cuerpo.t !== t) return null;
  const enc = bytesDe(cuerpo.enc, 32, 32);
  const ct = bytesDe(cuerpo.ct, 16, 65536);
  if (!enc || !ct) return null;
  try {
    const pt = await hpkeAbrir(par, enc, infoRelevo(t), vacio, ct);
    const j: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pt));
    return esObjeto(j) && j.t === t ? j : null;
  } catch {
    return null;
  }
}

// ---- la clase ----

type Resuelta = { reto: Bytes; hasta: number };

export class Aprobaciones {
  private readonly vivas = new Map<string, Viva>();
  private readonly resueltas = new Map<string, Resuelta>();
  private readonly ultimaPorAlias = new Map<string, number>();
  private readonly ultimoControl = new Map<string, number>();
  // los `panel` no sobreviven a un reinicio con su contador: se rechaza todo `panel` que no sea posterior al arranque
  private readonly inicio: number;
  private rechazosSeguidos = 0;
  private pausaHasta = 0;

  constructor(private readonly o: OpcionesAprobaciones) {
    this.inicio = o.reloj();
  }

  private ahora(): number {
    return this.o.reloj();
  }

  pendientes(): number {
    return this.vivas.size;
  }

  /** Hora (ms) hasta la que no se piden aprobaciones, o null. */
  enPausaHasta(): number | null {
    return this.ahora() < this.pausaHasta ? this.pausaHasta : null;
  }

  /**
   * Pide una aprobacion y espera hasta `esperaMs` o hasta que `senal` se aborte. Con `unir`, si ya hay una
   * pendiente igual (mismo tipo y detalle), espera esa en vez de crear otra. Con `cancelarAlIrse`, si quien
   * pide se va o se cansa de esperar, la solicitud se cancela (agregar: la entrada no queda en memoria).
   * Que quien pide se vaya nunca corta un envio ya empezado: el relevo pudo haberlo guardado y avisado al
   * telefono, asi que cuenta para la antifatiga (el limite de cada pedido al relevo ya acota la espera).
   */
  async pedir(
    tipo: TipoSolicitud,
    detalle: Record<string, unknown>,
    quien: string,
    esperaMs: number,
    senal: AbortSignal,
    extra: { alias?: string; datos?: unknown; unir?: boolean; cancelarAlIrse?: boolean; vigenciaMs?: number } = {},
  ): Promise<ResultadoPedir> {
    this.vencer();
    const tels = this.o.telefonos();
    if (tels.length === 0) return { ok: false, motivo: 'sin-telefono' };
    if (this.enPausaHasta() !== null) return { ok: false, motivo: 'pausa' };
    const texto = JSON.stringify(detalle);
    if (extra.unir) {
      for (const v of this.vivas.values()) {
        if (v.tipo === tipo && JSON.stringify(v.detalle) === texto) return this.esperar(v, esperaMs, senal, false);
      }
    }
    const alias = extra.alias ?? '';
    if (this.vivas.size >= MAX_PENDIENTES) return { ok: false, motivo: 'freno', detalle: 'pendientes' };
    const ultima = this.ultimaPorAlias.get(alias);
    if (ultima !== undefined && this.ahora() - ultima < ENTRE_ALIAS_MS) return { ok: false, motivo: 'freno', detalle: 'alias' };

    // reserva sin esperar nada: las comprobaciones de arriba y el registro van juntos, asi dos pedidos a la
    // vez no se saltan el tope, la regla de 20 s ni la union con una pendiente igual
    const id = azar(16);
    const creada = this.ahora();
    const v: Viva = {
      id,
      clave: b64u(id),
      tipo,
      detalle,
      quien,
      creada,
      vence: creada + VIGENCIA_LOCAL_MS,
      reto: new Uint8Array(0), // se fija antes de mandarla; vacio no coincide con ningun challenge
      ikmEfimera: tipo === 'desbloquear' ? azar(32) : null,
      datos: extra.datos,
      alias,
      enviando: true,
      generacion: this.o.generacion?.() ?? 0,
      esperas: [],
      timer: undefined,
    };
    // la solicitud canonica siempre dice creada + VIGENCIA_LOCAL_MS (el formato lo exige); una vida mas corta se
    // cumple aca: al llegar se vence y los telefonos reciben `resuelta`
    if (extra.vigenciaMs !== undefined && extra.vigenciaMs < VIGENCIA_LOCAL_MS) v.venceAntes = creada + Math.max(0, extra.vigenciaMs);
    this.vivas.set(v.clave, v);
    this.ultimaPorAlias.set(alias, creada);
    v.timer = setTimeout(() => this.vencer(), Math.max(0, (v.venceAntes ?? v.vence) - this.ahora()) + 50);
    v.timer.unref();
    this.o.alCambiar();
    const espera = this.esperar(v, esperaMs, senal, extra.cancelarAlIrse === true);
    void this.enviar(v, texto, ultima, tels).finally(() => {
      v.enviando = false;
    });
    return espera;
  }

  // Arma la solicitud canonica y la manda a los telefonos. Si no llego a ninguno, avisa a quienes esperan;
  // la antifatiga se deshace solo si es seguro que no salio nada (fallo antes de despachar, la conexion no
  // se abrio o el relevo respondio con error). Si se despacho y no hubo respuesta, pudo haber llegado: cuenta.
  private async enviar(v: Viva, texto: string, ultimaPrevia: number | undefined, tels: TelefonoGuardado[]): Promise<void> {
    let enviadas = 0;
    let quizaLlego = false;
    let detalle: string | undefined;
    try {
      const pkEfimera = v.ikmEfimera ? (await hpkeNuevoDesde(v.ikmEfimera)).publica : vacio;
      const canonica = codificarSolicitud({ id: v.id, tipo: v.tipo, detalle: texto, quien: v.quien, pkEfimera, creada: v.creada, vence: v.vence });
      v.reto = retoDeCanonica(canonica);
      if (this.vivas.get(v.clave) !== v) return; // se cancelo mientras se armaba, antes de despachar nada
      const { disp, cliente } = await this.o.relevo();
      const envios = await Promise.allSettled(
        tels.map(async (t) => {
          const x = await hpkeSellarAuth(deB64u(t.pkLecturaX25519), disp.parAgente, infoRelevo('solicitud'), vacio, canonica);
          await cliente.mandar(buzonDe(t), { t: 'solicitud', enc: b64u(x.enc), ct: b64u(x.ct) });
        }),
      );
      enviadas = envios.filter((e) => e.status === 'fulfilled').length;
      const fallos = envios.flatMap((e) => (e.status === 'rejected' && e.reason instanceof ErrorRelevo ? [e.reason] : []));
      quizaLlego = fallos.some((e) => e.quizaLlego);
      const contesto = fallos.find((e) => e.estado !== 0);
      if (contesto) {
        const { paso, hacer } = motivoRelevo(contesto);
        detalle = `${paso}. ${hacer}`;
      }
    } catch {
      enviadas = 0;
    }
    if (enviadas > 0) return;
    if (!quizaLlego && this.ultimaPorAlias.get(v.alias) === v.creada) {
      // seguro que no llego a ningun telefono: no cuenta para la regla de 20 s
      if (ultimaPrevia === undefined) this.ultimaPorAlias.delete(v.alias);
      else this.ultimaPorAlias.set(v.alias, ultimaPrevia);
    }
    if (this.vivas.get(v.clave) !== v) return;
    if (quizaLlego) {
      // pudo haber llegado: se resuelve (los telefonos reciben `resuelta` si el relevo vuelve) y no se reusa
      this.resolver(v);
      v.ikmEfimera?.fill(0);
      v.ikmEfimera = null;
      v.datos = undefined;
      void this.mandarResuelta(v.clave, null);
    } else this.descartar(v);
    this.avisar(v, { ok: false, motivo: 'relevo', ...(detalle === undefined ? {} : { detalle }) });
  }

  private esperar(v: Viva, esperaMs: number, senal: AbortSignal, cancelarAlIrse: boolean): Promise<ResultadoPedir> {
    return new Promise((res) => {
      let listo = false;
      const fin = (r: ResultadoPedir) => {
        if (listo) return;
        listo = true;
        clearTimeout(t);
        senal.removeEventListener('abort', alIrse);
        v.esperas = v.esperas.filter((x) => x !== fin);
        res(r);
      };
      const irse = (motivo: Motivo) => {
        // primero se contesta a este (cancelar avisaria «cancelada» a todos, tambien a el)
        fin({ ok: false, motivo });
        if (cancelarAlIrse) this.cancelar(v);
      };
      const alIrse = () => irse('cancelada');
      const t = setTimeout(() => {
        if (!v.ejecutando) irse('sin-respuesta');
      }, esperaMs);
      t.unref();
      if (senal.aborted) return alIrse();
      senal.addEventListener('abort', alIrse, { once: true });
      v.esperas.push(fin);
    });
  }

  /** Avisa a quienes esperan (y los suelta). */
  private avisar(v: Viva, r: ResultadoPedir): void {
    for (const f of [...v.esperas]) f(r);
    v.esperas = [];
  }

  /** La saca de las pendientes y la recuerda como resuelta. Devuelve false si ya no estaba pendiente. */
  private resolver(v: Viva): boolean {
    if (this.vivas.get(v.clave) !== v) return false;
    this.vivas.delete(v.clave);
    if (v.timer) clearTimeout(v.timer);
    this.resueltas.set(v.clave, { reto: v.reto, hasta: v.vence + GRACIA_RESUELTAS_MS });
    this.o.alCambiar();
    return true;
  }

  private descartar(v: Viva): void {
    if (this.vivas.get(v.clave) === v) {
      this.vivas.delete(v.clave);
      if (v.timer) clearTimeout(v.timer);
      this.o.alCambiar();
    }
    v.ikmEfimera?.fill(0);
    v.ikmEfimera = null;
    v.datos = undefined;
  }

  private cancelar(v: Viva): void {
    if (!this.resolver(v)) return;
    v.ikmEfimera?.fill(0);
    v.ikmEfimera = null;
    v.datos = undefined;
    this.anotar(v, 'rechazado', '-', 'cancelada');
    this.avisar(v, { ok: false, motivo: 'cancelada' });
    void this.mandarResuelta(v.clave, null);
  }

  /** Pasa a vencidas las que ya no estan vivas (ahora > vence). Se llama seguido. */
  vencer(): void {
    const t = this.ahora();
    for (const v of [...this.vivas.values()]) {
      if (t > (v.venceAntes ?? v.vence) && this.resolver(v)) {
        v.ikmEfimera?.fill(0);
        v.ikmEfimera = null;
        v.datos = undefined;
        this.anotar(v, 'vencida');
        this.avisar(v, { ok: false, motivo: 'vencida' });
        // vencida antes que en el telefono: que deje de mostrarla
        if (v.venceAntes !== undefined) void this.mandarResuelta(v.clave, null);
      }
    }
    for (const [k, r] of this.resueltas) if (t > r.hasta) this.resueltas.delete(k);
  }

  /**
   * Cancela todas las pendientes (al bloquear la boveda): aprobar despues un desbloquear viejo no debe
   * deshacer el bloqueo. Los telefonos reciben `resuelta`.
   */
  cancelarTodas(): void {
    for (const v of [...this.vivas.values()]) {
      if (!this.resolver(v)) continue;
      v.ikmEfimera?.fill(0);
      v.ikmEfimera = null;
      v.datos = undefined;
      this.anotar(v, 'rechazado', '-', `${v.tipo}-cancelada`);
      this.avisar(v, { ok: false, motivo: 'cancelada', detalle: 'bloqueo' });
      void this.mandarResuelta(v.clave, null);
    }
  }

  /** Corta todo (al apagar el agente). */
  cerrar(): void {
    for (const v of [...this.vivas.values()]) {
      this.descartar(v);
      this.avisar(v, { ok: false, motivo: 'cancelada' });
    }
  }

  private anotar(v: Viva, resultado: FilaAprobacion['resultado'], destino = '-', uso: string = v.tipo): void {
    const origen = /^(cli|mcp)@/.exec(v.quien)?.[1] ?? '-';
    this.o.anotar({ uso, alias: v.alias || '-', destino, origen, resultado });
  }

  private anotarDescarte(uso: string): void {
    this.o.anotar({ uso, alias: '-', destino: '-', origen: 'tel', resultado: 'rechazado' });
  }

  /** `{t:'resuelta', id}` a un telefono, o a todos menos `salvo` si `a` es null. */
  private async mandarResuelta(clave: string, a: TelefonoGuardado | null, salvo?: string): Promise<void> {
    try {
      const { cliente } = await this.o.relevo();
      const tels = a ? [a] : this.o.telefonos().filter((t) => t.id !== salvo);
      await Promise.allSettled(tels.map(async (t) => cliente.mandar(buzonDe(t), { t: 'resuelta', id: clave })));
    } catch {
      // sin relevo no hay a quien avisar
    }
  }

  // ---- respuestas del telefono (11.6, 11.7) ----

  /** Telefono emparejado con ese credId (comparacion exacta, recorriendo todos). */
  private telefonoPorCredId(credId: Bytes): TelefonoGuardado | undefined {
    let hallado: TelefonoGuardado | undefined;
    for (const t of this.o.telefonos()) {
      let c: Bytes;
      try {
        c = deB64u(t.credId);
      } catch {
        continue;
      }
      if (igualesTiempoConstante(c, credId) && !hallado) hallado = t;
    }
    return hallado;
  }

  private telefonoPorLectura(mensaje: Bytes, firma: Bytes): TelefonoGuardado | undefined {
    for (const t of this.o.telefonos()) {
      let pk: Bytes;
      try {
        pk = deB64u(t.pkLecturaP256);
      } catch {
        continue;
      }
      if (verificarLectura(pk, mensaje, firma)) return t;
    }
    return undefined;
  }

  /** Procesa el JSON interior de un `respuesta` ya abierto. */
  async respuesta(j: Record<string, unknown>): Promise<void> {
    this.vencer();
    const id = bytesDe(j.id, 16, 16);
    if (!id || j.t !== 'respuesta') return this.anotarDescarte('respuesta-invalida');
    const clave = b64u(id);
    if (j.decision === 'aprobar') return this.aprobacion(j, clave);
    if (j.decision === 'rechazar') return this.rechazo(j, clave);
    this.anotarDescarte('respuesta-invalida');
  }

  private async aprobacion(j: Record<string, unknown>, clave: string): Promise<void> {
    const conKtel = Object.prototype.hasOwnProperty.call(j, 'ktel');
    const a = j.asercion;
    if (!clavesExactas(j, conKtel ? ['t', 'id', 'decision', 'asercion', 'ktel'] : ['t', 'id', 'decision', 'asercion'])) {
      return this.anotarDescarte('respuesta-invalida');
    }
    if (!esObjeto(a) || !clavesExactas(a, ['credId', 'authenticatorData', 'clientDataJSON', 'firma'])) {
      return this.anotarDescarte('respuesta-invalida');
    }
    const credId = bytesDe(a.credId, 1, 1023);
    const authenticatorData = bytesDe(a.authenticatorData, 37, 4096);
    const clientDataJSON = bytesDe(a.clientDataJSON, 1, 8192);
    const firma = bytesDe(a.firma, 8, 80);
    if (!credId || !authenticatorData || !clientDataJSON || !firma) return this.anotarDescarte('respuesta-invalida');
    const tel = this.telefonoPorCredId(credId);
    if (!tel) return this.anotarDescarte('respuesta-invalida');

    const v = this.vivas.get(clave);
    if (!v) {
      // ya resuelta (o vencida): se descarta y se le avisa a ese telefono; desconocida: solo se registra
      if (this.resueltas.has(clave)) {
        this.anotarDescarte('respuesta-tardia');
        // sin esperar: el envio puede reintentar mas de un minuto ante el tope del relevo y esto corre en el bucle del buzon
        void this.mandarResuelta(clave, tel);
      } else this.anotarDescarte('respuesta-desconocida');
      return;
    }
    // ktel va solo en desbloquear, y ahi es obligatorio
    let ktelSobre: { enc: Bytes; ct: Bytes } | null = null;
    if (conKtel) {
      const k = j.ktel;
      if (!esObjeto(k) || !clavesExactas(k, ['enc', 'ct'])) return this.anotarDescarte('respuesta-invalida');
      const enc = bytesDe(k.enc, 32, 32);
      const ct = bytesDe(k.ct, 48, 48);
      if (!enc || !ct) return this.anotarDescarte('respuesta-invalida');
      ktelSobre = { enc, ct };
    }
    if ((v.tipo === 'desbloquear') !== (ktelSobre !== null)) return this.anotarDescarte('respuesta-invalida');

    const r = verificarAsercion(
      { credId, authenticatorData, clientDataJSON, firma },
      { spki: deB64u(tel.spki), reto: v.reto, rpId: RP_ID, origen: ORIGEN, contadorPrevio: tel.contador },
    );
    // invalida: se descarta y se registra SIN resolver la solicitud (si no, cualquiera la anularia)
    if (!r.ok) return this.anotarDescarte(`respuesta-invalida:${r.motivo}`);

    // la primera valida resuelve antes de actuar
    if (!this.resolver(v)) return;
    v.ejecutando = true;
    this.rechazosSeguidos = 0;
    const ikm = v.ikmEfimera;
    v.ikmEfimera = null;
    void this.mandarResuelta(clave, null, tel.id);
    if (r.contador !== tel.contador) {
      try {
        await this.o.guardarContador(tel.id, r.contador);
      } catch (e) {
        console.error('agente: no se pudo guardar el contador del telefono:', (e as Error).message);
      }
    }

    let ktel: Bytes | null = null;
    let resultado: true | string;
    try {
      if (ktelSobre && ikm) {
        try {
          const par = (await hpkeNuevoDesde(ikm)).par;
          ktel = await hpkeAbrir(par, ktelSobre.enc, concatenar(utf8('SyS v1 desbloqueo'), v.id), vacio, ktelSobre.ct);
        } catch {
          ktel = null;
        }
      }
      if (v.tipo === 'desbloquear' && (!ktel || ktel.length !== 32)) resultado = 'La llave del teléfono no llegó completa; no se abrió la bóveda.';
      else resultado = await this.o.actuar(v, tel, ktel);
    } catch (e) {
      resultado = e instanceof Error && e.message ? e.message : 'No se pudo completar lo aprobado.';
    } finally {
      ikm?.fill(0);
      ktel?.fill(0);
      v.datos = undefined;
    }
    if (resultado === true) {
      this.anotar(v, 'aprobada', `tel:${tel.id}`);
      this.avisar(v, { ok: true, telId: tel.id });
    } else {
      // aprobada pero sin efecto: se registra y no cuenta como rechazo
      this.anotar(v, 'rechazado', `tel:${tel.id}`, `${v.tipo}-fallo`);
      this.avisar(v, { ok: false, motivo: 'fallo', detalle: resultado });
    }
  }

  private async rechazo(j: Record<string, unknown>, clave: string): Promise<void> {
    if (!clavesExactas(j, ['t', 'id', 'decision', 'firmaLectura'])) return this.anotarDescarte('respuesta-invalida');
    const firma = bytesDe(j.firmaLectura, 64, 64);
    if (!firma) return this.anotarDescarte('respuesta-invalida');
    const v = this.vivas.get(clave);
    if (!v) {
      const r = this.resueltas.get(clave);
      const tel = r ? this.telefonoPorLectura(r.reto, firma) : undefined;
      if (tel) {
        this.anotarDescarte('respuesta-tardia');
        // sin esperar: el envio puede reintentar mas de un minuto ante el tope del relevo y esto corre en el bucle del buzon
        void this.mandarResuelta(clave, tel);
      } else this.anotarDescarte('respuesta-desconocida');
      return;
    }
    const tel = this.telefonoPorLectura(v.reto, firma);
    if (!tel) return this.anotarDescarte('respuesta-invalida');
    if (!this.resolver(v)) return;
    v.ikmEfimera?.fill(0);
    v.ikmEfimera = null;
    v.datos = undefined;
    void this.mandarResuelta(clave, null, tel.id);
    this.anotar(v, 'rechazada', `tel:${tel.id}`);
    this.rechazosSeguidos++;
    let pausa = false;
    if (this.rechazosSeguidos >= RECHAZOS_PARA_PAUSA) {
      pausa = true;
      this.rechazosSeguidos = 0;
      this.pausaHasta = this.ahora() + PAUSA_MS;
      this.o.anotar({ uso: 'antifatiga', alias: '-', destino: '-', origen: 'tel', resultado: 'pausa' });
      this.o.avisar?.(
        `Se rechazaron ${RECHAZOS_PARA_PAUSA} solicitudes seguidas en el teléfono: no se piden más aprobaciones hasta ${new Date(this.pausaHasta).toISOString()}.`,
      );
    }
    // el rechazo que dispara la pausa lo dice tambien a quien pidio (aviso en su terminal)
    this.avisar(v, pausa ? { ok: false, motivo: 'rechazada', detalle: 'pausa' } : { ok: false, motivo: 'rechazada' });
  }

  // ---- control desde el telefono (11.8) ----

  /**
   * Verifica un `bloquear` o `revocar` ya abierto: firma de la llave de lectura de un telefono emparejado,
   * `ts` a ±120 s y mayor que el ultimo aceptado de ese telefono. null si no vale (se registra).
   */
  control(j: Record<string, unknown>): Control | null {
    const t = j.t;
    if (t !== 'bloquear' && t !== 'revocar') return null;
    const forma = t === 'bloquear' ? ['t', 'ts', 'firmaLectura'] : ['t', 'alias', 'ts', 'firmaLectura'];
    const alias = t === 'revocar' ? j.alias : '';
    const ts = j.ts;
    const firma = bytesDe(j.firmaLectura, 64, 64);
    if (
      !clavesExactas(j, forma) || !firma || typeof alias !== 'string' ||
      (t === 'revocar' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(alias)) ||
      typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0
    ) {
      this.anotarDescarte(`${t}-invalido`);
      return null;
    }
    if (Math.abs(ts - this.ahora()) > VENTANA_CONTROL_MS) {
      this.anotarDescarte(`${t}-invalido`);
      return null;
    }
    const tel = this.telefonoPorLectura(bytesControl(t, alias, ts), firma);
    if (!tel || ts <= (this.ultimoControl.get(tel.id) ?? 0)) {
      this.anotarDescarte(`${t}-invalido`);
      return null;
    }
    this.ultimoControl.set(tel.id, ts);
    return t === 'bloquear' ? { tel, t } : { tel, t, alias };
  }

  /**
   * Verifica un `panel` ya abierto (13.3): misma regla que bloquear y revocar (firma de la llave de lectura de un
   * telefono emparejado, `ts` a ±120 s, mayor que el ultimo aceptado de ese telefono y con el mismo contador).
   * null si no vale: se descarta sin responder.
   */
  panel(j: Record<string, unknown>): { tel: TelefonoGuardado; ts: number; cuerpo: string } | null {
    const ts = j.ts;
    const cuerpo = j.cuerpo;
    const firma = bytesDe(j.firmaLectura, 64, 64);
    if (
      !clavesExactas(j, ['t', 'ts', 'cuerpo', 'firmaLectura']) || !firma || typeof cuerpo !== 'string' ||
      cuerpo.length > TOPE_CUERPO_PANEL || typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0
    ) {
      this.anotarDescarte('panel-invalido');
      return null;
    }
    if (Math.abs(ts - this.ahora()) > VENTANA_CONTROL_MS) {
      this.anotarDescarte('panel-invalido');
      return null;
    }
    // el cuerpo puede llevar una clave: los bytes que se firmaron se ponen en cero al terminar
    let mensaje: Bytes;
    try {
      mensaje = bytesPanel(ts, cuerpo);
    } catch {
      this.anotarDescarte('panel-invalido');
      return null;
    }
    let tel: TelefonoGuardado | undefined;
    try {
      tel = this.telefonoPorLectura(mensaje, firma);
    } finally {
      mensaje.fill(0);
    }
    if (!tel || ts <= this.inicio || ts <= (this.ultimoControl.get(tel.id) ?? 0)) {
      this.anotarDescarte('panel-invalido');
      return null;
    }
    this.ultimoControl.set(tel.id, ts);
    return { tel, ts, cuerpo };
  }
}
