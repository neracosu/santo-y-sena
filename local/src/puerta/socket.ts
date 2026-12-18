// Socket de la puerta (spec 13.7): un segundo socket del agente con su propia tabla de operaciones. Ninguna
// operacion de la 1a ni de la 1b se acepta aqui, y ninguna puerta.* por el socket del agente.
import { randomBytes } from 'node:crypto';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { z } from 'zod';
import { b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { tieneEnganosos, VIGENCIA_LOCAL_MS } from '@santo-y-sena/nucleo/aprobacion-local';
import type { Persona, SistemaGuardado } from '../boveda.js';
import { lineas, type Respuesta } from '../protocolo.js';
import type { FilaRegistro } from '../registro.js';
import type { Autoridad, Evento, FiltroRegistro } from './autoridad.js';
import { Altas, PUERTA_APAGADA } from './altas.js';
import { Entradas, type MotivoEntrada, type Resultado } from './entradas.js';
import { dentroDeHorario } from './registros.js';
import { FirmaVales } from './vales.js';

const PEDIDO_INVALIDO = 'Pedido inválido';
// quien se conecta y no manda nada en este tiempo se corta
const ESPERA_PEDIDO_MS = 10_000;
// las solicitudes que nacen de la puerta y que el dueño contesta con calma esperan lo que vive la solicitud
const ESPERA_SOLICITUD_MS = VIGENCIA_LOCAL_MS + 5_000;

/** el panel espera la respuesta de la puerta a un `registro` hasta 10 s (13.3) */
export const ESPERA_REGISTRO_MS = 10_000;
/** `campos` y `probar` abren un navegador en la puerta: esperan mas */
export const ESPERA_NAVEGADOR_MS = 60_000;
/** un `n` de probar vale 5 minutos y un solo uso (13.7) */
export const VIGENCIA_PROBAR_MS = 5 * 60_000;
/** la entrada de cada sistema se prueba una vez cada 24 h mientras la boveda y la puerta esten encendidas */
export const PERIODO_SALUD_MS = 24 * 3600_000;
const MAX_PENDIENTES_EVENTO = 32;
export const LA_PUERTA_NO_RESPONDIO = 'La puerta no respondió';
export const CLASES_AVISO = ['ritmo', 'clave-cambiada', 'entrada-fallida', 'salud'] as const;
export type ClaseAviso = (typeof CLASES_AVISO)[number];
export type Salud = { ok: boolean; hora: string; nota: string };
const TOPE_NOTA = 200;

export type MotivoPuerta = MotivoEntrada | 'jornada' | 'rechazada' | 'sin-respuesta';

/** Textos fijos de cada motivo; la puerta usa el motivo, nunca el texto. */
const TEXTO: Record<MotivoPuerta, string> = {
  desconocida: 'No hay ninguna entrada o persona así.',
  cortada: 'El acceso de esta persona está cortado.',
  'fuera-de-horario': 'Está fuera de su horario.',
  boveda: 'La bóveda está bloqueada.',
  'sin-acceso': 'No tiene acceso a ese sistema.',
  vencida: 'Venció.',
  numero: 'El número no coincide.',
  firma: 'La firma no es válida.',
  resuelta: 'Ya se resolvió.',
  jornada: 'Falta el permiso de hoy del dueño.',
  rechazada: 'El dueño no lo aprobó.',
  'sin-respuesta': 'El dueño no respondió a tiempo.',
};

const ok = (datos?: unknown): Respuesta => (datos === undefined ? { t: 'respuesta', ok: true } : { t: 'respuesta', ok: true, datos });
const falla = (mensaje: string, motivo?: string): Respuesta =>
  motivo === undefined ? { t: 'respuesta', ok: false, mensaje } : { t: 'respuesta', ok: false, mensaje, motivo };
const rechazo = (motivo: MotivoPuerta): Respuesta => falla(TEXTO[motivo], motivo);

function deResultado<T>(r: Resultado<T>): Respuesta {
  if (r.ok) return ok(r.datos);
  return 'motivo' in r ? rechazo(r.motivo) : falla(r.invalido);
}

// ---- validacion de pedidos (la puerta no es de confianza plena) ----

const zB64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const zId16 = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const zIdSistema = z.string().regex(/^[a-z0-9-]{1,32}$/).refine((x) => x !== 'portal');
const zIdPersona = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const zDominio = z.string().regex(/^[a-z0-9.-]{1,253}$/);
const zIp = z.string().regex(/^[0-9A-Fa-f:.]{2,45}$/);
const zNavegador = z.string().min(1).max(64).refine((x) => !tieneEnganosos(x) && x.trim() === x);
// el n de un evento: 12 bytes al azar en base64url
const zN = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
const zAsercion = z.strictObject({
  credId: zB64(1364),
  authenticatorData: zB64(5462),
  clientDataJSON: zB64(10923),
  firma: zB64(107),
});

export const zPedidoPuerta = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('puerta.hola'), dominio: zDominio }),
  z.strictObject({ op: z.literal('puerta.sistemas') }),
  z.strictObject({
    op: z.literal('puerta.entrada.crear'), modo: z.enum(['qr', 'telefono']), idSistema: zIdSistema.nullable(), ip: zIp, navegador: zNavegador,
  }),
  z.strictObject({ op: z.literal('puerta.entrada.abrir'), id: zId16, credId: zB64(1364) }),
  z.strictObject({
    op: z.literal('puerta.entrada.aprobar'), id: zId16, asercion: zAsercion, elegido: z.number().int().min(10).max(99).nullable(),
    host: zDominio.optional(), ip: zIp.optional(),
  }),
  z.strictObject({ op: z.literal('puerta.vale'), idEntrada: zId16, idSistema: z.union([zIdSistema, z.literal('')]).nullable(), host: zDominio, ip: zIp }),
  z.strictObject({ op: z.literal('puerta.alta'), inv: zId16, enc: zB64(43), ct: zB64(5462) }),
  z.strictObject({ op: z.literal('puerta.alta-estado'), inv: zId16 }),
  // con idPersona: la clave de un miembro (13.7); con n: la prueba de entrada que lanzo el agente. Exactamente una.
  z.strictObject({
    op: z.literal('puerta.clave'), idSistema: zIdSistema, idPersona: zIdPersona.optional(), n: zN.optional(),
  }),
  z.strictObject({
    op: z.literal('puerta.ruta'), idPersona: zIdPersona, idSistema: zIdSistema, metodo: z.string().regex(/^[A-Z]{1,16}$/),
    ruta: z.string().min(1).max(2048).refine((x) => x.startsWith('/') && !tieneEnganosos(x)), clase: z.enum(['sensible', 'descarga']),
  }),
  z.strictObject({ op: z.literal('puerta.aviso'), clase: z.enum(CLASES_AVISO), idPersona: zIdPersona.optional(), idSistema: zIdSistema.optional() }),
  z.strictObject({ op: z.literal('puerta.resultado'), n: zN, datos: z.unknown() }),
  z.strictObject({ op: z.literal('puerta.escuchar') }),
  z.strictObject({ op: z.literal('puerta.vigentes') }),
]);
type PedidoValido = z.infer<typeof zPedidoPuerta>;

