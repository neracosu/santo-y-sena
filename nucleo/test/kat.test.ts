// Pruebas de respuesta conocida (KAT) tomadas literalmente de los textos de los RFC.
import { describe, it, expect } from "vitest";
import { firmar, verificar, hpkeNuevoDesde, hpkeAbrir, hpkeSellar } from "../src/primitivas.js";

const hex = (h: string) => Uint8Array.from(h.replace(/\s+/g, "").match(/../g) ?? [], (x) => parseInt(x, 16));
const aHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("RFC 8032, seccion 7.1 (Ed25519)", () => {
  const casos = [
    {
      nombre: "prueba 1",
      secreta: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
      publica: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      mensaje: "",
      firma:
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
        "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    },
    {
      nombre: "prueba 2",
      secreta: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
      publica: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      mensaje: "72",
      firma:
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
        "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    },
  ];
  for (const c of casos) {
    it(`${c.nombre}: firma exacta y verifica`, () => {
      const firma = firmar(hex(c.secreta), hex(c.mensaje));
      expect(aHex(firma)).toBe(c.firma);
      expect(verificar(hex(c.publica), hex(c.mensaje), hex(c.firma))).toBe(true);
    });
    it(`${c.nombre}: un bit cambiado en la firma no verifica`, () => {
      const f = hex(c.firma);
      f[0]! ^= 1;
      expect(verificar(hex(c.publica), hex(c.mensaje), f)).toBe(false);
    });
  }
});

describe("RFC 9180, apendice A.2.1 (X25519 / HKDF-SHA256 / ChaCha20Poly1305, modo base)", () => {
  const info = hex("4f6465206f6e2061204772656369616e2055726e");
  const ikmE = hex("909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b");
  const pkEm = "1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a";
  const ikmR = hex("1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df");
  const pkRm = "4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a";
  const pt = hex("4265617574792069732074727574682c20747275746820626561757479");
  const aad = hex("436f756e742d30");
  const ct = hex(
    "1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db" + "21993c62ce81883d2dd1b51a28",
  );

  it("DeriveKeyPair reproduce pkEm y pkRm", async () => {
    expect(aHex((await hpkeNuevoDesde(ikmE)).publica)).toBe(pkEm);
    expect(aHex((await hpkeNuevoDesde(ikmR)).publica)).toBe(pkRm);
  });
  it("abre el mensaje de secuencia 0 del apendice (enc = pkEm)", async () => {
    const r = await hpkeNuevoDesde(ikmR);
    expect(aHex(await hpkeAbrir(r.par, hex(pkEm), info, aad, ct))).toBe(aHex(pt));
  });
  it("un cifrado propio al mismo receptor tambien abre, y el del apendice no abre con otro aad", async () => {
    const r = await hpkeNuevoDesde(ikmR);
    const s = await hpkeSellar(r.publica, info, aad, pt);
    expect(aHex(await hpkeAbrir(r.par, s.enc, info, aad, s.ct))).toBe(aHex(pt));
    await expect(hpkeAbrir(r.par, hex(pkEm), info, hex("436f756e742d31"), ct)).rejects.toThrow();
  });
});
