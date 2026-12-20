// Montaje compartido de las pruebas del portal y de la API: la puerta con el agente falso en memoria.
// La computadora y el telefono son dos clientes con IP distinta; el telefono firma de verdad con un autenticador de
// software y la puerta (via el agente falso) verifica la aserción.
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64u, deB64u } from '@santo-y-sena/nucleo/primitivas';
import { retoEntrada } from '@santo-y-sena/nucleo/puerta';
import { Agent } from 'undici';
import { afterEach, expect } from 'vitest';
import { autenticadorNuevo, type Autenticador } from '../../../nucleo/test/fijos/autenticador.js';
import { crearPuerta } from '../../src/servidor.js';
import { AgenteFalso, idPersonaAlAzar, sistemaGuardado } from './agente-falso.js';
import { asegurarCalce, Cliente, DIR_CALCE, DOMINIO, type Respuesta } from '../ayuda.js';

export const IP_PC = '203.0.113.7';
export const IP_TEL = '198.51.100.20';
export const IP_OTRA = '192.0.2.99';
export const ORIGEN = 'https://app.santoysena.app';
export const RAIZ = `https://${DOMINIO}`;
export const ESPERA = '__Host-sys-espera';
export const PASE = '__Host-sys-pase';

export interface Montaje {
  agente: AgenteFalso;
  puerta: Awaited<ReturnType<typeof crearPuerta>>;
  miembro: Autenticador;
  persona: string;
  reloj: { t: number };
  hostSistema: string;
  pc(ip?: string): Cliente;
  /** pedido JSON de la app (telefono) */
  api(c: Cliente, metodo: 'GET' | 'POST', ruta: string, cuerpo?: unknown, cab?: Record<string, string>): Promise<{ estado: number; json: any; r: Respuesta }>;
  /** el telefono firma y manda aprobar */
  aprobar(c: Cliente, id: string, para: any, elegido: number | null): Promise<{ estado: number; json: any }>;
}

const abiertos: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const f of abiertos.splice(0)) await f();
});

export async function montar(extra: { sistemas?: string[]; esperaCuerpoMs?: number } = {}): Promise<Montaje> {
  asegurarCalce();
  const dir = mkdtempSync(join(tmpdir(), 'puerta-portal-'));
  const reloj = { t: Date.now() };
  const agente = new AgenteFalso(() => reloj.t);
  const miembro = autenticadorNuevo();
  const persona = idPersonaAlAzar();
  agente.ponerSistema(sistemaGuardado('a', 'https://a.sistema.example/'), { usuario: 'u', clave: 'c' });
  agente.ponerSistema(sistemaGuardado('b', 'https://b.sistema.example/'), { usuario: 'u', clave: 'c' });
  agente.ponerPersona({ id: persona, nombre: 'Ana', sistemas: extra.sistemas ?? ['a'], credId: b64u(miembro.credId), spki: b64u(miembro.spki) });
  const puerta = await crearPuerta({
    dominio: DOMINIO, puerto: 0, secreto: randomBytes(32), autoridad: agente, chromium: '/no', dirCalce: DIR_CALCE,
    registro: join(dir, 'registro.jsonl'), reloj: () => reloj.t, soloPruebas: { permitirInternos: true, resincronizarMs: 100, ...(extra.esperaCuerpoMs !== undefined ? { esperaCuerpoMs: extra.esperaCuerpoMs } : {}) },
  });
  const http = new Agent({ keepAliveTimeout: 1000 });
  abiertos.push(async () => {
    await http.close();
    await puerta.cerrar();
  });
  const hostSistema = puerta.origenes.hostDe('a', 'https://a.sistema.example')!;
  const api: Montaje['api'] = async (c, metodo, ruta, cuerpo, cab = {}) => {
    const r = await c.pedir(`${RAIZ}/__puerta/api/${ruta}`, {
      metodo,
      ...(cuerpo !== undefined ? { cuerpo: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo) } : {}),
      cabeceras: { origin: ORIGEN, 'content-type': 'application/json', ...cab },
    });
    let json: unknown = null;
    try {
      json = JSON.parse(r.texto);
    } catch {
      // sin cuerpo JSON
    }
    return { estado: r.estado, json, r };
  };
  return {
    agente, puerta, miembro, persona, reloj, hostSistema, api,
    pc: (ip = IP_PC) => new Cliente(puerta.puerto, http, ip),
    async aprobar(c, id, para, elegido) {
      const reto = retoEntrada({
        id: deB64u(id), credId: miembro.credId, idSistema: para.idSistema ?? '', desde: para.desde, elegido, creada: para.creada, vence: para.vence,
      });
      const a = miembro.firmar({ reto });
      const asercion = { credId: b64u(a.credId), authenticatorData: b64u(a.authenticatorData), clientDataJSON: b64u(a.clientDataJSON), firma: b64u(a.firma) };
      const { estado, json } = await api(c, 'POST', `entrada/${id}/aprobar`, { asercion, ...(elegido !== null ? { elegido } : {}) });
      return { estado, json };
    },
  };
}


// la computadora abre el portal; el telefono escanea (abre) la entrada
export async function pcYQr(m: Montaje, pc: Cliente, tel: Cliente, ruta = '/'): Promise<{ id: string; para: any }> {
  const r = await pc.pedir(`${RAIZ}${ruta}`);
  expect(r.estado).toBe(200);
  const id = pc.cookie(DOMINIO, ESPERA)!;
  expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  const ab = await m.api(tel, 'POST', `entrada/${id}/abrir`, { credId: b64u(m.miembro.credId) });
  expect(ab.json.ok).toBe(true);
  return { id, para: ab.json.paraTelefono };
}

export const numeroDe = (texto: string): number => Number(/class="numero">(\d{2})</.exec(texto)![1]);