export type OpcionesPuerta = {
  reloj: () => number;
  /** la boveda esta abierta (revisa el bloqueo automatico antes de contestar) */
  abierta: () => boolean;
  autoridad: Autoridad;
  /** <estado>/firma-puerta.json */
  rutaFirma: string;
  /** X25519 del agente (11.4) */
  agente: () => Promise<{ pkAgente: Bytes; parAgente: CryptoKeyPair }>;
  /** levanta una solicitud de la puerta al dueño (Agente.solicitarPuerta); sin `esperaMs`, la espera del agente */
  solicitar: (p: { tipo: 'persona' | 'jornada' | 'ruta-web'; detalle: Record<string, unknown>; datos?: unknown }, esperaMs?: number) => Promise<Respuesta>;
  pedirDesbloqueo: () => void;
  /** usuario, clave y semilla de una credencial web en memoria, o null */
  credencialWeb: (alias: string) => { usuario: string; clave: string; totp?: string } | null;
  guardarContador: (idPersona: string, contador: number) => Promise<void>;
  anotar: (f: FilaRegistro) => void;
  /** cuenta como uso de la boveda (no se bloquea por inactividad) */
  usado: () => void;
  /** un aviso de la puerta (puerta.aviso) o de su prueba diaria: el agente lo limita y lo manda al telefono */
  avisar: (a: { clase: ClaseAviso; idPersona?: string; idSistema?: string }) => void;
  /** cambio la conexion `puerta.escuchar` (el agente decide si escucha el buzon) */
  alCambiarEscucha?: () => void;
  /** SOLO PARA PRUEBAS: cuanto espera un `registro` la respuesta de la puerta (10 s) */
  esperaRegistroMs?: number;
};

