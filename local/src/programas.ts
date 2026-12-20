// La caja de programas (fase 4): las credenciales de tipo `programa`, las unicas que el agente entrega con su
// valor. Vive aparte de la boveda: un archivo cifrado con XChaCha20-Poly1305 y una llave de 32 bytes que esta en la
// carpeta de estado (600). El agente la abre solo al arrancar, sin frase ni telefono, para que un programa pueda
// arrancar tras un reinicio. Quien sea el usuario del agente o root puede leerla: es el limite declarado (D3).
//
// Formato:  "SYSP1" | nonce 24 | cifrado      (aad = "SYSP1")
// El texto cifrado es JSON: { programas: [ { alias, valor (base64), pausada, creada, cambiada } ] }
import { cifrar, descifrar, azar, concatenar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { escribirAtomico600 } from './telefonos.js';

/** Alias de una credencial de programa: el mismo que validan las librerias antes de pedir. */
export const ALIAS_PROGRAMA = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type Programa = { alias: string; valor: Bytes; pausada: boolean; creada: number; cambiada: number };

const cod = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });
const MAGIA = cod.encode('SYSP1');
const LARGO_LLAVE = 32;
const LARGO_NONCE = 24;

export class ErrorCajaProgramas extends Error {
  constructor() {
    super('La caja de programas no esta disponible');
    this.name = 'ErrorCajaProgramas';
  }
}

function leerContenido(texto: string): Programa[] {
  const j = JSON.parse(texto) as { programas?: unknown };
  if (!Array.isArray(j.programas)) throw new Error('contenido');
  const vistos = new Set<string>();
  return j.programas.map((x: unknown) => {
    const p = x as Record<string, unknown>;
    if (
      typeof p !== 'object' || p === null ||
      typeof p.alias !== 'string' || !ALIAS_PROGRAMA.test(p.alias) || vistos.has(p.alias) ||
      typeof p.valor !== 'string' || typeof p.pausada !== 'boolean' ||
      typeof p.creada !== 'number' || typeof p.cambiada !== 'number'
    ) {
      throw new Error('contenido');
    }
    vistos.add(p.alias);
    return { alias: p.alias, valor: new Uint8Array(Buffer.from(p.valor, 'base64')), pausada: p.pausada, creada: p.creada, cambiada: p.cambiada };
  });
}

export class CajaProgramas {
  private llave: Bytes | null = null;
  private programas: Programa[] = [];
  private abierta = false;

  constructor(
    private readonly rutaCaja: string,
    private readonly rutaLlave: string,
  ) {}

  /** false si la caja o su llave no se pudieron leer: no se entrega nada ni se cambia nada (el archivo no se pisa). */
  get disponible(): boolean {
    return this.abierta;
  }

  /**
   * Lee la llave y la caja. Nunca lanza: si algo no cuadra queda no disponible. Solo crea una llave nueva cuando
   * no hay ni llave ni caja (una llave nueva sobre una caja existente la dejaria ilegible para siempre).
   */
  async abrir(): Promise<void> {
    this.cerrar();
    try {
      const hayLlave = existsSync(this.rutaLlave);
      const hayCaja = existsSync(this.rutaCaja);
      if (!hayLlave) {
        if (hayCaja) return;
        // sinPisar: si otro proceso la creo en el medio, se usa la suya
        await escribirAtomico600(this.rutaLlave, azar(LARGO_LLAVE), { sinPisar: true }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'EEXIST') throw e;
        });
      }
      const llave = new Uint8Array(await readFile(this.rutaLlave));
      if (llave.length !== LARGO_LLAVE) return;
      let programas: Programa[] = [];
      if (hayCaja) {
        const b = new Uint8Array(await readFile(this.rutaCaja));
        const cabecera = MAGIA.length + LARGO_NONCE;
        if (b.length < cabecera + 16 || !MAGIA.every((x, i) => b[i] === x)) return;
        const claro = descifrar(llave, b.subarray(MAGIA.length, cabecera), b.subarray(cabecera), MAGIA);
        try {
          programas = leerContenido(dec.decode(claro));
        } finally {
          claro.fill(0);
        }
      }
      this.llave = llave;
      this.programas = programas;
      this.abierta = true;
    } catch {
      this.cerrar();
    }
  }

  /** Borra de la memoria la llave y los valores. */
  cerrar(): void {
    this.llave?.fill(0);
    this.llave = null;
    for (const p of this.programas) p.valor.fill(0);
    this.programas = [];
    this.abierta = false;
  }

  lista(): Array<{ alias: string; pausada: boolean }> {
    return this.programas.map((p) => ({ alias: p.alias, pausada: p.pausada }));
  }

  obtener(alias: string): Programa | undefined {
    return this.programas.find((p) => p.alias === alias);
  }

  /** false si el alias ya existe. Lanza ErrorCajaProgramas si la caja no esta disponible o no se pudo guardar. */
  async agregar(alias: string, valor: Bytes, ahora: number): Promise<boolean> {
    this.exigir();
    if (this.obtener(alias)) return false;
    await this.guardar([...this.programas, { alias, valor: valor.slice(), pausada: false, creada: ahora, cambiada: ahora }]);
    return true;
  }

  /** Cambia el valor (no toca la pausa). false si no existe. */
  async rotar(alias: string, valor: Bytes, ahora: number): Promise<boolean> {
    this.exigir();
    const previo = this.obtener(alias);
    if (!previo) return false;
    await this.guardar(this.programas.map((p) => (p === previo ? { ...p, valor: valor.slice(), cambiada: ahora } : p)));
    previo.valor.fill(0);
    return true;
  }

  async pausar(alias: string, pausada: boolean): Promise<boolean> {
    this.exigir();
    const previo = this.obtener(alias);
    if (!previo) return false;
    if (previo.pausada !== pausada) await this.guardar(this.programas.map((p) => (p === previo ? { ...p, pausada } : p)));
    return true;
  }

  async quitar(alias: string): Promise<boolean> {
    this.exigir();
    const previo = this.obtener(alias);
    if (!previo) return false;
    await this.guardar(this.programas.filter((p) => p !== previo));
    previo.valor.fill(0);
    return true;
  }

  private exigir(): void {
    if (!this.abierta || !this.llave) throw new ErrorCajaProgramas();
  }

  // Primero el disco (temporal 600 + fsync + rename) y despues la memoria: si el disco falla, nada cambia.
  private async guardar(nuevos: Programa[]): Promise<void> {
    const claro = cod.encode(
      JSON.stringify({
        programas: nuevos.map((p) => ({ alias: p.alias, valor: Buffer.from(p.valor).toString('base64'), pausada: p.pausada, creada: p.creada, cambiada: p.cambiada })),
      }),
    );
    try {
      const { nonce, cifrado } = cifrar(this.llave!, claro, MAGIA);
      await escribirAtomico600(this.rutaCaja, concatenar(MAGIA, nonce, cifrado));
    } catch {
      throw new ErrorCajaProgramas();
    } finally {
      claro.fill(0);
    }
    this.programas = nuevos;
  }
}
