import { describe, it, expect } from "vitest";
import guardados from "../../protocolo/vectores-relevo.json";
import { abrirRegistro, huellaAlta, idBuzonTelefono, sellarRegistro } from "../src/buzon.js";
import { azar, b64u, concatenar, hpkeNuevo, hpkeAbrirAuth, hpkeNuevoDesde, hpkeSellarAuth, sha256 } from "../src/primitivas.js";

const utf8 = (s: string) => new TextEncoder().encode(s);
/** escrita aqui a mano: es lo que prueba el modelo y lo que publica la especificacion */
const INFO = utf8("SyS v1 relevoregistro");
const pkP256 = () => concatenar(Uint8Array.of(4), azar(64));
const deHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

describe("buzon del relevo", () => {
  it("id del buzon: etiqueta y llave, 43 caracteres", () => {
    const pk = pkP256();
    const id = idBuzonTelefono(pk);
    expect(id).toBe(b64u(sha256(concatenar(utf8("SyS v1 buzon"), pk))));
    expect(id).toHaveLength(43);
    expect(() => idBuzonTelefono(pk.subarray(1))).toThrow();
    expect(() => idBuzonTelefono(concatenar(Uint8Array.of(2), pk.subarray(1)))).toThrow();
  });

  it("huella del codigo de alta", () => {
    const codigo = b64u(azar(16));
    expect(huellaAlta(codigo)).toBe(b64u(sha256(utf8("SyS v1 alta" + codigo))));
    expect(() => huellaAlta(codigo.slice(0, 21))).toThrow();
    expect(() => huellaAlta(codigo.slice(0, 21) + "=")).toThrow();
    // 22 caracteres del alfabeto pero con bits sobrantes: no canonico
    expect(() => huellaAlta("A".repeat(21) + "B")).toThrow();
  });
});

describe("prueba de alta del agente", () => {
  const preparar = async () => {
    const relevo = await hpkeNuevo();
    const agente = await hpkeNuevo();
    const ed = azar(32);
    const sobre = await sellarRegistro(relevo.publica, agente.par, ed);
    return { relevo, agente, ed, sobre };
  };

  it("la prueba abre y devuelve la Ed25519", async () => {
    const { relevo, agente, ed, sobre } = await preparar();
    expect(await abrirRegistro(relevo.par, agente.publica, sobre)).toEqual(ed);
  });

  it("no abre con la llave de otro relevo, con otro agente ni con un byte cambiado", async () => {
    const { relevo, agente, sobre } = await preparar();
    const otro = await hpkeNuevo();
    await expect(abrirRegistro(otro.par, agente.publica, sobre)).rejects.toThrow();
    await expect(abrirRegistro(relevo.par, otro.publica, sobre)).rejects.toThrow();
    const ct = sobre.ct.slice();
    ct[0]! ^= 1;
    await expect(abrirRegistro(relevo.par, agente.publica, { enc: sobre.enc, ct })).rejects.toThrow();
  });

  it("un sobre de otro tipo no abre como registro", async () => {
    const { relevo, agente, ed } = await preparar();
    const sobre = await hpkeSellarAuth(
      relevo.publica, agente.par, concatenar(utf8("SyS v1 relevo"), utf8("solicitud")), new Uint8Array(0), ed,
    );
    await expect(abrirRegistro(relevo.par, agente.publica, sobre)).rejects.toThrow();
  });

  it("un contenido que no mide 32 bytes no vale", async () => {
    const { relevo, agente } = await preparar();
    for (const n of [31, 33]) await expect(sellarRegistro(relevo.publica, agente.par, azar(n))).rejects.toThrow("32");
    const sobre = await hpkeSellarAuth(relevo.publica, agente.par, INFO, new Uint8Array(0), azar(31));
    await expect(abrirRegistro(relevo.par, agente.publica, sobre)).rejects.toThrow("32");
  });

  it("la etiqueta es «SyS v1 relevo» y «registro», al sellar y al abrir", async () => {
    const { relevo, agente, ed, sobre } = await preparar();
    const nada = new Uint8Array(0);
    expect(await hpkeAbrirAuth(relevo.par, agente.publica, sobre.enc, INFO, nada, sobre.ct)).toEqual(ed);
    const otro = await hpkeSellarAuth(relevo.publica, agente.par, INFO, nada, ed);
    expect(await abrirRegistro(relevo.par, agente.publica, otro)).toEqual(ed);
  });
});

describe("vectores del relevo (protocolo/vectores-relevo.json)", () => {
  it("el id del buzon y la huella del codigo", () => {
    expect(idBuzonTelefono(deHex(guardados.id_buzon.pk_lectura_p256))).toBe(guardados.id_buzon.id);
    expect(huellaAlta(guardados.alta.codigo)).toBe(guardados.alta.huella);
  });

  it("la prueba de alta publicada abre", async () => {
    const { ikm_relevo, ikm_agente, publica_ed25519, enc, ct } = guardados.registro;
    const relevo = await hpkeNuevoDesde(deHex(ikm_relevo));
    const agente = await hpkeNuevoDesde(deHex(ikm_agente));
    const ed = await abrirRegistro(relevo.par, agente.publica, { enc: deHex(enc), ct: deHex(ct) });
    expect(ed).toEqual(deHex(publica_ed25519));
  });
});