export type ResultadoEvento = { ok: true; datos: unknown } | { ok: false; mensaje: string };

// Un evento con `n` esperando su puerta.resultado. Los de tipo probar tambien sirven de permiso de un solo uso para
// puerta.clave {idSistema, n}: solo los emite el agente (panel o reloj propio), nunca la puerta.
type Pendiente = {
  tipo: 'registro' | 'campos' | 'probar';
  idSistema: string;
  vence: number;
  usada: boolean;
  origen: 'panel' | 'reloj';
  fin: ((r: ResultadoEvento) => void) | null;
  timer: NodeJS.Timeout | undefined;
};

export class ServicioPuerta {
  private readonly o: OpcionesPuerta;
  private readonly firma: FirmaVales;
  private readonly entradas: Entradas;
  private readonly altas: Altas;
  private dominioPuerta: string | null = null;
  private jornadaPedida = false;
  // la unica conexion puerta.escuchar viva; una nueva cierra la anterior
  private escucha: Socket | null = null;
  private readonly pendientes = new Map<string, Pendiente>();
  private readonly saludes = new Map<string, Salud>();
  private readonly ultimaSalud = new Map<string, number>();
  private servidor: Server | undefined;
  private readonly conexiones = new Set<Socket>();

  constructor(o: OpcionesPuerta) {
    this.o = o;
    this.firma = new FirmaVales(o.rutaFirma, o.reloj);
    const registros = () => this.registros();
    this.entradas = new Entradas({
      reloj: o.reloj,
      abierta: o.abierta,
      registros,
      cortada: (id) => o.autoridad.cortada(id),
      pedirDesbloqueo: o.pedirDesbloqueo,
      guardarContador: o.guardarContador,
      firmar: (d) => this.firma.firmar(d),
    });
    this.altas = new Altas({
      reloj: o.reloj,
      agente: o.agente,
      dominio: () => this.dominioPuerta,
      encendida: () => this.hayEscucha(),
      abierta: o.abierta,
      personas: async () => (await registros()).personas,
      solicitar: (p) => o.solicitar(p, ESPERA_SOLICITUD_MS),
    });
  }

  private async registros(): Promise<{ personas: Persona[]; sistemas: SistemaGuardado[] }> {
    return this.o.autoridad.registros();
  }

  /** dominio que declaro la puerta en puerta.hola, o null */
  dominio(): string | null {
    return this.dominioPuerta;
  }

  /** Crea una invitacion de alta (13.4); la llama el panel. */
  invitar(nombre: string): Promise<{ enlace: string; vence: string } | string> {
    return this.altas.invitar(nombre);
  }

  invitaciones(): Array<{ nombre: string; vence: string }> {
    return this.altas.invitaciones();
  }

