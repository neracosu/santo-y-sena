// Verificacion de x-santo-firma (ESPECIFICACION.md 11.8).
import { p256 } from '@noble/curves/nist.js';
import { b64u, deB64u, sha256, verificar } from '@santo-y-sena/nucleo/primitivas';
import type { Tipo } from './buzones.js';

export const VENTANA_MS = 120_000;
const ETIQUETA = new TextEncoder().encode('SyS v1 relevo');
const ASCII = new TextEncoder();

export function bytesFirmados(metodo: string, ruta: string, ts: number, cuerpo: Uint8Array): Uint8Array {
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(ts));
  const partes = [ETIQUETA, ASCII.encode(metodo), ASCII.encode(ruta), t, sha256(cuerpo)];
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Valida la forma de la llave publica de un dueno: Ed25519 de 32 bytes o P-256 sin comprimir de 65. */
export function llaveValida(tipo: Tipo, publica: string): boolean {
  try {
    const b = deB64u(publica);
    if (b64u(b) !== publica) return false;
    if (tipo === 'ed25519') return b.length === 32;
    if (b.length !== 65 || b[0] !== 4) return false;
    p256.Point.fromBytes(b).assertValidity();
    return true;
  } catch {
    return false;
  }
}

export interface Firma {
  ts: number;
  firma: Uint8Array;
  clave: string;
}

export function leerCabecera(valor: string | undefined): Firma | null {
  if (!valor || valor.length > 200) return null;
  const m = /^([0-9]{1,16})\.([A-Za-z0-9_-]{86})$/.exec(valor);
  if (!m) return null;
  try {
    const firma = deB64u(m[2]!);
    if (firma.length !== 64) return null;
    return { ts: Number(m[1]), firma, clave: m[2]! };
  } catch {
    return null;
  }
}

export function firmaValida(tipo: Tipo, publica: string, f: Firma, metodo: string, ruta: string, cuerpo: Uint8Array): boolean {
  try {
    const msg = bytesFirmados(metodo, ruta, f.ts, cuerpo);
    const pk = deB64u(publica);
    if (tipo === 'ed25519') return verificar(pk, msg, f.firma);
    return p256.verify(f.firma, msg, pk, { format: 'compact', prehash: true, lowS: false });
  } catch {
    return false;
  }
}

/** Firmas recordadas por buzon dentro de la ventana (un dueño legitimo usa unas pocas por minuto). */
export const MAX_USADAS_POR_BUZON = 2048;

/** Memoria de firmas usadas: una sola vez por buzon (por el id que va en lo firmado) dentro de la ventana. */
export class Usadas {
  private porBuzon = new Map<string, Map<string, number>>();
  constructor(private readonly tope = MAX_USADAS_POR_BUZON) {}

  /** true si es la primera vez que se ve; la marca como usada. */
  usar(id: string, clave: string, ahora: number): boolean {
    let m = this.porBuzon.get(id);
    if (!m) this.porBuzon.set(id, (m = new Map()));
    for (const [k, ts] of m) if (ts < ahora - 2 * VENTANA_MS) m.delete(k);
    // con el tope alcanzado no se acepta ninguna mas hasta que caduquen (el mapa no crece sin limite)
    if (m.has(clave) || m.size >= this.tope) return false;
    m.set(clave, ahora);
    return true;
  }

  /**
   * Quita lo caducado de todos los buzones. Las firmas de un buzon borrado no se olvidan antes: caducan solas
   * (si no, la firma del alta serviria para recrearlo dentro de la ventana).
   */
  limpiar(ahora: number): void {
    for (const [id, m] of this.porBuzon) {
      for (const [k, ts] of m) if (ts < ahora - 2 * VENTANA_MS) m.delete(k);
      if (m.size === 0) this.porBuzon.delete(id);
    }
  }
}
