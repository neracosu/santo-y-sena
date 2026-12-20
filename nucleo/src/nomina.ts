// Nomina del equipo (fase 3). Ver protocolo/ESPECIFICACION.md, «Equipos: nomina y pase de plan (fase 3)».
// Un equipo es una lista firmada: S la guarda y la reparte, pero no puede inventar miembros. Cada cliente verifica
// la cadena desde la llave de administracion que fijo al unirse.
//
//   cuerpo    = uint8(version) || equipo(16) || uint64_be(serie) || anterior(32) || firmante(32)
//               || uint16_be(n) || miembro_1 || ... || miembro_n
//   miembro   = ik(32) || hpke(32) || uint8(rol) || nombre_cifrado(105)
//   firma     = Ed25519.Sign(firmante, "SyS v1 nomina" || cuerpo)
//   documento = cuerpo || firma(64)
//   eslabon   = SHA-256("SyS v1 eslabon" || documento)
//
// Todos los campos son de largo fijo; el unico numero de elementos (n) va antes de la lista. Los miembros van
// ordenados por ik (bytes, ascendente estricto): una sola codificacion por contenido, y un duplicado es un desorden.
import { ErrorEquipo } from "./errores-equipos.js";
import { cifrar, concatenar, descifrar, firmar, hkdf, sha256, verificar, type Bytes } from "./primitivas.js";

export const ETIQUETA_NOMINA = "SyS v1 nomina";
export const ETIQUETA_ESLABON = "SyS v1 eslabon";
export const ETIQUETA_NOMBRES = "SyS v1 nombres";

export const VERSION_NOMINA = 1;
/** Bytes UTF-8 maximos de un nombre. */
export const MAX_NOMBRE = 64;
/** nonce(24) || AEAD( uint8(largo) || nombre || ceros hasta 64 ) con su etiqueta de 16: siempre 105 bytes. */
export const LARGO_NOMBRE_CIFRADO = 24 + 1 + MAX_NOMBRE + 16;
export const LARGO_MIEMBRO = 32 + 32 + 1 + LARGO_NOMBRE_CIFRADO;
/** El formato lleva la cuenta en uint16. */
export const MAX_MIEMBROS = 65535;

const LARGO_EQUIPO = 16;
const LARGO_CABEZA = 1 + LARGO_EQUIPO + 8 + 32 + 32 + 2;
const LARGO_FIRMA = 64;
const ROL_ADMIN = 1;
const ROL_MIEMBRO = 2;

export type Rol = "admin" | "miembro";
export interface Miembro { ik: Bytes; hpke: Bytes; nombreCifrado: Bytes; rol: Rol }
/** Lo que se firma, sin `version` (siempre 1) ni `firmante` (lo pone quien firma). */
export interface DatosNomina { equipo: Bytes; serie: number; anterior: Bytes; miembros: Miembro[] }
export interface Nomina extends DatosNomina { version: 1; firmante: Bytes }
/** Una nomina leida de un documento: trae ademas su firma y su eslabon (el hash que la siguiente debe citar). */
export interface NominaLeida extends Nomina { firma: Bytes; eslabon: Bytes }
export interface IdentidadFirma { publica: Bytes; privada: Bytes }
/** Lo que el cliente fijo al unirse: el id del equipo y la llave de administracion de quien lo creo. */
export interface AnclaEquipo { equipo: Bytes; llaveAdmin: Bytes }

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const esBytes = (b: unknown, largo: number): b is Bytes => b instanceof Uint8Array && b.length === largo;
const iguales = (a: Bytes, b: Bytes): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const SIN_ANTERIOR = new Uint8Array(32);

function comparar(a: Bytes, b: Bytes): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

function uint64be(n: number): Bytes {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
}

const serieValida = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1;

