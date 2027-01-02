// El operador saca a un agente: su orden deja una marca y el relevo la aplica. Ni un guardado del relevo ni un reinicio la deshacen.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ejecutarAltas } from '../src/altas.js';
import { QUITADO_MS } from '../src/buzones.js';
import { agenteCon, agenteDePrueba, codigoDeAlta, cuerpoDeAlta, pedirFirmado, relevoEn, telefonoDePrueba, type AgentePrueba } from './ayuda.js';

const T0 = Date.UTC(2027, 0, 1, 12);
const MINUTO = 60_000;

let dir: string;
let reloj: { t: number };
let s: Awaited<ReturnType<typeof relevoEn>>;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  dir = mkdtempSync(join(tmpdir(), 'quitar-'));
  reloj = { t: T0 };
  s = await relevoEn(dir, reloj);
});
afterEach(async () => {
  await s.cerrar();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function orden(...argv: string[]) {
  const dicho: string[] = [];
  const errores: string[] = [];
  const salida = ejecutarAltas(argv, { dir, ahora: () => reloj.t, decir: (x) => dicho.push(x), error: (x) => errores.push(x) });
  return { salida, dicho, errores };
}
type Archivo = { agentes: Record<string, unknown>; buzones: Record<string, { vence?: number }> };
const leer = (nombre: string) => JSON.parse(readFileSync(join(dir, nombre), 'utf8')) as Archivo;
const registrar = async (a: AgentePrueba, alta?: string) => pedirFirmado(s, a.d, 'POST', '/api/buzon', await cuerpoDeAlta(s, a, alta));
const reiniciar = async () => {
  await s.cerrar();
  s = await relevoEn(dir, reloj);
};
// cualquier peticion, pasado el minuto, corre la purga
const pasaUnMinuto = async () => {
  reloj.t += MINUTO;
  await fetch(`${s.base}/api/buzon/x`);
};
const fuera = (id: string) => {
  expect(leer('agentes.json').agentes).not.toHaveProperty([id]);
  expect(leer('buzones.json').buzones).not.toHaveProperty([id]);
};

describe('quitar-agente', () => {
  it('con el relevo en marcha: sale en un minuto, sus telefonos en 24 h, y los demas siguen', async () => {
    const a = await agenteDePrueba(s);
    const otro = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    const tOtro = await telefonoDePrueba(s, otro);
    expect(orden('quitar-agente', a.id).salida).toBe(0);
    // el relevo reescribe sus archivos antes de aplicar la marca: no la deshace
    expect((await a.respaldar([t.d.publica])).status).toBe(204);
    await pasaUnMinuto();
    fuera(a.id);
    expect(leer('buzones.json').buzones[t.id]!.vence).toBe(reloj.t + QUITADO_MS);
    expect(leer('buzones.json').buzones[tOtro.id]!.vence).toBeUndefined();
    expect((await a.respaldar([])).status).toBe(401);
    expect((await tOtro.dejar(otro.id, { t: 'r' })).status).toBe(202);
  });

  it('con el relevo detenido: al arrancar ya no esta ni se adopta, y tampoco en los arranques siguientes', async () => {
    const a = await agenteDePrueba(s);
    await s.cerrar();
    expect(orden('quitar-agente', a.id.slice(0, 8)).salida).toBe(0);
    s = await relevoEn(dir, reloj);
    fuera(a.id);
    await reiniciar();
    fuera(a.id);
  });

  it('para volver hace falta un codigo nuevo, y la misma marca no lo saca otra vez', async () => {
    const a = await agenteDePrueba(s);
    orden('quitar-agente', a.id);
    await pasaUnMinuto();
    const sin = await registrar(a);
    expect([sin.status, ((await sin.json()) as { codigo: string }).codigo]).toEqual([403, 'alta-cerrada']);
    // aunque el reloj se haya atrasado desde la orden
    reloj.t -= 10 * MINUTO;
    expect((await registrar(a, codigoDeAlta(dir, s.ts()))).status).toBe(201);
    await reiniciar();
    await pasaUnMinuto();
    expect((await agenteCon(s, a).respaldar([])).status).toBe(204);
    // y se puede volver a sacar, aunque el reloj atrasado caiga justo en la marca anterior
    reloj.t = (JSON.parse(readFileSync(join(dir, 'quitados.json'), 'utf8')) as { quitados: Record<string, number> }).quitados[a.id]!;
    expect(orden('quitar-agente', a.id).salida).toBe(0);
    await reiniciar();
    fuera(a.id);
  });

  it('si vuelve un buzones.json de antes, no se adopta de nuevo', async () => {
    const a = await agenteDePrueba(s);
    copyFileSync(join(dir, 'buzones.json'), join(dir, 'copia'));
    orden('quitar-agente', a.id);
    await pasaUnMinuto();
    await s.cerrar();
    copyFileSync(join(dir, 'copia'), join(dir, 'buzones.json'));
    s = await relevoEn(dir, reloj);
    fuera(a.id);
  });

  it('uno que no existe es 1, no escribe nada y no repite lo escrito', async () => {
    await agenteDePrueba(s);
    for (const id of ['AAAAAAAA', 'B'.repeat(43), '']) {
      const r = orden('quitar-agente', id);
      expect(r.salida).toBe(1);
      expect(r.errores).toEqual(['No hay ningún servidor admitido con ese id. Míralos con «altas.mjs agentes».']);
    }
    expect(orden('quitar-agente').salida).toBe(1);
    expect(existsSync(join(dir, 'quitados.json'))).toBe(false);
  });

  it('respeta el cerrojo, deja el archivo en modo 600 y repetirla no cambia nada', async () => {
    const a = await agenteDePrueba(s);
    writeFileSync(join(dir, '.altas.lock'), '');
    expect(orden('quitar-agente', a.id).salida).toBe(1);
    rmSync(join(dir, '.altas.lock'));
    expect(orden('quitar-agente', a.id).salida).toBe(0);
    const ruta = join(dir, 'quitados.json');
    expect(statSync(ruta).mode & 0o777).toBe(0o600);
    const antes = readFileSync(ruta, 'utf8');
    reloj.t += 5;
    expect(orden('quitar-agente', a.id).salida).toBe(0);
    expect(readFileSync(ruta, 'utf8')).toBe(antes);
  });

  it('un quitados.json dañado no frena al relevo ni se pisa', async () => {
    const a = await agenteDePrueba(s);
    writeFileSync(join(dir, 'quitados.json'), '{roto');
    await reiniciar();
    expect((await agenteCon(s, a).respaldar([])).status).toBe(204);
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain('quitados.json');
    const r = orden('quitar-agente', a.id);
    expect([r.salida, r.errores[0]]).toEqual([1, 'No se pudo leer quitados.json (está dañado); no se cambió nada.']);
    expect(readFileSync(join(dir, 'quitados.json'), 'utf8')).toBe('{roto');
  });
});

describe('agentes', () => {
  it('lista los admitidos sin llaves ni contenidos', async () => {
    const a = await agenteDePrueba(s);
    const t = await telefonoDePrueba(s, a);
    expect((await a.dejar(t.id, { t: 'solicitud', ct: 'contenido' })).status).toBe(202);
    const r = orden('agentes');
    expect(r.salida).toBe(0);
    expect(r.dicho).toEqual([`${a.id.slice(0, 8)}  probado: sí  desde 2027-01-01 12:00:00 UTC  1 teléfono  con buzón  id completo: ${a.id}`]);
    for (const x of [a.d.publica, t.d.publica, t.id, 'contenido']) expect(r.dicho.join()).not.toContain(x);
    orden('quitar-agente', a.id);
    expect(orden('agentes').dicho[0]).toContain('por quitar');
    await pasaUnMinuto();
    expect(orden('agentes').dicho).toEqual(['No hay servidores admitidos.']);
  });
});
