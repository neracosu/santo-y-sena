import { crearTachador } from './tachado.js';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { existsSync, lstatSync, unlinkSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import {
  crearBoveda,
  abrirConFrase,
  abrirConDk,
  guardarConDk,
  agregarRanuraTel,
  quitarRanuraTel,
  ranuras,
  ErrorFrase,
  type Entrada,
  type Contenido,
  type Tipo,
} from './boveda.js';
import { lineas, enviar, type Mensaje, type Respuesta, type UsoTipo } from './protocolo.js';
import { anotar, leerRegistro, type FilaRegistro } from './registro.js';
import type { Rutas } from './config.js';
import { ErrorUso } from './usos/error.js';
import { azar, b64u, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { cargarDispositivo, ClienteRelevo, ErrorRelevo, type Dispositivo } from './relevo-cliente.js';
import { guardarTelefonos, ID_TEL, leerTelefonos, type TelefonoGuardado } from './telefonos.js';
import {
  abrirEmparejar, codigosIguales, comprobarEmparejar, enlaceEmparejar, normalizarCodigo, sobreKtel, type MensajeEmparejar,
} from './emparejamiento.js';

// ---- tipos publicos ----

export type FlujoUso = {
  entrada: AsyncIterable<Uint8Array>;
  salida(b: Uint8Array): void;
  error(b: Uint8Array): void;
  senal: AbortSignal;
};

export type Ejecutores = {
  [uso in UsoTipo]: (e: Entrada, args: string[], flujo: FlujoUso) => Promise<number>;
};

// Envoltorio de salida: por defecto el tachado real (tachado.ts); sinTachar para mysqldump y --salida.
export type Tachador = { pasar(b: Uint8Array): Uint8Array; terminar(): Uint8Array };
export type CrearTachador = (secretos: Uint8Array[]) => Tachador;

export const sinTachar: CrearTachador = () => ({ pasar: (b) => b, terminar: () => new Uint8Array(0) });

export type OpcionesAgente = {
  rutas: Rutas;
  reloj?: () => number;
  ejecutores: Ejecutores;
  tachar?: CrearTachador;
};

// ---- constantes ----

const MIN = 60_000;
export const BLOQUEO_TOTAL_MS = 8 * 60 * MIN;
export const BLOQUEO_INACTIVO_MS = 2 * 60 * MIN;
export const PERMISO_DEFECTO_MIN = 120;
export const PERMISO_MAX_MIN = 720;
export const LIMITE_MAX_MS = 600_000;
export const FRASE_MIN = 12;
export const DEMORA_FRASE_BASE_MS = 1000;
export const DEMORA_FRASE_MAX_MS = 300_000;
const TOPE_COLA_ENTRADA = 8 * 1024 * 1024;
const REVISION_MS = 30_000;
/** una sesion de emparejar vence a los 10 minutos (11.4) */
export const VIDA_EMPAREJAR_MS = 10 * MIN;
const MAX_SESIONES_EMPAREJAR = 3;
// la boveda admite 8 ranuras: la de la frase y hasta 7 telefonos (11.9)
const MAX_TELEFONOS = 7;
const ESPERA_BUZON_S = 25;
const PAUSA_BUZON_MAX_MS = 30_000;

export const MENSAJE_BLOQUEADA =
  'La bóveda está bloqueada. Pídele a la persona que corra en su terminal: santo desbloquear';
export const mensajeFaltaPermiso = (alias: string) =>
  `Falta permiso para «${alias}». Pídele a la persona que corra en su terminal: santo permitir ${alias} 2h`;
const PEDIDO_INVALIDO = 'Pedido inválido';
const FRASE_MALA = 'La frase no abre la bóveda.';
const FRASE_CORTA = `La frase debe tener al menos ${FRASE_MIN} caracteres.`;
const demasiados = (s: number) => `Demasiados intentos con la frase. Espera ${s} s y vuelve a intentarlo.`;
const SIN_BOVEDA = 'Todavía no hay bóveda. Créala en tu terminal con: santo iniciar';
const noExiste = (alias: string) =>
  `No hay ninguna credencial con el alias «${alias}». Mira las disponibles con: santo lista`;
export const EMPAREJAR_VENCIDA = 'La sesión de emparejar venció; no se emparejó nada. Vuelve a correr: santo emparejar';
export const CODIGO_NO_COINCIDE = 'El código no coincide; no se emparejó nada.';
export const AVISO_MAC_MALA =
  'Llegó un mensaje de emparejar que no corresponde a este enlace y se descartó. Si no lo mandó tu teléfono, alguien más tiene el enlace: escribe solo el código que veas en tu teléfono.';
const SIN_RELEVO =
  'No se pudo hablar con el relevo de santoysena.app; no se emparejó nada. Revisa que el servicio del relevo esté corriendo y vuelve a intentar.';
const telNoExiste = (id: string) => `No hay ningún teléfono con el identificador «${id}». Míralos con: santo dispositivos`;

// ---- validacion de pedidos (el cliente no es de confianza) ----

const zAlias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const zFrase = z.string().min(1).max(4096);
const zTexto = z.string().min(1).max(4096);
const zPuerto = z.number().int().min(1).max(65535);

const zPlantillaSsh = z.strictObject({ host: zTexto, puerto: zPuerto, usuario: zTexto, huellaHost: zTexto });
const zPlantillaMysql = z.strictObject({
  host: zTexto.optional(),
  puerto: zPuerto.optional(),
  socket: zTexto.optional(),
  usuario: zTexto,
  bases: z.array(zTexto),
  permiteDump: z.boolean(),
});
const zPlantillaHttp = z.strictObject({
  base: zTexto,
  auth: z.discriminatedUnion('forma', [
    z.strictObject({ forma: z.literal('bearer') }),
    z.strictObject({ forma: z.literal('cpanel'), usuario: zTexto }),
    z.strictObject({ forma: z.literal('basic'), usuario: zTexto }),
    z.strictObject({ forma: z.literal('cabecera'), nombre: zTexto }),
    z.strictObject({ forma: z.literal('query'), parametro: zTexto }),
  ]),
});
const zSecreto = z.string().min(1).max(512 * 1024);
const zEntrada = z.discriminatedUnion('tipo', [
  z.strictObject({ alias: zAlias, tipo: z.literal('ssh'), secreto: zSecreto, plantilla: zPlantillaSsh }),
  z.strictObject({ alias: zAlias, tipo: z.literal('mysql'), secreto: zSecreto, plantilla: zPlantillaMysql }),
  z.strictObject({ alias: zAlias, tipo: z.literal('http'), secreto: zSecreto, plantilla: zPlantillaHttp }),
]);
const zUso = z.enum(['ssh', 'ssh-envoltura', 'mysql', 'mysqldump', 'http']);
// nombre que la persona le da al telefono: sin controles ni marcas de direccion
const zNombre = z
  .string()
  .min(1)
  .max(64)
  .refine((x) => !/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(x) && x.trim() !== '');

const zPedido = z.discriminatedUnion('op', [
  z.object({ op: z.literal('estado') }),
  z.object({ op: z.literal('lista') }),
  z.object({ op: z.literal('registro'), ultimos: z.number().int().min(1).max(100_000) }),
  z.object({ op: z.literal('bloquear') }),
  z.object({ op: z.literal('iniciar'), frase: zFrase }),
  z.object({ op: z.literal('desbloquear'), frase: zFrase }),
  z.object({ op: z.literal('agregar'), frase: zFrase, entrada: zEntrada }),
  z.object({ op: z.literal('quitar'), frase: zFrase, alias: zAlias }),
  z.object({ op: z.literal('permitir'), frase: zFrase, alias: zAlias, minutos: z.number().optional() }),
  z.object({ op: z.literal('revocar'), alias: zAlias }),
  z.object({ op: z.literal('emparejar'), frase: zFrase, nombre: zNombre }),
  z.object({ op: z.literal('dispositivos'), frase: zFrase }),
  z.object({ op: z.literal('olvidar'), frase: zFrase, id: z.string().regex(ID_TEL) }),
  z.object({
    op: z.literal('usar'),
    alias: zAlias,
    uso: zUso,
    args: z.array(z.string()),
    origen: z.enum(['cli', 'mcp']),
    limiteMs: z.number().int().min(1).optional(),
  }),
]);
type PedidoValido = z.infer<typeof zPedido>;
type PedidoUsar = Extract<PedidoValido, { op: 'usar' }>;
type PedidoEmparejar = Extract<PedidoValido, { op: 'emparejar' }>;

// Sesion de emparejar (11.4): vive en la conexion que presento la frase. DK queda en memoria hasta
// que termina, para escribir la ranura del telefono.
type SesionEmparejar = {
  clave: string;
  idSesion: Bytes;
  secreto: Bytes;
  dk: Bytes;
  nombre: string;
  vence: number;
  s: Socket;
  estado: 'esperando' | 'codigo' | 'entregando' | 'cerrada';
  mensaje: MensajeEmparejar | null;
  codigo: string | null;
  timer: NodeJS.Timeout | undefined;
};

// ---- utilidades ----

// En memoria el secreto vive como bytes para poder ponerlo en cero al bloquear.
type EntradaMem = { alias: string; tipo: Tipo; plantilla: Entrada['plantilla']; secreto: Uint8Array };

const cod = new TextEncoder();
const dec = new TextDecoder();
const ok = (datos?: unknown): Respuesta =>
  datos === undefined ? { t: 'respuesta', ok: true } : { t: 'respuesta', ok: true, datos };
const falla = (mensaje: string): Respuesta => ({ t: 'respuesta', ok: false, mensaje });

const TIPO_DE_USO: Record<UsoTipo, Tipo> = {
  ssh: 'ssh',
  'ssh-envoltura': 'ssh',
  mysql: 'mysql',
  mysqldump: 'mysql',
  http: 'http',
};

export function destino(e: Pick<Entrada, 'tipo' | 'plantilla'>): string {
  if (e.tipo === 'ssh') {
    const p = e.plantilla as Extract<Entrada, { tipo: 'ssh' }>['plantilla'];
    return `${p.usuario}@${p.host}:${p.puerto}`;
  }
  if (e.tipo === 'mysql') {
    const p = e.plantilla as Extract<Entrada, { tipo: 'mysql' }>['plantilla'];
    if (p.socket) return p.socket;
    return `${p.host ?? 'localhost'}${p.puerto !== undefined ? ':' + p.puerto : ''}/${p.bases.join(',')}`;
  }
  return (e.plantilla as Extract<Entrada, { tipo: 'http' }>['plantilla']).base;
}

// mysqldump y http --salida no se tachan: el volcado o el archivo irian corruptos (Ruling 2).
// Solo en http: en ssh o mysql un «--salida» es parte del comando o del SQL y no apaga nada.
function salidaSinTachar(uso: UsoTipo, args: string[]): boolean {
  return uso === 'mysqldump' || (uso === 'http' && args.includes('--salida'));
}

function concatenar(a: Uint8Array, b: Uint8Array): Uint8Array {
  const c = new Uint8Array(a.length + b.length);
  c.set(a, 0);
  c.set(b, a.length);
  return c;
}

// Cola de entrada del cliente hacia el ejecutor, con tope para no llenar la memoria.
class ColaBytes implements AsyncIterable<Uint8Array> {
  private trozos: Uint8Array[] = [];
  private bytes = 0;
  private cerrada = false;
  private despertar: (() => void) | undefined;
  private hayEspacio: (() => void) | undefined;

  meter(b: Uint8Array): void {
    if (this.cerrada) return;
    this.trozos.push(b);
    this.bytes += b.length;
    this.avisar();
  }
  cerrar(): void {
    this.cerrada = true;
    this.avisar();
    this.liberar();
  }
  // Espera a que el ejecutor consuma si la cola paso del tope.
  async espacio(): Promise<void> {
    while (this.bytes > TOPE_COLA_ENTRADA && !this.cerrada) {
      await new Promise<void>((r) => (this.hayEspacio = r));
    }
  }
  private avisar(): void {
    const d = this.despertar;
    this.despertar = undefined;
    d?.();
  }
  private liberar(): void {
    const h = this.hayEspacio;
    this.hayEspacio = undefined;
    h?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (;;) {
      const t = this.trozos.shift();
      if (t) {
        this.bytes -= t.length;
        this.liberar();
        yield t;
        continue;
      }
      if (this.cerrada) return;
      await new Promise<void>((r) => (this.despertar = r));
    }
  }
}

// ---- agente ----

export class Agente {
  private readonly r: Rutas;
  private readonly reloj: () => number;
  private readonly ejecutores: Ejecutores;
  private readonly tachar: CrearTachador;

  private entradas: EntradaMem[] | null = null; // null = bloqueada
  // llave de datos de la boveda v2: solo en memoria mientras esta desbloqueada
  private dk: Uint8Array | null = null;
  private desbloqueadaEn = 0;
  // freno a quien adivina frases: un contador comun a todas las operaciones con frase
  private fallosFrase = 0;
  private fraseEsperaHasta = 0;
  private ultimoUso = 0;
  private readonly permisos = new Map<string, number>();

  private servidor: Server | undefined;
  private temporizador: NodeJS.Timeout | undefined;
  private readonly conexiones = new Set<Socket>();
  // usos en curso y su alias: revocar, quitar, vencer el permiso o bloquear los aborta (Ruling 14)
  private readonly enCurso = new Map<AbortController, string>();
  private serieActual: Promise<unknown> = Promise.resolve();
  // emparejar y relevo
  private readonly sesiones = new Map<string, SesionEmparejar>();
  private relevoListo: Promise<{ disp: Dispositivo; cliente: ClienteRelevo }> | undefined;
  private escucha: AbortController | undefined;

  constructor(o: OpcionesAgente) {
    this.r = o.rutas;
    this.reloj = o.reloj ?? Date.now;
    this.ejecutores = o.ejecutores;
    this.tachar = o.tachar ?? crearTachador;
  }

  async escuchar(): Promise<void> {
    const ruta = this.r.socket;
    await limpiarSocketViejo(ruta);
    const srv = createServer((s) => {
      this.atender(s).catch(() => s.destroy());
    });
    srv.on('error', (e) => console.error('agente: error del servidor:', e.message));
    let umaskPrevia: number | undefined;
    try {
      umaskPrevia = process.umask(0o117);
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
    chmodSync(ruta, 0o660);
    this.servidor = srv;
    this.temporizador = setInterval(() => this.revisar(), REVISION_MS);
    this.temporizador.unref();
  }

  async cerrar(): Promise<void> {
    if (this.temporizador) clearInterval(this.temporizador);
    this.temporizador = undefined;
    for (const ses of [...this.sesiones.values()]) this.cerrarSesion(ses);
    this.escucha?.abort();
    this.escucha = undefined;
    this.abortarUsos();
    for (const s of this.conexiones) s.destroy();
    const srv = this.servidor;
    this.servidor = undefined;
    if (srv) await new Promise<void>((res) => srv.close(() => res()));
    this.bloquear();
  }

  // ---- estado y bloqueo ----

  private ahora(): number {
    return this.reloj();
  }

  // Bloquea si toca y borra los permisos vencidos (abortando sus usos en curso). Se llama antes de
  // cada pedido, cada 30 s y cuando vence el permiso de un uso en curso.
  private revisar(): void {
    const t = this.ahora();
    if (
      this.entradas !== null &&
      (t - this.desbloqueadaEn >= BLOQUEO_TOTAL_MS ||
        // un uso en curso cuenta como actividad
        (this.enCurso.size === 0 && t - this.ultimoUso >= BLOQUEO_INACTIVO_MS))
    ) {
      this.bloquear();
    }
    for (const [alias, vence] of this.permisos) {
      if (t >= vence) {
        this.permisos.delete(alias);
        this.abortarUsos(alias);
      }
    }
    for (const ses of [...this.sesiones.values()]) {
      if (t > ses.vence && ses.estado !== 'entregando') this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
    }
  }

  // Aborta los usos en curso de un alias, o todos si no se dice.
  private abortarUsos(alias?: string): void {
    for (const [ac, a] of this.enCurso) if (alias === undefined || a === alias) ac.abort();
  }

  private bloquear(): void {
    this.abortarUsos();
    if (this.entradas) for (const e of this.entradas) e.secreto.fill(0);
    this.entradas = null;
    this.dk?.fill(0);
    this.dk = null;
    this.permisos.clear();
  }

  private aMemoria(e: Entrada): EntradaMem {
    return { alias: e.alias, tipo: e.tipo, plantilla: structuredClone(e.plantilla), secreto: cod.encode(e.secreto) };
  }

  // Ejecuta las operaciones con frase de una en una: evita escrituras cruzadas de la boveda.
  private enSerie<T>(f: () => Promise<T>): Promise<T> {
    const p = this.serieActual.then(f, f);
    this.serieActual = p.catch(() => undefined);
    return p;
  }

  // Comprueba la frase abriendo la boveda del disco (si es v1, queda migrada a v2).
  // Devuelve DK y el contenido, o un mensaje; quien recibe DK la pone en cero si no la guarda.
  // Mientras corre la demora tras un fallo, rechaza sin hacer trabajo de Argon2.
  private async comprobarFrase(frase: string, op: string): Promise<{ dk: Uint8Array; contenido: Contenido } | string> {
    const t = this.ahora();
    if (t < this.fraseEsperaHasta) {
      this.anotarSeguro({
        hora: new Date(t).toISOString(),
        alias: '-',
        uso: op,
        destino: '-',
        codigo: null,
        origen: '-',
        resultado: 'rechazado',
      });
      return demasiados(Math.ceil((this.fraseEsperaHasta - t) / 1000));
    }
    if (!existsSync(this.r.boveda)) return SIN_BOVEDA;
    try {
      const { dk, contenido } = await abrirConFrase(this.r.boveda, frase);
      this.fallosFrase = 0;
      this.fraseEsperaHasta = 0;
      return { dk, contenido };
    } catch (e) {
      if (!(e instanceof ErrorFrase)) return 'No se pudo leer la bóveda.';
      this.fallosFrase++;
      const demora = Math.min(DEMORA_FRASE_BASE_MS * 2 ** (this.fallosFrase - 1), DEMORA_FRASE_MAX_MS);
      this.fraseEsperaHasta = this.ahora() + demora;
      return FRASE_MALA;
    }
  }

  // ---- conexiones ----

  private async atender(s: Socket): Promise<void> {
    this.conexiones.add(s);
    // un cliente que falla no debe tumbar el agente
    s.on('error', () => {});
    s.once('close', () => this.conexiones.delete(s));
    let uso: { cola: ColaBytes } | undefined;
    let ses: SesionEmparejar | undefined;
    try {
      for await (const m of lineas(s)) {
        if (ses) {
          // el codigo solo vale por la conexion que presento la frase (11.4)
          this.codigoRecibido(ses, m);
          continue;
        }
        if (!uso) {
          const p = zPedido.safeParse(m);
          if (!p.success) {
            if ((m as { t?: unknown } | null)?.t === 'codigo') this.anotarCodigoAjeno();
            return await responder(s, falla(PEDIDO_INVALIDO));
          }
          if (p.data.op === 'emparejar') {
            ses = await this.empezarEmparejar(s, p.data);
            if (!ses) return;
            continue;
          }
          if (p.data.op !== 'usar') return await responder(s, await this.operar(p.data));
          uso = await this.usar(s, p.data);
          if (!uso) return;
          continue;
        }
        const msg = m as Partial<Mensaje> | null;
        if (msg && msg.t === 'entrada' && typeof (msg as { d?: unknown }).d === 'string') {
          uso.cola.meter(new Uint8Array(Buffer.from((msg as { d: string }).d, 'base64')));
          await uso.cola.espacio();
        } else if (msg && msg.t === 'fin-entrada') {
          uso.cola.cerrar();
        }
      }
    } catch (e) {
      if (e instanceof SyntaxError) await responder(s, falla(PEDIDO_INVALIDO));
    } finally {
      // si el cliente cierra su lado a mitad de un uso, se da por ido y el uso se aborta
      s.destroy();
    }
  }

  private async operar(p: Exclude<PedidoValido, PedidoUsar | PedidoEmparejar>): Promise<Respuesta> {
    this.revisar();
    switch (p.op) {
      case 'estado':
        return ok(this.estado());
      case 'lista':
        if (!this.entradas) return falla(MENSAJE_BLOQUEADA);
        return ok(
          this.entradas.map((e) => ({
            alias: e.alias,
            tipo: e.tipo,
            destino: destino(e),
            vence: this.venceIso(e.alias),
          })),
        );
      case 'registro':
        try {
          return ok(leerRegistro(this.r.registro, p.ultimos));
        } catch {
          return falla('No se pudo leer el registro.');
        }
      case 'bloquear':
        this.bloquear();
        return ok();
      case 'revocar':
        this.permisos.delete(p.alias);
        this.abortarUsos(p.alias);
        return ok();
      case 'iniciar':
        return this.enSerie(() => this.iniciar(p.frase));
      case 'desbloquear':
        return this.enSerie(() => this.desbloquear(p.frase));
      case 'agregar':
        return this.enSerie(() => this.agregar(p.frase, p.entrada as Entrada));
      case 'quitar':
        return this.enSerie(() => this.quitar(p.frase, p.alias));
      case 'permitir':
        return this.enSerie(() => this.permitir(p.frase, p.alias, p.minutos));
      case 'dispositivos':
        return this.enSerie(() => this.dispositivos(p.frase));
      case 'olvidar':
        return this.enSerie(() => this.olvidar(p.frase, p.id));
    }
  }

  private venceIso(alias: string): string | null {
    const v = this.permisos.get(alias);
    return v === undefined ? null : new Date(v).toISOString();
  }

  private estado() {
    const desbloqueada = this.entradas !== null;
    return {
      hayBoveda: existsSync(this.r.boveda),
      desbloqueada,
      bloqueaA: desbloqueada
        ? new Date(Math.min(this.desbloqueadaEn + BLOQUEO_TOTAL_MS, this.ultimoUso + BLOQUEO_INACTIVO_MS)).toISOString()
        : null,
      permisos: [...this.permisos.keys()].map((alias) => ({ alias, vence: this.venceIso(alias) })),
      secretosCortos: (this.entradas ?? []).filter((e) => e.secreto.length < 8).map((e) => e.alias),
      creada: this.creada(),
    };
  }

  // Fecha de creacion de la boveda (M3): si la creo otro antes que la persona, se nota en estado.
  private rutaCreada(): string {
    return this.r.boveda + '.creada';
  }

  private creada(): string | null {
    if (!existsSync(this.r.boveda)) return null;
    try {
      const t = readFileSync(this.rutaCreada(), 'utf8').trim();
      return Number.isNaN(Date.parse(t)) ? null : new Date(t).toISOString();
    } catch {
      return null;
    }
  }

  private async iniciar(frase: string): Promise<Respuesta> {
    if ([...frase].length < FRASE_MIN) return falla(FRASE_CORTA);
    if (existsSync(this.r.boveda)) return falla('Ya existe una bóveda; no se crea otra encima.');
    try {
      await crearBoveda(this.r.boveda, frase);
    } catch {
      return falla('No se pudo crear la bóveda.');
    }
    const hora = new Date(this.ahora()).toISOString();
    try {
      writeFileSync(this.rutaCreada(), hora + '\n', { mode: 0o600 });
    } catch (e) {
      console.error('agente: no se pudo anotar la fecha de creacion:', (e as Error).message);
    }
    this.anotarSeguro({ hora, alias: '-', uso: 'iniciar', destino: '-', codigo: null, origen: '-', resultado: 'ok' });
    return ok();
  }

  private async desbloquear(frase: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'desbloquear');
    if (typeof a === 'string') return falla(a);
    const nuevas = a.contenido.entradas.map((e) => this.aMemoria(e));
    if (this.entradas) for (const e of this.entradas) e.secreto.fill(0);
    this.dk?.fill(0);
    this.entradas = nuevas;
    this.dk = a.dk;
    this.desbloqueadaEn = this.ultimoUso = this.ahora();
    return ok();
  }

  private async agregar(frase: string, entrada: Entrada): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'agregar');
    if (typeof a === 'string') return falla(a);
    try {
      return await this.guardarNueva(a.dk, a.contenido, entrada);
    } finally {
      a.dk.fill(0);
    }
  }

  /**
   * Agrega una entrada sin frase, con la DK en memoria. Solo con la boveda desbloqueada.
   * No es una operacion del socket: la llama el agente tras una aprobacion en el telefono.
   */
  agregarAprobado(entrada: Entrada): Promise<Respuesta> {
    return this.enSerie(async () => {
      this.revisar();
      if (!this.entradas || !this.dk) return falla(MENSAJE_BLOQUEADA);
      const v = zEntrada.safeParse(entrada);
      if (!v.success) return falla(PEDIDO_INVALIDO);
      const dk = this.dk.slice();
      try {
        // el disco manda: se lee con DK para no perder lo que no este en memoria
        let contenido: Contenido;
        try {
          contenido = await abrirConDk(this.r.boveda, dk);
        } catch {
          return falla('No se pudo leer la bóveda.');
        }
        return await this.guardarNueva(dk, contenido, v.data as Entrada);
      } finally {
        dk.fill(0);
      }
    });
  }

  // Agrega la entrada al contenido leido, guarda con DK y, si esta desbloqueada, la suma a memoria.
  private async guardarNueva(dk: Uint8Array, c: Contenido, entrada: Entrada): Promise<Respuesta> {
    if (c.entradas.some((e) => e.alias === entrada.alias)) {
      return falla(`Ya existe una credencial con el alias «${entrada.alias}». Quítala primero con: santo quitar ${entrada.alias}`);
    }
    c.entradas.push(entrada);
    try {
      await guardarConDk(this.r.boveda, dk, c);
    } catch {
      return falla('No se pudo guardar la bóveda.');
    }
    if (this.entradas) {
      this.entradas.push(this.aMemoria(entrada));
      this.ultimoUso = this.ahora();
      this.permisos.delete(entrada.alias);
    }
    return ok();
  }

  private async quitar(frase: string, alias: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'quitar');
    if (typeof a === 'string') return falla(a);
    try {
      const c = a.contenido;
      const i = c.entradas.findIndex((e) => e.alias === alias);
      if (i < 0) return falla(noExiste(alias));
      c.entradas.splice(i, 1);
      try {
        await guardarConDk(this.r.boveda, a.dk, c);
      } catch {
        return falla('No se pudo guardar la bóveda.');
      }
    } finally {
      a.dk.fill(0);
    }
    this.permisos.delete(alias);
    this.abortarUsos(alias);
    if (this.entradas) {
      const j = this.entradas.findIndex((e) => e.alias === alias);
      if (j >= 0) {
        this.entradas[j]!.secreto.fill(0);
        this.entradas.splice(j, 1);
      }
    }
    return ok();
  }

  private async permitir(frase: string, alias: string, minutos: number | undefined): Promise<Respuesta> {
    const min = minutos ?? PERMISO_DEFECTO_MIN;
    if (!Number.isInteger(min) || min < 1 || min > PERMISO_MAX_MIN) {
      return falla('El permiso debe durar entre 1 minuto y 12 h (720 minutos).');
    }
    this.revisar();
    if (!this.entradas) return falla(MENSAJE_BLOQUEADA);
    const c = await this.comprobarFrase(frase, 'permitir');
    if (typeof c === 'string') return falla(c);
    c.dk.fill(0);
    // la boveda pudo bloquearse mientras se comprobaba la frase
    this.revisar();
    if (!this.entradas) return falla(MENSAJE_BLOQUEADA);
    if (!this.entradas.some((e) => e.alias === alias)) return falla(noExiste(alias));
    const vence = this.ahora() + min * MIN;
    this.permisos.set(alias, vence);
    this.ultimoUso = this.ahora();
    return ok({ alias, vence: new Date(vence).toISOString() });
  }

  // ---- telefonos: emparejar, dispositivos y olvidar (11.4) ----

  // Identidad y cliente del relevo, creados la primera vez que hacen falta.
  private relevo(): Promise<{ disp: Dispositivo; cliente: ClienteRelevo }> {
    if (!this.relevoListo) {
      const p = (async () => {
        const disp = await cargarDispositivo(this.r.dispositivo);
        return { disp, cliente: new ClienteRelevo(this.r.relevo, disp) };
      })();
      this.relevoListo = p;
      p.catch(() => {
        if (this.relevoListo === p) this.relevoListo = undefined;
      });
    }
    return this.relevoListo;
  }

  // El buzon se escucha mientras haga falta: por ahora, mientras haya una sesion de emparejar.
  private necesitaBuzon(): boolean {
    return this.sesiones.size > 0;
  }

  private asegurarEscucha(): void {
    if (this.escucha || !this.necesitaBuzon() || !this.servidor) return;
    const ac = new AbortController();
    this.escucha = ac;
    void this.bucleBuzon(ac.signal).finally(() => {
      if (this.escucha === ac) this.escucha = undefined;
    });
  }

  private soltarEscucha(): void {
    if (this.escucha && !this.necesitaBuzon()) {
      this.escucha.abort();
      this.escucha = undefined;
    }
  }

  // Sondeo largo del buzon del agente. Si el relevo falla, espera (1 s, 2 s... hasta 30 s), vuelve a
  // crear el buzon (el relevo pudo perder sus datos) y sigue.
  private async bucleBuzon(senal: AbortSignal): Promise<void> {
    let pausa = 1000;
    let recrear = false;
    while (!senal.aborted) {
      try {
        const { cliente } = await this.relevo();
        if (recrear) await cliente.asegurarBuzon();
        recrear = false;
        const cuerpos = await cliente.recibir(ESPERA_BUZON_S, senal);
        pausa = 1000;
        // lo recibido ya se borro del relevo: se procesa aunque la escucha se haya soltado
        for (const c of cuerpos) await this.procesarBuzon(c).catch(() => undefined);
      } catch (e) {
        if (senal.aborted) return;
        recrear = true;
        console.error('agente: relevo:', e instanceof Error ? e.message : 'error');
        await dormir(pausa, senal);
        pausa = Math.min(pausa * 2, PAUSA_BUZON_MAX_MS);
      }
    }
  }

  // Un mensaje del buzon del agente. La Task 7 solo atiende `emparejar`; lo demas se ignora.
  private async procesarBuzon(c: object): Promise<void> {
    const cuerpo = c as Record<string, unknown>;
    if (cuerpo.t !== 'emparejar') return;
    const { disp } = await this.relevo();
    const m = await abrirEmparejar(disp.parAgente, cuerpo);
    const ses = m ? this.sesiones.get(b64u(m.sesion)) : undefined;
    if (!m || !ses || ses.estado !== 'esperando') {
      // no abre, no es de una sesion viva o la sesion ya fijo su transcripcion: se descarta
      this.anotarEmparejar('emparejar-descartado', 'rechazado');
      return;
    }
    if (this.ahora() > ses.vence) {
      this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
      return;
    }
    const codigo = comprobarEmparejar(m, disp.pkAgente, ses.secreto);
    if (!codigo) {
      // mac mala: se avisa sin mostrar ni pedir codigo; la sesion sigue hasta vencer
      this.anotarEmparejar('emparejar-mac', 'rechazado');
      enviarSiAbierto(ses.s, { t: 'aviso', d: AVISO_MAC_MALA });
      return;
    }
    ses.estado = 'codigo';
    ses.mensaje = m;
    ses.codigo = codigo;
    enviarSiAbierto(ses.s, { t: 'codigo-pedido' });
  }

  private async empezarEmparejar(s: Socket, p: PedidoEmparejar): Promise<SesionEmparejar | undefined> {
    const a = await this.enSerie(async () => {
      this.revisar();
      if (this.sesiones.size >= MAX_SESIONES_EMPAREJAR) {
        return 'Hay demasiadas sesiones de emparejar abiertas; termina o cancela las otras primero.';
      }
      return this.comprobarFrase(p.frase, 'emparejar');
    });
    if (typeof a === 'string') {
      await responder(s, falla(a));
      return undefined;
    }
    const dk = a.dk;
    let error: string | undefined;
    try {
      const tels = (await ranuras(this.r.boveda)).filter((x) => x.tipo === 'tel').length;
      if (tels >= MAX_TELEFONOS) error = `Ya hay ${MAX_TELEFONOS} teléfonos emparejados, el máximo. Olvida uno con: santo olvidar <id>`;
    } catch {
      error = 'No se pudo leer la bóveda.';
    }
    let disp: Dispositivo | undefined;
    if (!error) {
      try {
        const x = await this.relevo();
        disp = x.disp;
        await x.cliente.asegurarBuzon();
      } catch (e) {
        error = e instanceof ErrorRelevo ? SIN_RELEVO : 'No se pudo preparar la identidad del agente.';
        if (!(e instanceof ErrorRelevo)) console.error('agente: dispositivo:', (e as Error).message);
      }
    }
    if (error || !disp || s.destroyed) {
      dk.fill(0);
      await responder(s, falla(error ?? SIN_RELEVO));
      return undefined;
    }
    const idSesion = azar(16);
    const ses: SesionEmparejar = {
      clave: b64u(idSesion),
      idSesion,
      secreto: azar(32),
      dk,
      nombre: p.nombre,
      vence: this.ahora() + VIDA_EMPAREJAR_MS,
      s,
      estado: 'esperando',
      mensaje: null,
      codigo: null,
      timer: undefined,
    };
    ses.timer = setTimeout(() => {
      if (ses.estado !== 'entregando') this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
    }, VIDA_EMPAREJAR_MS);
    ses.timer.unref();
    this.sesiones.set(ses.clave, ses);
    // si la persona cierra la conexion, la sesion se cancela
    s.once('close', () => this.cerrarSesion(ses));
    enviar(s, { t: 'enlace', enlace: enlaceEmparejar(idSesion, disp.pkAgente, ses.secreto), vence: new Date(ses.vence).toISOString() });
    this.asegurarEscucha();
    return ses;
  }

  // Termina la sesion: borra secreto y DK y, si se dice, responde y cierra la conexion.
  private cerrarSesion(ses: SesionEmparejar, final?: Respuesta): void {
    if (ses.estado === 'cerrada') return;
    ses.estado = 'cerrada';
    if (ses.timer) clearTimeout(ses.timer);
    this.sesiones.delete(ses.clave);
    ses.dk.fill(0);
    ses.secreto.fill(0);
    if (final) void responder(ses.s, final);
    this.soltarEscucha();
  }

  private codigoRecibido(ses: SesionEmparejar, m: unknown): void {
    const msg = m as { t?: unknown; codigo?: unknown } | null;
    if (!msg || msg.t !== 'codigo' || typeof msg.codigo !== 'string' || msg.codigo.length > 64) return;
    // un codigo antes de que llegue el telefono, o despues del unico intento, no cuenta
    if (ses.estado !== 'codigo' || !ses.mensaje || !ses.codigo) return;
    const c = normalizarCodigo(msg.codigo);
    if (!c) {
      enviarSiAbierto(ses.s, { t: 'codigo-pedido', d: 'Escribe exactamente 6 dígitos.' });
      return;
    }
    this.revisar();
    if ((ses.estado as SesionEmparejar['estado']) === 'cerrada') return;
    if (this.ahora() > ses.vence) return this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
    if (!codigosIguales(c, ses.codigo)) {
      this.anotarEmparejar('emparejar', 'rechazado');
      return this.cerrarSesion(ses, falla(CODIGO_NO_COINCIDE));
    }
    ses.estado = 'entregando';
    // copias propias: si la conexion se cierra a mitad, cerrarSesion pone en cero las de la sesion
    const dk = ses.dk.slice();
    const m2 = ses.mensaje;
    const idSesion = ses.idSesion.slice();
    void this.enSerie(() => this.completarEmparejar(dk, m2, idSesion, ses.nombre))
      .catch(() => falla('No se pudo emparejar el teléfono.'))
      .then((r) => {
        // si la conexion se cerro a mitad, la sesion ya esta cerrada y no hay a quien responder
        if (ses.estado === 'entregando') ses.estado = 'codigo';
        this.cerrarSesion(ses, r);
      });
  }

  // Codigo correcto: K_tel e idTel nuevos, ranura tel:<idTel>, telefonos.json y el sobre al telefono.
  // Si algo falla, se deshace lo hecho y no queda nada emparejado.
  private async completarEmparejar(dk: Bytes, m: MensajeEmparejar, idSesion: Bytes, nombre: string): Promise<Respuesta> {
    const ktel = azar(32);
    const idTel = b64u(azar(8));
    try {
      const { disp, cliente } = await this.relevo();
      const lista = leerTelefonos(this.r.telefonos);
      if (lista.some((t) => t.credId === b64u(m.credId))) {
        return falla('Esa passkey ya está emparejada. Olvida ese teléfono primero con: santo olvidar <id>');
      }
      await agregarRanuraTel(this.r.boveda, dk, idTel, ktel);
      try {
        const tel: TelefonoGuardado = {
          id: idTel,
          nombre,
          credId: b64u(m.credId),
          spki: b64u(m.spki),
          contador: 0,
          pkLecturaX25519: b64u(m.pkLecturaX25519),
          pkLecturaP256: b64u(m.pkLecturaP256),
          pkEntregaX25519: b64u(m.pkEntregaX25519),
          buzonTel: m.buzonTel,
          creado: new Date(this.ahora()).toISOString(),
        };
        await guardarTelefonos(this.r.telefonos, [...lista, tel]);
        try {
          await cliente.mandar(m.buzonTel, await sobreKtel(m.pkEntregaX25519, disp.parAgente, idSesion, idTel, ktel));
        } catch (e) {
          await guardarTelefonos(this.r.telefonos, lista);
          throw e;
        }
      } catch (e) {
        await quitarRanuraTel(this.r.boveda, dk, idTel).catch(() => undefined);
        throw e;
      }
      this.anotarEmparejar('emparejar', 'ok', `tel:${idTel}`);
      return ok({ id: idTel, nombre });
    } catch (e) {
      this.anotarEmparejar('emparejar', 'rechazado');
      if (e instanceof ErrorRelevo) return falla(SIN_RELEVO);
      console.error('agente: emparejar:', (e as Error).message);
      return falla('No se pudo guardar el teléfono; no se emparejó nada.');
    } finally {
      ktel.fill(0);
      dk.fill(0);
    }
  }

  private async dispositivos(frase: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'dispositivos');
    if (typeof a === 'string') return falla(a);
    a.dk.fill(0);
    try {
      return ok(leerTelefonos(this.r.telefonos).map((t) => ({ id: t.id, nombre: t.nombre, creado: t.creado })));
    } catch {
      return falla('No se pudo leer la lista de teléfonos.');
    }
  }

  // Quita la ranura tel:<id> (lo que importa para la seguridad) y despues el telefono de la lista.
  private async olvidar(frase: string, id: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'olvidar');
    if (typeof a === 'string') return falla(a);
    try {
      const lista = leerTelefonos(this.r.telefonos);
      const tel = lista.find((t) => t.id === id);
      const conRanura = (await ranuras(this.r.boveda)).some((x) => x.tipo === 'tel' && x.id === id);
      if (!tel && !conRanura) return falla(telNoExiste(id));
      if (conRanura) await quitarRanuraTel(this.r.boveda, a.dk, id);
      if (tel) await guardarTelefonos(this.r.telefonos, lista.filter((t) => t.id !== id));
      this.anotarEmparejar('olvidar', 'ok', `tel:${id}`);
      return ok({ id, nombre: tel?.nombre ?? '' });
    } catch {
      return falla('No se pudo olvidar el teléfono.');
    } finally {
      a.dk.fill(0);
    }
  }

  private anotarEmparejar(uso: string, resultado: 'ok' | 'rechazado', destino = '-'): void {
    this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias: '-', uso, destino, codigo: null, origen: '-', resultado });
  }

  // Un codigo de emparejar por una conexion que no presento la frase: se ignora y se registra (11.4).
  private anotarCodigoAjeno(): void {
    this.anotarEmparejar('codigo-ajeno', 'rechazado');
  }

  // ---- usos ----

  private anotarSeguro(f: FilaRegistro): void {
    try {
      anotar(this.r.registro, f);
    } catch (e) {
      console.error('agente: no se pudo escribir el registro:', (e as Error).message);
    }
  }

  // Devuelve el estado del uso si se acepto; si se rechazo, responde y devuelve undefined.
  private async usar(s: Socket, p: PedidoUsar): Promise<{ cola: ColaBytes } | undefined> {
    this.revisar();
    const hora = new Date(this.ahora()).toISOString();
    const mem = this.entradas?.find((e) => e.alias === p.alias);
    const fila = { hora, alias: p.alias, uso: p.uso, destino: mem ? destino(mem) : '', origen: p.origen };
    const rechazar = async (mensaje: string) => {
      this.anotarSeguro({ ...fila, codigo: null, resultado: 'rechazado' });
      await responder(s, falla(mensaje));
      return undefined;
    };
    if (!this.entradas) return rechazar(MENSAJE_BLOQUEADA);
    if (!mem) return rechazar(noExiste(p.alias));
    if (TIPO_DE_USO[p.uso] !== mem.tipo) {
      return rechazar(`La credencial «${p.alias}» es de tipo ${mem.tipo}; no sirve para ${p.uso}.`);
    }
    const vence = this.permisos.get(p.alias);
    if (vence === undefined) return rechazar(mensajeFaltaPermiso(p.alias));

    this.ultimoUso = this.ahora();
    // copias propias: si la boveda se bloquea a mitad, el tachado de este uso sigue sirviendo
    const secretos = this.entradas.map((e) => e.secreto.slice());
    const entrada = {
      alias: mem.alias,
      tipo: mem.tipo,
      plantilla: structuredClone(mem.plantilla),
      secreto: dec.decode(mem.secreto),
    } as Entrada;
    const tOut = (salidaSinTachar(p.uso, p.args) ? sinTachar : this.tachar)(secretos);
    const tErr = this.tachar(secretos);
    const ac = new AbortController();
    const cola = new ColaBytes();
    let terminado = false;
    this.enCurso.set(ac, p.alias);
    s.once('close', () => {
      cola.cerrar();
      if (!terminado) ac.abort();
    });
    const limite = p.limiteMs !== undefined ? setTimeout(() => ac.abort(), Math.min(p.limiteMs, LIMITE_MAX_MS)) : undefined;
    // el permiso (o el bloqueo de las 8 h) es el limite del uso: al llegar, revisar() lo aborta
    const hasta = Math.min(vence, this.desbloqueadaEn + BLOQUEO_TOTAL_MS);
    const finPermiso = setTimeout(() => this.revisar(), Math.min(Math.max(0, hasta - this.ahora()) + 50, 2 ** 31 - 1));
    finPermiso.unref();
    const escribir = (t: 'salida' | 'error', b: Uint8Array) => {
      if (b.length > 0 && !s.destroyed && s.writable) enviar(s, { t, d: Buffer.from(b).toString('base64') });
    };
    const flujo: FlujoUso = {
      entrada: cola,
      salida: (b) => escribir('salida', tOut.pasar(b)),
      error: (b) => escribir('error', tErr.pasar(b)),
      senal: ac.signal,
    };

    void (async () => {
      let codigo: number | null = null;
      let resultado: 'ok' | 'rechazado' = 'ok';
      let final: Mensaje;
      try {
        codigo = await this.ejecutores[p.uso](entrada, [...p.args], flujo);
        final = { t: 'codigo', n: codigo };
      } catch (e) {
        resultado = 'rechazado';
        const t = this.tachar(secretos);
        const texto = e instanceof Error && e.message ? e.message : 'El uso falló.';
        const tachado = dec.decode(concatenar(t.pasar(cod.encode(texto)), t.terminar()));
        if (e instanceof ErrorUso) {
          // argumentos o plantilla no aceptados: «mal escrito», codigo 2 (M1)
          escribir('error', cod.encode(tachado + '\n'));
          codigo = 2;
          final = { t: 'codigo', n: 2 };
        } else final = falla(tachado);
      }
      try {
        escribir('salida', tOut.terminar());
        escribir('error', tErr.terminar());
      } finally {
        terminado = true;
        if (limite) clearTimeout(limite);
        clearTimeout(finPermiso);
        this.enCurso.delete(ac);
        for (const x of secretos) x.fill(0);
        if (this.entradas) this.ultimoUso = this.ahora();
        this.anotarSeguro({ ...fila, codigo, resultado });
        void responder(s, final);
      }
    })();
    return { cola };
  }
}

// Escribe el ultimo mensaje y cierra la escritura; espera a que salga.
function responder(s: Socket, msg: Mensaje): Promise<void> {
  return new Promise<void>((res) => {
    if (s.destroyed || !s.writable) return res();
    s.once('close', () => res());
    s.end(JSON.stringify(msg) + '\n', () => res());
  });
}

function enviarSiAbierto(s: Socket, msg: Mensaje): void {
  if (!s.destroyed && s.writable) enviar(s, msg);
}

function dormir(ms: number, senal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (senal.aborted) return res();
    const t = setTimeout(fin, ms);
    function fin() {
      clearTimeout(t);
      senal.removeEventListener('abort', fin);
      res();
    }
    senal.addEventListener('abort', fin);
  });
}

// Si queda un socket de una corrida anterior, lo borra; si hay otro agente vivo, falla.
async function limpiarSocketViejo(ruta: string): Promise<void> {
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