// Reglas de la lista, comunes a codificar y a leer. Supone los miembros ya en el orden del documento.
function exigirLista(miembros: Miembro[]): void {
  for (let i = 1; i < miembros.length; i++) {
    const c = comparar(miembros[i - 1]!.ik, miembros[i]!.ik);
    if (c === 0) throw new ErrorEquipo("nomina:duplicado");
    if (c > 0) throw new ErrorEquipo("nomina:orden");
  }
  if (!miembros.some((m) => m.rol === "admin")) throw new ErrorEquipo("nomina:sin-admin");
}

/** El cuerpo canonico. Ordena los miembros por ik y aplica todas las reglas de forma. */
export function cuerpoNomina(n: DatosNomina & { firmante: Bytes }): Bytes {
  if (!esBytes(n.equipo, LARGO_EQUIPO) || !esBytes(n.anterior, 32) || !esBytes(n.firmante, 32) || !Array.isArray(n.miembros)) {
    throw new ErrorEquipo("nomina:forma");
  }
  if (!serieValida(n.serie)) throw new ErrorEquipo("nomina:serie");
  if (n.miembros.length > MAX_MIEMBROS) throw new ErrorEquipo("nomina:forma");
  for (const m of n.miembros) {
    if (!esBytes(m.ik, 32) || !esBytes(m.hpke, 32) || !esBytes(m.nombreCifrado, LARGO_NOMBRE_CIFRADO)) throw new ErrorEquipo("nomina:forma");
    if (m.rol !== "admin" && m.rol !== "miembro") throw new ErrorEquipo("nomina:rol");
  }
  const orden = [...n.miembros].sort((a, b) => comparar(a.ik, b.ik));
  exigirLista(orden);
  return concatenar(
    Uint8Array.of(VERSION_NOMINA), n.equipo, uint64be(n.serie), n.anterior, n.firmante,
    Uint8Array.of(orden.length >> 8, orden.length & 255),
    ...orden.map((m) => concatenar(m.ik, m.hpke, Uint8Array.of(m.rol === "admin" ? ROL_ADMIN : ROL_MIEMBRO), m.nombreCifrado)),
  );
}

/**
 * Firma una nomina y devuelve el documento (cuerpo || firma). Solo aplica las reglas de forma: quien arma una
 * cadena usa nominaInicial y nominaSiguiente, que ademas comprueban que `admin` pueda firmar.
 */
export function firmarNomina(n: DatosNomina, admin: IdentidadFirma): Bytes {
  const cuerpo = cuerpoNomina({ ...n, firmante: admin.publica });
  return concatenar(cuerpo, firmar(admin.privada, concatenar(utf8(ETIQUETA_NOMINA), cuerpo)));
}

/** SHA-256("SyS v1 eslabon" || documento): lo que la nomina siguiente lleva en `anterior`. */
export function eslabonNomina(documento: Bytes): Bytes {
  return sha256(utf8(ETIQUETA_ESLABON), documento);
}

/**
 * Lectura estricta de un documento. Comprueba la forma (largos, version, serie, roles, orden, sin duplicados, al
 * menos un admin, ni un byte de mas); NO verifica la firma ni la cadena: para eso estan verificarNomina*.
 */
export function leerNomina(documento: Bytes): NominaLeida {
  if (!(documento instanceof Uint8Array) || documento.length < LARGO_CABEZA + LARGO_FIRMA) throw new ErrorEquipo("nomina:forma");
  if (documento[0] !== VERSION_NOMINA) throw new ErrorEquipo("nomina:version");
  let o = 1;
  const tomar = (n: number): Bytes => documento.slice(o, (o += n));
  const equipo = tomar(LARGO_EQUIPO);
  const serieGrande = new DataView(documento.buffer, documento.byteOffset + o, 8).getBigUint64(0, false);
  o += 8;
  if (serieGrande < 1n || serieGrande > BigInt(Number.MAX_SAFE_INTEGER)) throw new ErrorEquipo("nomina:serie");
  const anterior = tomar(32);
  const firmante = tomar(32);
  const n = (documento[o]! << 8) | documento[o + 1]!;
  o += 2;
  if (documento.length !== LARGO_CABEZA + n * LARGO_MIEMBRO + LARGO_FIRMA) throw new ErrorEquipo("nomina:forma");
  const miembros: Miembro[] = [];
  for (let i = 0; i < n; i++) {
    const ik = tomar(32);
    const hpke = tomar(32);
    const rol = documento[o++];
    if (rol !== ROL_ADMIN && rol !== ROL_MIEMBRO) throw new ErrorEquipo("nomina:rol");
    miembros.push({ ik, hpke, rol: rol === ROL_ADMIN ? "admin" : "miembro", nombreCifrado: tomar(LARGO_NOMBRE_CIFRADO) });
  }
  exigirLista(miembros);
  const firma = tomar(LARGO_FIRMA);
  return { version: 1, equipo, serie: Number(serieGrande), anterior, firmante, miembros, firma, eslabon: eslabonNomina(documento) };
}

