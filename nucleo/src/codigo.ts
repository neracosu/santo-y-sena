// Compromiso previo y codigo de 4 digitos. Ver protocolo/ESPECIFICACION.md seccion 5, pasos 1 a 4.
import { ETIQUETA_COMPROMISO, ETIQUETA_CODIGO } from "./constantes.js";
import { ErrorAprobacion } from "./errores.js";
import { huella, idCrudo, type FragmentoEnlace, type RegistroInvitacion } from "./invitacion.js";
import { azar, hpkeNuevo, sha256, type Bytes } from "./primitivas.js";

export interface EstadoReceptor { publica: Bytes; par: CryptoKeyPair; nR: Bytes }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

function compromisoDe(publicaR: Bytes, nR: Bytes): Bytes {
  return sha256(utf8(ETIQUETA_COMPROMISO), publicaR, nR);
}

/** Paso 1: par HPKE nuevo (un solo uso) y n_R; C = SHA-256(etiqueta || pk_R || n_R). */
export async function iniciarApertura(): Promise<{ compromiso: Bytes; estado: EstadoReceptor }> {
  const { publica, par } = await hpkeNuevo();
  const nR = azar(32);
  return { compromiso: compromisoDe(publica, nR), estado: { publica, par, nR } };
}

/** Paso 2: n_E, 32 bytes al azar. E no la usa directo: recibirSolicitud (aprobacion.ts) la llama despues de recibir C y guarda n_E. */
export function nuevoReto(): Bytes {
  return azar(32);
}

/** Paso 3: E recalcula C y compara sin salida anticipada. Nunca lanza. */
export function verificarRevelacion(compromiso: Bytes, publicaR: Bytes, nR: Bytes): boolean {
  if (compromiso.length !== 32 || publicaR.length !== 32 || nR.length !== 32) return false;
  const esperado = compromisoDe(publicaR, nR);
  let dif = 0;
  for (let i = 0; i < 32; i++) dif |= esperado[i]! ^ compromiso[i]!;
  return dif === 0;
}

/** Paso 4: id va como 16 bytes crudos (igual que en la cabecera). Siempre 4 caracteres. */
export function calcularCodigo(id: string, emisorPublica: Bytes, publicaR: Bytes, nE: Bytes, nR: Bytes): string {
  if (emisorPublica.length !== 32 || publicaR.length !== 32 || nE.length !== 32 || nR.length !== 32) {
    throw new Error("largo invalido");
  }
  const h = sha256(utf8(ETIQUETA_CODIGO), idCrudo(id), emisorPublica, publicaR, nE, nR);
  const n = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
  return String(n % 10000).padStart(4, "0");
}

/**
 * Paso 4 de R: comprueba huella(IK_E del registro) == huella del enlace ANTES de calcular el codigo
 * (spec seccion 5, paso 4). Si no coincide lanza ErrorAprobacion('huella') y no calcula nada.
 */
export function codigoReceptor(registro: RegistroInvitacion, fragmento: FragmentoEnlace, estado: EstadoReceptor, nE: Bytes): string {
  const h = huella(registro.emisorPublica);
  const esperada = fragmento.huellaEmisor;
  if (h.length !== esperada.length || h.some((v, i) => v !== esperada[i])) throw new ErrorAprobacion("huella");
  return calcularCodigo(registro.id, registro.emisorPublica, estado.publica, nE, estado.nR);
}

/** Quita espacios y '-'; exactamente 4 digitos ASCII o null. */
export function normalizarCodigo(entrada: string): string | null {
  const s = entrada.replace(/[ -]/g, "");
  return /^[0-9]{4}$/.test(s) ? s : null;
}