  async escuchar(ruta: string): Promise<void> {
    await limpiarSocketViejo(ruta);
    const srv = createServer((s) => {
      this.atender(s).catch(() => s.destroy());
    });
    srv.on('error', (e) => console.error('agente: error del socket de la puerta:', e.message));
    let umaskPrevia: number | undefined;
    try {
      umaskPrevia = process.umask(0o177);
    } catch {
      // en hilos de trabajo no se puede cambiar el umask; queda el chmod de abajo
    }
    try {
      await new Promise<void>((res, rej) => {
        srv.once('error', rej);
        srv.listen(ruta, () => {
          srv.removeListener('error', rej);
          res();
        });
      });
    } finally {
      if (umaskPrevia !== undefined) process.umask(umaskPrevia);
    }
    // 600 hasta que santo agente lo pase al grupo santo-puerta (cli/agente.ts)
    chmodSync(ruta, 0o600);
    this.servidor = srv;
  }

  async cerrar(): Promise<void> {
    this.soltarPendientes();
    for (const s of this.conexiones) s.destroy();
    const srv = this.servidor;
    this.servidor = undefined;
    if (srv) await new Promise<void>((res) => srv.close(() => res()));
  }

  // Una conexion por pedido.
  private async atender(s: Socket): Promise<void> {
    this.conexiones.add(s);
    s.on('error', () => {});
    s.once('close', () => this.conexiones.delete(s));
    s.setTimeout(ESPERA_PEDIDO_MS, () => s.destroy());
    try {
      for await (const m of lineas(s)) {
        s.setTimeout(0);
        const p = zPedidoPuerta.safeParse(m);
        if (!p.success) return await responder(s, falla(PEDIDO_INVALIDO));
        if (p.data.op === 'puerta.escuchar') return await this.servirEscucha(s);
        let r: Respuesta;
        try {
          r = await this.operar(p.data);
        } catch (e) {
          // nunca un valor secreto: solo el tipo del error
          console.error('agente: puerta:', (e as Error)?.name ?? 'error');
          r = falla('No se pudo completar el pedido.');
        }
        return await responder(s, r);
      }
    } catch (e) {
      if (e instanceof SyntaxError) await responder(s, falla(PEDIDO_INVALIDO));
    } finally {
      s.destroy();
    }
  }

  private async operar(p: PedidoValido): Promise<Respuesta> {
    switch (p.op) {
      case 'puerta.hola':
        this.dominioPuerta = p.dominio;
        return ok({ pkVales: b64u(await this.firma.publica()), abierta: this.o.abierta() });
      case 'puerta.sistemas':
        if (!this.o.abierta()) return rechazo('boveda');
        try {
          return ok({ sistemas: (await this.registros()).sistemas });
        } catch {
          return rechazo('boveda');
        }
      case 'puerta.entrada.crear':
        return deResultado(this.entradas.crear(p));
      case 'puerta.entrada.abrir':
        return deResultado(await this.entradas.abrir(p.id, p.credId));
      case 'puerta.entrada.aprobar':
        return deResultado(await this.entradas.aprobar(p.id, p.asercion, p.elegido, p.host, p.ip));
      case 'puerta.vale':
        return deResultado(await this.entradas.vale(p.idEntrada, p.idSistema ?? '', p.host, p.ip));
      case 'puerta.alta': {
        const r = await this.altas.recibir(p);
        return r === true ? ok({}) : rechazo(r);
      }
      case 'puerta.alta-estado':
        return ok({ estado: this.altas.estado(p.inv) });
      case 'puerta.clave':
        if ((p.idPersona === undefined) === (p.n === undefined)) return falla(PEDIDO_INVALIDO);
        return p.n !== undefined ? this.claveProbar(p.idSistema, p.n) : this.clave(p.idSistema, p.idPersona!);
      case 'puerta.ruta':
        return this.ruta(p);
      case 'puerta.aviso':
        this.o.avisar({ clase: p.clase, ...(p.idPersona !== undefined ? { idPersona: p.idPersona } : {}), ...(p.idSistema !== undefined ? { idSistema: p.idSistema } : {}) });
        return ok({});
      case 'puerta.resultado':
        this.resultado(p.n, p.datos);
        return ok({});
      case 'puerta.escuchar':
        // lo atiende atender() antes de llegar aqui
        return falla(PEDIDO_INVALIDO);
      case 'puerta.vigentes': {
        const v = await this.vigentes();
        return v === null ? rechazo('boveda') : ok(v);
      }
    }
  }

