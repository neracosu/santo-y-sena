// Ayudas de las pruebas del telefono contra el relevo real: passkey de software, relevo en un puerto y carpeta
// temporales, agente simulado con nucleo y emparejado de punta a punta. Mismo modelo que telefono.test.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import {
  azar, b64u, concatenar, deB64u, firmaNueva, firmar, hmacSha256, hpkeAbrir, hpkeNuevo, hpkeSellarAuth, type Bytes,
} from '@santo-y-sena/nucleo/primitivas';
import { codigoEmparejar, macEmparejar, RP_ID, transcripcionEmparejar } from '@santo-y-sena/nucleo/aprobacion-local';
import { autenticadorNuevo } from '../../nucleo/test/fijos/autenticador.js';
import { crearRelevo, type TopesRelevo } from '../../relevo/src/servidor.js';
import { bytesFirmados } from '../../relevo/src/auth.js';
import { AlmacenMemoria } from '../src/almacen.js';
import { buzonDelAgente, infoRelevo, leerEnlace } from '../src/logica.js';
import type { Lecturas } from '../src/lecturas.js';
import type { Credenciales } from '../src/passkey.js';
import { Telefono } from '../src/telefono.js';

export const utf8 = (s: string) => new TextEncoder().encode(s);
export const vacio = new Uint8Array(0);
const ab = (b: Bytes) => b.slice().buffer as ArrayBuffer;
const bytes = (x: BufferSource): Bytes =>
  x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength).slice();

export function credencialesFalsas() {
  const aut = autenticadorNuevo();
  const secretoPrf = azar(32);
  const registro = { creates: [] as CredentialCreationOptions[], gets: [] as CredentialRequestOptions[] };
  const prf = (entrada: BufferSource | undefined) => (entrada ? hmacSha256(secretoPrf, bytes(entrada)) : null);
  const c: Credenciales = {
    async create(op) {
      registro.creates.push(op);
      const ext = (op.publicKey!.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      return {
        rawId: ab(aut.credId),
        response: { getPublicKey: () => ab(aut.spki), getPublicKeyAlgorithm: () => -7 },
        getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: ab(prf(ext?.eval?.first)!) } } }),
      } as unknown as Credential;
    },
    async get(op) {
      registro.gets.push(op);
      const pk = op.publicKey!;
      expect(pk.rpId).toBe(RP_ID);
      const a = aut.firmar({ reto: bytes(pk.challenge) });
      const ext = (pk.extensions as { prf?: { eval?: { first?: BufferSource } } }).prf;
      const first = prf(ext?.eval?.first);
      return {
        rawId: ab(a.credId),
        response: { authenticatorData: ab(a.authenticatorData), clientDataJSON: ab(a.clientDataJSON), signature: ab(a.firma) },
        getClientExtensionResults: () => (first ? { prf: { results: { first: ab(first) } } } : {}),
      } as unknown as Credential;
    },
  };
  return { c, aut, registro };
}

const TOPES_PRUEBA: Partial<TopesRelevo> = { buzones: 100_000, creacionesPorIpHora: 1e9, depositosPorIpMin: 1e9 };

