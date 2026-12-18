// El panel del dueño visto desde el telefono (13.3), sin la PWA: arma y firma los `panel` con la llave de lectura
// del Telefono de prueba, y abre los `r-panel` y `aviso` que el agente le deja en su buzon. La Task 13 pone esto
// mismo dentro de pwa/src.
import { b64u, deB64u, hpkeAbrirAuth, hpkeSellar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { bytesPanel } from '@santo-y-sena/nucleo/puerta';
import { firmarP256 } from '../../../pwa/src/cripto.js';
import { buzonDelAgente, infoRelevo } from '../../../pwa/src/logica.js';
import type { DatosTel } from '../../../pwa/src/telefono.js';
import type { telefonoNuevo } from './telefono.js';

type Nuevo = ReturnType<typeof telefonoNuevo>;
export type RPanel = { t: 'r-panel'; ts: number; ok: boolean; datos?: unknown; mensaje?: string };
export type AvisoPanel = { t: 'aviso'; clase: string; persona: string | null; sistema: string | null; hora: string };

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const dec = new TextDecoder();

/* eslint-disable @typescript-eslint/no-explicit-any */
export function panelDe(t: Nuevo, reloj: () => number) {
  let ultimo = 0;
  const privado = t.tel as any;
  const datos = (): Promise<DatosTel> => privado.datosSeguro();
  const abiertos = new Map<unknown, unknown>();

  async function parLectura(d: DatosTel) {
    return privado.parLectura(d) as Promise<CryptoKeyPair>;
  }

  async function abrir<T>(m: { enc: string; ct: string }, info: string): Promise<T> {
    const d = await datos();
    const pt = await hpkeAbrirAuth(await parLectura(d), d.pkAgente, deB64u(m.enc), infoRelevo(info), new Uint8Array(0), deB64u(m.ct));
    return JSON.parse(dec.decode(pt)) as T;
  }

  return {
    /** Deja un `panel` en el buzon del agente. `o` estropea una parte: ts propio, cuerpo ya serializado, otra llave. */
    async enviar(op: Record<string, unknown>, o: { ts?: number; cuerpo?: string; llave?: CryptoKey } = {}): Promise<number> {
      const d = await datos();
      const ts = o.ts ?? Math.max(reloj(), ultimo + 1);
      if (o.ts === undefined) ultimo = ts;
      const cuerpo = o.cuerpo ?? JSON.stringify(op);
      const firma = await firmarP256(o.llave ?? d.lecturaP256.privateKey, bytesPanel(ts, cuerpo));
      const json = JSON.stringify({ t: 'panel', ts, cuerpo, firmaLectura: b64u(firma) });
      const { enc, ct } = await hpkeSellar(d.pkAgente, infoRelevo('panel'), new Uint8Array(0), utf8(json));
      await privado.relevo(d).dejar(buzonDelAgente(d.pkAgente), { t: 'panel', enc: b64u(enc), ct: b64u(ct) });
      return ts;
    },

    /** Los r-panel que llegaron, abiertos. Lee el buzon (sondeo de `espera` s) si hace falta. */
    async respuestas(): Promise<RPanel[]> {
      const sal: RPanel[] = [];
      for (const m of t.desviados) {
        if (m.t !== 'r-panel') continue;
        if (!abiertos.has(m)) abiertos.set(m, await abrir<RPanel>(m, 'r-panel'));
        sal.push(abiertos.get(m) as RPanel);
      }
      return sal;
    },

    async avisos(): Promise<AvisoPanel[]> {
      const sal: AvisoPanel[] = [];
      for (const m of t.desviados) {
        if (m.t !== 'aviso') continue;
        if (!abiertos.has(m)) abiertos.set(m, await abrir<AvisoPanel>(m, 'aviso'));
        sal.push(abiertos.get(m) as AvisoPanel);
      }
      return sal;
    },

    /** Manda la operacion y espera su r-panel (el `ts` es la identidad del pedido). */
    async pedir(op: Record<string, unknown>, o: { espera?: number } = {}): Promise<RPanel> {
      const ts = await this.enviar(op);
      return this.esperar(ts, o.espera);
    },

    async esperar(ts: number, espera = 15): Promise<RPanel> {
      const fin = Date.now() + espera * 1000;
      while (Date.now() < fin) {
        const r = (await this.respuestas()).find((x) => x.ts === ts);
        if (r) return r;
        await t.tel.recibir(1);
      }
      throw new Error('no llego el r-panel');
    },

    /** Lo que llega en `s` segundos sin que nadie lo pida (para probar que NO responde). */
    async silencio(s = 2): Promise<void> {
      const fin = Date.now() + s * 1000;
      while (Date.now() < fin) await t.tel.recibir(1);
    },
  };
}