  /**
   * Quien sigue adentro (13.7), para que la puerta aplique los cortes que se perdio mientras no escuchaba. Solo ids.
   * Las cortadas viven fuera de la boveda y salen siempre; las personas y sus sistemas solo con la boveda abierta
   * (con ella bloqueada nada sube de privilegio, y quitar una persona o un sistema exige abrirla). Con la boveda
   * abierta y las personas ilegibles (o bloqueada mientras se leia) da null: rechazo `boveda`, y la puerta falla
   * cerrada; `personas: null` es solo para la boveda bloqueada.
   */
  private async vigentes(): Promise<{
    personas: Array<{ id: string; sistemas: string[]; cortada: boolean }> | null; cortadas: string[]; todas: boolean;
  } | null> {
    const c = this.o.autoridad.listaCortadas();
    let personas: Array<{ id: string; sistemas: string[]; cortada: boolean }> | null = null;
    if (this.o.abierta()) {
      try {
        personas = (await this.registros()).personas.map((p) => ({ id: p.id, sistemas: [...p.sistemas], cortada: this.o.autoridad.cortada(p.id) }));
      } catch {
        return null;
      }
    }
    return { personas, cortadas: c.ids, todas: c.todas };
  }

  // ---- el flujo de eventos hacia la puerta (13.7) ----

  /** ¿hay una conexion puerta.escuchar viva? */
  hayEscucha(): boolean {
    return this.escucha !== null && !this.escucha.destroyed;
  }

  // Esta conexion pasa a ser la unica que escucha: la anterior se cierra. Se queda aqui hasta que se cierre.
  private async servirEscucha(s: Socket): Promise<void> {
    const anterior = this.escucha;
    this.escucha = s;
    if (anterior && anterior !== s) {
      anterior.destroy();
      this.soltarPendientes();
    }
    this.o.alCambiarEscucha?.();
    await new Promise<void>((res) => {
      if (s.destroyed) return res();
      s.once('close', () => res());
    });
    if (this.escucha === s) {
      this.escucha = null;
      this.soltarPendientes();
      this.o.alCambiarEscucha?.();
    }
  }

  /** Manda un evento a la puerta si esta escuchando; si no, se pierde (la puerta relee todo al conectarse). */
  emitir(e: Evento): boolean {
    const s = this.escucha;
    if (!s || s.destroyed || !s.writable) return false;
    // una puerta que no lee no debe acumular eventos sin fin
    if (s.writableLength > 1024 * 1024) {
      s.destroy();
      return false;
    }
    s.write(JSON.stringify(e) + '\n');
    return true;
  }

  // los eventos con n que seguian esperando se pierden con la conexion
  private soltarPendientes(): void {
    for (const [n, p] of [...this.pendientes]) {
      this.pendientes.delete(n);
      if (p.timer) clearTimeout(p.timer);
      p.fin?.({ ok: false, mensaje: LA_PUERTA_NO_RESPONDIO });
    }
  }

  private purgar(): void {
    const t = this.o.reloj();
    for (const [n, p] of [...this.pendientes]) {
      if (t <= p.vence) continue;
      this.pendientes.delete(n);
      if (p.timer) clearTimeout(p.timer);
      // una prueba que nunca contesto cuenta como fallida
      if (p.tipo === 'probar') {
        this.anotarSalud(p.idSistema, false, LA_PUERTA_NO_RESPONDIO);
        // la prueba diaria que la puerta no contesta es un mal resultado como cualquier otro
        if (p.origen === 'reloj') this.o.avisar({ clase: 'salud', idSistema: p.idSistema });
      }
      p.fin?.({ ok: false, mensaje: LA_PUERTA_NO_RESPONDIO });
    }
  }

