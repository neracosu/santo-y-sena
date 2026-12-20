// Pase de plan (fase 3): emitir y verificar.
import { describe, it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { emitirPase, leerPase, verificarPase, ETIQUETA_PASE, LARGO_PASE, type DatosPase } from "../src/pase.js";
import { ErrorEquipo } from "../src/errores-equipos.js";
import { azar, concatenar, firmaNueva, type Bytes } from "../src/primitivas.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const motivo = (f: () => unknown): string | undefined => {
  try { f(); } catch (e) { return e instanceof ErrorEquipo ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};
const DESDE = 1_800_000_000; // segundos
const HASTA = DESDE + 365 * 86400;
const MS = 1000;

function montar(cambios: Partial<DatosPase> = {}) {
  const emision = firmaNueva();
  const equipo = azar(16);
  const datos: DatosPase = { equipo, plan: "equipo", cupo: 8, desde: DESDE, hasta: HASTA, ...cambios };
  return { emision, equipo, datos, pase: emitirPase(datos, emision.privada) };
}

describe("pase de plan: formato", () => {
  it("mide 102 bytes: version, equipo, plan, cupo, desde, hasta y la firma Ed25519 sobre etiqueta || cuerpo", () => {
    const { emision, equipo, pase } = montar();
    expect(ETIQUETA_PASE).toBe("SyS v1 pase-plan");
    expect(LARGO_PASE).toBe(102);
    expect(pase.length).toBe(102);
    expect(pase[0]).toBe(1);
    expect(Array.from(pase.subarray(1, 17))).toEqual(Array.from(equipo));
    expect(pase[17]).toBe(1); // plan "equipo"
    expect(Array.from(pase.subarray(18, 22))).toEqual([0, 0, 0, 8]);
    expect(new DataView(pase.buffer, pase.byteOffset).getBigUint64(22, false)).toBe(BigInt(DESDE));
    expect(new DataView(pase.buffer, pase.byteOffset).getBigUint64(30, false)).toBe(BigInt(HASTA));
    const cuerpo = pase.subarray(0, 38);
    expect(ed25519.verify(pase.subarray(38), concatenar(utf8("SyS v1 pase-plan"), cuerpo), emision.publica, { zip215: false })).toBe(true);
  });

  it("leer devuelve los campos sin verificar; emitir dos veces da los mismos bytes", () => {
    const { emision, datos, pase, equipo } = montar();
    const p = leerPase(pase);
    expect(p).toMatchObject({ version: 1, plan: "equipo", cupo: 8, desde: DESDE, hasta: HASTA });
    expect(Array.from(p.equipo)).toEqual(Array.from(equipo));
    expect(Array.from(emitirPase(datos, emision.privada))).toEqual(Array.from(pase));
  });
});

describe("pase de plan: verificar", () => {
  it("acepta el pase vigente y devuelve plan y cupo", () => {
    const { emision, equipo, pase } = montar();
    const p = verificarPase(pase, { emision: emision.publica, equipo, ahora: DESDE * MS });
    expect(p.plan).toBe("equipo");
    expect(p.cupo).toBe(8);
    expect(verificarPase(pase, { emision: emision.publica, equipo, ahora: HASTA * MS - 1 }).cupo).toBe(8);
  });

  it("vigencia con el reloj inyectado: antes de `desde` y desde `hasta` en adelante se rechaza", () => {
    const { emision, equipo, pase } = montar();
    const con = (ahora: number) => motivo(() => verificarPase(pase, { emision: emision.publica, equipo, ahora }));
    expect(con(DESDE * MS - 1)).toBe("pase:aun-no-vigente");
    expect(con(HASTA * MS)).toBe("pase:vencido");
    expect(con(HASTA * MS + 86400e3)).toBe("pase:vencido");
    expect(con(Number.NaN)).toBe("pase:reloj");
  });

  it("firma mala: otra llave de emision o un bit cambiado en cualquier campo", () => {
    const { emision, equipo, pase } = montar();
    const otra = firmaNueva();
    expect(motivo(() => verificarPase(pase, { emision: otra.publica, equipo, ahora: DESDE * MS }))).toBe("pase:firma");
    for (const pos of [21, 37, 38, 101]) { // cupo, hasta, firma
      const malo = pase.slice();
      malo[pos]! ^= 1;
      expect(motivo(() => verificarPase(malo, { emision: emision.publica, equipo, ahora: DESDE * MS })), `pos ${pos}`).toBe("pase:firma");
    }
  });

  it("el pase de otro equipo no sirve", () => {
    const { emision, pase } = montar();
    expect(motivo(() => verificarPase(pase, { emision: emision.publica, equipo: azar(16), ahora: DESDE * MS }))).toBe("pase:equipo");
  });

  // Los casos siguientes van firmados validamente por la llave de emision: el lector no se fia de la firma.
  function firmado(cuerpo: Bytes, privada: Bytes): Bytes {
    return concatenar(cuerpo, ed25519.sign(concatenar(utf8("SyS v1 pase-plan"), cuerpo), privada));
  }
  function cuerpoCon(equipo: Bytes, c: { version?: number; plan?: number; cupo?: number; desde?: number; hasta?: number }): Bytes {
    const b = new Uint8Array(38);
    const v = new DataView(b.buffer);
    b[0] = c.version ?? 1;
    b.set(equipo, 1);
    b[17] = c.plan ?? 1;
    v.setUint32(18, c.cupo ?? 8, false);
    v.setBigUint64(22, BigInt(c.desde ?? DESDE), false);
    v.setBigUint64(30, BigInt(c.hasta ?? HASTA), false);
    return b;
  }

  it("plan desconocido", () => {
    const { emision, equipo, datos } = montar();
    for (const plan of [0, 2, 255]) {
      const p = firmado(cuerpoCon(equipo, { plan }), emision.privada);
      expect(motivo(() => verificarPase(p, { emision: emision.publica, equipo, ahora: DESDE * MS })), `plan ${plan}`).toBe("pase:plan");
    }
    expect(motivo(() => emitirPase({ ...datos, plan: "oro" as "equipo" }, emision.privada))).toBe("pase:plan");
    expect(motivo(() => emitirPase({ ...datos, plan: "gratis" as "equipo" }, emision.privada))).toBe("pase:plan");
  });

  it("cupo invalido", () => {
    const { emision, equipo, datos } = montar();
    const p = firmado(cuerpoCon(equipo, { cupo: 0 }), emision.privada);
    expect(motivo(() => verificarPase(p, { emision: emision.publica, equipo, ahora: DESDE * MS }))).toBe("pase:cupo");
    for (const cupo of [0, -1, 1.5, 2 ** 32, Number.NaN]) {
      expect(motivo(() => emitirPase({ ...datos, cupo }, emision.privada)), `cupo ${cupo}`).toBe("pase:cupo");
    }
    expect(leerPase(emitirPase({ ...datos, cupo: 2 ** 32 - 1 }, emision.privada)).cupo).toBe(2 ** 32 - 1);
  });

  it("vigencia invalida: hasta <= desde o tiempos fuera de rango", () => {
    const { emision, equipo, datos } = montar();
    const p = firmado(cuerpoCon(equipo, { desde: HASTA, hasta: HASTA }), emision.privada);
    expect(motivo(() => verificarPase(p, { emision: emision.publica, equipo, ahora: HASTA * MS }))).toBe("pase:vigencia");
    expect(motivo(() => emitirPase({ ...datos, hasta: DESDE }, emision.privada))).toBe("pase:vigencia");
    expect(motivo(() => emitirPase({ ...datos, desde: -1 }, emision.privada))).toBe("pase:vigencia");
    expect(motivo(() => emitirPase({ ...datos, hasta: 2 ** 53 }, emision.privada))).toBe("pase:vigencia");
    const grande = cuerpoCon(equipo, {});
    grande[30] = 0xff; // hasta >= 2^53
    expect(motivo(() => leerPase(firmado(grande, emision.privada)))).toBe("pase:vigencia");
  });

  it("version desconocida y largos malos", () => {
    const { emision, equipo, pase, datos } = montar();
    const p = firmado(cuerpoCon(equipo, { version: 2 }), emision.privada);
    expect(motivo(() => verificarPase(p, { emision: emision.publica, equipo, ahora: DESDE * MS }))).toBe("pase:version");
    expect(motivo(() => leerPase(pase.slice(0, 101)))).toBe("pase:forma");
    expect(motivo(() => leerPase(concatenar(pase, Uint8Array.of(0))))).toBe("pase:forma");
    expect(motivo(() => emitirPase({ ...datos, equipo: azar(15) }, emision.privada))).toBe("pase:forma");
    expect(motivo(() => verificarPase(pase, { emision: azar(31), equipo, ahora: DESDE * MS }))).toBe("pase:forma");
  });

  it("los mensajes para mostrar distinguen vencido", () => {
    const { emision, equipo, pase } = montar();
    try {
      verificarPase(pase, { emision: emision.publica, equipo, ahora: HASTA * MS });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toBe("El pase del plan está vencido.");
    }
  });
});
