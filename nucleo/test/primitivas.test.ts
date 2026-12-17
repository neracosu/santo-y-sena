import { fijarAzar } from "../src/azar-interno.js";
import { describe, it, expect, afterEach } from "vitest";
import {
  azar, sha256, hkdf, cifrar, descifrar, ErrorCifrado,
  firmaNueva, firmar, verificar, hpkeNuevo, hpkeNuevoDesde, hpkeSellar, hpkeAbrir,
  hpkeSellarAuth, hpkeAbrirAuth, hmacSha256,
  b64u, deB64u,
} from "../src/primitivas.js";

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const aHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const enc = (s: string) => new TextEncoder().encode(s);

afterEach(() => fijarAzar(null));

describe("azar", () => {
  it("da n bytes distintos cada vez", () => {
    expect(azar(32)).toHaveLength(32);
    expect(aHex(azar(32))).not.toBe(aHex(azar(32)));
  });
  it("fijarAzar lo vuelve determinista y null lo restaura", () => {
    fijarAzar((n) => new Uint8Array(n).fill(7));
    expect(aHex(azar(3))).toBe("070707");
    fijarAzar(null);
    expect(aHex(azar(8))).not.toBe("0707070707070707");
  });
});

describe("sha256", () => {
  it("abc", () => {
    expect(aHex(sha256(enc("abc")))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
  it("concatena las partes", () => {
    expect(aHex(sha256(enc("a"), enc("bc")))).toBe(aHex(sha256(enc("abc"))));
  });
});

describe("hkdf", () => {
  it("RFC 5869 caso 1", () => {
    const okm = hkdf(hex("0b".repeat(22)), hex("000102030405060708090a0b0c"), hex("f0f1f2f3f4f5f6f7f8f9"), 42);
    expect(aHex(okm)).toBe("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865");
  });
});

describe("cifrar/descifrar", () => {
  const k = new Uint8Array(32).fill(1);
  it("ida y vuelta con nonce de 24 bytes", () => {
    const { nonce, cifrado } = cifrar(k, enc("hola"), enc("aad"));
    expect(nonce).toHaveLength(24);
    expect(new TextDecoder().decode(descifrar(k, nonce, cifrado, enc("aad")))).toBe("hola");
  });
  it("aad distinto lanza ErrorCifrado", () => {
    const { nonce, cifrado } = cifrar(k, enc("hola"), enc("aad"));
    expect(() => descifrar(k, nonce, cifrado, enc("otro"))).toThrow(ErrorCifrado);
  });
  it("texto alterado lanza ErrorCifrado", () => {
    const { nonce, cifrado } = cifrar(k, enc("hola"), enc("aad"));
    cifrado[0]! ^= 1;
    expect(() => descifrar(k, nonce, cifrado, enc("aad"))).toThrow(ErrorCifrado);
  });
});

describe("firmas", () => {
  it("true y false con un bit cambiado", () => {
    const { publica, privada } = firmaNueva();
    const m = enc("mensaje");
    const f = firmar(privada, m);
    expect(f).toHaveLength(64);
    expect(verificar(publica, m, f)).toBe(true);
    const m2 = m.slice(); m2[0]! ^= 1;
    expect(verificar(publica, m2, f)).toBe(false);
    const f2 = f.slice(); f2[10]! ^= 1;
    expect(verificar(publica, m, f2)).toBe(false);
  });
  it("rechaza firma no canonica (S >= L)", () => {
    const { publica, privada } = firmaNueva();
    const m = enc("mensaje");
    const f = firmar(privada, m);
    // S' = S + L (mod 2^256): misma ecuacion, pero no canonica
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    let s = 0n;
    for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(f[32 + i]!);
    const s2 = s + L;
    const g = f.slice();
    for (let i = 0; i < 32; i++) g[32 + i] = Number((s2 >> BigInt(8 * i)) & 0xffn);
    expect(verificar(publica, m, f)).toBe(true);
    expect(verificar(publica, m, g)).toBe(false);
  });
  it("rechaza clave de orden pequeno (identidad) sin lanzar", () => {
    const id = new Uint8Array(32); id[0] = 1;
    expect(verificar(id, enc("x"), new Uint8Array(64))).toBe(false);
  });
});

describe("hpke", () => {
  it("ida y vuelta", async () => {
    const { publica, par } = await hpkeNuevo();
    expect(publica).toHaveLength(32);
    const { enc: e, ct } = await hpkeSellar(publica, enc("info"), enc("aad"), enc("k_aprob"));
    expect(e).toHaveLength(32);
    expect(new TextDecoder().decode(await hpkeAbrir(par, e, enc("info"), enc("aad"), ct))).toBe("k_aprob");
  });
  it("info distinto lanza", async () => {
    const { publica, par } = await hpkeNuevo();
    const { enc: e, ct } = await hpkeSellar(publica, enc("info"), enc("aad"), enc("x"));
    await expect(hpkeAbrir(par, e, enc("otro"), enc("aad"), ct)).rejects.toThrow();
  });
  it("aad distinto lanza", async () => {
    const { publica, par } = await hpkeNuevo();
    const { enc: e, ct } = await hpkeSellar(publica, enc("info"), enc("aad"), enc("x"));
    await expect(hpkeAbrir(par, e, enc("info"), enc("otro"), ct)).rejects.toThrow();
  });
  it("hpkeNuevoDesde es determinista (RFC 9180 A.2.1... DeriveKeyPair)", async () => {
    const ikm = new Uint8Array(32).fill(9);
    const a = await hpkeNuevoDesde(ikm);
    const b = await hpkeNuevoDesde(ikm);
    expect(aHex(a.publica)).toBe(aHex(b.publica));
  });
  it("vector RFC 9180 A.1.1 DeriveKeyPair (X25519)", async () => {
    const ikmR = hex("6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037");
    const { publica } = await hpkeNuevoDesde(ikmR);
    expect(aHex(publica)).toBe("3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d");
  });
});

describe("base64url", () => {
  it("ida y vuelta", () => {
    for (const n of [0, 1, 2, 3, 16, 32, 33]) {
      const x = azar(n);
      expect(aHex(deB64u(b64u(x)))).toBe(aHex(x));
    }
  });
  it("sin relleno y alfabeto url", () => {
    expect(b64u(new Uint8Array([0xfb, 0xff]))).toBe("-_8");
  });
  it("rechaza relleno '='", () => {
    expect(() => deB64u("AA==")).toThrow();
  });
  it("rechaza bits finales no canonicos", () => {
    expect(() => deB64u("AB")).toThrow(); // AB -> 0x00 con bits sobrantes != 0
    expect(() => deB64u("AAB")).toThrow();
  });
  it("rechaza caracteres fuera del alfabeto y longitud imposible", () => {
    expect(() => deB64u("AA+/")).toThrow();
    expect(() => deB64u("A")).toThrow();
    expect(() => deB64u("AA A")).toThrow();
  });
});

describe("hpke modo auth", () => {
  it("ida y vuelta con la publica del emisor", async () => {
    const receptor = await hpkeNuevo();
    const emisor = await hpkeNuevo();
    const { enc: e, ct } = await hpkeSellarAuth(receptor.publica, emisor.par, enc("info"), enc("aad"), enc("K_tel"));
    expect(e).toHaveLength(32);
    const pt = await hpkeAbrirAuth(receptor.par, emisor.publica, e, enc("info"), enc("aad"), ct);
    expect(new TextDecoder().decode(pt)).toBe("K_tel");
  });
  it("falla con otra publica de emisor", async () => {
    const receptor = await hpkeNuevo();
    const emisor = await hpkeNuevo();
    const otro = await hpkeNuevo();
    const { enc: e, ct } = await hpkeSellarAuth(receptor.publica, emisor.par, enc("info"), enc(""), enc("x"));
    await expect(hpkeAbrirAuth(receptor.par, otro.publica, e, enc("info"), enc(""), ct)).rejects.toThrow();
  });
  it("lo sellado en modo base no abre en modo auth", async () => {
    const receptor = await hpkeNuevo();
    const emisor = await hpkeNuevo();
    const { enc: e, ct } = await hpkeSellar(receptor.publica, enc("info"), enc(""), enc("x"));
    await expect(hpkeAbrirAuth(receptor.par, emisor.publica, e, enc("info"), enc(""), ct)).rejects.toThrow();
  });
});

describe("hpke modo auth: RFC 9180 A.2.3 (X25519, HKDF-SHA256, ChaCha20Poly1305)", () => {
  it("abre la encripcion 0 del RFC", async () => {
    const receptor = await hpkeNuevoDesde(hex("64835d5ee64aa7aad57c6f2e4f758f7696617f8829e70bc9ac7a5ef95d1c756c"));
    expect(aHex(receptor.publica)).toBe("1a478716d63cb2e16786ee93004486dc151e988b34b475043d3e0175bdb01c44");
    const pt = await hpkeAbrirAuth(
      receptor.par,
      hex("f0f4f9e96c54aeed3f323de8534fffd7e0577e4ce269896716bcb95643c8712b"),
      hex("f7674cc8cd7baa5872d1f33dbaffe3314239f6197ddf5ded1746760bfc847e0e"),
      hex("4f6465206f6e2061204772656369616e2055726e"),
      hex("436f756e742d30"),
      hex("ab1a13c9d4f01a87ec3440dbd756e2677bd2ecf9df0ce7ed73869b98e00c09be111cb9fdf077347aeb88e61bdf"),
    );
    expect(aHex(pt)).toBe("4265617574792069732074727574682c20747275746820626561757479");
  });
});

describe("hmacSha256", () => {
  it("RFC 4231 caso 2", () => {
    const m = hmacSha256(enc("Jefe"), enc("what do ya want for nothing?"));
    expect(aHex(m)).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });
});