  /**
   * Emite un evento con `n` y espera su puerta.resultado hasta `esperaMs`. Sin conexion que escuche, o con
   * demasiados en espera, falla en el acto.
   */
  private pedirEvento(
    armar: (n: string) => Evento,
    tipo: Pendiente['tipo'],
    idSistema: string,
    esperaMs: number,
    origen: 'panel' | 'reloj',
    espera: boolean,
  ): Promise<ResultadoEvento> {
    this.purgar();
    if (!this.hayEscucha()) return Promise.resolve({ ok: false, mensaje: PUERTA_APAGADA });
    if (this.pendientes.size >= MAX_PENDIENTES_EVENTO) return Promise.resolve({ ok: false, mensaje: 'La puerta está ocupada; intenta de nuevo en un momento.' });
    // al azar: el permiso de probar no depende de que nadie adivine un contador
    let n = b64u(randomBytes(12));
    while (this.pendientes.has(n)) n = b64u(randomBytes(12));
    const t = this.o.reloj();
    const rec: Pendiente = {
      tipo, idSistema, vence: t + (tipo === 'probar' ? VIGENCIA_PROBAR_MS : esperaMs), usada: false, origen, fin: null, timer: undefined,
    };
    const resultado = espera
      ? new Promise<ResultadoEvento>((res) => {
          rec.fin = res;
          rec.timer = setTimeout(() => {
            rec.fin = null;
            // un probar sigue valido hasta sus 5 minutos (la puerta aun puede contestar); los demas se sueltan
            if (tipo !== 'probar') this.pendientes.delete(n);
            res({ ok: false, mensaje: LA_PUERTA_NO_RESPONDIO });
          }, esperaMs);
          rec.timer.unref();
        })
      : Promise.resolve<ResultadoEvento>({ ok: true, datos: undefined });
    this.pendientes.set(n, rec);
    if (!this.emitir(armar(n))) {
      this.pendientes.delete(n);
      if (rec.timer) clearTimeout(rec.timer);
      rec.fin = null;
      return Promise.resolve({ ok: false, mensaje: PUERTA_APAGADA });
    }
    return resultado;
  }

  /** `registro` (13.3): filas del registro de la puerta. */
  pedirRegistro(filtro: FiltroRegistro, esperaMs = this.o.esperaRegistroMs ?? ESPERA_REGISTRO_MS): Promise<ResultadoEvento> {
    return this.pedirEvento((n) => ({ t: 'registro', n, filtro }), 'registro', '', esperaMs, 'panel', true);
  }

  /** `campos` (13.3): los campos de la pagina de inicio. */
  pedirCampos(inicio: string): Promise<ResultadoEvento> {
    return this.pedirEvento((n) => ({ t: 'campos', n, inicio }), 'campos', '', ESPERA_NAVEGADOR_MS, 'panel', true);
  }

  /** `probar` (13.3) por el panel: espera el resultado, que tambien queda como salud del sistema. */
  probar(idSistema: string): Promise<ResultadoEvento> {
    return this.pedirEvento((n) => ({ t: 'probar', n, idSistema }), 'probar', idSistema, ESPERA_NAVEGADOR_MS, 'panel', true);
  }

  // El resultado de la puerta a un evento con n. Un n que no esta esperando se ignora sin decir nada.
  private resultado(n: string, datos: unknown): void {
    this.purgar();
    const p = this.pendientes.get(n);
    if (!p) return;
    this.pendientes.delete(n);
    if (p.timer) clearTimeout(p.timer);
    if (p.tipo === 'probar') {
      const d = typeof datos === 'object' && datos !== null && !Array.isArray(datos) ? (datos as Record<string, unknown>) : {};
      const bien = d.ok === true;
      const nota = typeof d.nota === 'string' ? limpiarNota(d.nota) : bien ? '' : 'La prueba no pudo completarse.';
      const salud = this.anotarSalud(p.idSistema, bien, nota);
      if (p.origen === 'reloj' && !bien) this.o.avisar({ clase: 'salud', idSistema: p.idSistema });
      p.fin?.({ ok: true, datos: salud });
      return;
    }
    p.fin?.({ ok: true, datos });
  }

  private anotarSalud(idSistema: string, ok: boolean, nota: string): Salud {
    const salud = { ok, hora: new Date(this.o.reloj()).toISOString(), nota };
    this.saludes.set(idSistema, salud);
    return salud;
  }

