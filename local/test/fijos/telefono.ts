// Arnes de pruebas: relevo real (relevo/src/servidor.ts) en un puerto al azar y el telefono de la PWA
// (pwa/src/telefono.ts) con el autenticador de software de nucleo y PRF.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { idBuzonTelefono } from '@santo-y-sena/nucleo/buzon';
import { azar, b64u, hmacSha256, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { autenticadorNuevo } from '../../../nucleo/test/fijos/autenticador.js';
import { CABECERA_DE } from '../../../relevo/src/autorizar.js';
import { crearRelevo, type TopesRelevo } from '../../../relevo/src/servidor.js';
import { codigoDeAlta, duenoP256, horaQueCrece, pedirFirmado } from '../../../relevo/test/ayuda.js';
import { AlmacenMemoria } from '../../../pwa/src/almacen.js';
import type { Credenciales } from '../../../pwa/src/passkey.js';
import { Telefono, type DatosTel } from '../../../pwa/src/telefono.js';

/** Las pruebas crean muchos buzones y mensajes desde 127.0.0.1: sin los topes del relevo publico. */
export const TOPES_PRUEBA: Partial<TopesRelevo> = {
  buzones: 100_000, agentes: 100_000, buzonesPorAgente: 1000, mensajes: 1000, creacionesPorIpHora: 1e9, depositosPorIpMin: 1e9,
};

const ab = (b: Bytes) => b.slice().buffer as ArrayBuffer;
const bytes = (x: BufferSource): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice();

/** Passkey de software con PRF. `contador` da el contador de firmas de cada asercion (0 por defecto). */
export function credencialesFalsas(o: { contador?: () => number } = {}) {
  const aut = autenticadorNuevo();
  const secretoPrf = azar(32);
  const prf = (e: BufferSource | undefined) => (e ? hmacSha256(secretoPrf, bytes(e)) : null);
  const c: Credenciales = {
    async create(op) {
      const ext = (op.publicKey!.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      return {
        rawId: ab(aut.credId),
        response: { getPublicKey: () => ab(aut.spki), getPublicKeyAlgorithm: () => -7 },
        getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: ab(prf(ext?.eval?.first)!) } } }),
      } as unknown as Credential;
    },
    async get(op) {
      const pk = op.publicKey!;
      const a = aut.firmar({ reto: bytes(pk.challenge), contador: o.contador?.() ?? 0 });
      const ext = (pk.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      const first = prf(ext?.eval?.first);
      return {
        rawId: ab(a.credId),
        response: { authenticatorData: ab(a.authenticatorData), clientDataJSON: ab(a.clientDataJSON), signature: ab(a.firma) },
        getClientExtensionResults: () => (first ? { prf: { results: { first: ab(first) } } } : {}),
      } as unknown as Credential;
    },
  };
  return { c, aut };
}

export type MensajeAlAgente = { ruta: string; cuerpo: { t: string; enc: string; ct: string } };
export type MensajeDesviado = { t: string; enc: string; ct: string };

/** Telefono de la PWA; anota lo que deja en el buzon del agente. */
export function telefonoNuevo(base: string, o: { contador?: () => number } = {}) {
  const cred = credencialesFalsas(o);
  const alAgente: MensajeAlAgente[] = [];
  // r-panel y aviso (13.3) se apartan de lo que lee Telefono y quedan aqui, sellados. En su lugar va algo que descarta y
  // acusa: si no viera su `n`, el relevo los entregaria siempre
  const desviados: MensajeDesviado[] = [];
  const anotados = new Set<string>();
  const f: typeof fetch = async (u, init) => {
    if (init?.method === 'POST' && typeof init.body === 'string' && /\/mensajes$/.test(String(u))) {
      alAgente.push({ ruta: new URL(String(u)).pathname, cuerpo: JSON.parse(init.body).cuerpo });
    }
    const r = await fetch(u, init);
    if ((init?.method ?? 'GET') === 'GET' && /\/mensajes(\?|$)/.test(String(u)) && r.status === 200) {
      const j = (await r.json()) as { epoca?: string; mensajes?: Array<{ n: number; cuerpo?: MensajeDesviado }> };
      const mensajes = (j.mensajes ?? []).map((m) => {
        const t = m.cuerpo?.t;
        if (t !== 'r-panel' && t !== 'aviso') return m;
        const clave = `${j.epoca}:${m.n}`;
        if (!anotados.has(clave)) desviados.push(m.cuerpo!);
        anotados.add(clave);
        return { n: m.n, cuerpo: { t: 'x-desviado' } };
      });
      return new Response(JSON.stringify({ ...j, mensajes }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return r;
  };
  const almacen = new AlmacenMemoria();
  const tel = new Telefono({ almacen, credenciales: cred.c, base, fetch: f });
  const ts = horaQueCrece();
  /** Deja algo en el buzon del agente por fuera de la app, firmado con la llave de este telefono; da el estado. */
  const dejar = async (m: MensajeAlAgente): Promise<number> => {
    const d = (await almacen.leer<DatosTel>('tel'))!;
    const cabeceras = { [CABECERA_DE]: idBuzonTelefono(d.pkLecturaP256) };
    return (await pedirFirmado({ base, ts }, await duenoP256(d.lecturaP256), 'POST', m.ruta, { cuerpo: m.cuerpo }, { cabeceras })).status;
  };
  return { tel, cred, alAgente, desviados, dejar };
}

/**
 * Deja los telefonos como los de antes: el `buzonTel` guardado es un id al azar que el relevo no conoce. Todo lo que el
 * agente les mande tiene que ir al buzon que sale de su llave.
 */
export function comoDeAntes(rutaTelefonos: string): void {
  const filas = JSON.parse(readFileSync(rutaTelefonos, 'utf8')) as Array<{ buzonTel: string }>;
  for (const f of filas) f.buzonTel = b64u(azar(16));
  writeFileSync(rutaTelefonos, JSON.stringify(filas));
}

/** Deja en `estado` (la carpeta del agente) un codigo de alta de ese relevo, como instalar.sh. */
export function darDeAlta(estado: string, dirRelevo: string): void {
  writeFileSync(join(estado, 'alta.codigo'), codigoDeAlta(dirRelevo), { mode: 0o600 });
}

/** Relevo real en un puerto al azar. `dir`: su carpeta de datos. */
export async function relevoDePrueba(): Promise<{ base: string; dir: string; cerrar: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'santo-relevo-'));
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dir, 'buzones.json'), puerto, dirPwa: dir, topes: TOPES_PRUEBA });
    try {
      await r.escuchar();
      return {
        base: `http://127.0.0.1:${puerto}`,
        dir,
        cerrar: async () => {
          await r.cerrar();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch (e) {
      if (intento > 5) throw e;
    }
  }
}
