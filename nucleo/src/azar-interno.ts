// SOLO PARA PRUEBAS Y VECTORES. Este modulo NO esta en "exports" de package.json: ningun consumidor
// del paquete puede importarlo, asi que la fuente de azar de produccion no se puede reemplazar desde fuera.
// Lo usan test/ y scripts/ (por ruta relativa) para fijar un generador determinista.
import type { Bytes } from "./primitivas.js";

let fuente: ((n: number) => Bytes) | null = null;

/** Reemplaza el CSPRNG por una funcion determinista. null lo restaura. */
export function fijarAzar(fn: ((n: number) => Bytes) | null): void {
  fuente = fn;
}

/** @internal La fuente fijada, si hay (la lee azar() de primitivas). */
export function fuenteFijada(): ((n: number) => Bytes) | null {
  return fuente;
}