  /** Ultima prueba de entrada de un sistema, o null. */
  salud(idSistema: string): Salud | null {
    return this.saludes.get(idSistema) ?? null;
  }

  /**
   * La prueba diaria (13.3): una vez cada 24 h por sistema, solo con la boveda abierta y la puerta escuchando.
   * La llama el agente en su revision periodica; usa el reloj inyectado.
   */
  async revisarSalud(): Promise<void> {
    this.purgar();
    if (!this.hayEscucha() || !this.o.abierta()) return;
    let sistemas: SistemaGuardado[];
    try {
      sistemas = (await this.registros()).sistemas;
    } catch {
      return;
    }
    // lo que paso mientras se leia
    if (!this.hayEscucha() || !this.o.abierta()) return;
    const ids = new Set(sistemas.map((x) => x.id));
    for (const id of [...this.ultimaSalud.keys()]) if (!ids.has(id)) this.ultimaSalud.delete(id);
    const t = this.o.reloj();
    for (const sis of sistemas) {
      const ultima = this.ultimaSalud.get(sis.id);
      if (ultima !== undefined && t - ultima < PERIODO_SALUD_MS) continue;
      if ([...this.pendientes.values()].some((p) => p.tipo === 'probar' && p.idSistema === sis.id)) continue;
      // la marca solo se pone si el evento salio hacia una puerta que escucha
      const sale = await this.pedirEvento((n) => ({ t: 'probar', n, idSistema: sis.id }), 'probar', sis.id, ESPERA_NAVEGADOR_MS, 'reloj', false);
      if (sale.ok) this.ultimaSalud.set(sis.id, t);
    }
  }

  // La clave para una prueba de entrada que lanzo el agente (panel o reloj): sin persona ni jornada, un solo uso.
  private async claveProbar(idSistema: string, n: string): Promise<Respuesta> {
    if (!this.o.abierta()) return rechazo('boveda');
    this.purgar();
    const p = this.pendientes.get(n);
    if (!p || p.tipo !== 'probar' || p.idSistema !== idSistema || p.usada) return rechazo('sin-acceso');
    // se gasta antes de cualquier espera: dos pedidos a la vez no la usan dos veces
    p.usada = true;
    let sis: SistemaGuardado | undefined;
    try {
      sis = (await this.registros()).sistemas.find((x) => x.id === idSistema);
    } catch {
      return rechazo('boveda');
    }
    if (!sis) return rechazo('sin-acceso');
    if (!this.o.abierta()) return rechazo('boveda');
    const c = this.o.credencialWeb(sis.alias);
    if (!c) return rechazo('sin-acceso');
    this.o.usado();
    this.o.anotar({
      hora: new Date(this.o.reloj()).toISOString(), alias: sis.alias, uso: 'web', destino: `${sis.id}:probar`, codigo: null, origen: 'puerta', resultado: 'ok',
    });
    return ok(c.totp !== undefined ? { usuario: c.usuario, clave: c.clave, totp: c.totp } : { usuario: c.usuario, clave: c.clave });
  }

  // La clave de un sistema (13.7): solo para una persona con ese sistema y una entrada aprobada viva, y con jornada.
  private async clave(idSistema: string, idPersona: string): Promise<Respuesta> {
    if (!this.o.abierta()) return rechazo('boveda');
    let r: { personas: Persona[]; sistemas: SistemaGuardado[] };
    try {
      r = await this.registros();
    } catch {
      return rechazo('boveda');
    }
    const p = r.personas.find((x) => x.id === idPersona);
    const s = r.sistemas.find((x) => x.id === idSistema);
    if (
      !p || !s || !p.sistemas.includes(s.id) || this.o.autoridad.cortada(p.id) ||
      !dentroDeHorario(p.horario, this.o.reloj()) || !this.entradas.sesionViva(p.id)
    ) {
      return rechazo('sin-acceso');
    }
    if (!this.o.autoridad.jornada().includes(s.id)) {
      this.pedirJornada(r.personas, r.sistemas);
      return rechazo('jornada');
    }
    // la boveda pudo bloquearse mientras se leia
    if (!this.o.abierta()) return rechazo('boveda');
    const c = this.o.credencialWeb(s.alias);
    if (!c) return rechazo('sin-acceso');
    this.o.usado();
    this.o.anotar({
      hora: new Date(this.o.reloj()).toISOString(), alias: s.alias, uso: 'web', destino: `${s.id}:${p.id}`, codigo: null, origen: 'puerta', resultado: 'ok',
    });
    return ok(c.totp !== undefined ? { usuario: c.usuario, clave: c.clave, totp: c.totp } : { usuario: c.usuario, clave: c.clave });
  }

