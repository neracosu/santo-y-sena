// Bitacora (auditoria) del equipo: entrada firmada por el aparato, sello de S, cadena por hash y CSV.
import { describe, expect, it } from "vitest";
import { azar, b64u, concatenar, deB64u, firmaNueva, sha256, verificar } from "../src/primitivas.js";
import { ErrorEquipo } from "../src/errores-equipos.js";
import {
  bitacoraACsv, eslabonBitacora, ETIQUETA_BITACORA_CADENA, ETIQUETA_BITACORA_ENTRADA, firmarEntrada, LARGO_ENTRADA, leerEntrada, sellarEntrada,
  TIPOS_BITACORA, verificarBitacora, verificarEntrada, type RegistroBitacora,
} from "../src/bitacora.js";

const T = 1_800_000_000_000;
const utf8 = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const equipo = azar(16);
const actor = firmaNueva();
const id = b64u(azar(16));
const motivo = (f: () => unknown): string | undefined => {
  try { f(); } catch (e) { return e instanceof ErrorEquipo ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};

describe('entrada de la bitacora', () => {
  it('170 bytes: version, equipo, tipo, actor, id, sujeto, hora del aparato y la firma del actor con etiqueta propia', () => {
    const sujeto = azar(32);
    const e = firmarEntrada({ equipo, tipo: 'enlace-respaldo', id, sujeto, ts: T }, actor);
    expect(LARGO_ENTRADA).toBe(170);
    expect(e.length).toBe(170);
    expect(e[0]).toBe(1);
    expect(Array.from(e.subarray(1, 17))).toEqual(Array.from(equipo));
    expect(e[17]).toBe(1);
    expect(Array.from(e.subarray(18, 50))).toEqual(Array.from(actor.publica));
    expect(b64u(e.subarray(50, 66))).toBe(id);
    expect(Array.from(e.subarray(66, 98))).toEqual(Array.from(sujeto));
    expect(new DataView(e.buffer, e.byteOffset).getBigUint64(98, false)).toBe(BigInt(T));
    expect(verificar(actor.publica, concatenar(utf8('SyS v1 bitacora-entrada'), e.subarray(0, 106)), e.subarray(106))).toBe(true);
    expect(ETIQUETA_BITACORA_ENTRADA).toBe('SyS v1 bitacora-entrada');
    expect(ETIQUETA_BITACORA_CADENA).toBe('SyS v1 bitacora-cadena');
    const l = verificarEntrada(e, equipo);
    expect(l).toMatchObject({ version: 1, tipo: 'enlace-respaldo', id, ts: T });
    expect(b64u(l.actor)).toBe(b64u(actor.publica));
    expect(b64u(l.sujeto!)).toBe(b64u(sujeto));
  });

  it('los ocho tipos; id y sujeto ausentes van en cero y se leen como null', () => {
    expect(Object.keys(TIPOS_BITACORA)).toEqual(['enlace-respaldo', 'aprobar', 'rechazar', 'cancelar', 'alta', 'baja', 'nomina', 'plan']);
    const e = firmarEntrada({ equipo, tipo: 'plan', ts: T }, actor);
    expect(e.subarray(50, 98).every((b) => b === 0)).toBe(true);
    expect(leerEntrada(e)).toMatchObject({ tipo: 'plan', id: null, sujeto: null });
  });

  it('no hay donde poner un secreto ni una nota: solo campos de largo fijo', () => {
    expect(() => firmarEntrada({ equipo, tipo: 'aprobar', id, ts: T, nota: 'hola' } as never, actor)).not.toThrow();
    expect(firmarEntrada({ equipo, tipo: 'aprobar', id, ts: T, nota: 'hola' } as never, actor).length).toBe(170);
  });

  it('rechaza: largo, version, tipo desconocido, otro equipo, firma de otro, un byte cambiado', () => {
    const e = firmarEntrada({ equipo, tipo: 'aprobar', id, ts: T }, actor);
    expect(motivo(() => verificarEntrada(e.subarray(1), equipo))).toBe('bitacora:forma');
    const v = e.slice(); v[0] = 2;
    expect(motivo(() => verificarEntrada(v, equipo))).toBe('bitacora:version');
    const t = e.slice(); t[17] = 9;
    expect(motivo(() => verificarEntrada(t, equipo))).toBe('bitacora:tipo');
    expect(motivo(() => verificarEntrada(e, azar(16)))).toBe('bitacora:equipo');
    for (const i of [20, 55, 70, 100, 169]) {
      const m = e.slice(); m[i]! ^= 1;
      expect(motivo(() => verificarEntrada(m, equipo)), `byte ${i}`).toBe('bitacora:firma');
    }
    expect(motivo(() => firmarEntrada({ equipo, tipo: 'aprobar', id: 'corto', ts: T }, actor))).toBe('bitacora:forma');
    expect(motivo(() => firmarEntrada({ equipo, tipo: 'otro' as never, ts: T }, actor))).toBe('bitacora:tipo');
  });
});

function cadena(n: number, base: Uint8Array = new Uint8Array(32), desde = 1): RegistroBitacora[] {
  const rs: RegistroBitacora[] = [];
  let anterior = base;
  for (let k = 0; k < n; k++) {
    const r = sellarEntrada(desde + k, anterior, firmarEntrada({ equipo, tipo: 'rechazar', id, ts: T + k }, actor), T + 1000 * k);
    rs.push(r);
    anterior = eslabonBitacora(anterior, firmarEntrada({ equipo, tipo: 'rechazar', id, ts: T + k }, actor), T + 1000 * k);
  }
  return rs;
}

describe('cadena de la bitacora', () => {
  it('cada registro lleva su numero, el hash anterior, el sello de S y su hash = SHA-256(etiqueta || anterior || entrada || sello)', () => {
    const e = firmarEntrada({ equipo, tipo: 'cancelar', id, ts: T }, actor);
    const r = sellarEntrada(1, new Uint8Array(32), e, T + 5);
    const sello = new Uint8Array(8);
    new DataView(sello.buffer).setBigUint64(0, BigInt(T + 5), false);
    expect(r).toEqual({ n: 1, anterior: b64u(new Uint8Array(32)), entrada: b64u(e), sello: T + 5, hash: b64u(sha256(utf8('SyS v1 bitacora-cadena'), new Uint8Array(32), e, sello)) });
  });

  it('una cadena integra verifica, tambien un tramo que no empieza en 1', () => {
    const rs = cadena(5);
    expect(verificarBitacora(rs, equipo).length).toBe(5);
    expect(verificarBitacora(rs.slice(2), equipo)[0]!.tipo).toBe('rechazar');
    expect(verificarBitacora([], equipo)).toEqual([]);
  });

  it('detecta: una entrada quitada del medio, dos cambiadas de orden, un sello cambiado, una entrada de otro equipo, un hash recalculado a mano', () => {
    const rs = cadena(5);
    const con = (f: (c: RegistroBitacora[]) => RegistroBitacora[]) => motivo(() => verificarBitacora(f(rs.map((r) => ({ ...r }))), equipo));
    expect(con((c) => [c[0]!, c[1]!, c[3]!, c[4]!])).toBe('bitacora:cadena');
    expect(con((c) => [c[0]!, c[2]!, c[1]!, c[3]!, c[4]!])).toBe('bitacora:cadena');
    expect(con((c) => { c[2]!.sello += 1; return c; })).toBe('bitacora:cadena');
    expect(con((c) => { c[4]!.anterior = c[0]!.hash; return c; })).toBe('bitacora:cadena');
    const deOtro = firmarEntrada({ equipo: azar(16), tipo: 'rechazar', id, ts: T }, actor);
    expect(con((c) => [c[0]!, c[1]!, sellarEntrada(3, deB64u(c[1]!.hash), deOtro, T + 2000)])).toBe('bitacora:equipo');
    // S no puede inventar una entrada: no tiene la firma del aparato
    const falsa = firmarEntrada({ equipo, tipo: 'aprobar', id, ts: T }, firmaNueva());
    falsa.set(actor.publica, 18);
    expect(con((c) => [...c, sellarEntrada(6, deB64u(c[4]!.hash), falsa, T + 9000)])).toBe('bitacora:firma');
  });
});

describe('exportacion CSV', () => {
  it('una fila por registro, en hexadecimal (ninguna celda empieza por = + - @), con quien, cuando y que tipo', () => {
    const rs = cadena(2);
    const csv = bitacoraACsv(rs);
    const filas = csv.trimEnd().split('\r\n');
    expect(filas[0]).toBe('n,sello,tipo,actor,enlace,sujeto,hora_aparato,anterior,hash,entrada');
    expect(filas.length).toBe(3);
    const c = filas[1]!.split(',');
    expect(c[0]).toBe('1');
    expect(c[1]).toBe(new Date(T).toISOString());
    expect(c[2]).toBe('rechazar');
    expect(c[3]).toBe(hex(actor.publica));
    expect(c[4]).toBe(hex(deB64u(id)));
    expect(c[5]).toBe('');
    expect(c[9]).toBe(hex(deB64u(rs[0]!.entrada)));
    for (const fila of filas.slice(1)) for (const celda of fila.split(',')) expect(celda).toMatch(/^[0-9a-zA-Z:.\-]*$/), expect(celda).not.toMatch(/^[=+\-@]/);
  });
});