export function buscarMiembro(n: { miembros: Miembro[] }, ik: Bytes): Miembro | null {
  return n.miembros.find((m) => iguales(m.ik, ik)) ?? null;
}

const esAdmin = (n: { miembros: Miembro[] }, ik: Bytes): boolean => buscarMiembro(n, ik)?.rol === "admin";

function exigirFirma(documento: Bytes, n: NominaLeida): void {
  const cuerpo = documento.subarray(0, documento.length - LARGO_FIRMA);
  if (!verificar(n.firmante, concatenar(utf8(ETIQUETA_NOMINA), cuerpo), n.firma)) throw new ErrorEquipo("nomina:firma");
}

/**
 * La primera nomina de un equipo (serie 1), contra lo fijado al unirse: la firma la llave de administracion
 * fijada, que debe figurar en ella como admin, y no cita ninguna anterior.
 */
export function verificarNominaInicial(documento: Bytes, ancla: AnclaEquipo): NominaLeida {
  if (!esBytes(ancla.equipo, LARGO_EQUIPO) || !esBytes(ancla.llaveAdmin, 32)) throw new ErrorEquipo("nomina:forma");
  const n = leerNomina(documento);
  if (!iguales(n.equipo, ancla.equipo)) throw new ErrorEquipo("nomina:equipo");
  if (n.serie !== 1) throw new ErrorEquipo("nomina:serie");
  if (!iguales(n.firmante, ancla.llaveAdmin)) throw new ErrorEquipo("nomina:firmante");
  exigirFirma(documento, n);
  if (!esAdmin(n, n.firmante)) throw new ErrorEquipo("nomina:firmante");
  if (!iguales(n.anterior, SIN_ANTERIOR)) throw new ErrorEquipo("nomina:eslabon");
  return n;
}

/**
 * Un paso de la cadena. `anteriorConfiable` es un documento YA verificado (el que el cliente guardo); `documento`
 * viene de S. Exige: mismo equipo, serie = anterior + 1, `anterior` = eslabon del documento previo, y firma valida
 * de alguien que era admin en la nomina ANTERIOR (asi cambian los administradores).
 */
export function verificarNominaSiguiente(anteriorConfiable: Bytes, documento: Bytes): NominaLeida {
  const previa = leerNomina(anteriorConfiable);
  const n = leerNomina(documento);
  if (!iguales(n.equipo, previa.equipo)) throw new ErrorEquipo("nomina:equipo");
  if (n.serie !== previa.serie + 1) throw new ErrorEquipo("nomina:serie");
  if (!iguales(n.anterior, previa.eslabon)) throw new ErrorEquipo("nomina:eslabon");
  if (!esAdmin(previa, n.firmante)) throw new ErrorEquipo("nomina:firmante");
  exigirFirma(documento, n);
  return n;
}

/** La cadena completa, de la serie 1 en adelante, contra lo fijado. Devuelve la ultima nomina. */
export function verificarCadena(documentos: Bytes[], ancla: AnclaEquipo): NominaLeida {
  if (!Array.isArray(documentos) || documentos.length === 0) throw new ErrorEquipo("nomina:forma");
  let ultima = verificarNominaInicial(documentos[0]!, ancla);
  for (let i = 1; i < documentos.length; i++) ultima = verificarNominaSiguiente(documentos[i - 1]!, documentos[i]!);
  return ultima;
}