  // Una sola solicitud jornada a la vez, con todos los sistemas que tengan alguna persona; no se espera.
  private pedirJornada(personas: Persona[], sistemas: SistemaGuardado[]): void {
    if (this.jornadaPedida) return;
    const ids = sistemas.filter((s) => personas.some((p) => p.sistemas.includes(s.id))).map((s) => s.id);
    if (ids.length === 0) return;
    this.jornadaPedida = true;
    void this.o
      .solicitar({ tipo: 'jornada', detalle: { sistemas: ids } }, ESPERA_SOLICITUD_MS)
      .catch(() => undefined)
      .finally(() => {
        this.jornadaPedida = false;
      });
  }

  // Una ruta sensible o una descarga: la aprueba el dueño (espera hasta la espera del agente).
  private async ruta(q: Extract<PedidoValido, { op: 'puerta.ruta' }>): Promise<Respuesta> {
    if (!this.o.abierta()) return rechazo('boveda');
    let r: { personas: Persona[]; sistemas: SistemaGuardado[] };
    try {
      r = await this.registros();
    } catch {
      return rechazo('boveda');
    }
    const p = r.personas.find((x) => x.id === q.idPersona);
    const s = r.sistemas.find((x) => x.id === q.idSistema);
    if (!p || !s || !p.sistemas.includes(s.id) || this.o.autoridad.cortada(p.id)) return rechazo('rechazada');
    if (this.o.autoridad.rutaPermitida(p.id, s.id, q.metodo, q.ruta, q.clase)) return ok({});
    const res = await this.o.solicitar({
      tipo: 'ruta-web',
      detalle: { persona: p.nombre, idPersona: p.id, sistema: s.nombre, idSistema: s.id, metodo: q.metodo, ruta: q.ruta, clase: q.clase },
    });
    if (res.ok) return ok({});
    if (res.motivo === 'bloqueada') return rechazo('boveda');
    return rechazo(res.motivo === 'rechazada' ? 'rechazada' : 'sin-respuesta');
  }
}

// la nota de una prueba va al panel: sin controles ni marcas de direccion y corta
function limpiarNota(x: string): string {
  const t = x.replace(/\p{C}/gu, ' ').trim();
  return [...t].filter((c) => !tieneEnganosos(c)).slice(0, TOPE_NOTA).join('');
}

// Escribe el ultimo mensaje y cierra la escritura; espera a que salga.
function responder(s: Socket, msg: Respuesta): Promise<void> {
  return new Promise<void>((res) => {
    if (s.destroyed || !s.writable) return res();
    s.once('close', () => res());
    s.end(JSON.stringify(msg) + '\n', () => res());
  });
}

/** Si queda un socket de una corrida anterior, lo borra; si hay otro agente vivo, falla. */
export async function limpiarSocketViejo(ruta: string): Promise<void> {
  let st;
  try {
    st = lstatSync(ruta);
  } catch {
    return;
  }
  if (!st.isSocket()) throw new Error(`${ruta} existe y no es un socket`);
  const vivo = await new Promise<boolean>((res) => {
    const c = connect(ruta);
    c.once('connect', () => {
      c.destroy();
      res(true);
    });
    c.once('error', () => res(false));
  });
  if (vivo) throw new Error(`Ya hay un agente escuchando en ${ruta}`);
  unlinkSync(ruta);
}
