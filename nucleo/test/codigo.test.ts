import { fijarAzar } from "../src/azar-interno.js";
import { describe, it, expect, afterEach } from "vitest";
import { iniciarApertura, nuevoReto, verificarRevelacion, calcularCodigo, codigoReceptor, normalizarCodigo } from "../src/codigo.js";
import { crearInvitacion } from "../src/invitacion.js";
import { azar, b64u, firmaNueva, sha256 } from "../src/primitivas.js";
import { ETIQUETA_CODIGO } from "../src/constantes.js";

afterEach(() => fijarAzar(null));
const enc = new TextEncoder();
const id = b64u(azar(16));
const ik = firmaNueva().publica;

describe("compromiso", () => {
  it("revelacion correcta verifica; cambios fallan", async () => {
    const { compromiso, estado } = await iniciarApertura();
    expect(compromiso.length).toBe(32);
    expect(estado.nR.length).toBe(32);
    expect(verificarRevelacion(compromiso, estado.publica, estado.nR)).toBe(true);
    const nR2 = estado.nR.slice(); nR2[0]! ^= 1;
    expect(verificarRevelacion(compromiso, estado.publica, nR2)).toBe(false);
    const pk2 = estado.publica.slice(); pk2[5]! ^= 1;
    expect(verificarRevelacion(compromiso, pk2, estado.nR)).toBe(false);
  });
  it("largos incorrectos devuelven false sin lanzar", async () => {
    const { compromiso, estado } = await iniciarApertura();
    expect(verificarRevelacion(compromiso.slice(1), estado.publica, estado.nR)).toBe(false);
    expect(verificarRevelacion(compromiso, estado.publica.slice(1), estado.nR)).toBe(false);
    expect(verificarRevelacion(compromiso, estado.publica, new Uint8Array(0))).toBe(false);
  });
  it("C = SHA-256(etiqueta || pk || nR)", async () => {
    const { compromiso, estado } = await iniciarApertura();
    expect(compromiso).toEqual(sha256(enc.encode("SyS v1 compromiso"), estado.publica, estado.nR));
  });
});

describe("codigo", () => {
  it("ambos lados coinciden y son 4 digitos", async () => {
    const { estado } = await iniciarApertura();
    const nE = nuevoReto();
    expect(nE.length).toBe(32);
    const a = calcularCodigo(id, ik, estado.publica, nE, estado.nR);
    const b = calcularCodigo(id, ik, estado.publica, nE, estado.nR);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9]{4}$/);
  });
  it("coincide con la formula de la especificacion (id crudo)", async () => {
    const { estado } = await iniciarApertura();
    const nE = nuevoReto();
    const h = sha256(enc.encode(ETIQUETA_CODIGO), azar(0), deId(id), ik, estado.publica, nE, estado.nR);
    const n = ((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0;
    expect(calcularCodigo(id, ik, estado.publica, nE, estado.nR)).toBe(String(n % 10000).padStart(4, "0"));
  });
  it("nE cambia el codigo en >= 9990 de 10000", async () => {
    const { estado } = await iniciarApertura();
    const base = calcularCodigo(id, ik, estado.publica, nuevoReto(), estado.nR);
    let distintos = 0;
    for (let i = 0; i < 10000; i++) {
      if (calcularCodigo(id, ik, estado.publica, nuevoReto(), estado.nR) !== base) distintos++;
    }
    // 1/10000 de colision esperada por prueba; el tope del brief es 10 coincidencias
    expect(distintos).toBeGreaterThanOrEqual(9990);
  });
  it("un valor 7 sale 0007", () => {
    for (let i = 0; i < 200000; i++) {
      const nE = new Uint8Array(32); nE[0] = i & 255; nE[1] = (i >> 8) & 255; nE[2] = i >> 16;
      const c = calcularCodigo(id, ik, new Uint8Array(32), nE, new Uint8Array(32));
      if (c === "0007") return;
    }
    throw new Error("no se encontro 0007");
  });
  it("id invalido lanza", () => {
    expect(() => calcularCodigo("corto", ik, new Uint8Array(32), new Uint8Array(32), new Uint8Array(32))).toThrow();
  });
});

describe("codigoReceptor", () => {
  it("con la huella del enlace correcta da el mismo codigo que E", async () => {
    const emisor = firmaNueva();
    const inv = crearInvitacion("x", emisor, 1_800_000_000_000);
    const { estado } = await iniciarApertura();
    const nE = nuevoReto();
    expect(codigoReceptor(inv.registro, inv.fragmento, estado, nE))
      .toBe(calcularCodigo(inv.registro.id, emisor.publica, estado.publica, nE, estado.nR));
  });
  it("IK_E ajeno a la huella del enlace -> ErrorAprobacion('huella'), antes de calcular", async () => {
    const inv = crearInvitacion("x", firmaNueva(), 1_800_000_000_000);
    const { estado } = await iniciarApertura();
    const ajeno = { ...inv.registro, emisorPublica: firmaNueva().publica };
    expect(() => codigoReceptor(ajeno, inv.fragmento, estado, nuevoReto()))
      .toThrow(expect.objectContaining({ name: "ErrorAprobacion", motivo: "huella" }));
    // n_E invalido haria lanzar a calcularCodigo; la huella se revisa primero.
    expect(() => codigoReceptor(ajeno, inv.fragmento, estado, new Uint8Array(3)))
      .toThrow(expect.objectContaining({ name: "ErrorAprobacion", motivo: "huella" }));
  });
});

describe("normalizarCodigo", () => {
  it("casos", () => {
    expect(normalizarCodigo("42 81")).toBe("4281");
    expect(normalizarCodigo("42-81 ")).toBe("4281");
    expect(normalizarCodigo("0007")).toBe("0007");
    expect(normalizarCodigo("428")).toBeNull();
    expect(normalizarCodigo("42811")).toBeNull();
    expect(normalizarCodigo("42a1")).toBeNull();
    expect(normalizarCodigo("４２８１")).toBeNull();
    expect(normalizarCodigo("")).toBeNull();
  });
});

import { deB64u } from "../src/primitivas.js";
function deId(s: string) { return deB64u(s); }
