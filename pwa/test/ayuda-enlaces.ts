// Ayudas de las pruebas de los enlaces: un S real (el relevo, con los enlaces encendidos) en un puerto y una carpeta
// temporales, y un R hecho solo con las funciones del nucleo (lo que hace la pagina de quien recibe, paso a paso).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64u, firmar } from '@santo-y-sena/nucleo/primitivas';
import {
  abrir, codificarAcuse, codificarRevelacion, codificarSolicitud, codigoReceptor, iniciarApertura, leerAprobacion, leerEnlace,
  leerRegistroServido, leerReto, type EstadoReceptor, type FragmentoEnlace, type IdentidadEmisor, type RegistroInvitacion,
} from '@santo-y-sena/nucleo/enlaces';
import { bytesFirmados } from '../../relevo/src/auth.js';
import { crearRelevo } from '../../relevo/src/servidor.js';
import type { Extension } from '../../relevo/src/extensiones.js';
import type { TopesArchivos } from '../../relevo/src/enlaces.js';
import type { TopesEnlaces } from '../../relevo/src/rutas-enlaces.js';

export const T0 = 1_800_000_000_000;
export const ORIGEN = 'https://app.example';

export interface S {
  base: string;
  reloj: { t: number };
  archivo: string;
  pushes: Array<{ sub: unknown; carga: string }>;
  cerrar(): Promise<void>;
}

/** Un S propio; nunca el del servidor. El reloj es el de la prueba. Ofrece archivos adjuntos salvo con `archivos: false`. */
export async function levantarS(
  o: { topes?: Partial<TopesEnlaces>; reloj?: { t: number }; extensiones?: Extension[]; archivos?: boolean; topesArchivos?: Partial<TopesArchivos> } = {},
): Promise<S> {
  const dir = mkdtempSync(join(tmpdir(), 'pwa-enlaces-'));
  const dirPwa = join(dir, 'dist');
  mkdirSync(dirPwa);
  writeFileSync(join(dirPwa, 'index.html'), '<html></html>');
  writeFileSync(join(dirPwa, 'recibir.html'), '<html>recibir</html>');
  const archivo = join(dir, 'enlaces.json');
  const reloj = o.reloj ?? { t: T0 };
  const pushes: Array<{ sub: unknown; carga: string }> = [];
  for (let intento = 0; ; intento++) {
    const puerto = 20000 + Math.floor(Math.random() * 20000);
    const r = crearRelevo({
      datos: join(dir, 'buzones.json'),
      puerto,
      dirPwa,
      reloj: () => reloj.t,
      enlaces: archivo,
      vapidPublica: 'VAPIDPUB',
      ...(o.extensiones ? { extensiones: o.extensiones } : {}),
      ...(o.archivos === false ? {} : { archivos: join(dir, 'trozos'), ...(o.topesArchivos ? { topesArchivos: o.topesArchivos } : {}) }),
      topesEnlaces: { creacionesPorIpHora: 1e9, solicitudesPorIpMin: 1e9, ...o.topes },
      push: async (sub, carga) => {
        pushes.push({ sub, carga });
      },
    });
    try {
      await r.escuchar();
      return {
        base: `http://127.0.0.1:${puerto}`,
        reloj,
        archivo,
        pushes,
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

let cuenta = 0;
/** Una peticion firmada con IK_E, por fuera del cliente (para mover a S a espaldas de E). */
export async function firmada(s: S, e: IdentidadEmisor, metodo: string, ruta: string, cuerpo?: unknown): Promise<Response> {
  const texto = cuerpo === undefined ? '' : JSON.stringify(cuerpo);
  const ts = s.reloj.t + 500_00 + ++cuenta;
  const firma = `${ts}.${b64u(firmar(e.privada, bytesFirmados(metodo, ruta, ts, new TextEncoder().encode(texto))))}`;
  return fetch(s.base + ruta, { method: metodo, ...(cuerpo === undefined ? {} : { body: texto }), headers: { 'x-santo-firma': firma } });
}

export interface PasoVisto {
  paso: number;
  motivo?: string;
  [k: string]: unknown;
}

/** Quien recibe, con las funciones del nucleo y fetch a secas. */
export class ReceptorDePrueba {
  readonly id: string;
  readonly fragmento: FragmentoEnlace;
  registro!: RegistroInvitacion;
  estado!: EstadoReceptor;
  compromiso!: Uint8Array;
  testigo = '';

  constructor(private readonly s: S, enlace: string) {
    const l = leerEnlace(enlace);
    this.id = l.id;
    this.fragmento = l.fragmento;
  }

  private async pedir(metodo: string, ruta: string, cuerpo?: unknown): Promise<Response> {
    return fetch(`${this.s.base}/api/enlaces/${this.id}${ruta}`, { method: metodo, ...(cuerpo === undefined ? {} : { body: JSON.stringify(cuerpo) }) });
  }

  /** Paso 1: pide el registro y manda el compromiso. Devuelve el estado HTTP de la solicitud. */
  async solicitar(): Promise<number> {
    const rr = await this.pedir('GET', '');
    if (rr.status !== 200) return rr.status;
    this.registro = leerRegistroServido(await rr.json());
    const ap = await iniciarApertura();
    this.estado = ap.estado;
    this.compromiso = ap.compromiso;
    const r = await this.pedir('POST', '/solicitud', codificarSolicitud(this.id, ap.compromiso));
    if (r.status === 201) this.testigo = ((await r.json()) as { solicitud: string }).solicitud;
    return r.status;
  }

  async paso(): Promise<PasoVisto> {
    const r = await this.pedir('GET', `/solicitud/${this.testigo}`);
    return { ...((await r.json()) as PasoVisto), http: r.status };
  }

  /** Paso 3: recibe el reto, revela y devuelve el codigo que dictaria por la llamada. */
  async revelar(): Promise<string> {
    const p = await this.paso();
    if (p.paso !== 1) throw new Error(`se esperaba el reto y hay paso ${p.paso}`);
    const nE = leerReto(p).nE;
    const r = await this.pedir('POST', `/solicitud/${this.testigo}/revelacion`, codificarRevelacion(this.id, this.estado.publica, this.estado.nR));
    if (r.status !== 204) throw new Error(`revelacion: ${r.status}`);
    return codigoReceptor(this.registro, this.fragmento, this.estado, nE);
  }

  /** Paso 6: verifica, abre y manda el acuse. */
  async abrir(o: { sinAcuse?: boolean } = {}): Promise<string> {
    const p = await this.paso();
    if (p.paso !== 3) throw new Error(`se esperaba la aprobacion y hay paso ${p.paso}`);
    const m = await abrir({ registro: this.registro, fragmento: this.fragmento, estado: this.estado, entrega: leerAprobacion(p).entrega, ahora: this.s.reloj.t });
    if (!o.sinAcuse) await this.acusar();
    return m;
  }

  async acusar(): Promise<void> {
    const r = await this.pedir('POST', `/solicitud/${this.testigo}/acuse`, codificarAcuse(this.id));
    if (r.status !== 204) throw new Error(`acuse: ${r.status}`);
  }
}

/** true si S ya no sirve el registro (no tiene c). */
export async function sinCifrado(s: S, id: string): Promise<boolean> {
  return (await fetch(`${s.base}/api/enlaces/${id}`)).status === 404;
}
