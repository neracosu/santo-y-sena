import { webcrypto } from 'node:crypto';
import { b64u, firmaNueva, firmar, sha256 } from '@santo-y-sena/nucleo/primitivas';

export const enc = new TextEncoder();

export function bytesFirmados(metodo: string, ruta: string, ts: number, cuerpo: Uint8Array): Uint8Array {
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(ts));
  const partes = [enc.encode('SyS v1 relevo'), enc.encode(metodo), enc.encode(ruta), t, sha256(cuerpo)];
  const out = new Uint8Array(partes.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of partes) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export interface Dueno {
  tipo: 'ed25519' | 'p256';
  publica: string;
  firmar(metodo: string, ruta: string, ts: number, cuerpo?: string): Promise<string>;
}

export function duenoEd(): Dueno {
  const k = firmaNueva();
  return {
    tipo: 'ed25519',
    publica: b64u(k.publica),
    async firmar(m, r, ts, c = '') {
      return `${ts}.${b64u(firmar(k.privada, bytesFirmados(m, r, ts, enc.encode(c))))}`;
    },
  };
}

export async function duenoP256(): Promise<Dueno> {
  const par = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const raw = new Uint8Array(await webcrypto.subtle.exportKey('raw', par.publicKey));
  return {
    tipo: 'p256',
    publica: b64u(raw),
    async firmar(m, r, ts, c = '') {
      const f = new Uint8Array(
        await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, par.privateKey, bytesFirmados(m, r, ts, enc.encode(c)) as unknown as ArrayBuffer),
      );
      return `${ts}.${b64u(f)}`;
    },
  };
}