/** Crea el equipo: nomina de serie 1 firmada por `admin`, que debe venir en `miembros` con rol admin. */
export function nominaInicial(p: { equipo: Bytes; admin: IdentidadFirma; miembros: Miembro[] }): Bytes {
  const documento = firmarNomina({ equipo: p.equipo, serie: 1, anterior: SIN_ANTERIOR, miembros: p.miembros }, p.admin);
  if (!esAdmin(p, p.admin.publica)) throw new ErrorEquipo("nomina:firmante");
  return documento;
}

/** La nomina que sigue a `anterior` (documento ya verificado). `admin` debe ser admin en `anterior`. */
export function nominaSiguiente(p: { anterior: Bytes; admin: IdentidadFirma; miembros: Miembro[] }): Bytes {
  const previa = leerNomina(p.anterior);
  if (!esAdmin(previa, p.admin.publica)) throw new ErrorEquipo("nomina:firmante");
  return firmarNomina({ equipo: previa.equipo, serie: previa.serie + 1, anterior: previa.eslabon, miembros: p.miembros }, p.admin);
}

// ---------- nombres: cifrados con la llave del equipo, que S no tiene ----------

function claveNombres(kEquipo: Bytes, equipo: Bytes): Bytes {
  if (!esBytes(kEquipo, 32) || !esBytes(equipo, LARGO_EQUIPO)) throw new ErrorEquipo("nombre:llave");
  return hkdf(kEquipo, equipo, ETIQUETA_NOMBRES, 32);
}

/**
 * nombre_cifrado = nonce(24) || XChaCha20-Poly1305(K_nombres, nonce, uint8(largo) || nombre || ceros, aad = equipo || ik),
 * con K_nombres = HKDF(k_equipo, salt = equipo, info = "SyS v1 nombres"). El relleno hasta 64 bytes hace que todos
 * midan lo mismo; el aad ata el nombre a su miembro y a su equipo.
 */
export function cifrarNombre(kEquipo: Bytes, equipo: Bytes, ik: Bytes, nombre: string): Bytes {
  const k = claveNombres(kEquipo, equipo);
  if (!esBytes(ik, 32)) throw new ErrorEquipo("nombre:llave");
  const texto = utf8(nombre);
  if (texto.length < 1 || texto.length > MAX_NOMBRE) throw new ErrorEquipo("nombre:largo");
  const plano = new Uint8Array(1 + MAX_NOMBRE);
  plano[0] = texto.length;
  plano.set(texto, 1);
  const { nonce, cifrado } = cifrar(k, plano, concatenar(equipo, ik));
  k.fill(0);
  return concatenar(nonce, cifrado);
}

export function abrirNombre(kEquipo: Bytes, equipo: Bytes, miembro: { ik: Bytes; nombreCifrado: Bytes }): string {
  const k = claveNombres(kEquipo, equipo);
  const c = miembro.nombreCifrado;
  if (!esBytes(miembro.ik, 32) || !esBytes(c, LARGO_NOMBRE_CIFRADO)) throw new ErrorEquipo("nombre:descifrado");
  let plano: Bytes;
  try {
    plano = descifrar(k, c.subarray(0, 24), c.subarray(24), concatenar(equipo, miembro.ik));
  } catch {
    throw new ErrorEquipo("nombre:descifrado");
  } finally {
    k.fill(0);
  }
  const largo = plano[0]!;
  if (largo < 1 || largo > MAX_NOMBRE || plano.subarray(1 + largo).some((b) => b !== 0)) throw new ErrorEquipo("nombre:descifrado");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(plano.subarray(1, 1 + largo));
  } catch {
    throw new ErrorEquipo("nombre:descifrado");
  }
}
