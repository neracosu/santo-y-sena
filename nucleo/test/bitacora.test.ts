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

describe('lo que S puede y no puede hacer con la cadena (revision de la fase 3)', () => {
  // S calcula hash_n sin ningun secreto: recalcular la cadena le sale gratis. Lo que la sostiene es lo que quien lee
  // ya vio (la cabeza) y que cada entrada la firmo una llave que fue del equipo.
  const a = firmaNueva();
  const b = firmaNueva();
  const ajeno = firmaNueva();
  const e1 = firmarEntrada({ equipo, tipo: 'alta', sujeto: b.publica, ts: T }, a);
  const e2 = firmarEntrada({ equipo, tipo: 'aprobar', id, ts: T + 1000 }, b);
  const e3 = firmarEntrada({ equipo, tipo: 'plan', sujeto: new Uint8Array(32).fill(1), ts: T + 2000 }, a);
  const e4 = firmarEntrada({ equipo, tipo: 'cancelar', id, ts: T + 3000 }, a);
  const sellar = (es: Uint8Array[]): RegistroBitacora[] => {
    const rs: RegistroBitacora[] = [];
    let h: Uint8Array = new Uint8Array(32);
    es.forEach((e, i) => {
      const r = sellarEntrada(i + 1, h, e, T + 5000 + i);
      rs.push(r);
      h = deB64u(r.hash);
    });
    return rs;
  };
  const esMiembro = (ik: Uint8Array): boolean => [a, b].some((p) => b64u(p.publica) === b64u(ik));
  const cabezaDe = (rs: RegistroBitacora[]) => ({ n: rs.at(-1)!.n, hash: rs.at(-1)!.hash });

  it('sin cabeza, S quita, repite o reordena y recalcula: la cadena sola no lo nota (por eso no basta)', () => {
    expect(verificarBitacora(sellar([e1, e3]), equipo).map((x) => x.tipo)).toEqual(['alta', 'plan']);
    expect(verificarBitacora(sellar([e3, e2, e2, e1]), equipo).length).toBe(4);
  });

  it('con la cabeza que ya vio quien lee: quitar, cambiar o reordenar lo ya visto y recalcular se detecta', () => {
    const vista = sellar([e1, e2, e3]);
    const cabeza = cabezaDe(vista);
    // lo honesto: lo mismo, o lo mismo con mas al final
    expect(verificarBitacora(vista, equipo, { cabeza }).length).toBe(3);
    expect(verificarBitacora(sellar([e1, e2, e3, e4]), equipo, { cabeza }).length).toBe(4);
    // un tramo que empieza justo despues de la cabeza tiene que colgar de ella
    expect(verificarBitacora(sellar([e1, e2, e3, e4]).slice(3), equipo, { cabeza }).length).toBe(1);
    // S quita la aprobacion (e2) y recalcula
    expect(motivo(() => verificarBitacora(sellar([e1, e3, e4]), equipo, { cabeza }))).toBe('bitacora:cabeza');
    // S reordena lo ya visto y recalcula
    expect(motivo(() => verificarBitacora(sellar([e2, e1, e3, e4]), equipo, { cabeza }))).toBe('bitacora:cabeza');
    // S retrocede: muestra menos de lo que ya se vio
    expect(motivo(() => verificarBitacora(sellar([e1, e2]), equipo, { cabeza }))).toBe('bitacora:cabeza');
    // S le cambia el sello a lo ya visto
    const otroSello = sellar([e1, e2, e3]).map((r) => ({ ...r }));
    otroSello[2] = sellarEntrada(3, deB64u(otroSello[1]!.hash), e3, T + 99_999);
    expect(motivo(() => verificarBitacora(otroSello, equipo, { cabeza }))).toBe('bitacora:cabeza');
    // un tramo posterior que no cuelga de la cabeza
    const rama = sellar([e1, e3, e2, e4]).slice(3);
    expect(motivo(() => verificarBitacora(rama, equipo, { cabeza }))).toBe('bitacora:cabeza');
  });

  it('una entrada firmada por una llave que nunca fue del equipo hace fallar la verificacion', () => {
    const falsa = firmarEntrada({ equipo, tipo: 'baja', sujeto: a.publica, ts: T }, ajeno);
    expect(verificarBitacora(sellar([e1, e2]), equipo, { esMiembro }).length).toBe(2);
    expect(motivo(() => verificarBitacora(sellar([e1, falsa]), equipo, { esMiembro }))).toBe('bitacora:actor');
    // sin la lista de quienes fueron del equipo no se puede saber: por eso quien lee tiene que darla
    expect(verificarBitacora(sellar([e1, falsa]), equipo).length).toBe(2);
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

  it('un sello o una hora de aparato fuera del rango de una fecha no tumba la exportacion: la celda dice «fecha inválida»', () => {
    const e = firmarEntrada({ equipo, tipo: 'cancelar', id, ts: Number.MAX_SAFE_INTEGER }, actor);
    const r = sellarEntrada(1, new Uint8Array(32), e, 8_640_000_000_000_001);
    const c = bitacoraACsv([r]).trimEnd().split('\r\n')[1]!.split(',');
    expect(c[1]).toBe('fecha inválida');
    expect(c[6]).toBe('fecha inválida');
    expect(c[2]).toBe('cancelar');
  });
});