/** Un relevo propio en un puerto al azar y una carpeta temporal. Nunca el relevo real del servidor. */
export async function levantarRelevo(): Promise<{ base: string; cerrar: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'pwa-panel-'));
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({ datos: join(dir, 'buzones.json'), puerto, dirPwa: dir, vapidPublica: 'VAPIDPUB', topes: TOPES_PRUEBA });
    try {
      await r.escuchar();
      return {
        base: `http://127.0.0.1:${puerto}`,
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

export async function agenteNuevo(base: string) {
  const hpke = await hpkeNuevo();
  const ident = firmaNueva();
  const buzon = buzonDelAgente(hpke.publica);
  let ts = Date.now();
  const alta = utf8(JSON.stringify({ id: buzon, tipo: 'ed25519', publica: b64u(ident.publica) }));
  const fAlta = firmar(ident.privada, bytesFirmados('POST', '/api/buzon', ts, alta));
  const r = await fetch(`${base}/api/buzon`, { method: 'POST', body: ab(alta), headers: { 'x-santo-firma': `${ts}.${b64u(fAlta)}` } });
  expect(r.status).toBe(201);
  return {
    pk: hpke.publica,
    par: hpke.par,
    async leer(): Promise<Array<{ t: string; enc: string; ct: string }>> {
      const ruta = `/api/buzon/${buzon}/mensajes`;
      ts = Math.max(Date.now(), ts + 1);
      const f = firmar(ident.privada, bytesFirmados('GET', ruta, ts, vacio));
      const res = await fetch(base + ruta, { headers: { 'x-santo-firma': `${ts}.${b64u(f)}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { mensajes: Array<{ cuerpo: { t: string; enc: string; ct: string } }> }).mensajes.map((m) => m.cuerpo);
    },
    async abrir(m: { t: string; enc: string; ct: string }): Promise<Record<string, unknown>> {
      const pt = await hpkeAbrir(hpke.par, deB64u(m.enc), infoRelevo(m.t), vacio, deB64u(m.ct));
      return JSON.parse(new TextDecoder().decode(pt)) as Record<string, unknown>;
    },
    async dejar(buzonTel: string, cuerpo: object) {
      const res = await fetch(`${base}/api/buzon/${buzonTel}/mensajes`, { method: 'POST', body: JSON.stringify({ cuerpo }) });
      expect(res.status).toBe(202);
    },
  };
}

export type Agente = Awaited<ReturnType<typeof agenteNuevo>>;

/** Un almacen que apunta todo lo que se escribio alguna vez (aunque despues se borre), para buscar secretos. */
export class AlmacenEspia extends AlmacenMemoria {
  readonly escrito: string[] = [];
  override async guardar(clave: string, valor: unknown): Promise<void> {
    this.escrito.push(`${clave}=${JSON.stringify(valor, (_k, v) => (v instanceof Uint8Array ? b64u(v) : v))}`);
    await super.guardar(clave, valor);
  }
}

/** Empareja de punta a punta; el telefono queda `listo`. */
export async function emparejados(base: string, o: { fetch?: typeof fetch; esperaPanelMs?: number; almacen?: AlmacenMemoria; lecturas?: Lecturas; aLaVista?: () => boolean } = {}) {
  const agente = await agenteNuevo(base);
  const idSesion = azar(16);
  const secreto = azar(32);
  const enlace = `https://app.santoysena.app/app/#p=${b64u(idSesion)}.${b64u(agente.pk)}.${b64u(secreto)}`;
  const cred = credencialesFalsas();
  const { almacen = new AlmacenMemoria(), ...resto } = o;
  const tel = new Telefono({ almacen, credenciales: cred.c, base, ...resto });
  const { codigo } = await tel.emparejar(leerEnlace(enlace), 'Santo y Seña de prueba');
  const [m] = await agente.leer();
  const j = await agente.abrir(m!);
  const transcripcion = transcripcionEmparejar({
    idSesion: deB64u(j.sesion as string),
    pkAgente: agente.pk,
    spki: deB64u(j.spki as string),
    credId: deB64u(j.credId as string),
    pkLecturaX25519: deB64u(j.pkLecturaX25519 as string),
    pkLecturaP256: deB64u(j.pkLecturaP256 as string),
    pkEntregaX25519: deB64u(j.pkEntregaX25519 as string),
  });
  expect(codigoEmparejar(secreto, transcripcion)).toBe(codigo);
  expect(deB64u(j.mac as string)).toEqual(macEmparejar(secreto, transcripcion));
  const ktel = azar(32);
  const idTel = 'abcdefghijk';
  const s = await hpkeSellarAuth(deB64u(j.pkEntregaX25519 as string), agente.par, infoRelevo('ktel', concatenar(idSesion, utf8(idTel))), vacio, ktel);
  await agente.dejar(j.buzonTel as string, { t: 'ktel', sesion: b64u(idSesion), idTel, enc: b64u(s.enc), ct: b64u(s.ct) });
  expect(await tel.recibir(0)).toEqual([{ t: 'emparejado' }]);
  return { agente, tel, cred, almacen, j };
}

const dormir = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Lo que hace el agente con el panel: espera el `panel` del telefono, lo abre y contesta con `r-panel`. */
export function panelDelAgente(agente: Agente, j: Record<string, unknown>) {
  return {
    /** el proximo `panel` que llegue al buzon del agente, abierto */
    async esperar(): Promise<{ ts: number; cuerpo: string; firmaLectura: string; claves: string[] }> {
      for (let i = 0; i < 200; i++) {
        for (const m of await agente.leer()) {
          if (m.t !== 'panel') continue;
          const x = await agente.abrir(m);
          return { ts: x.ts as number, cuerpo: x.cuerpo as string, firmaLectura: x.firmaLectura as string, claves: Object.keys(x) };
        }
        await dormir(20);
      }
      throw new Error('el panel no llego');
    },
    /** un r-panel; `par` es la llave que sella (por defecto la del agente del enlace) */
    async responder(texto: object, par: CryptoKeyPair = agente.par): Promise<void> {
      const x = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), par, infoRelevo('r-panel'), vacio, utf8(JSON.stringify(texto)));
      await agente.dejar(j.buzonTel as string, { t: 'r-panel', enc: b64u(x.enc), ct: b64u(x.ct) });
    },
    async aviso(texto: object, par: CryptoKeyPair = agente.par): Promise<void> {
      const x = await hpkeSellarAuth(deB64u(j.pkLecturaX25519 as string), par, infoRelevo('aviso'), vacio, utf8(JSON.stringify(texto)));
      await agente.dejar(j.buzonTel as string, { t: 'aviso', enc: b64u(x.enc), ct: b64u(x.ct) });
    },
  };
}
