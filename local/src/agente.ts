import { crearTachador } from './tachado.js';
import { Autoridad, objetivoDe, validarDetalle, type Evento as EventoPuerta, type TipoPuerta } from './puerta/autoridad.js';
import { limpiarSocketViejo, ServicioPuerta } from './puerta/socket.js';
import { secretoWeb } from './puerta/registros.js';
import { Panel } from './puerta/panel.js';
import { createServer, type Server, type Socket } from 'node:net';
import { existsSync, unlinkSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  crearBoveda,
  abrirConFrase,
  abrirConDk,
  abrirConTelefono,
  guardarConDk,
  agregarRanuraTel,
  quitarRanuraTel,
  ranuras,
  ErrorFrase,
  type Entrada,
  type Contenido,
  type Tipo,
  type SistemaGuardado,
} from './boveda.js';
import { ESPERANDO_TELEFONO, lineas, enviar, type CambioPolitica, type Mensaje, type Respuesta, type RespuestaEntrega, type UsoTipo } from './protocolo.js';
import { ALIAS_PROGRAMA, CajaProgramas } from './programas.js';
import { anotar, leerRegistro, type FilaRegistro } from './registro.js';
import type { Rutas } from './config.js';
import { ErrorUso } from './usos/error.js';
import { borrarUsuarioMysql, generarMysql, prepararNombres } from './generar.js';
import { azar, b64u, deB64u, hpkeSellarAuth, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { tieneEnganosos, VIGENCIA_LOCAL_MS } from '@santo-y-sena/nucleo/aprobacion-local';
import { dentroDeHorario, ErrorPolitica, finDeFranja, politicaVacia, validarPolitica, type Politica } from '@santo-y-sena/nucleo/politica';
import type { Horario } from '@santo-y-sena/nucleo/puerta';
import {
  ContadorUsos,
  guardarHorarios,
  horariosDe,
  leerHorarios,
  mensajeFueraDeHorario,
  mensajeTopeOtraVez,
  mensajeTopeTrasAprobar,
  mensajePoliticaFueraDeHorario,
  mensajeTopeRechazado,
  mensajeTopeSinTelefono,
  respaldoTope,
} from './politicas.js';
import { cargarDispositivo, ClienteRelevo, conMayuscula, ErrorLista, ErrorRelevo, motivoRelevo, type Dispositivo, type Lectura, type ListaRespaldo } from './relevo-cliente.js';
import { buzonDe, ErrorTelefonos, guardarTelefonos, escribirAtomico600, ID_TEL, leerTelefonos, llaveLecturaValida, type TelefonoGuardado } from './telefonos.js';
import {
  abrirEmparejar, codigosIguales, comprobarEmparejar, enlaceEmparejar, infoRelevo, normalizarCodigo, sobreKtel,
  type MensajeEmparejar,
} from './emparejamiento.js';
import { abrirDelBuzon, Aprobaciones, type FilaAprobacion, type ResultadoPedir, type Viva } from './aprobaciones.js';

// ---- tipos publicos ----

export type FlujoUso = {
  entrada: AsyncIterable<Uint8Array>;
  salida(b: Uint8Array): void;
  error(b: Uint8Array): void;
  /** Contrapresion: promesa mientras el destino no drena; undefined si puede seguir escribiendo. */
  drenar?: () => Promise<void> | undefined;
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
  /** cuanto espera un uso la aprobacion del telefono (60 s; las pruebas lo acortan) */
  esperaAprobacionMs?: number;
  /** fetch para hablar con cPanel al generar (las pruebas lo reemplazan; nunca se contacta un cPanel real en ellas) */
  fetch?: typeof fetch;
  /** SOLO PARA PRUEBAS: se espera justo antes de abrir la ranura del telefono (para probar un bloqueo a mitad) */
  antesDeAbrirConTelefono?: () => Promise<void>;
  /** SOLO PARA PRUEBAS: cuanto espera el panel la respuesta de la puerta a un `registro` (10 s) */
  esperaRegistroMs?: number;
  /** SOLO PARA PRUEBAS: el reloj y las pausas con que se lee el buzon del relevo */
  sondeo?: { reloj: () => number; dormir: (ms: number, senal: AbortSignal) => Promise<void> };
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
/** un uso sin permiso espera la aprobacion del telefono hasta 60 s (11.7) */
export const ESPERA_APROBACION_MS = 60_000;
// lo que vive una solicitud `uso` (una huella para un solo uso) y lo que la espera quien la pidio
export const ESPERA_USO_UNICO_MS = 60_000;
// el destino que viaja en el detalle de una solicitud (que mide hasta 4096 bytes)
const TOPE_DESTINO = 512;
// en las solicitudes `tope` y `uso` la app del telefono exige un destino de hasta 256 (largo de JavaScript)
const TOPE_DESTINO_TELEFONO = 256;
/** Respuestas del telefono ya abiertas que esperan su turno de ejecutarse. */
const MAX_RESPUESTAS_EN_FILA = 32;
const PAUSA_BUZON_MIN_MS = 1000;
const PAUSA_BUZON_MAX_MS = 30_000;
// una lectura sin nada que vuelve antes de esto no espero: el relevo la debia retener hasta ESPERA_BUZON_S
const LECTURA_INSTANTANEA_MS = 1000;
const PAUSA_VACIA_MIN_MS = 250;
// Y traigan lo que traigan, tantas lecturas instantaneas en un minuto no son de un relevo honesto: admite 60 depositos por
// minuto y por buzon. Desde ahi, una por segundo.
const LECTURAS_RAPIDAS_MAX = 60;
const PAUSA_RITMO_MS = 1000;
// cada cuanto se repiten el registro y el respaldo aunque nada haya cambiado: el relevo pudo perder sus archivos
const RENOVAR_REGISTRO_MS = 24 * 60 * MIN;
// de un fallo de `preparar`, deja pasar solo el de la lista: con el registro basta para leer el buzon
const salvoLista = (e: unknown): void => {
  if (!(e instanceof ErrorLista)) throw e;
};
/** lo que el agente espera a que un cliente reciba la respuesta de una operacion de un solo pedido antes de cortarle la conexion */
export const PLAZO_RESPUESTA_MS = 5000;
// rechazos de `entregar` que se anotan por minuto: quien insiste no llena el registro
const MAX_RECHAZOS_ENTREGA_MIN = 60;

export const MENSAJE_BLOQUEADA =
  'La bóveda está bloqueada. Pídele a la persona que corra en su terminal: santo desbloquear';
export const mensajeFaltaPermiso = (alias: string) =>
  `Falta permiso para «${alias}». Pídele a la persona que corra en su terminal: santo permitir ${alias} 2h`;
const PEDIDO_INVALIDO = 'Pedido inválido';
const noExistePrograma = (alias: string) => `No hay ninguna credencial de programa con el alias «${alias}».`;
const SIN_POLITICA = (alias: string) => `La credencial «${alias}» no lleva política: solo las de ssh, mysql y http.`;
const yaExiste = (alias: string) => `Ya existe una credencial con el alias «${alias}». Quítala primero con: santo quitar ${alias}`;
const CAJA_NO_ABRE = 'La caja de programas no se pudo abrir.';
const CAJA_NO_ABRE_PERSONA = `${CAJA_NO_ABRE} No se cambió nada; revisa los archivos programas.syp y programas.llave en la carpeta de estado del agente.`;
const CAJA_NO_COMPRUEBA =
  'La caja de programas no está disponible; no se puede comprobar el alias. No se guardó nada; revisa los archivos programas.syp y programas.llave en la carpeta de estado del agente.';
const CAJA_NO_GUARDA = 'No se pudo guardar la caja de programas.';
/** lo que `lista` y el telefono muestran como destino de una credencial de programa */
export const DESTINO_PROGRAMA = 'programas de este usuario';
const DESTINO_ROTAR = 'valor nuevo: reemplaza al anterior';
const FRASE_MALA = 'La frase no abre la bóveda.';
const FRASE_CORTA = `La frase debe tener al menos ${FRASE_MIN} caracteres.`;
// por encima de esto se pausa la lectura del uso hasta que el cliente drene
const TOPE_PENDIENTE_SOCKET = 1024 * 1024;

const demasiados = (s: number) => `Demasiados intentos con la frase. Espera ${s} s y vuelve a intentarlo.`;
const SIN_BOVEDA = 'Todavía no hay bóveda. Créala en tu terminal con: santo iniciar';
const noExiste = (alias: string) =>
  `No hay ninguna credencial con el alias «${alias}». Mira las disponibles con: santo lista`;
export const EMPAREJAR_VENCIDA = 'La sesión de emparejar venció; no se emparejó nada. Vuelve a correr: santo emparejar';
export const CODIGO_NO_COINCIDE = 'El código no coincide; no se emparejó nada.';
export const AVISO_MAC_MALA =
  'Llegó un mensaje de emparejar que no corresponde a este enlace y se descartó. Si no lo mandó tu teléfono, alguien más tiene el enlace: escribe solo el código que veas en tu teléfono.';
// al emparejar; lo que no esta aqui lo dice `motivoRelevo`
const RELEVO_DICE_NO: ReadonlyMap<string | undefined, string> = new Map([
  ['cupo', 'El relevo no tiene lugar para otra conexión en este momento; no se emparejó nada. Espera unos minutos y vuelve a intentar. Si sigue igual, avísale a quien administra el relevo.'],
  ['sin-respaldo', 'El relevo no reconoció a este teléfono; no se emparejó nada. Vuelve a correr: santo emparejar'],
  ['no-existe', 'El teléfono ya no estaba esperando; no se emparejó nada. Vuelve a correr: santo emparejar'],
]);
function mensajeRelevo(e: ErrorRelevo, relevo: string): string {
  if (e.estado === 0) return `No se pudo hablar con el relevo (${relevo}); no se emparejó nada. Revisa que el servicio del relevo esté corriendo y vuelve a intentar.`;
  const { paso, hacer } = motivoRelevo(e);
  return RELEVO_DICE_NO.get(e.codigo) ?? `${conMayuscula(paso)}; no se emparejó nada. ${hacer}`;
}
// pausas antes de repetir la entrega de la llave a un telefono nuevo, cuando no se sabe si la primera llego
const PAUSAS_ENTREGA_MS = [300, 1000] as const;
const TELEFONOS_ILEGIBLE =
  'No se pudo leer la lista de teléfonos conectados; no se emparejó nada. Quien administra este servidor tiene que revisar el archivo telefonos.json.';
const DEMASIADAS_SESIONES = 'Hay demasiadas sesiones de emparejar abiertas; termina o cancela las otras primero.';
const telNoExiste = (id: string) => `No hay ningún teléfono con el identificador «${id}». Míralos con: santo dispositivos`;
export { ESPERANDO_TELEFONO };
const BLOQUEADA_A_MITAD = 'La bóveda se bloqueó mientras se abría; vuelve a intentar.';
export const PEDI_APROBACION = 'Pedí aprobación en tu teléfono; vuelve a intentar.';
export const mensajeRechazada = (alias: string) => `Rechazaste el uso de «${alias}» en el teléfono.`;
const PAUSA_TEXTO = 'Se rechazaron 3 solicitudes seguidas en el teléfono; no se piden más por 10 minutos.';
const FRENO_PENDIENTES = 'Ya hay 3 solicitudes esperando respuesta en tu teléfono; respóndelas primero.';
const frenoAlias = (alias: string) =>
  alias ? `Se acaba de pedir «${alias}» al teléfono; espera 20 s y vuelve a intentar.` : 'Se acaba de pedir abrir la bóveda al teléfono; espera 20 s y vuelve a intentar.';
// con `siempre`: cada uso necesita su huella, no hay permiso que dar en la terminal
const pideSiempre = (alias: string) => `«${alias}» pide siempre al teléfono: cada uso necesita su propia huella.`;
const sinTelefonoSiempre = (alias: string) => `${pideSiempre(alias)} No hay teléfono emparejado; empareja uno con: santo emparejar`;
const respaldoUso = (alias: string, bloqueada: boolean) =>
  bloqueada
    ? `Pídele a la persona que corra en su terminal: santo desbloquear --frase y luego santo permitir ${alias} 2h`
    : `Pídele a la persona que corra en su terminal: santo permitir ${alias} 2h`;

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
// misma regla que sistemaValido: https sin usuario, sin espacios ni caracteres enganosos
const zInicioWeb = zTexto.refine((x) => {
  if (!x.startsWith('https://') || /\s/.test(x) || tieneEnganosos(x)) return false;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname !== '';
  } catch {
    return false;
  }
});
const zPlantillaWeb = z.strictObject({ inicio: zInicioWeb, usuario: zTexto });
const zSecreto = z.string().min(1).max(512 * 1024);
const zEntrada = z.discriminatedUnion('tipo', [
  z.strictObject({ alias: zAlias, tipo: z.literal('ssh'), secreto: zSecreto, plantilla: zPlantillaSsh }),
  z.strictObject({ alias: zAlias, tipo: z.literal('mysql'), secreto: zSecreto, plantilla: zPlantillaMysql }),
  z.strictObject({ alias: zAlias, tipo: z.literal('http'), secreto: zSecreto, plantilla: zPlantillaHttp }),
  z.strictObject({ alias: zAlias, tipo: z.literal('web'), secreto: zSecreto, plantilla: zPlantillaWeb }),
]);
// credencial de programa: alias mas estricto (el que validan las librerias) y sin plantilla
const zAliasPrograma = z.string().regex(ALIAS_PROGRAMA);
// el valor se mide en bytes: en base64 tiene que caber en la linea de respuesta que leen las librerias
const zValorPrograma = zSecreto.refine((x) => Buffer.byteLength(x, 'utf8') <= 512 * 1024);
const zPrograma = z.strictObject({ alias: zAliasPrograma, tipo: z.literal('programa'), secreto: zValorPrograma });
const zUso = z.enum(['ssh', 'ssh-envoltura', 'mysql', 'mysqldump', 'http']);
// nombre que la persona le da al telefono: sin controles ni marcas de direccion
const zNombre = z
  .string()
  .min(1)
  .max(64)
  .refine((x) => !tieneEnganosos(x) && x.trim() !== '');

const zPedido = z.discriminatedUnion('op', [
  z.object({ op: z.literal('estado') }),
  z.object({ op: z.literal('lista') }),
  z.object({ op: z.literal('registro'), ultimos: z.number().int().min(1).max(100_000) }),
  z.object({ op: z.literal('bloquear') }),
  z.object({ op: z.literal('iniciar'), frase: zFrase }),
  // sin frase: lo aprueba el telefono
  z.object({ op: z.literal('desbloquear'), frase: zFrase.optional() }),
  z.object({ op: z.literal('agregar'), frase: zFrase.optional(), entrada: z.union([zEntrada, zPrograma]) }),
  z.object({ op: z.literal('rotar'), frase: zFrase.optional(), alias: zAlias, secreto: zValorPrograma }),
  z.object({ op: z.literal('pausar'), alias: zAlias }),
  z.object({ op: z.literal('reanudar'), frase: zFrase, alias: zAlias }),
  // el alias se mira despues: uno con forma invalida responde no-existe, igual que uno que no esta
  z.object({ op: z.literal('entregar'), alias: z.string().max(256) }),
  z.object({
    op: z.literal('generar'),
    tipo: z.literal('mysql'),
    admin: zAlias,
    nuevo: zAlias.optional(),
    usuario: z.string().min(1).max(64),
    base: z.string().min(1).max(64),
    soloLectura: z.boolean(),
    origen: z.enum(['cli', 'mcp']),
  }),
  z.object({ op: z.literal('quitar'), frase: zFrase, alias: zAlias }),
  z.object({ op: z.literal('permitir'), frase: zFrase, alias: zAlias, minutos: z.number().optional() }),
  z.object({ op: z.literal('revocar'), alias: zAlias }),
  // horario y tope los valida validarPolitica (con su mensaje); `quitar` va solo
  z.object({
    op: z.literal('politica'),
    alias: zAlias,
    frase: zFrase.optional(),
    cambio: z
      .strictObject({
        horario: z.unknown().optional(),
        tope: z.number().nullable().optional(),
        siempre: z.boolean().optional(),
        quitar: z.literal(true).optional(),
      })
      .refine((c) => c.quitar === undefined || Object.keys(c).length === 1),
  }),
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
type PedidoGenerar = Extract<PedidoValido, { op: 'generar' }>;
type PedidoEntregar = Extract<PedidoValido, { op: 'entregar' }>;
type PedidoPolitica = { op: 'politica'; alias: string; cambio: CambioPolitica; frase?: string };
type AccionPrograma = 'agregar' | 'rotar' | 'pausar' | 'reanudar';
// lo que queda en memoria mientras el telefono aprueba un agregar o un rotar de programa
type DatosPrograma = { programa: 'agregar' | 'rotar'; alias: string; secreto: string };
type PedidoTelefono = { op: 'desbloquear' } | { op: 'agregar'; entrada: Entrada } | PedidoGenerar | ({ op: 'programa' } & DatosPrograma) | PedidoPolitica;
// lo que se le pide al telefono para un uso
// motivo 'horario': la politica lo rechazo (se anota asi y nunca se pregunta al telefono)
// pedir 'tope': con permiso, la credencial llego a su tope de usos por hora (usos: los contados en la ventana)
type Chequeo =
  | { listo: EntradaMem; vence: number }
  | { pedir: 'desbloquear' | 'permiso'; mem?: EntradaMem }
  | { pedir: 'uso'; mem: EntradaMem }
  | { pedir: 'tope'; mem: EntradaMem; tope: number; usos: number }
  | { error: string; mem?: EntradaMem; motivo?: 'horario' };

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
  /** `anunciando`: el relevo todavia no la conoce, y el enlace no ha salido */
  estado: 'anunciando' | 'esperando' | 'codigo' | 'entregando' | 'cerrada';
  mensaje: MensajeEmparejar | null;
  codigo: string | null;
  timer: NodeJS.Timeout | undefined;
};

// ---- utilidades ----

// La politica que queda al aplicar el cambio a la de antes: null (o siempre: false) quita esa regla, ausente la deja.
// Valida y normaliza (lanza ErrorPolitica).
function conCambio(antes: Politica, c: CambioPolitica): Politica {
  if (c.quitar) return {};
  const n: Record<string, unknown> = { ...antes };
  if (c.horario !== undefined) {
    if (c.horario === null) delete n.horario;
    else n.horario = c.horario;
  }
  if (c.tope !== undefined) {
    if (c.tope === null) delete n.tope;
    else n.tope = c.tope;
  }
  if (c.siempre !== undefined) {
    if (c.siempre) n.siempre = true;
    else delete n.siempre;
  }
  return validarPolitica(n);
}

// validarPolitica normaliza (dias ordenados, claves en orden fijo): dos iguales dan el mismo JSON
const mismaPolitica = (a: Politica, b: Politica): boolean => JSON.stringify(validarPolitica(a)) === JSON.stringify(validarPolitica(b));

// En memoria el secreto vive como bytes para poder ponerlo en cero al bloquear.
type EntradaMem = { alias: string; tipo: Tipo; plantilla: Entrada['plantilla']; secreto: Uint8Array; politica?: Politica };

const cod = new TextEncoder();
const dec = new TextDecoder();
const ok = (datos?: unknown): Respuesta =>
  datos === undefined ? { t: 'respuesta', ok: true } : { t: 'respuesta', ok: true, datos };
const falla = (mensaje: string, motivo?: string): Respuesta =>
  motivo === undefined ? { t: 'respuesta', ok: false, mensaje } : { t: 'respuesta', ok: false, mensaje, motivo };

/** `cli@<maquina>`, `mcp@<maquina>` o `puerta@<maquina>` (11.5, 13.2): sin controles y dentro de los 255 bytes. */
function quienPide(origen: 'cli' | 'mcp' | 'puerta'): string {
  let m = hostname().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 200);
  if (m === '') m = 'local';
  return `${origen}@${m}`;
}

function recortar(t: string, n: number): string {
  const c = [...t];
  return c.length <= n ? t : c.slice(0, n - 1).join('') + '…';
}

// Como recortar, pero midiendo el largo como lo mide la app (unidades UTF-16) y sin partir un caracter.
function recortarParaTelefono(t: string, n: number): string {
  if (t.length <= n) return t;
  let r = '';
  for (const ch of t) {
    if (r.length + ch.length > n - 1) break;
    r += ch;
  }
  return r + '…';
}

const TIPO_DE_USO: Record<UsoTipo, Tipo> = {
  ssh: 'ssh',
  'ssh-envoltura': 'ssh',
  mysql: 'mysql',
  mysqldump: 'mysql',
  http: 'http',
};

// Lo que el tachador busca en la salida: la copia del secreto y, en una web, la clave y la semilla sueltas.
function secretosParaTachar(e: EntradaMem): Uint8Array[] {
  if (e.tipo !== 'web') return [e.secreto.slice()];
  try {
    const j = JSON.parse(dec.decode(e.secreto)) as { clave?: unknown; totp?: unknown };
    const sueltos = [j.clave, j.totp].filter((x): x is string => typeof x === 'string' && x !== '').map((x) => cod.encode(x));
    if (sueltos.length > 0) return sueltos;
  } catch {
    // no es JSON: se tacha entero
  }
  return [e.secreto.slice()];
}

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
  if (e.tipo === 'web') return (e.plantilla as Extract<Entrada, { tipo: 'web' }>['plantilla']).inicio;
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
  // hasta donde se proceso el buzon, en su epoca: lo que el relevo vuelve a entregar no se procesa dos veces
  private leido: { epoca: string; hasta: number } | null = null;
  // el relevo rechazo el ultimo acuse: si rechaza tambien el siguiente, sea cual sea, se espera antes de leer otra vez
  private acuseRechazado = false;
  // cuando toco el ultimo registro diario, y el ultimo fallo del relevo que se escribio (no se repite el mismo)
  private renovado: number | undefined;
  private falloRelevo = '';
  // lo mismo para la lista de telefonos, aparte: que se pueda leer el buzon no dice que el relevo la tomo
  private falloLista = '';
  private fueraDeLista = '';
  private readonly sondeo: NonNullable<OpcionesAgente['sondeo']>;
  // aprobaciones del telefono (11.5 a 11.8)
  private readonly aprob: Aprobaciones;
  private readonly esperaMs: number;
  private readonly fetchCpanel: typeof fetch | undefined;
  private nTelefonos = 0;
  private cerrando = false;
  private estadoProgramado = false;
  // sube en cada bloqueo: lo que se abre o guarda tras un await comprueba que no hubo un bloqueo en el medio
  private generacion = 0;
  // las aprobaciones de desbloqueo que ya corrieron un uso con `siempre` (una huella, un uso); debil: muere con ella
  private readonly huellasUsadas = new WeakSet<object>();
  private readonly antesDeAbrirConTelefono: (() => Promise<void>) | undefined;
  // autoridad de la puerta (13.1, 13.2); sus eventos van a quien se suscriba con alEventoPuerta
  private readonly puerta: Autoridad;
  private readonly oyentesPuerta = new Set<(e: EventoPuerta) => void>();
  // generacion de cada lectura de la puerta: guardar no escribe si hubo un bloqueo desde esa lectura
  private readonly generacionLeida = new WeakMap<Contenido, number>();
  // el socket propio de la puerta (13.7): entradas, altas y vales
  private readonly servicioPuerta: ServicioPuerta;
  // el panel del dueño (13.3): operaciones y avisos por los buzones del relevo
  private readonly panel: Panel;
  // la caja de programas (seccion 15): abierta desde que arranca, aunque la boveda este bloqueada
  private readonly caja: CajaProgramas;
  // Entregas de cada alias en su minuto en curso (15.5). No es un freno: la primera se anota al momento y las
  // demas se cuentan en `extra` hasta que se escribe su resumen. Solo hay alias que existen en la caja.
  private readonly entregas = new Map<string, { desde: number; extra: number; ultima: number }>();
  // rechazos anotados en el minuto en curso
  private rechazosEntrega = { desde: 0, n: 0 };
  // Copia de los horarios (alias -> franja) para la boveda bloqueada: se lee al arrancar y se reescribe en cada
  // desbloqueo y cambio de entradas. null (sin copia o ilegible): bloqueada se pide desbloquear, como sin horario.
  private horariosCopia: Map<string, Horario> | null = null;

  // Usos aceptados por alias en la ultima hora, para el tope (solo en memoria; bloquear no lo toca).
  private readonly usos = new ContadorUsos(() => this.ahora());

  constructor(o: OpcionesAgente) {
    this.r = o.rutas;
    this.caja = new CajaProgramas(
      this.r.programas ?? join(dirname(this.r.boveda), 'programas.syp'),
      this.r.llaveProgramas ?? join(dirname(this.r.boveda), 'programas.llave'),
    );
    this.cargarIntentos();
    this.reloj = o.reloj ?? Date.now;
    this.ejecutores = o.ejecutores;
    this.tachar = o.tachar ?? crearTachador;
    this.esperaMs = o.esperaAprobacionMs ?? ESPERA_APROBACION_MS;
    this.fetchCpanel = o.fetch;
    this.antesDeAbrirConTelefono = o.antesDeAbrirConTelefono;
    this.sondeo = o.sondeo ?? { reloj: () => performance.now(), dormir };
    this.puerta = new Autoridad({
      reloj: () => this.ahora(),
      rutaCortadas: this.r.cortadas ?? join(dirname(this.r.boveda), 'cortadas.json'),
      emitir: (e) => {
        for (const f of this.oyentesPuerta) f(e);
      },
      leer: () => this.leerParaPuerta(),
      guardar: (c, leido) => this.guardarParaPuerta(c, leido),
    });
    this.aprob = new Aprobaciones({
      reloj: () => this.ahora(),
      relevo: () => this.relevo(),
      telefonos: () => this.telefonos(),
      guardarContador: (id, n) => this.guardarContador(id, n),
      actuar: (v, tel, ktel) => this.actuar(v, tel, ktel),
      anotar: (f) => this.anotarAprobacion(f),
      alCambiar: () => {
        this.asegurarEscucha();
        this.soltarEscucha();
      },
      avisar: (m) => console.error('agente:', m),
      generacion: () => this.generacion,
    });
    this.servicioPuerta = new ServicioPuerta({
      reloj: () => this.ahora(),
      abierta: () => {
        this.revisar();
        return this.entradas !== null && this.dk !== null;
      },
      autoridad: this.puerta,
      rutaFirma: this.r.firmaPuerta ?? join(dirname(this.r.boveda), 'firma-puerta.json'),
      agente: async () => {
        const { disp } = await this.relevo();
        return { pkAgente: disp.pkAgente, parAgente: disp.parAgente };
      },
      solicitar: (p, esperaMs) => this.solicitarPuerta({ ...p, quien: quienPide('puerta'), ...(esperaMs !== undefined ? { esperaMs } : {}) }),
      pedirDesbloqueo: () => this.pedirDesbloqueoPuerta(),
      credencialWeb: (alias) => this.credencialWeb(alias),
      guardarContador: (id, n) => this.enSerie(() => this.puerta.guardarContador(id, n)),
      anotar: (f) => this.anotarSeguro(f),
      usado: () => {
        if (this.entradas) this.ultimoUso = this.ahora();
      },
      avisar: (a) => this.panel.aviso(a),
      alCambiarEscucha: () => {
        // con la puerta escuchando y telefonos emparejados se escucha el buzon aunque la boveda este bloqueada (13.3)
        this.telefonos();
        this.asegurarEscucha();
        this.soltarEscucha();
      },
      ...(o.esperaRegistroMs !== undefined ? { esperaRegistroMs: o.esperaRegistroMs } : {}),
    });
    // lo que la autoridad avisa (config, cortar, bloqueada) llega a la puerta por su flujo de eventos
    this.alEventoPuerta((e) => {
      this.servicioPuerta.emitir(e);
    });
    this.panel = new Panel({
      reloj: () => this.ahora(),
      relevo: () => this.relevo(),
      telefonos: () => this.telefonos(),
      verificar: (j) => this.aprob.panel(j),
      abierta: () => {
        this.revisar();
        return this.entradas !== null && this.dk !== null;
      },
      autoridad: this.puerta,
      puerta: this.servicioPuerta,
      // lo pedido desde el panel espera lo que dice el telefono (la solicitud vive 5 minutos)
      solicitar: (p) => this.solicitarPuerta({ ...p, esperaMs: VIGENCIA_LOCAL_MS }),
      agregarWeb: (entrada, quien) => this.agregarWebDelPanel(entrada, quien),
      anotar: (f) => this.anotarAprobacion(f),
    });
  }

  async escuchar(): Promise<void> {
    const ruta = this.r.socket;
    // nunca lanza: si no abre, `entregar` responde no-disponible y lo demas sigue
    await this.caja.abrir();
    if (!this.caja.disponible) console.error('agente: la caja de programas no se pudo abrir; no se entrega ninguna credencial de programa');
    // nunca lanza: sin copia valida, la boveda bloqueada se porta como siempre
    this.horariosCopia = await leerHorarios(this.rutaHorarios());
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
    // la segunda escucha: el socket de la puerta, con su propia tabla de operaciones
    if (this.r.socketPuerta !== undefined) {
      try {
        await this.servicioPuerta.escuchar(this.r.socketPuerta);
      } catch (e) {
        await new Promise<void>((res) => srv.close(() => res()));
        throw e;
      }
    }
    this.servidor = srv;
    // la cuenta de telefonos nace en 0: sin leerla, tras un reinicio con la boveda bloqueada el buzon no se escucharia
    this.telefonos();
    this.temporizador = setInterval(() => {
      this.revisar();
      void this.alDiaConRelevo();
      // la prueba diaria de la entrada de cada sistema (13.3)
      void this.revisarSaludPuerta().catch(() => undefined);
    }, REVISION_MS);
    this.temporizador.unref();
    // tambien con la boveda cerrada; no se espera: sin relevo el agente arranca igual
    void this.alDiaConRelevo();
  }

  async cerrar(): Promise<void> {
    this.cerrando = true;
    this.aprob.cerrar();
    if (this.temporizador) clearInterval(this.temporizador);
    this.temporizador = undefined;
    for (const ses of [...this.sesiones.values()]) this.cerrarSesion(ses);
    this.escucha?.abort();
    this.escucha = undefined;
    this.abortarUsos();
    for (const s of this.conexiones) s.destroy();
    await this.servicioPuerta.cerrar();
    const srv = this.servidor;
    this.servidor = undefined;
    if (srv) await new Promise<void>((res) => srv.close(() => res()));
    this.bloquear();
    this.vaciarEntregas(true);
    this.caja.cerrar();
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
        this.avisarEstado();
      }
    }
    this.cortarFueraDeHorario();
    this.aprob.vencer();
    this.vaciarEntregas(false);
    for (const ses of [...this.sesiones.values()]) {
      if (t > ses.vence && ses.estado !== 'anunciando' && ses.estado !== 'entregando') this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
    }
  }

  // Aborta los usos en curso de un alias, o todos si no se dice.
  private abortarUsos(alias?: string): void {
    for (const [ac, a] of this.enCurso) if (alias === undefined || a === alias) ac.abort();
  }

  // ---- horario por credencial ----

  private rutaHorarios(): string {
    return this.r.horarios ?? join(dirname(this.r.boveda), 'horarios.json');
  }

  // El horario de un alias: el de memoria con la boveda abierta, el de la copia con ella bloqueada.
  private horarioDe(alias: string): Horario | undefined {
    if (this.entradas) return this.entradas.find((e) => e.alias === alias)?.politica?.horario;
    return this.horariosCopia?.get(alias);
  }

  // Si el alias tiene horario y la hora del agente cae fuera, el texto del rechazo; si no, null. `preguntado`: el
  // rechazo llega tras una aprobacion del telefono, y el texto no dice que no se le pidio nada.
  private fueraDeHorario(alias: string, preguntado = false): string | null {
    const h = this.horarioDe(alias);
    return h && !dentroDeHorario(h, new Date(this.ahora())) ? mensajeFueraDeHorario(alias, h, preguntado) : null;
  }

  // Corta los usos en curso cuya credencial tiene horario y la hora ya cae fuera (fin de franja, salto de reloj o
  // una politica nueva). Con la boveda bloqueada no hay usos en curso: bloquear los aborta todos.
  private cortarFueraDeHorario(): void {
    if (!this.entradas) return;
    for (const [ac, alias] of this.enCurso) if (this.fueraDeHorario(alias) !== null) ac.abort();
  }

  // Reescribe la copia de los horarios con las entradas leidas de la boveda (el disco manda). La de memoria cambia
  // siempre; un fallo al escribir el archivo se avisa y no tumba la operacion (tras un reinicio no habria copia o
  // quedaria la anterior: con la boveda abierta manda la de la boveda).
  private async copiarHorarios(entradas: readonly Entrada[]): Promise<void> {
    this.horariosCopia = horariosDe(entradas);
    try {
      await guardarHorarios(this.rutaHorarios(), entradas);
    } catch (e) {
      console.error('agente: no se pudo guardar la copia de los horarios:', e instanceof Error ? e.message : String(e));
    }
  }

  private bloquear(): void {
    const cambia = this.entradas !== null || this.permisos.size > 0;
    this.generacion++;
    // un bloqueo no se deshace aprobando una solicitud vieja
    this.aprob.cancelarTodas();
    this.abortarUsos();
    if (this.entradas) for (const e of this.entradas) e.secreto.fill(0);
    this.entradas = null;
    this.dk?.fill(0);
    this.dk = null;
    this.permisos.clear();
    const habiaJornada = this.puerta.jornada().length > 0;
    this.puerta.alBloquear();
    if (cambia || habiaJornada) {
      this.avisarEstado();
      this.soltarEscucha();
    }
  }

  private aMemoria(e: Entrada): EntradaMem {
    const m: EntradaMem = { alias: e.alias, tipo: e.tipo, plantilla: structuredClone(e.plantilla), secreto: cod.encode(e.secreto) };
    if (e.tipo !== 'web' && e.politica !== undefined) m.politica = structuredClone(e.politica);
    return m;
  }

  // Ejecuta las operaciones con frase de una en una: evita escrituras cruzadas de la boveda.
  private enSerie<T>(f: () => Promise<T>): Promise<T> {
    const p = this.serieActual.then(f, f);
    this.serieActual = p.catch(() => undefined);
    return p;
  }

  // Intentos fallidos de frase: sobreviven a un reinicio (si no, reiniciar el agente borraria el freno).
  // No lleva secretos; escritura atomica (temporal + rename).
  private rutaIntentos(): string {
    return join(dirname(this.r.boveda), 'intentos-frase.json');
  }

  private cargarIntentos(): void {
    try {
      const j = JSON.parse(readFileSync(this.rutaIntentos(), 'utf8')) as { fallos?: unknown; hasta?: unknown };
      if (Number.isInteger(j.fallos) && (j.fallos as number) > 0 && typeof j.hasta === 'number' && Number.isFinite(j.hasta)) {
        this.fallosFrase = Math.min(j.fallos as number, 64);
        this.fraseEsperaHasta = j.hasta;
      }
    } catch {
      // sin archivo o ilegible: contador en cero
    }
  }

  private async guardarIntentos(): Promise<void> {
    try {
      if (this.fallosFrase === 0) {
        unlinkSync(this.rutaIntentos());
        return;
      }
      await escribirAtomico600(this.rutaIntentos(), cod.encode(JSON.stringify({ fallos: this.fallosFrase, hasta: this.fraseEsperaHasta }) + '\n'));
    } catch {
      // el freno en memoria sigue valiendo aunque el disco falle
    }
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
      if (this.fallosFrase !== 0) {
        this.fallosFrase = 0;
        this.fraseEsperaHasta = 0;
        await this.guardarIntentos();
      }
      this.fraseEsperaHasta = 0;
      return { dk, contenido };
    } catch (e) {
      if (!(e instanceof ErrorFrase)) return 'No se pudo leer la bóveda.';
      this.fallosFrase++;
      const demora = Math.min(DEMORA_FRASE_BASE_MS * 2 ** (this.fallosFrase - 1), DEMORA_FRASE_MAX_MS);
      this.fraseEsperaHasta = this.ahora() + demora;
      await this.guardarIntentos();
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
    let conTelefono = false;
    try {
      for await (const m of lineas(s)) {
        // esperando al telefono: se sigue leyendo solo para notar si el cliente se va
        if (conTelefono) continue;
        if (ses) {
          // el codigo solo vale por la conexion que presento la frase (11.4)
          this.codigoRecibido(ses, m);
          continue;
        }
        if (!uso) {
          const p = zPedido.safeParse(m);
          if (!p.success) {
            if ((m as { t?: unknown } | null)?.t === 'codigo') this.anotarCodigoAjeno();
            return await responder(s, falla(PEDIDO_INVALIDO), true);
          }
          if (p.data.op === 'emparejar') {
            ses = await this.empezarEmparejar(s, p.data);
            if (!ses) return;
            continue;
          }
          if (p.data.op === 'entregar') return await responder(s, this.entregar(p.data.alias), true);
          // agregar o rotar una credencial de programa sin frase: lo aprueba el telefono
          if ((p.data.op === 'rotar' || (p.data.op === 'agregar' && p.data.entrada.tipo === 'programa')) && p.data.frase === undefined) {
            const d: DatosPrograma =
              p.data.op === 'rotar'
                ? { programa: 'rotar', alias: p.data.alias, secreto: p.data.secreto }
                : { programa: 'agregar', alias: p.data.entrada.alias, secreto: p.data.entrada.secreto };
            this.pedirAlTelefono(s, { op: 'programa', ...d });
            conTelefono = true;
            continue;
          }
          if ((p.data.op === 'desbloquear' || p.data.op === 'agregar') && p.data.frase === undefined) {
            this.pedirAlTelefono(s, p.data.op === 'agregar' ? { op: 'agregar', entrada: p.data.entrada as Entrada } : { op: 'desbloquear' });
            conTelefono = true;
            continue;
          }
          if (p.data.op === 'politica' && p.data.frase === undefined) {
            this.pedirAlTelefono(s, p.data as PedidoPolitica);
            conTelefono = true;
            continue;
          }
          if (p.data.op === 'generar') {
            this.pedirAlTelefono(s, p.data);
            conTelefono = true;
            continue;
          }
          if (p.data.op !== 'usar') return await responder(s, await this.operar(p.data as Exclude<PedidoValido, PedidoUsar | PedidoEmparejar | PedidoGenerar | PedidoEntregar>), true);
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
      if (e instanceof SyntaxError) await responder(s, falla(PEDIDO_INVALIDO), true);
    } finally {
      // si el cliente cierra su lado a mitad de un uso, se da por ido y el uso se aborta
      s.destroy();
    }
  }

  private async operar(p: Exclude<PedidoValido, PedidoUsar | PedidoEmparejar | PedidoGenerar | PedidoEntregar>): Promise<Respuesta> {
    this.revisar();
    switch (p.op) {
      case 'estado': {
        const pausa = this.aprob.enPausaHasta();
        return ok({ ...this.estado(), telefonos: this.telefonos().length, pausaHasta: pausa === null ? null : new Date(pausa).toISOString(), puerta: this.resumenPuerta() });
      }
      case 'lista':
        if (!this.entradas) return falla(MENSAJE_BLOQUEADA);
        return ok([
          ...this.entradas.map((e) => ({
            alias: e.alias,
            tipo: e.tipo,
            destino: destino(e),
            vence: this.venceIso(e.alias),
            politica: e.politica ?? null,
          })),
          // las de programa no llevan permiso ni politica: se entregan siempre, salvo en pausa
          ...this.caja.lista().map((x) => ({ alias: x.alias, tipo: 'programa', destino: DESTINO_PROGRAMA, vence: null, pausada: x.pausada, politica: null })),
        ]);
      case 'registro':
        // lo contado y aun sin escribir (15.5) sale antes de leer
        this.vaciarEntregas(true);
        try {
          return ok(leerRegistro(this.r.registro, p.ultimos));
        } catch {
          return falla('No se pudo leer el registro.');
        }
      case 'bloquear':
        this.bloquear();
        return ok();
      case 'revocar':
        if (this.permisos.delete(p.alias)) this.avisarEstado();
        this.abortarUsos(p.alias);
        return ok();
      case 'iniciar':
        return this.enSerie(() => this.iniciar(p.frase));
      case 'desbloquear':
        return this.enSerie(() => this.desbloquear(p.frase!));
      case 'agregar': {
        const e = p.entrada;
        if (e.tipo === 'programa') return this.enSerie(() => this.programaConFrase(p.frase!, 'agregar', e.alias, e.secreto));
        return this.enSerie(() => this.agregar(p.frase!, e as Entrada));
      }
      case 'rotar':
        return this.enSerie(() => this.programaConFrase(p.frase!, 'rotar', p.alias, p.secreto));
      case 'reanudar':
        return this.enSerie(() => this.programaConFrase(p.frase, 'reanudar', p.alias));
      case 'pausar':
        // sin frase: cerrar siempre es facil
        return this.enSerie(() => this.aplicarPrograma('pausar', p.alias, undefined, false));
      case 'quitar':
        return this.enSerie(() => this.quitar(p.frase, p.alias));
      case 'permitir':
        return this.enSerie(() => this.permitir(p.frase, p.alias, p.minutos));
      case 'dispositivos':
        return this.enSerie(() => this.dispositivos(p.frase));
      case 'olvidar':
        return this.enSerie(() => this.olvidar(p.frase, p.id));
      case 'politica':
        // con frase (sin frase va al telefono desde atender)
        return this.enSerie(() => this.politica(p as PedidoPolitica, new AbortController().signal, () => {}));
    }
  }

  // Un permiso del telefono no vence por su cuenta (Infinity): vale hasta el bloqueo, que es su vencimiento.
  private venceIso(alias: string): string | null {
    const v = this.permisos.get(alias);
    if (v === undefined) return null;
    if (Number.isFinite(v)) return new Date(v).toISOString();
    const b = this.bloqueaA();
    return b === null ? null : new Date(b).toISOString();
  }

  private bloqueaA(): number | null {
    return this.entradas !== null ? Math.min(this.desbloqueadaEn + BLOQUEO_TOTAL_MS, this.ultimoUso + BLOQUEO_INACTIVO_MS) : null;
  }

  // Lo de la puerta que muestra `santo puerta`: solo el dominio publico y el conteo de la jornada (que `estado` ya daba
  // como lista de ids). `estado` no pide frase: no abre ni descifra la boveda, asi que no da nada de lo que guarda dentro.
  private resumenPuerta(): { conectada: boolean; dominio: string | null; jornada: number } {
    const e = this.estadoPuerta;
    return { conectada: e.conectada, dominio: e.dominio, jornada: this.puerta.jornada().length };
  }

  private estado() {
    const desbloqueada = this.entradas !== null;
    const b = this.bloqueaA();
    return {
      hayBoveda: existsSync(this.r.boveda),
      desbloqueada,
      bloqueaA: b === null ? null : new Date(b).toISOString(),
      permisos: [...this.permisos.keys()].map((alias) => ({
        alias,
        vence: this.venceIso(alias),
        politica: this.entradas?.find((e) => e.alias === alias)?.politica ?? null,
      })),
      jornada: this.puerta.jornada(),
      secretosCortos: (this.entradas ?? []).filter((e) => secretosParaTachar(e).some((x) => x.length < 8)).map((e) => e.alias),
      creada: this.creada(),
      // false: el archivo de la caja o su llave no se pudieron leer y ningun programa recibe su clave
      programasDisponible: this.caja.disponible,
      // cuantas hay (no cuales): `santo estado` recuerda que su valor si se entrega
      programas: this.caja.lista().length,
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
    const gen = this.generacion;
    await this.copiarHorarios(a.contenido.entradas);
    // un bloqueo mientras se escribia la copia: la boveda ya no esta abierta y no se dice que si
    if (gen !== this.generacion) return falla(BLOQUEADA_A_MITAD);
    this.refrescarTelefonos();
    return ok();
  }

  // Tras abrir la boveda: si hay telefonos, se escucha el buzon (bloquear y revocar) y se les avisa.
  private refrescarTelefonos(): void {
    this.telefonos();
    this.asegurarEscucha();
    this.avisarEstado();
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
  agregarAprobado(entrada: Entrada, generacion = this.generacion, reemplazarWeb = false): Promise<Respuesta> {
    return this.enSerie(async () => {
      this.revisar();
      if (!this.entradas || !this.dk || generacion !== this.generacion) return falla(MENSAJE_BLOQUEADA);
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
        // si se bloqueo mientras se leia, no se guarda en una boveda que la persona cerro
        if (generacion !== this.generacion) return falla(BLOQUEADA_A_MITAD);
        return await this.guardarNueva(dk, contenido, v.data as Entrada, reemplazarWeb);
      } finally {
        dk.fill(0);
      }
    });
  }

  // Agrega la entrada al contenido leido, guarda con DK y, si esta desbloqueada, la suma a memoria. Con `reemplazarWeb`
  // (lo aprobado lo decia) una credencial web del mismo alias que ningun sistema usa se reemplaza; se vuelve a mirar aqui.
  private async guardarNueva(dk: Uint8Array, c: Contenido, entrada: Entrada, reemplazarWeb = false): Promise<Respuesta> {
    // un alias no se repite entre la boveda y la caja de programas; sin la caja a la vista no se puede saber
    if (!this.caja.disponible) return falla(CAJA_NO_COMPRUEBA);
    if (this.caja.obtener(entrada.alias)) return falla(yaExiste(entrada.alias));
    const i = c.entradas.findIndex((e) => e.alias === entrada.alias);
    if (i >= 0) {
      const libre = reemplazarWeb && entrada.tipo === 'web' && c.entradas[i]!.tipo === 'web' && !(c.sistemas ?? []).some((x) => x.alias === entrada.alias);
      if (!libre) return falla(`Ya existe una credencial con el alias «${entrada.alias}». Quítala primero con: santo quitar ${entrada.alias}`);
      c.entradas.splice(i, 1);
    }
    c.entradas.push(entrada);
    try {
      await guardarConDk(this.r.boveda, dk, c);
    } catch {
      return falla('No se pudo guardar la bóveda.');
    }
    await this.copiarHorarios(c.entradas);
    if (this.entradas) {
      this.olvidarDeMemoria(entrada.alias);
      this.entradas.push(this.aMemoria(entrada));
      this.ultimoUso = this.ahora();
      this.permisos.delete(entrada.alias);
    }
    return ok();
  }

  // Saca de memoria una credencial (con su secreto en cero), si estaba.
  private olvidarDeMemoria(alias: string): void {
    if (!this.entradas) return;
    const j = this.entradas.findIndex((e) => e.alias === alias);
    if (j < 0) return;
    this.abortarUsos(alias);
    this.entradas[j]!.secreto.fill(0);
    this.entradas.splice(j, 1);
  }

  /**
   * Tras quitar un sistema (aprobado): quita su credencial web si ningun otro sistema la usa (Ruling 50). Corre dentro
   * de la serie de quien lo llama. Un fallo no deshace lo aprobado: la credencial queda y se puede reemplazar despues.
   */
  private async quitarWebSinUso(alias: string, generacion: number): Promise<void> {
    if (!this.dk || generacion !== this.generacion) return;
    const dk = this.dk.slice();
    try {
      const c = await abrirConDk(this.r.boveda, dk);
      if (generacion !== this.generacion) return;
      const i = c.entradas.findIndex((e) => e.alias === alias);
      if (i < 0 || c.entradas[i]!.tipo !== 'web' || (c.sistemas ?? []).some((x) => x.alias === alias)) return;
      c.entradas.splice(i, 1);
      await guardarConDk(this.r.boveda, dk, c);
      await this.copiarHorarios(c.entradas);
      this.usos.reiniciar(alias);
      if (this.permisos.delete(alias)) this.avisarEstado();
      this.olvidarDeMemoria(alias);
    } catch {
      console.error('agente: no se pudo quitar la credencial del sistema quitado');
    } finally {
      dk.fill(0);
    }
  }

  private async quitar(frase: string, alias: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, 'quitar');
    if (typeof a === 'string') return falla(a);
    try {
      const c = a.contenido;
      const i = c.entradas.findIndex((e) => e.alias === alias);
      if (i < 0) return await this.quitarPrograma(alias);
      // un sistema de la puerta que la usa quedaria sin clave (y su prueba diaria fallaria sin decir por que)
      if ((c.sistemas ?? []).some((x) => x.alias === alias))
        return falla(`La credencial «${alias}» la usa un sistema de la puerta. Quita o cambia ese sistema en el panel primero.`);
      c.entradas.splice(i, 1);
      try {
        await guardarConDk(this.r.boveda, a.dk, c);
      } catch {
        return falla('No se pudo guardar la bóveda.');
      }
      await this.copiarHorarios(c.entradas);
    } finally {
      a.dk.fill(0);
    }
    // otra credencial con el mismo alias no hereda los usos de esta
    this.usos.reiniciar(alias);
    if (this.permisos.delete(alias)) this.avisarEstado();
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

  // ---- credenciales de programa (seccion 15) ----

  /**
   * `entregar`: el valor de una credencial de programa. No pide permiso ni persona (D3) y no mira la boveda: un alias
   * que no existe y uno de otro tipo responden lo mismo. No cuenta como actividad de la boveda.
   */
  private entregar(alias: string): RespuestaEntrega {
    const t = this.ahora();
    const no = (error: Extract<RespuestaEntrega, { ok: false }>['error'], mensaje: string): RespuestaEntrega => {
      this.anotarRechazoEntrega(alias, error, t);
      return { ok: false, error, mensaje };
    };
    if (!this.caja.disponible) return no('no-disponible', CAJA_NO_ABRE);
    const p = ALIAS_PROGRAMA.test(alias) ? this.caja.obtener(alias) : undefined;
    if (!p) return no('no-existe', noExistePrograma(alias));
    if (p.pausada) return no('pausada', `La credencial «${alias}» está pausada.`);
    // Sin tope de entregas: un sitio PHP pide en cada peticion web, y a quien roba le basta una. En el registro, la
    // primera de cada alias y minuto va al momento (tambien la primera tras un arranque); las demas, en un resumen.
    let c = this.entregas.get(alias);
    if (c && (t - c.desde >= MIN || t < c.desde)) {
      this.resumirEntregas(alias, c);
      c = undefined;
    }
    if (c) {
      c.extra++;
      c.ultima = t;
    } else {
      this.entregas.set(alias, { desde: t, extra: 0, ultima: t });
      // nunca el valor: solo que se entrego. El PID y el UID de quien pide no se anotan: Node no da SO_PEERCRED
      this.anotarSeguro({ hora: new Date(t).toISOString(), alias, uso: 'entregar', destino: '-', codigo: null, origen: 'socket', resultado: 'ok' });
    }
    return { ok: true, valor: Buffer.from(p.valor).toString('base64') };
  }

  // La fila que resume las entregas contadas de un alias: cuantas mas hubo y la hora de la ultima.
  private resumirEntregas(alias: string, c: { extra: number; ultima: number }): void {
    if (c.extra === 0) return;
    this.anotarSeguro({ hora: new Date(c.ultima).toISOString(), alias, uso: 'entregar', destino: '-', codigo: null, origen: 'socket', resultado: 'ok', veces: c.extra });
    c.extra = 0;
  }

  // Escribe los resumenes de las ventanas ya cerradas y las olvida. Con `todas` (alguien lee el registro, o el
  // agente cierra) escribe tambien lo contado en las abiertas, que siguen contando desde cero.
  private vaciarEntregas(todas: boolean): void {
    const t = this.ahora();
    for (const [alias, c] of this.entregas) {
      const cerrada = t - c.desde >= MIN || t < c.desde;
      if (cerrada || todas) this.resumirEntregas(alias, c);
      if (cerrada) this.entregas.delete(alias);
    }
  }

  private anotarRechazoEntrega(alias: string, error: string, t: number): void {
    if (t - this.rechazosEntrega.desde >= MIN || t < this.rechazosEntrega.desde) this.rechazosEntrega = { desde: t, n: 0 };
    if (this.rechazosEntrega.n >= MAX_RECHAZOS_ENTREGA_MIN) return;
    this.rechazosEntrega.n++;
    // el alias lo escribe quien pide: uno con forma rara no llega al registro (ni a la terminal de quien lo lea)
    const visible = zAlias.safeParse(alias).success ? alias : '?';
    this.anotarSeguro({ hora: new Date(t).toISOString(), alias: visible, uso: 'entregar', destino: error, codigo: null, origen: 'socket', resultado: 'rechazado' });
  }

  // agregar, rotar o reanudar con la frase: la frase prueba que es la persona; la boveda no hace falta abierta
  private async programaConFrase(frase: string, accion: 'agregar' | 'rotar' | 'reanudar', alias: string, secreto?: string): Promise<Respuesta> {
    const a = await this.comprobarFrase(frase, accion);
    if (typeof a === 'string') return falla(a);
    a.dk.fill(0);
    return this.aplicarPrograma(accion, alias, secreto, a.contenido.entradas.some((e) => e.alias === alias));
  }

  // El cambio en la caja de programas, ya decidido que se puede. Corre dentro de la serie. `enBoveda`: el alias ya
  // lo usa una credencial de la boveda (solo importa al agregar).
  private async aplicarPrograma(accion: AccionPrograma, alias: string, secreto: string | undefined, enBoveda: boolean): Promise<Respuesta> {
    if (!this.caja.disponible) return falla(CAJA_NO_ABRE_PERSONA);
    try {
      let hecho: boolean;
      if (accion === 'agregar') {
        if (!ALIAS_PROGRAMA.test(alias) || secreto === undefined) return falla(PEDIDO_INVALIDO);
        if (enBoveda || !(await this.caja.agregar(alias, cod.encode(secreto), this.ahora()))) return falla(yaExiste(alias));
        hecho = true;
      } else if (accion === 'rotar') {
        if (secreto === undefined) return falla(PEDIDO_INVALIDO);
        hecho = await this.caja.rotar(alias, cod.encode(secreto), this.ahora());
      } else {
        hecho = await this.caja.pausar(alias, accion === 'pausar');
      }
      if (!hecho) return falla(noExistePrograma(alias));
    } catch {
      return falla(CAJA_NO_GUARDA);
    }
    this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias, uso: accion, destino: 'programa', codigo: null, origen: '-', resultado: 'ok' });
    return ok();
  }

  // quitar (la frase ya se comprobo) un alias que no esta en la boveda: si es de programa, sale de la caja
  private async quitarPrograma(alias: string): Promise<Respuesta> {
    try {
      if (!this.caja.disponible || !(await this.caja.quitar(alias))) return falla(noExiste(alias));
    } catch {
      return falla(CAJA_NO_GUARDA);
    }
    const contadas = this.entregas.get(alias);
    if (contadas) this.resumirEntregas(alias, contadas);
    this.entregas.delete(alias);
    this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias, uso: 'quitar', destino: 'programa', codigo: null, origen: '-', resultado: 'ok' });
    return ok();
  }

  // agregar o rotar sin frase: lo aprueba el telefono, con las mismas condiciones que agregar a la boveda (abierta
  // y con un telefono). La solicitud es de tipo `agregar`: el telefono muestra el alias, el tipo «programa» y el destino.
  private async programaConTelefono(d: DatosPrograma, senal: AbortSignal, avisar: () => void): Promise<Respuesta> {
    this.revisar();
    if (!this.entradas || !this.dk) return falla('La bóveda está bloqueada; para guardar sin frase tiene que estar abierta.', 'bloqueada');
    if (this.telefonos().length === 0) return falla('No hay ningún teléfono emparejado; hace falta la frase.', 'sin-telefono');
    if (!this.caja.disponible) return falla(CAJA_NO_ABRE_PERSONA);
    if (d.programa === 'agregar') {
      if (this.entradas.some((e) => e.alias === d.alias) || this.caja.obtener(d.alias)) return falla(yaExiste(d.alias));
    } else if (!this.caja.obtener(d.alias)) {
      return falla(noExistePrograma(d.alias));
    }
    avisar();
    // nunca el valor en el detalle (11.5)
    const detalle = { alias: d.alias, tipo: 'programa', destino: d.programa === 'agregar' ? DESTINO_PROGRAMA : DESTINO_ROTAR };
    const r = await this.aprob.pedir('agregar', detalle, quienPide('cli'), VIGENCIA_LOCAL_MS, senal, { alias: d.alias, datos: d, cancelarAlIrse: true });
    if (r.ok) return ok();
    return falla(this.mensajeTelefono(r, `Rechazaste guardar «${d.alias}» en el teléfono.`, 'Guárdala con la frase.', d.alias), r.motivo);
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
    const mem = this.entradas.find((e) => e.alias === alias);
    if (!mem) return falla(noExiste(alias));
    if (mem.politica?.siempre) return falla(`${pideSiempre(alias)} No admite permisos.`);
    const vence = this.ahora() + min * MIN;
    this.permisos.set(alias, vence);
    this.ultimoUso = this.ahora();
    this.avisarEstado();
    return ok({ alias, vence: new Date(vence).toISOString() });
  }

  // ---- politica por credencial ----

  // Cambiar la politica de una credencial: con la frase, o sin ella con la aprobacion del telefono (que ve el antes y
  // el despues). Solo con la boveda abierta. Responde la politica que quedo.
  private async politica(p: PedidoPolitica, senal: AbortSignal, avisar: () => void): Promise<Respuesta> {
    this.revisar();
    if (!this.entradas || !this.dk) return falla(MENSAJE_BLOQUEADA, 'bloqueada');
    if (p.frase === undefined && this.telefonos().length === 0) return falla('No hay ningún teléfono emparejado; hace falta la frase.', 'sin-telefono');
    const plan = this.planPolitica(p.alias, p.cambio);
    if (typeof plan === 'string') return falla(plan);
    // el horario es un muro tambien para el telefono: fuera de la franja no suena para cambiar la politica (quien
    // pide podria ser la IA queriendo quitar el muro); solo con la frase. El motivo hace que la CLI la pida
    const h = plan.antes.horario;
    if (p.frase === undefined && h && !dentroDeHorario(h, new Date(this.ahora()))) {
      return falla(mensajePoliticaFueraDeHorario(p.alias, h), 'horario');
    }
    if (p.frase !== undefined) {
      const a = await this.comprobarFrase(p.frase, 'politica');
      if (typeof a === 'string') return falla(a);
      try {
        // la boveda pudo bloquearse mientras se comprobaba la frase
        this.revisar();
        if (!this.entradas) return falla(MENSAJE_BLOQUEADA, 'bloqueada');
        const r = await this.guardarPolitica(a.dk, a.contenido, p.alias, plan.antes, plan.despues);
        if (r.ok) this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias: p.alias, uso: 'politica', destino: '-', codigo: null, origen: '-', resultado: 'ok' });
        return r;
      } finally {
        a.dk.fill(0);
      }
    }
    avisar();
    const detalle = { alias: p.alias, antes: plan.antes, despues: plan.despues };
    const r = await this.aprob.pedir('politica', detalle, quienPide('cli'), VIGENCIA_LOCAL_MS, senal, { alias: p.alias, cancelarAlIrse: true });
    if (r.ok) return ok({ alias: p.alias, politica: plan.despues });
    return falla(this.mensajeTelefono(r, `Rechazaste cambiar la política de «${p.alias}» en el teléfono.`, 'Cámbiala con la frase.', p.alias), r.motivo);
  }

  // Lo de antes y lo de despues de un cambio, o por que no se puede. Mira la credencial en memoria.
  private planPolitica(alias: string, cambio: CambioPolitica): { antes: Politica; despues: Politica } | string {
    const mem = this.entradas?.find((e) => e.alias === alias);
    if (!mem) return this.caja.disponible && this.caja.obtener(alias) ? SIN_POLITICA(alias) : noExiste(alias);
    if (mem.tipo === 'web') return SIN_POLITICA(alias);
    let antes: Politica;
    let despues: Politica;
    try {
      antes = validarPolitica(mem.politica ?? {});
      despues = conCambio(antes, cambio);
    } catch (e) {
      return e instanceof ErrorPolitica ? e.message : PEDIDO_INVALIDO;
    }
    if (mismaPolitica(antes, despues)) return `La política de «${alias}» ya está así.`;
    if (cambio.siempre === true && this.telefonos().length === 0) {
      return 'Pedir siempre al teléfono necesita un teléfono emparejado. Empareja uno con: santo emparejar';
    }
    return { antes, despues };
  }

  // Al aprobarse en el telefono: aplica lo que el dueño vio (el antes y el despues del detalle).
  private politicaAprobada(v: Viva, generacion: number): Promise<true | string> {
    return this.enSerie(async () => {
      this.revisar();
      if (!this.entradas || !this.dk || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
      const alias = v.detalle.alias;
      let antes: Politica;
      let despues: Politica;
      try {
        antes = validarPolitica(v.detalle.antes);
        despues = validarPolitica(v.detalle.despues);
      } catch {
        return PEDIDO_INVALIDO;
      }
      if (typeof alias !== 'string') return PEDIDO_INVALIDO;
      const dk = this.dk.slice();
      try {
        // el disco manda: se lee con DK para no perder lo que no este en memoria
        let c: Contenido;
        try {
          c = await abrirConDk(this.r.boveda, dk);
        } catch {
          return 'No se pudo leer la bóveda.';
        }
        if (generacion !== this.generacion) return BLOQUEADA_A_MITAD;
        const r = await this.guardarPolitica(dk, c, alias, antes, despues);
        return r.ok ? true : r.mensaje;
      } finally {
        dk.fill(0);
      }
    });
  }

  // Guarda la politica nueva en el contenido leido y en memoria. Si la del disco ya no es la de antes (otro cambio
  // llego mientras tanto), no se pisa: lo aprobado era pasar de esa a esta.
  private async guardarPolitica(dk: Uint8Array, c: Contenido, alias: string, antes: Politica, despues: Politica): Promise<Respuesta> {
    const i = c.entradas.findIndex((e) => e.alias === alias);
    const e = c.entradas[i];
    if (!e) return falla(noExiste(alias));
    if (e.tipo === 'web') return falla(SIN_POLITICA(alias));
    if (!mismaPolitica(e.politica ?? {}, antes)) return falla(`La política de «${alias}» cambió mientras tanto; vuelve a intentar.`);
    const { politica: _vieja, ...resto } = e;
    c.entradas[i] = (politicaVacia(despues) ? resto : { ...resto, politica: despues }) as Entrada;
    try {
      await guardarConDk(this.r.boveda, dk, c);
    } catch {
      return falla('No se pudo guardar la bóveda.');
    }
    const mem = this.entradas?.find((x) => x.alias === alias);
    if (mem) {
      if (politicaVacia(despues)) delete mem.politica;
      else mem.politica = structuredClone(despues);
    }
    // con `siempre` no queda permiso: se borra como lo hace revocar (cortando los usos que corrian con el), para que
    // no reviva al quitar la regla ni corte al vencer un uso de una sola huella
    if (despues.siempre && this.permisos.delete(alias)) this.abortarUsos(alias);
    await this.copiarHorarios(c.entradas);
    // un horario nuevo que deja fuera la hora actual corta los usos en curso de esa credencial
    this.cortarFueraDeHorario();
    this.ultimoUso = this.ahora();
    this.avisarEstado();
    return ok({ alias, politica: despues });
  }

  // ---- telefonos: emparejar, dispositivos y olvidar (11.4) ----

  // Identidad y cliente del relevo, creados la primera vez que hacen falta.
  private relevo(): Promise<{ disp: Dispositivo; cliente: ClienteRelevo }> {
    if (!this.relevoListo) {
      const p = (async () => {
        const disp = await cargarDispositivo(this.r.dispositivo);
        const o = { lista: () => this.listaRespaldo(), rutaAlta: this.rutaAlta() };
        return { disp, cliente: new ClienteRelevo(this.r.relevo, disp, undefined, undefined, o) };
      })();
      this.relevoListo = p;
      p.catch(() => {
        if (this.relevoListo === p) this.relevoListo = undefined;
      });
    }
    return this.relevoListo;
  }

  private rutaAlta(): string {
    return this.r.alta ?? join(this.r.estado, 'alta.codigo');
  }

  // Lo que el relevo tiene que saber: las llaves de los telefonos y las sesiones de emparejar abiertas. null si
  // telefonos.json no se puede leer: una lista vacia los daria de baja a todos. De ahi que no use `telefonos()`.
  private listaRespaldo(): ListaRespaldo | null {
    if (this.cerrando) return null;
    let guardados: TelefonoGuardado[];
    try {
      guardados = leerTelefonos(this.r.telefonos);
    } catch {
      return null;
    }
    // una llave mala o uno de mas, y el relevo rechazaria la lista entera. De los que sobran salen los mas viejos: el que
    // se esta conectando es el ultimo
    const validos = guardados.filter(llaveLecturaValida);
    const llaves = validos.map((t) => t.pkLecturaP256);
    // de una llave repetida vale la ultima fila
    const quedan = validos.filter((t, i) => llaves.lastIndexOf(t.pkLecturaP256) === i).slice(-MAX_TELEFONOS);
    const telefonos = quedan.map((t) => t.pkLecturaP256);
    const fuera = guardados.filter((t) => !quedan.includes(t)).map((t) => t.id).join(', ');
    if (fuera !== '' && fuera !== this.fueraDeLista) {
      console.error(`agente: estos teléfonos guardados no recibirán avisos: ${fuera}. Su llave no es válida, está repetida o hay más de ${MAX_TELEFONOS}. Míralos con: santo dispositivos`);
    }
    this.fueraDeLista = fuera;
    const sesiones = [...this.sesiones.values()].map((s) => ({
      id: s.clave,
      dura: Math.min(900, Math.max(1, Math.ceil((s.vence - this.ahora()) / 1000))),
    }));
    return { telefonos, sesiones };
  }

  // Si hay una lista por la que hablar con el relevo: algun telefono, o el archivo ilegible (los hubo). Al arrancar basta
  // con que el archivo exista, aunque este vacio: pudo quedar sin decirle al relevo que se olvido el ultimo.
  private hayLista(): boolean {
    try {
      if (leerTelefonos(this.r.telefonos).length > 0) return true;
      return this.renovado === undefined && existsSync(this.r.telefonos);
    } catch {
      return true;
    }
  }

  private avisarFalloRelevo(e: unknown): void {
    const texto = e instanceof Error ? e.message : 'error';
    const deLista = e instanceof ErrorLista;
    if (this.cerrando || texto === (deLista ? this.falloLista : this.falloRelevo)) return;
    if (deLista) this.falloLista = texto;
    else this.falloRelevo = texto;
    console.error(deLista ? 'agente: relevo: no tomó la lista de teléfonos:' : 'agente: relevo:', texto);
  }

  // Registra y manda la lista de ahora. Si sale bien, un fallo igual a los de antes vuelve a escribirse.
  private async respaldarCon(cliente: ClienteRelevo): Promise<void> {
    cliente.pedirRespaldo();
    await cliente.preparar();
    this.falloRelevo = '';
    if (!cliente.pendiente) this.falloLista = '';
  }

  // Al arrancar y en cada revision: registra y respalda si hay lista (al arrancar y una vez al dia), si hay un codigo
  // de alta sin usar o si quedo algo pendiente. Nunca lanza: lo que falle se repite en la revision siguiente.
  private async alDiaConRelevo(): Promise<void> {
    if (this.cerrando) return;
    try {
      const ahora = this.ahora();
      const toca = this.hayLista() && (this.renovado === undefined || Math.abs(ahora - this.renovado) >= RENOVAR_REGISTRO_MS);
      const conCodigo = existsSync(this.rutaAlta());
      if (!toca && !conCodigo && !this.relevoListo) return;
      const { cliente } = await this.relevo();
      if (!toca && !cliente.pendiente && (!conCodigo || cliente.registrado)) return;
      if (toca) {
        this.renovado = ahora;
        if (cliente.registrado) cliente.olvidarRegistro();
      }
      await this.respaldarCon(cliente);
    } catch (e) {
      this.avisarFalloRelevo(e);
    }
  }

  // La lista de telefonos o de sesiones cambio: se manda sin esperar a nadie. Si falla, queda para la revision.
  private respaldar(): void {
    if (this.cerrando) return;
    void this.relevo()
      .then(({ cliente }) => this.respaldarCon(cliente))
      .catch((e: unknown) => this.avisarFalloRelevo(e));
  }

  // Lo mismo, pero vuelve solo cuando el relevo tiene la lista de ahora; si no, lanza.
  private async respaldarYa(cliente: ClienteRelevo): Promise<void> {
    await this.respaldarCon(cliente);
    for (;; await cliente.preparar()) {
      if (!cliente.pendiente) return;
      // no salio ninguna: o el archivo no se puede leer (y esto lanza), o ya se puede y se repite
      if (this.cerrando) throw new ErrorRelevo(0);
      leerTelefonos(this.r.telefonos);
    }
  }

  // El buzon se escucha mientras haga falta: hay una sesion de emparejar, una solicitud pendiente, la boveda
  // esta abierta y hay telefonos (para recibir bloquear, revocar y panel), o hay una puerta escuchando y telefonos
  // (13.3: con la boveda bloqueada solo se contestan resumen y cortar; un control viejo se rechaza por su ts).
  private necesitaBuzon(): boolean {
    // con la puerta encendida tambien: el panel (13.3) responde aunque la boveda este bloqueada
    return (
      this.sesiones.size > 0 || this.aprob.pendientes() > 0 ||
      (this.entradas !== null && this.nTelefonos > 0) || (this.servicioPuerta.hayEscucha() && this.nTelefonos > 0)
    );
  }

  private asegurarEscucha(): void {
    if (this.escucha || !this.necesitaBuzon() || !this.servidor || this.cerrando) return;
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

  // Sondeo largo del buzon del agente. Antes de cada lectura se registra y respalda si hace falta (el relevo borra los
  // buzones que su dueno no lee en 30 dias). Si el relevo falla, espera (1 s, 2 s... hasta 30 s), vuelve a registrarse
  // (el relevo pudo perder sus datos) y sigue. Si contesta vacio sin esperar, tambien se hace una pausa, que crece; y si
  // contesta al instante demasiadas veces, traiga lo que traiga, otra fija.
  private async bucleBuzon(senal: AbortSignal): Promise<void> {
    let pausa = PAUSA_BUZON_MIN_MS;
    let pausaVacia = PAUSA_VACIA_MIN_MS;
    let cliente: ClienteRelevo | undefined;
    const { reloj, dormir } = this.sondeo;
    /** cuando volvieron las lecturas instantaneas del ultimo minuto */
    let rapidas: number[] = [];
    while (!senal.aborted) {
      try {
        cliente ??= (await this.relevo()).cliente;
        await cliente.preparar().catch(salvoLista);
        const inicio = reloj();
        rapidas = rapidas.filter((t) => inicio - t < MIN);
        if (rapidas.length >= LECTURAS_RAPIDAS_MAX) await dormir(PAUSA_RITMO_MS, senal);
        const antes = reloj();
        const { epoca, mensajes } = await cliente.recibir(ESPERA_BUZON_S, senal);
        const vuelta = reloj();
        const instantanea = vuelta - antes < LECTURA_INSTANTANEA_MS;
        if (instantanea) rapidas.push(vuelta);
        const vacia = instantanea && mensajes.length === 0;
        // se procesa y se acusa aunque la escucha se haya soltado
        const insiste = await this.atenderLectura(cliente, epoca, mensajes);
        // despues del acuse: si falla una y otra vez, la pausa crece
        pausa = PAUSA_BUZON_MIN_MS;
        this.falloRelevo = '';
        if (insiste) await dormir(PAUSA_BUZON_MIN_MS, senal);
        if (vacia) {
          await dormir(pausaVacia, senal);
          pausaVacia = Math.min(pausaVacia * 2, PAUSA_BUZON_MAX_MS);
        } else {
          pausaVacia = PAUSA_VACIA_MIN_MS;
        }
      } catch (e) {
        if (senal.aborted) return;
        cliente?.olvidarRegistro();
        this.avisarFalloRelevo(e);
        await dormir(pausa, senal);
        pausa = Math.min(pausa * 2, PAUSA_BUZON_MAX_MS);
      }
    }
  }

  // Despacha lo nuevo de una lectura y acusa el numero mas alto del lote recibido, tambien lo que se descarta. No
  // espera a que se termine de procesar: tras un reinicio nada de lo que hay en el buzon sirve. Si ese numero queda por
  // debajo de la marca, la numeracion del relevo volvio atras (un archivo restaurado): la marca no vale. Sin epoca
  // (relevo anterior, que ya borro al entregar) no hay repetidos ni acuse. Devuelve true si el relevo rechazo dos
  // acuses seguidos, aunque sean distintos.
  private async atenderLectura(cliente: ClienteRelevo, epoca: string, mensajes: Lectura['mensajes']): Promise<boolean> {
    const maximo = mensajes.reduce((m, x) => Math.max(m, x.n), 0);
    let previo = epoca !== '' && this.leido?.epoca === epoca ? this.leido.hasta : 0;
    if (maximo < previo) previo = 0;
    for (const { n, cuerpo } of mensajes) {
      if (epoca !== '' && n <= previo) continue;
      if (typeof cuerpo === 'object' && cuerpo !== null) this.despacharBuzon(cuerpo);
    }
    if (epoca === '' || mensajes.length === 0) return false;
    this.leido = { epoca, hasta: maximo };
    const insiste = this.acuseRechazado;
    this.acuseRechazado = !(await cliente.acusar(epoca, maximo));
    return insiste && this.acuseRechazado;
  }

  // Fuera del bucle del buzon, pero en orden de llegada y de a uno: abrir y verificar cada mensaje es solo
  // criptografia local, y el `ts` creciente que comparten bloquear, revocar y panel (11.8, 13.3) exige ese orden.
  // Lo unico lento, ejecutar una respuesta (la accion aprobada), va en su propia fila: asi un `cortar` o un
  // `bloquear` no esperan detras de una accion en marcha ni de un envio que reintenta ante el tope del relevo.
  private filaBuzon: Promise<void> = Promise.resolve();
  private filaRespuestas: Promise<void> = Promise.resolve();
  private respuestasEnFila = 0;

  private despacharBuzon(c: object): void {
    this.filaBuzon = this.filaBuzon.then(() => (this.cerrando ? undefined : this.procesarBuzon(c).catch(() => undefined)));
  }

  // La respuesta ya abierta se ejecuta aparte, en su orden. Con la fila llena se descarta (la solicitud vence sola).
  private encolarRespuesta(j: Record<string, unknown>): void {
    if (this.respuestasEnFila >= MAX_RESPUESTAS_EN_FILA) {
      this.anotarAprobacion({ uso: 'respuesta-descartado', alias: '-', destino: '-', origen: 'tel', resultado: 'rechazado' });
      return;
    }
    this.respuestasEnFila++;
    this.filaRespuestas = this.filaRespuestas
      .then(() => (this.cerrando ? undefined : this.aprob.respuesta(j)))
      .catch(() => undefined)
      .finally(() => {
        this.respuestasEnFila--;
      });
  }

  // Un mensaje del buzon del agente: emparejar (11.4), respuesta (11.6) o control (11.8).
  private async procesarBuzon(c: object): Promise<void> {
    const cuerpo = c as Record<string, unknown>;
    if (cuerpo.t === 'panel') return this.panel.recibir(cuerpo);
    if (cuerpo.t === 'respuesta' || cuerpo.t === 'bloquear' || cuerpo.t === 'revocar') {
      const { disp } = await this.relevo();
      const j = await abrirDelBuzon(disp.parAgente, cuerpo, cuerpo.t);
      if (!j) return this.anotarAprobacion({ uso: `${cuerpo.t}-descartado`, alias: '-', destino: '-', origen: 'tel', resultado: 'rechazado' });
      if (cuerpo.t === 'respuesta') return this.encolarRespuesta(j);
      const ctl = this.aprob.control(j);
      if (!ctl) return;
      if (ctl.t === 'bloquear') {
        this.bloquear();
        this.anotarAprobacion({ uso: 'bloquear', alias: '-', destino: `tel:${ctl.tel.id}`, origen: 'tel', resultado: 'ok' });
      } else {
        if (this.permisos.delete(ctl.alias)) this.avisarEstado();
        this.abortarUsos(ctl.alias);
        this.anotarAprobacion({ uso: 'revocar', alias: ctl.alias, destino: `tel:${ctl.tel.id}`, origen: 'tel', resultado: 'ok' });
      }
      return;
    }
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
        return DEMASIADAS_SESIONES;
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
    let x: { disp: Dispositivo; cliente: ClienteRelevo } | undefined;
    if (!error) {
      try {
        x = await this.relevo();
      } catch (e) {
        error = 'No se pudo preparar la identidad del agente.';
        console.error('agente: dispositivo:', (e as Error).message);
      }
    }
    // otra pudo abrirse mientras tanto: con una de mas, el relevo rechazaria la lista entera
    if (!error && this.sesiones.size >= MAX_SESIONES_EMPAREJAR) error = DEMASIADAS_SESIONES;
    if (error || !x || s.destroyed) {
      dk.fill(0);
      await responder(s, falla(error ?? mensajeRelevo(new ErrorRelevo(0), this.r.relevo)));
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
      estado: 'anunciando',
      mensaje: null,
      codigo: null,
      timer: undefined,
    };
    this.sesiones.set(ses.clave, ses);
    // si la persona cierra la conexion, la sesion se cancela
    s.once('close', () => this.cerrarSesion(ses));
    // el relevo solo recibe a un telefono nuevo si ya conoce su sesion: el enlace sale despues
    try {
      await this.respaldarYa(x.cliente);
    } catch (e) {
      error = e instanceof ErrorRelevo ? mensajeRelevo(e, this.r.relevo) : TELEFONOS_ILEGIBLE;
    }
    // pudo cerrarse durante la espera: la conexion, o el agente
    if ((ses.estado as SesionEmparejar['estado']) === 'cerrada') return undefined;
    if (!error && this.ahora() > ses.vence) error = EMPAREJAR_VENCIDA;
    if (error) {
      this.cerrarSesion(ses);
      await responder(s, falla(error));
      return undefined;
    }
    ses.estado = 'esperando';
    ses.timer = setTimeout(() => {
      if (ses.estado !== 'entregando') this.cerrarSesion(ses, falla(EMPAREJAR_VENCIDA));
    }, Math.max(0, ses.vence - this.ahora()));
    ses.timer.unref();
    enviar(s, { t: 'enlace', enlace: enlaceEmparejar(idSesion, x.disp.pkAgente, ses.secreto), vence: new Date(ses.vence).toISOString() });
    this.asegurarEscucha();
    return ses;
  }

  // Termina la sesion: borra secreto y DK, la retira del relevo y, si se dice, responde y cierra la conexion.
  private cerrarSesion(ses: SesionEmparejar, final?: Respuesta): void {
    if (ses.estado === 'cerrada') return;
    ses.estado = 'cerrada';
    if (ses.timer) clearTimeout(ses.timer);
    this.sesiones.delete(ses.clave);
    ses.dk.fill(0);
    ses.secreto.fill(0);
    if (final) void responder(ses.s, final);
    this.respaldar();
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
          // primero el relevo lo tiene en la lista; despues se le entrega su llave
          await this.respaldarYa(cliente);
          await this.entregarKtel(cliente, buzonDe(tel), await sobreKtel(m.pkEntregaX25519, disp.parAgente, idSesion, idTel, ktel));
        } catch (e) {
          await guardarTelefonos(this.r.telefonos, lista);
          this.respaldar();
          throw e;
        }
      } catch (e) {
        await quitarRanuraTel(this.r.boveda, dk, idTel).catch(() => undefined);
        throw e;
      }
      this.anotarEmparejar('emparejar', 'ok', `tel:${idTel}`);
      this.refrescarTelefonos();
      return ok({ id: idTel, nombre });
    } catch (e) {
      this.anotarEmparejar('emparejar', 'rechazado');
      if (e instanceof ErrorRelevo) return falla(mensajeRelevo(e, this.r.relevo));
      if (e instanceof ErrorTelefonos) return falla(TELEFONOS_ILEGIBLE);
      console.error('agente: emparejar:', (e as Error).message);
      return falla('No se pudo guardar el teléfono; no se emparejó nada.');
    } finally {
      ktel.fill(0);
      dk.fill(0);
    }
  }

  // Si se pierde la respuesta, el telefono pudo recibir su llave y darse por conectado: antes de deshacer se repite el mismo
  // sobre. El telefono ignora uno repetido.
  private async entregarKtel(cliente: ClienteRelevo, buzon: string, sobre: object): Promise<void> {
    let dudoso = false;
    for (let i = 0; ; i++) {
      try {
        return await cliente.mandar(buzon, sobre);
      } catch (e) {
        if (!(e instanceof ErrorRelevo)) throw e;
        dudoso ||= e.quizaLlego || e.estado >= 500;
        const pausa = PAUSAS_ENTREGA_MS[i];
        if (!dudoso || pausa === undefined || (e.estado > 0 && e.estado < 500)) throw e;
        await new Promise((res) => setTimeout(res, pausa));
      }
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
      if (tel) {
        await guardarTelefonos(this.r.telefonos, lista.filter((t) => t.id !== id));
        this.respaldar();
      }
      this.telefonos();
      this.soltarEscucha();
      this.anotarEmparejar('olvidar', 'ok', `tel:${id}`);
      // sin telefonos, las credenciales con `siempre` quedan sin uso (la regla no se afloja sola): se dice cuales
      const sinUso = this.telefonos().length === 0 ? a.contenido.entradas.filter((e) => e.tipo !== 'web' && e.politica?.siempre).map((e) => e.alias) : [];
      return ok({ id, nombre: tel?.nombre ?? '', ...(sinUso.length > 0 ? { sinUso } : {}) });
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

  // ---- registro ----

  private anotarSeguro(f: FilaRegistro): void {
    try {
      anotar(this.r.registro, f);
    } catch (e) {
      console.error('agente: no se pudo escribir el registro:', (e as Error).message);
    }
  }

  // ---- aprobaciones del telefono ----

  /** Telefonos emparejados (lee telefonos.json y actualiza la cuenta). */
  private telefonos(): TelefonoGuardado[] {
    try {
      const l = leerTelefonos(this.r.telefonos);
      this.nTelefonos = l.length;
      return l;
    } catch (e) {
      console.error('agente: telefonos:', (e as Error).message);
      this.nTelefonos = 0;
      return [];
    }
  }

  private guardarContador(idTel: string, contador: number): Promise<void> {
    return this.enSerie(async () => {
      const lista = leerTelefonos(this.r.telefonos);
      const t = lista.find((x) => x.id === idTel);
      if (!t || contador <= t.contador) return;
      t.contador = contador;
      await guardarTelefonos(this.r.telefonos, lista);
    });
  }

  private anotarAprobacion(f: FilaAprobacion): void {
    this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), codigo: null, ...f });
  }

  // Lo que se hace al aceptar una aprobacion (11.7). El telefono ya se verifico y la solicitud ya se resolvio.
  private async actuar(v: Viva, tel: TelefonoGuardado, ktel: Bytes | null): Promise<true | string> {
    const alias = typeof v.detalle.alias === 'string' ? v.detalle.alias : '';
    // la generacion de cuando se creo la solicitud: un bloqueo posterior (tambien uno que llego entre
    // resolverla y actuar, mientras se guardaba el contador o se abria K_tel) no se deshace al aprobarla
    const generacion = v.generacion;
    switch (v.tipo) {
      case 'desbloquear':
        return this.enSerie(async () => {
          if (!ktel) return 'La llave del teléfono no llegó; no se abrió la bóveda.';
          if (generacion !== this.generacion) return BLOQUEADA_A_MITAD;
          let a: { dk: Uint8Array; contenido: Contenido };
          try {
            await this.antesDeAbrirConTelefono?.();
            // la ranura del telefono de ese credId (11.9)
            a = await abrirConTelefono(this.r.boveda, tel.id, ktel);
          } catch {
            return 'La llave del teléfono no abrió la bóveda; no se desbloqueó.';
          }
          if (generacion !== this.generacion) {
            a.dk.fill(0);
            return BLOQUEADA_A_MITAD;
          }
          const nuevas = a.contenido.entradas.map((e) => this.aMemoria(e));
          if (this.entradas) for (const e of this.entradas) e.secreto.fill(0);
          this.dk?.fill(0);
          this.entradas = nuevas;
          this.dk = a.dk;
          this.desbloqueadaEn = this.ultimoUso = this.ahora();
          // tras cada espera, un bloqueo en el medio (bloquear, el telefono, las 8 h) deja todo como bloqueada: ni
          // permiso ni aviso de abierta (un permiso puesto con la boveda bloqueada sobreviviria al siguiente desbloqueo)
          await this.copiarHorarios(a.contenido.entradas);
          if (generacion !== this.generacion) return BLOQUEADA_A_MITAD;
          // la jornada que pidio el desbloqueo (13.2): sistemas que ya no existen se ignoran
          if (Array.isArray(v.detalle.jornada)) {
            const existentes = new Set((a.contenido.sistemas ?? []).map((x) => x.id));
            const ids = (v.detalle.jornada as string[]).filter((id) => existentes.has(id));
            if (ids.length > 0) {
              const rj = await this.puerta.aplicar('jornada', { sistemas: ids });
              if (rj !== true) console.error('agente: el desbloqueo no pudo dar la jornada:', rj);
              if (generacion !== this.generacion) return BLOQUEADA_A_MITAD;
            }
          }
          // con alias, el mismo aviso da tambien el permiso (11.5); con `siempre` no: solo corre el uso que esperaba.
          // No reinicia la cuenta del tope: solo el aviso de tope (que la muestra) da otra tanda
          const delAlias = alias ? nuevas.find((e) => e.alias === alias) : undefined;
          if (delAlias && !delAlias.politica?.siempre) this.permisos.set(alias, Infinity);
          this.refrescarTelefonos();
          return true;
        });
      case 'permiso': {
        this.revisar();
        if (!this.entradas || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
        const mem = this.entradas.find((e) => e.alias === alias);
        if (!mem) return noExiste(alias);
        // una solicitud vieja aprobada despues de poner `siempre` no deja un permiso guardado (reviviria al quitarla)
        if (mem.politica?.siempre) return `${pideSiempre(alias)} No admite permisos; no se dio ninguno.`;
        // vale hasta que la boveda se bloquee. No reinicia la cuenta del tope: solo el aviso de tope da otra tanda
        this.permisos.set(alias, Infinity);
        this.ultimoUso = this.ahora();
        this.avisarEstado();
        return true;
      }
      case 'agregar': {
        const dp = v.datos as Partial<DatosPrograma> | undefined;
        if (dp && typeof dp === 'object' && (dp.programa === 'agregar' || dp.programa === 'rotar')) {
          const d = dp as DatosPrograma;
          return this.enSerie(async () => {
            this.revisar();
            if (!this.entradas || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
            const r = await this.aplicarPrograma(d.programa, d.alias, d.secreto, this.entradas.some((e) => e.alias === d.alias));
            return r.ok ? true : r.mensaje;
          });
        }
        // lo aprobado manda: solo reemplaza si el detalle que vio el dueño lo decia
        const r = await this.agregarAprobado(v.datos as Entrada, generacion, v.detalle.reemplaza === true);
        return r.ok ? true : r.mensaje;
      }
      case 'generar':
        return this.generarAprobado(v, tel, generacion);
      case 'politica':
        return this.politicaAprobada(v, generacion);
      case 'tope': {
        // sin esperas: lo que se mira aca es lo que vale al dar la tanda
        this.revisar();
        if (!this.entradas || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
        if (!this.entradas.some((e) => e.alias === alias)) return noExiste(alias);
        // otra tanda solo sobre un permiso vigente: sin el no queda nada aprobado para despues
        if (!this.permisos.has(alias)) return `El permiso de «${alias}» venció antes de la aprobación; no se dio otra tanda.`;
        // la tanda nueva: el uso que espera corre y es el primero de ella
        this.usos.reiniciar(alias);
        this.ultimoUso = this.ahora();
        return true;
      }
      case 'uso': {
        // un solo uso: no se escribe nada (ni permiso ni cuenta ni credito). El uso corre solo porque esta
        // respuesta llega a quien lo pidio y sigue esperando (usar); si ya no esta, aprobarla no hace nada
        this.revisar();
        if (!this.entradas || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
        if (!this.entradas.some((e) => e.alias === alias)) return noExiste(alias);
        return true;
      }
      case 'persona':
      case 'sistema':
      case 'jornada':
      case 'ruta-web':
        return this.enSerie(async () => {
          this.revisar();
          if (!this.entradas || !this.dk || generacion !== this.generacion) return 'La bóveda se bloqueó antes de la aprobación.';
          // quitar un sistema quita tambien su credencial web si ningun otro sistema la usa (Ruling 50)
          const quitado = v.tipo === 'sistema' && v.detalle.accion === 'quitar'
            ? (await this.puerta.sistemas().catch((): SistemaGuardado[] => [])).find((x) => x.id === v.detalle.id)?.alias
            : undefined;
          const r = await this.puerta.aplicar(v.tipo as TipoPuerta, v.detalle, v.datos);
          if (r === true) {
            this.ultimoUso = this.ahora();
            if (quitado !== undefined) await this.quitarWebSinUso(quitado, generacion);
          }
          return r;
        });
    }
  }

  // ---- la puerta: personas, sistemas, jornada y rutas (13.1, 13.2) ----

  /** Quien se suscribe recibe los eventos de la puerta (config, cortar, bloqueada). Devuelve como dejar de oir. */
  alEventoPuerta(f: (e: EventoPuerta) => void): () => void {
    this.oyentesPuerta.add(f);
    return () => this.oyentesPuerta.delete(f);
  }

  /** La autoridad de la puerta (cortadas, jornada y rutas); el socket de la puerta la consulta. */
  get autoridadPuerta(): Autoridad {
    return this.puerta;
  }

  // El disco manda: se relee con DK antes de cada cambio, como agregarAprobado.
  private async leerParaPuerta(): Promise<Contenido> {
    if (!this.dk) throw new Error('bloqueada');
    const gen = this.generacion;
    const dk = this.dk.slice();
    try {
      const c = await abrirConDk(this.r.boveda, dk);
      this.generacionLeida.set(c, gen);
      return c;
    } finally {
      dk.fill(0);
    }
  }

  private async guardarParaPuerta(c: Contenido, leido: Contenido): Promise<void> {
    if (!this.dk || this.generacionLeida.get(leido) !== this.generacion) throw new Error('bloqueada');
    const dk = this.dk.slice();
    try {
      await guardarConDk(this.r.boveda, dk, c);
    } finally {
      dk.fill(0);
    }
  }

  /**
   * Levanta al telefono del dueño una solicitud de la puerta (persona, sistema, jornada, ruta-web, o un
   * desbloquear con jornada). No es una operacion del socket: la llaman el socket de la puerta y el panel.
   * El detalle que no cumple 13.2 se rechaza antes de molestar al telefono. `datos` queda en memoria.
   */
  async solicitarPuerta(
    p: { tipo: TipoPuerta | 'desbloquear'; detalle: Record<string, unknown>; quien: string; datos?: unknown; esperaMs?: number },
    senal: AbortSignal = new AbortController().signal,
  ): Promise<Respuesta> {
    const v = validarDetalle(p.tipo, p.detalle);
    if (v !== true) return falla(v);
    this.revisar();
    if (p.tipo === 'desbloquear') {
      if (this.entradas) return falla('La bóveda ya está abierta.');
    } else if (!this.entradas || !this.dk) {
      return falla(MENSAJE_BLOQUEADA, 'bloqueada');
    }
    if (this.telefonos().length === 0) return falla('No hay ningún teléfono emparejado.', 'sin-telefono');
    if (p.tipo !== 'desbloquear') {
      // lo que el telefono va a ver debe ser lo que existe en la boveda
      const cv = await this.puerta.comprobar(p.tipo, p.detalle, p.datos);
      if (cv !== true) return falla(cv);
    }
    const r = await this.aprob.pedir(p.tipo, p.detalle, p.quien, p.esperaMs ?? this.esperaMs, senal, {
      alias: objetivoDe(p.tipo, p.detalle, p.datos),
      datos: p.datos,
      cancelarAlIrse: true,
    });
    if (r.ok) return ok();
    return falla(this.mensajeTelefono(r, 'Rechazaste la solicitud en el teléfono.', 'Vuelve a intentarlo desde el panel.', ''), r.motivo);
  }

  /** Crea una invitacion de alta de un miembro (13.4). La llama el panel; no pide huella. */
  async invitarMiembro(nombre: string): Promise<Respuesta> {
    try {
      const r = await this.servicioPuerta.invitar(nombre);
      return typeof r === 'string' ? falla(r) : ok(r);
    } catch {
      return falla('No se pudo preparar la identidad del agente.');
    }
  }

  /**
   * La prueba diaria de la entrada de cada sistema (13.3): la llama la revision periodica del agente (cada 30 s).
   * Una vez cada 24 h por sistema, solo con la boveda abierta y la puerta escuchando.
   */
  revisarSaludPuerta(): Promise<void> {
    return this.servicioPuerta.revisarSalud();
  }

  /** Una credencial web que pide el panel del dueño (13.3): la aprueba el telefono. `quien` es `panel@<telefono>`. */
  async agregarWebDelPanel(entrada: Entrada, quien: string): Promise<Respuesta> {
    const v = zEntrada.safeParse(entrada);
    if (!v.success || v.data.tipo !== 'web') return falla(PEDIDO_INVALIDO);
    // desde el panel, una credencial web con el mismo alias que ningun sistema usa se puede reemplazar (Ruling 50)
    return this.agregarConTelefono(v.data as Entrada, new AbortController().signal, () => {}, quien, true);
  }

  /** Invitaciones que esperan su alta, el dominio que declaro la puerta y si hay una conexion `puerta.escuchar` viva. */
  get estadoPuerta(): { dominio: string | null; conectada: boolean; invitaciones: Array<{ nombre: string; vence: string }> } {
    return { dominio: this.servicioPuerta.dominio(), conectada: this.servicioPuerta.hayEscucha(), invitaciones: this.servicioPuerta.invitaciones() };
  }

  // La puerta encontro la boveda bloqueada: un desbloquear al dueño, unido al que ya este pendiente (13.5).
  private pedirDesbloqueoPuerta(): void {
    if (this.entradas || this.cerrando || !existsSync(this.r.boveda) || this.telefonos().length === 0) return;
    void this.aprob
      .pedir('desbloquear', {}, quienPide('puerta'), this.esperaMs, new AbortController().signal, { unir: true })
      .catch(() => undefined);
  }

  // usuario, clave y semilla de una credencial web en memoria (solo para puerta.clave); null si no hay
  private credencialWeb(alias: string): { usuario: string; clave: string; totp?: string } | null {
    const mem = this.entradas?.find((e) => e.alias === alias && e.tipo === 'web');
    if (!mem) return null;
    try {
      const e = this.deMemoria(mem);
      return { usuario: (e.plantilla as { usuario: string }).usuario, ...secretoWeb(e) };
    } catch {
      return null;
    }
  }

  // Manda el estado a los telefonos (11.8) tras un cambio. Varios cambios seguidos van en un solo envio.
  private avisarEstado(): void {
    if (this.cerrando || this.estadoProgramado || this.nTelefonos === 0) return;
    this.estadoProgramado = true;
    setImmediate(() => {
      this.estadoProgramado = false;
      void this.mandarEstado();
    });
  }

  private async mandarEstado(): Promise<void> {
    if (this.cerrando) return;
    const tels = this.telefonos();
    if (tels.length === 0) return;
    const e = this.estado();
    // al telefono, el estado de siempre: alias y vencimiento (la politica no viaja aqui)
    const permisos = e.permisos.map((x) => ({ alias: x.alias, vence: x.vence }));
    const texto = cod.encode(JSON.stringify({ t: 'estado', desbloqueada: e.desbloqueada, permisos }));
    try {
      const { disp, cliente } = await this.relevo();
      await Promise.allSettled(
        tels.map(async (t) => {
          const x = await hpkeSellarAuth(deB64u(t.pkLecturaX25519), disp.parAgente, infoRelevo('estado'), new Uint8Array(0), texto);
          await cliente.mandar(buzonDe(t), { t: 'estado', enc: b64u(x.enc), ct: b64u(x.ct) });
        }),
      );
    } catch {
      // sin relevo el telefono se entera en el proximo cambio
    }
  }

  // desbloquear o agregar sin frase: lo aprueba el telefono. Responde por su cuenta; si el cliente se va,
  // se deja de esperar (y un agregar se cancela).
  private pedirAlTelefono(s: Socket, p: PedidoTelefono): void {
    const ac = new AbortController();
    s.once('close', () => ac.abort());
    const avisar = () => enviarSiAbierto(s, { t: 'esperando' });
    const trabajo =
      p.op === 'desbloquear'
        ? this.desbloquearConTelefono(ac.signal, avisar)
        : p.op === 'agregar'
          ? this.agregarConTelefono(p.entrada, ac.signal, avisar)
          : p.op === 'programa'
            ? this.programaConTelefono({ programa: p.programa, alias: p.alias, secreto: p.secreto }, ac.signal, avisar)
            : p.op === 'politica'
              ? this.politica(p, ac.signal, avisar)
              : this.generarConTelefono(p, ac.signal, avisar);
    void trabajo
      .catch(() => falla('No se pudo pedir la aprobación al teléfono.'))
      .then((r) => responder(s, r));
  }

  private async desbloquearConTelefono(senal: AbortSignal, avisar: () => void): Promise<Respuesta> {
    this.revisar();
    if (!existsSync(this.r.boveda)) return falla(SIN_BOVEDA);
    if (this.entradas) return ok();
    if (this.telefonos().length === 0) {
      return falla('No hay ningún teléfono emparejado; ábrela con la frase: santo desbloquear --frase', 'sin-telefono');
    }
    avisar();
    const r = await this.aprob.pedir('desbloquear', {}, quienPide('cli'), this.esperaMs, senal, { unir: true });
    if (r.ok) return ok();
    return falla(this.mensajeTelefono(r, 'Rechazaste abrir la bóveda en el teléfono.', 'Ábrela con la frase: santo desbloquear --frase', ''), r.motivo);
  }

  private async agregarConTelefono(
    entrada: Entrada, senal: AbortSignal, avisar: () => void, quien: string = quienPide('cli'), reemplazarWeb = false,
  ): Promise<Respuesta> {
    this.revisar();
    if (!this.entradas || !this.dk) return falla('La bóveda está bloqueada; para guardar sin frase tiene que estar abierta.', 'bloqueada');
    if (this.telefonos().length === 0) return falla('No hay ningún teléfono emparejado; hace falta la frase.', 'sin-telefono');
    let reemplaza = false;
    // antes de molestar al telefono: sin la caja no se puede comprobar el alias (guardarNueva lo vuelve a mirar)
    if (!this.caja.disponible) return falla(CAJA_NO_COMPRUEBA);
    if (this.caja.obtener(entrada.alias)) return falla(yaExiste(entrada.alias));
    const previa = this.entradas.find((e) => e.alias === entrada.alias);
    if (previa) {
      if (!reemplazarWeb) return falla(`Ya existe una credencial con el alias «${entrada.alias}». Quítala primero con: santo quitar ${entrada.alias}`);
      let usada: boolean;
      try {
        usada = (await this.puerta.sistemas()).some((x) => x.alias === entrada.alias);
      } catch {
        return falla('No se pudo leer la bóveda.');
      }
      if (previa.tipo !== 'web' || entrada.tipo !== 'web' || usada) {
        return falla(`Ya existe una credencial «${entrada.alias}» que está en uso; ponle otro nombre al sistema.`);
      }
      reemplaza = true;
    }
    avisar();
    // nunca el valor de la credencial en el detalle (11.5); si reemplaza una web sin uso, el detalle lo dice
    const detalle = { alias: entrada.alias, tipo: entrada.tipo, destino: recortar(destino(entrada), TOPE_DESTINO), ...(reemplaza ? { reemplaza: true } : {}) };
    // la persona esta en su terminal: espera lo que vive la solicitud
    const r = await this.aprob.pedir('agregar', detalle, quien, VIGENCIA_LOCAL_MS, senal, {
      alias: entrada.alias,
      datos: entrada,
      cancelarAlIrse: true,
    });
    if (r.ok) return ok();
    return falla(
      this.mensajeTelefono(r, `Rechazaste guardar «${entrada.alias}» en el teléfono.`, 'Guárdala con la frase.', entrada.alias),
      r.motivo,
    );
  }

  // generar: pide la aprobacion `generar`; al aceptarla, `actuar` crea el usuario, lo guarda y entrega la clave.
  private async generarConTelefono(p: PedidoGenerar, senal: AbortSignal, avisar: () => void): Promise<Respuesta> {
    this.revisar();
    if (!this.entradas || !this.dk) return falla('La bóveda está bloqueada; para generar tiene que estar abierta.', 'bloqueada');
    if (this.telefonos().length === 0) {
      return falla('Generar necesita un teléfono emparejado: ahí se entrega la clave una sola vez. Empareja uno con: santo emparejar', 'sin-telefono');
    }
    const admin = this.entradas.find((e) => e.alias === p.admin);
    if (!admin) return falla(noExiste(p.admin));
    // la credencial de cPanel fuera de su horario: muro, sin pedir nada al telefono
    const fuera = this.fueraDeHorario(p.admin);
    if (fuera !== null) {
      this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias: p.admin, uso: 'generar', destino: destino(admin), codigo: null, origen: p.origen, resultado: 'horario' });
      return falla(fuera);
    }
    const adminEntrada = this.deMemoria(admin);
    let n: ReturnType<typeof prepararNombres>;
    try {
      n = prepararNombres(adminEntrada, p.usuario, p.base);
    } catch (e) {
      return falla(e instanceof Error ? e.message : PEDIDO_INVALIDO);
    }
    const nuevo = p.nuevo ?? p.usuario;
    if (!zAlias.safeParse(nuevo).success) return falla(`«${nuevo}» no sirve como alias de la credencial nueva; indica otro con el segundo argumento.`);
    if (!this.caja.disponible) return falla(CAJA_NO_COMPRUEBA);
    if (this.entradas.some((e) => e.alias === nuevo) || this.caja.obtener(nuevo)) {
      return falla(`Ya existe una credencial con el alias «${nuevo}». Quítala primero con: santo quitar ${nuevo}`);
    }
    avisar();
    const permisos = p.soloLectura ? 'SELECT' : 'SELECT, INSERT, UPDATE, DELETE';
    // nunca la clave ni el token en el detalle (11.5)
    const detalle = { alias: nuevo, admin: p.admin, usuario: n.usuario, base: n.base, permisos };
    const r = await this.aprob.pedir('generar', detalle, quienPide(p.origen), VIGENCIA_LOCAL_MS, senal, {
      alias: nuevo,
      datos: { admin: p.admin, nuevo, usuario: n.usuario, base: n.base, soloLectura: p.soloLectura, origen: p.origen },
      cancelarAlIrse: true,
    });
    if (r.ok) return ok({ alias: nuevo });
    return falla(this.mensajeTelefono(r, `Rechazaste generar «${nuevo}» en el teléfono.`, 'Genera el usuario a mano en cPanel y agrégalo con santo agregar.', nuevo), r.motivo);
  }

  // la entrada en claro, solo para pasarla un instante a quien habla con cPanel
  private deMemoria(e: EntradaMem): Entrada {
    return { alias: e.alias, tipo: e.tipo, plantilla: e.plantilla, secreto: dec.decode(e.secreto) } as Entrada;
  }

  // Lo que se hace al aprobarse `generar` (11.7). Devuelve true o el texto del error.
  private async generarAprobado(v: Viva, tel: TelefonoGuardado, generacion: number): Promise<true | string> {
    const d = v.datos as { admin: string; nuevo: string; usuario: string; base: string; soloLectura: boolean; origen?: string };
    this.revisar();
    const mem = this.entradas?.find((e) => e.alias === d.admin);
    if (!this.entradas || !this.dk || generacion !== this.generacion || !mem) return 'La bóveda se bloqueó antes de la aprobación.';
    // la franja pudo terminar mientras se esperaba la aprobacion: no se crea nada en cPanel
    const fuera = this.fueraDeHorario(d.admin, true);
    if (fuera !== null) {
      this.anotarSeguro({ hora: new Date(this.ahora()).toISOString(), alias: d.admin, uso: 'generar', destino: destino(mem), codigo: null, origen: d.origen ?? '-', resultado: 'horario' });
      return fuera;
    }
    // el alias pudo ocuparse mientras esperaba la aprobacion: se mira de nuevo antes de crear nada en cPanel
    // (en la boveda o en la caja de programas; sin la caja a la vista no se crea nada, porque no se podria guardar)
    const ocupado = await this.enSerie(async () => (this.caja.disponible ? ((this.entradas?.some((e) => e.alias === d.nuevo) ?? false) || this.caja.obtener(d.nuevo) !== undefined) : null));
    if (ocupado === null) return CAJA_NO_COMPRUEBA;
    if (ocupado) return `Ya existe una credencial con el alias «${d.nuevo}»; no se creó nada.`;
    const admin = this.deMemoria(mem);
    if (admin.tipo !== 'http') return 'La credencial de administración no es http.';
    // hablar con cPanel es un uso de la credencial de administracion: cuenta para su tope
    this.usos.anotar(d.admin);
    let g: Awaited<ReturnType<typeof generarMysql>>;
    try {
      g = await generarMysql({ admin, alias: d.nuevo, usuario: d.usuario, base: d.base, soloLectura: d.soloLectura, ...(this.fetchCpanel ? { fetch: this.fetchCpanel } : {}) });
    } catch (e) {
      return e instanceof Error ? e.message : 'cPanel falló.';
    }
    // un solo camino de deshacer: dice la verdad sobre si el usuario se pudo borrar
    const usuarioCpanel = g.entrada.plantilla.usuario;
    const deshacer = async (causa: string): Promise<string> => {
      const borrado = await borrarUsuarioMysql(admin, usuarioCpanel, this.fetchCpanel);
      return `${causa} ${borrado ? 'Se borró el usuario creado.' : `No se pudo borrar el usuario «${usuarioCpanel}» de cPanel; bórralo a mano.`}`;
    };
    // si se bloqueo mientras cPanel respondia, no se entrega ni se guarda nada: se deshace
    if (generacion !== this.generacion) return deshacer(BLOQUEADA_A_MITAD);
    const clave = cod.encode(g.clave);
    try {
      // se entrega primero: si el telefono no la recibe, no queda una credencial cuya clave nadie conoce
      try {
        const { disp, cliente } = await this.relevo();
        const x = await hpkeSellarAuth(deB64u(tel.pkEntregaX25519), disp.parAgente, infoRelevo('generada', v.id), new Uint8Array(0), clave);
        await cliente.mandar(buzonDe(tel), { t: 'generada', id: b64u(v.id), enc: b64u(x.enc), ct: b64u(x.ct) });
      } catch {
        return deshacer('No se pudo entregar la clave al teléfono.');
      }
      // si la boveda se cerro en el medio, no se guarda en una boveda cerrada
      const r = await this.agregarAprobado(g.entrada, generacion);
      if (!r.ok) return deshacer(r.mensaje);
      return true;
    } finally {
      clave.fill(0);
    }
  }

  /** Texto para quien pidio cuando el telefono no aprobo. */
  private mensajeTelefono(r: Extract<ResultadoPedir, { ok: false }>, rechazada: string, respaldo: string, alias: string): string {
    switch (r.motivo) {
      case 'rechazada':
        return r.detalle === 'pausa' ? `${rechazada} ${PAUSA_TEXTO}` : rechazada;
      case 'sin-respuesta':
      case 'vencida':
        return PEDI_APROBACION;
      case 'relevo':
        return `No se pudo avisar a tu teléfono: ${r.detalle ?? 'el relevo no responde.'} ${respaldo}`;
      case 'pausa':
        return `${PAUSA_TEXTO} ${respaldo}`;
      case 'freno':
        return r.detalle === 'alias' ? frenoAlias(alias) : `${FRENO_PENDIENTES} ${respaldo}`;
      case 'fallo':
        return r.detalle ?? 'El teléfono aprobó, pero no se pudo completar.';
      case 'cancelada':
        return r.detalle === 'bloqueo' ? 'La bóveda se bloqueó mientras esperaba la aprobación; vuelve a intentar.' : 'Cancelado.';
      case 'sin-telefono':
        return respaldo;
    }
  }

  // Si el uso puede correr ya, lo que hace falta pedirle al telefono, o el error.
  private chequearUso(p: PedidoUsar, preguntado = false): Chequeo {
    if (!this.entradas) {
      // bloqueada: la copia de los horarios decide antes de pedir desbloquear (sin copia o sin el alias, como siempre)
      const fuera = this.fueraDeHorario(p.alias, preguntado);
      return fuera !== null ? { error: fuera, motivo: 'horario' } : { pedir: 'desbloquear' };
    }
    const mem = this.entradas.find((e) => e.alias === p.alias);
    if (!mem) return { error: noExiste(p.alias) };
    if (TIPO_DE_USO[p.uso] !== mem.tipo) {
      return { error: `La credencial «${p.alias}» es de tipo ${mem.tipo}; no sirve para ${p.uso}.`, mem };
    }
    // el horario es un muro: fuera de la franja no se pregunta al telefono, ni con permiso ni sin el
    const fuera = this.fueraDeHorario(p.alias, preguntado);
    if (fuera !== null) return { error: fuera, mem, motivo: 'horario' };
    // siempre: cada uso pregunta, haya o no permiso (y el tope no pregunta ademas)
    if (mem.politica?.siempre) return { pedir: 'uso', mem };
    const vence = this.permisos.get(p.alias);
    // sin permiso se pide solo el permiso, aunque el tope este alcanzado: aprobarlo no da otra tanda (el uso termina
    // sin correr y el siguiente, pasado el freno de 20 s por alias, pide el tope)
    if (vence === undefined) return { pedir: 'permiso', mem };
    const tope = this.topeAlcanzado(mem);
    if (tope !== null) return { pedir: 'tope', mem, tope, usos: this.usos.usos(p.alias) };
    return { listo: mem, vence };
  }

  // El tope de la credencial si ya se alcanzo en la ventana; null si no tiene o no se alcanzo. Con `siempre` cada
  // uso pregunta al telefono (Task 6): el tope no pregunta ademas.
  private topeAlcanzado(mem: EntradaMem): number | null {
    const t = mem.politica?.tope;
    if (t === undefined || mem.politica?.siempre) return null;
    return this.usos.usos(mem.alias) >= t ? t : null;
  }

  // El texto cuando el telefono no dio otra tanda. Si el telefono desaparecio entre el chequeo y el pedido, el mismo
  // texto que sin telefono (dice el tope y como subirlo).
  private mensajeTopeNoDado(r: Extract<ResultadoPedir, { ok: false }>, alias: string, tope: number): string {
    if (r.motivo === 'sin-telefono') return mensajeTopeSinTelefono(alias, tope);
    return this.mensajeTelefono(r, mensajeTopeRechazado(alias), respaldoTope(alias), alias);
  }

  // Devuelve el estado del uso si se acepto; si se rechazo, responde y devuelve undefined.
  // Sin permiso (o con la boveda bloqueada) y con un telefono emparejado, pide la aprobacion y espera
  // hasta 60 s sin trabar la conexion: si el cliente se va, deja de esperar.
  private async usar(s: Socket, p: PedidoUsar): Promise<{ cola: ColaBytes } | undefined> {
    this.revisar();
    const fila = (mem?: EntradaMem) => ({
      hora: new Date(this.ahora()).toISOString(),
      alias: p.alias,
      uso: p.uso,
      destino: mem ? destino(mem) : '',
      origen: p.origen,
    });
    const c = this.chequearUso(p);
    if ('listo' in c) return { cola: this.correrUso(s, p, c.listo, c.vence, new ColaBytes()) };
    if ('error' in c || this.telefonos().length === 0) {
      // sin telefono, como la 1a; un rechazo del horario o del tope se anota como tal
      const m =
        'error' in c
          ? c.error
          : c.pedir === 'desbloquear'
            ? MENSAJE_BLOQUEADA
            : c.pedir === 'tope'
              ? mensajeTopeSinTelefono(p.alias, c.tope)
              : c.pedir === 'uso'
                ? sinTelefonoSiempre(p.alias)
                : mensajeFaltaPermiso(p.alias);
      const resultado = 'error' in c ? (c.motivo === 'horario' ? 'horario' : 'rechazado') : c.pedir === 'tope' ? 'tope' : 'rechazado';
      this.anotarSeguro({ ...fila(c.mem), codigo: null, resultado });
      await responder(s, falla(m));
      return undefined;
    }

    const cola = new ColaBytes();
    const ac = new AbortController();
    s.once('close', () => {
      cola.cerrar();
      ac.abort();
    });
    enviarSiAbierto(s, { t: 'esperando' });
    const quien = quienPide(p.origen);
    const bloqueada = c.pedir === 'desbloquear';
    const porTope = c.pedir === 'tope';
    // un bloqueo despues de este punto deja sin efecto la huella de un solo uso
    const gen = this.generacion;
    const pedido =
      c.pedir === 'uso'
        ? // una huella para este uso: sin unir (cada uso la suya), vive 60 s y se cancela si quien pide se va
          this.aprob.pedir(
            'uso',
            { alias: p.alias, tipo: c.mem.tipo, destino: recortarParaTelefono(destino(c.mem), TOPE_DESTINO_TELEFONO) },
            quien,
            Math.min(this.esperaMs, ESPERA_USO_UNICO_MS),
            ac.signal,
            { alias: p.alias, cancelarAlIrse: true, vigenciaMs: ESPERA_USO_UNICO_MS },
          )
        : c.pedir === 'desbloquear'
        ? this.aprob.pedir('desbloquear', { alias: p.alias }, quien, this.esperaMs, ac.signal, { alias: p.alias, unir: true })
        : c.pedir === 'tope'
          ? // el detalle exacto que entiende el telefono: sin claves de mas ni secretos
            this.aprob.pedir(
              'tope',
              { alias: p.alias, tipo: c.mem.tipo, destino: recortarParaTelefono(destino(c.mem), TOPE_DESTINO_TELEFONO), tope: c.tope, usos: c.usos },
              quien,
              this.esperaMs,
              ac.signal,
              { alias: p.alias, unir: true },
            )
          : this.aprob.pedir(
              'permiso',
              { alias: p.alias, tipo: c.mem!.tipo, destino: recortar(destino(c.mem!), TOPE_DESTINO) },
              quien,
              this.esperaMs,
              ac.signal,
              { alias: p.alias, unir: true },
            );
    void pedido
      .catch((): ResultadoPedir => ({ ok: false, motivo: 'fallo' }))
      .then((r) => {
        if (ac.signal.aborted) {
          this.anotarSeguro({ ...fila(c.mem), codigo: null, resultado: porTope ? 'tope' : 'rechazado' });
          return;
        }
        this.revisar();
        let c2 = this.chequearUso(p, true);
        // con `siempre`, la huella que llego a este uso lo deja correr una vez, sin permiso: la de un `uso` (que nadie
        // mas espera) o la de un desbloqueo (si varios usos esperaban el mismo, corre solo el primero). Corta al
        // bloquearse la boveda o al terminar la franja del horario (correrUso).
        if (r.ok && 'pedir' in c2 && c2.pedir === 'uso' && gen === this.generacion && (c.pedir === 'uso' || (bloqueada && !this.huellasUsadas.has(r)))) {
          if (bloqueada) this.huellasUsadas.add(r);
          c2 = { listo: c2.mem, vence: Infinity };
        }
        let m: string;
        if (!r.ok) {
          m = c.pedir === 'tope'
            ? this.mensajeTopeNoDado(r, p.alias, c.tope)
            : this.mensajeTelefono(r, mensajeRechazada(p.alias), c.pedir === 'uso' ? pideSiempre(p.alias) : respaldoUso(p.alias, bloqueada), p.alias);
        } else if ('listo' in c2) {
          this.correrUso(s, p, c2.listo, c2.vence, cola);
          return;
        } else if ('error' in c2) m = c2.error;
        else if (c2.pedir === 'desbloquear') m = MENSAJE_BLOQUEADA;
        // aprobada la tanda, otros usos que esperaban la misma aprobacion la llenaron antes que este
        else if (c2.pedir === 'tope' && porTope) m = mensajeTopeOtraVez(p.alias, c2.tope);
        // aprobado un permiso o un desbloqueo con el tope alcanzado: eso no da otra tanda, y el freno de 20 s por
        // alias no deja pedir el tope ya; el siguiente intento lo pide
        else if (c2.pedir === 'tope') m = mensajeTopeTrasAprobar(p.alias, c2.tope);
        // la huella ya se uso (otro uso que esperaba el mismo desbloqueo) o la boveda se bloqueo en medio
        else if (c2.pedir === 'uso') m = `${pideSiempre(p.alias)} Vuelve a intentar.`;
        else m = mensajeFaltaPermiso(p.alias);
        // aprobado, pero abierta la boveda su horario lo deja fuera (o la hora salio de la franja mientras tanto)
        const porHorario = r.ok && 'error' in c2 && c2.motivo === 'horario';
        const topeOtraVez = r.ok && 'pedir' in c2 && c2.pedir === 'tope';
        const resultado = porHorario ? 'horario' : porTope || topeOtraVez ? 'tope' : 'rechazado';
        this.anotarSeguro({ ...fila(c.mem ?? ('mem' in c2 ? c2.mem : undefined)), codigo: null, resultado });
        void responder(s, falla(m, r.ok ? undefined : r.motivo));
      });
    return { cola };
  }

  // Corre el uso ya permitido.
  private correrUso(s: Socket, p: PedidoUsar, mem: EntradaMem, vence: number, cola: ColaBytes): ColaBytes {
    const fila = { hora: new Date(this.ahora()).toISOString(), alias: p.alias, uso: p.uso, destino: destino(mem), origen: p.origen };
    this.ultimoUso = this.ahora();
    // todo uso aceptado cuenta para el tope (tambien sin tope: puede ponerse despues)
    this.usos.anotar(p.alias);
    // copias propias: si la boveda se bloquea a mitad, el tachado de este uso sigue sirviendo
    const secretos = (this.entradas ?? [mem]).flatMap((e) => secretosParaTachar(e));
    const entrada = {
      alias: mem.alias,
      tipo: mem.tipo,
      plantilla: structuredClone(mem.plantilla),
      secreto: dec.decode(mem.secreto),
    } as Entrada;
    const tOut = (salidaSinTachar(p.uso, p.args) ? sinTachar : this.tachar)(secretos);
    const tErr = this.tachar(secretos);
    const ac = new AbortController();
    let terminado = false;
    this.enCurso.set(ac, p.alias);
    s.once('close', () => {
      cola.cerrar();
      if (!terminado) ac.abort();
    });
    const limite = p.limiteMs !== undefined ? setTimeout(() => ac.abort(), Math.min(p.limiteMs, LIMITE_MAX_MS)) : undefined;
    // el permiso (o el bloqueo de las 8 h, o el fin de la franja del horario) es el limite del uso: al llegar,
    // revisar() lo aborta
    const h = mem.politica?.horario;
    const finFranja = h ? finDeFranja(h, new Date(this.ahora())) : null;
    const hasta = Math.min(vence, this.desbloqueadaEn + BLOQUEO_TOTAL_MS, finFranja ?? Infinity);
    const finPermiso = setTimeout(() => this.revisar(), Math.min(Math.max(0, hasta - this.ahora()) + 50, 2 ** 31 - 1));
    finPermiso.unref();
    const escribir = (t: 'salida' | 'error', b: Uint8Array) => {
      if (b.length > 0 && !s.destroyed && s.writable) enviar(s, { t, d: Buffer.from(b).toString('base64') });
    };
    const flujo: FlujoUso = {
      entrada: cola,
      salida: (b) => escribir('salida', tOut.pasar(b)),
      error: (b) => escribir('error', tErr.pasar(b)),
      drenar: () => {
        if (s.destroyed || s.writableLength < TOPE_PENDIENTE_SOCKET) return undefined;
        return new Promise<void>((r) => {
          const fin = () => {
            s.off('drain', fin);
            s.off('close', fin);
            r();
          };
          s.once('drain', fin);
          s.once('close', fin);
        });
      },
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
    return cola;
  }
}

// Escribe el ultimo mensaje y cierra la escritura; espera a que salga. `conPlazo` es para las operaciones de un
// pedido y una respuesta: a un cliente que pide y no lee (la respuesta de `entregar` puede pasar de 700 KiB) se le
// corta la conexion en vez de guardarle la respuesta. El final de un `usar` no lleva plazo: quien recibe su salida
// puede ir lento a proposito (una tuberia), y ese camino ya tiene su propio freno.
function responder(s: Socket, msg: Mensaje | RespuestaEntrega, conPlazo = false): Promise<void> {
  return new Promise<void>((res) => {
    if (s.destroyed || !s.writable) return res();
    const plazo = conPlazo ? setTimeout(() => s.destroy(), PLAZO_RESPUESTA_MS) : undefined;
    const listo = () => {
      clearTimeout(plazo);
      res();
    };
    s.once('close', listo);
    s.end(JSON.stringify(msg) + '\n', listo);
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
