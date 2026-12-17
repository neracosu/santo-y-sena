import { fijarAzar } from "../src/azar-interno.js";
import { describe, it, expect, afterEach } from "vitest";
import { crearInvitacion, cabecera, huella, formatearEnlace, leerEnlace } from "../src/invitacion.js";
import { ErrorSecreto, ErrorVigencia, ErrorEnlace } from "../src/errores.js";
import { azar, b64u, deB64u, firmaNueva, sha256, hkdf, descifrar } from "../src/primitivas.js";
import { VIGENCIA_MAXIMA_MS } from "../src/constantes.js";

const emisor = firmaNueva();
const AHORA = 1_800_000_000_000;
afterEach(() => fijarAzar(null));

describe("crearInvitacion", () => {
  it("vigencia por omision 72 h (segundos Unix)", () => {
    const { registro } = crearInvitacion("hola", emisor, AHORA);
    expect(registro.creada).toBe(AHORA / 1000);
    expect(registro.vence - registro.creada).toBe(72 * 3600);
    expect(registro.version).toBe(1);
  });
  it("8 dias -> ErrorVigencia; 7 dias ok", () => {
    expect(() => crearInvitacion("x", emisor, AHORA, 8 * 24 * 3600e3)).toThrow(ErrorVigencia);
    expect(() => crearInvitacion("x", emisor, AHORA, VIGENCIA_MAXIMA_MS + 1000)).toThrow(ErrorVigencia);
    expect(() => crearInvitacion("x", emisor, AHORA, 0)).toThrow(ErrorVigencia);
    expect(() => crearInvitacion("x", emisor, AHORA, VIGENCIA_MAXIMA_MS)).not.toThrow();
  });
  it("secreto vacio y muy grande", () => {
    expect(() => crearInvitacion("", emisor, AHORA)).toThrowError(expect.objectContaining({ motivo: "vacio" }));
    expect(() => crearInvitacion("a".repeat(65537), emisor, AHORA)).toThrowError(expect.objectContaining({ motivo: "muy-grande" }));
    expect(() => crearInvitacion("a".repeat(65537), emisor, AHORA)).toThrow(ErrorSecreto);
    expect(() => crearInvitacion("a".repeat(65536), emisor, AHORA)).not.toThrow();
  });
  it("el limite cuenta bytes UTF-8", () => {
    expect(() => crearInvitacion("é".repeat(32769), emisor, AHORA)).toThrowError(expect.objectContaining({ motivo: "muy-grande" }));
    expect(() => crearInvitacion("é".repeat(32768), emisor, AHORA)).not.toThrow();
  });
  it("el registro no contiene kEnlace ni kAprob", () => {
    const { registro, fragmento, guardado } = crearInvitacion("secreto", emisor, AHORA);
    const s = JSON.stringify({ ...registro, cifrado: b64u(registro.cifrado), nonce: b64u(registro.nonce), emisorPublica: b64u(registro.emisorPublica) });
    expect(s).not.toContain(b64u(fragmento.kEnlace));
    expect(s).not.toContain(b64u(guardado.kAprob));
    expect(JSON.stringify(registro)).not.toContain("kEnlace");
    expect(Object.keys(registro).sort()).toEqual(["cifrado", "creada", "emisorPublica", "id", "nonce", "vence", "version"]);
  });
  it("descifra con K = HKDF(kEnlace||kAprob, salt=id crudo) y aad = cabecera", () => {
    const { registro, fragmento, guardado } = crearInvitacion("hola é", emisor, AHORA);
    const id = deB64u(registro.id);
    expect(id.length).toBe(16);
    const ikm = new Uint8Array([...fragmento.kEnlace, ...guardado.kAprob]);
    const K = hkdf(ikm, id, "SyS v1 secreto", 32);
    const m = descifrar(K, registro.nonce, registro.cifrado, cabecera(1, registro.id, emisor.publica));
    expect(new TextDecoder().decode(m)).toBe("hola é");
    expect(guardado.id).toBe(registro.id);
    expect(guardado.vence).toBe(registro.vence);
    expect(guardado.fallos).toBe(0);
    expect(guardado.aprobadaPara).toBeNull();
    expect(guardado.hashCifrado).toEqual(sha256(registro.nonce, registro.cifrado));
  });
  it("usa azar() (determinista con fuente fijada)", () => {
    const mk = () => { let c = 0; fijarAzar((n) => new Uint8Array(n).fill(++c)); return crearInvitacion("x", emisor, AHORA); };
    const a = mk(), b = mk();
    expect(b64u(a.registro.cifrado)).toBe(b64u(b.registro.cifrado));
    expect(a.registro.id).toBe(b.registro.id);
  });
});

describe("cabecera y huella", () => {
  it("49 bytes: version || id || IK_E", () => {
    const id = azar(16);
    const c = cabecera(1, b64u(id), emisor.publica);
    expect(c.length).toBe(49);
    expect(c[0]).toBe(1);
    expect(Array.from(c.slice(1, 17))).toEqual(Array.from(id));
    expect(Array.from(c.slice(17))).toEqual(Array.from(emisor.publica));
  });
  it("rechaza id o clave de largo incorrecto", () => {
    expect(() => cabecera(1, b64u(azar(15)), emisor.publica)).toThrow();
    expect(() => cabecera(1, b64u(azar(16)), azar(31))).toThrow();
  });
  it("huella = SHA-256(IK_E)[0..16]", () => {
    const h = huella(emisor.publica);
    expect(h.length).toBe(16);
    expect(Array.from(h)).toEqual(Array.from(sha256(emisor.publica).slice(0, 16)));
  });
});

describe("enlace", () => {
  const { registro, fragmento } = crearInvitacion("x", emisor, AHORA);
  const url = formatearEnlace("https://santoysena.example", registro.id, fragmento);

  it("formato y ida y vuelta", () => {
    expect(url.startsWith(`https://santoysena.example/i/${registro.id}#`)).toBe(true);
    const frag = url.split("#")[1]!;
    expect(frag.split(".").map((p) => p.length)).toEqual([43, 22]);
    const r = leerEnlace(url);
    expect(r.id).toBe(registro.id);
    expect(Array.from(r.fragmento.kEnlace)).toEqual(Array.from(fragmento.kEnlace));
    expect(Array.from(r.fragmento.huellaEmisor)).toEqual(Array.from(fragmento.huellaEmisor));
  });
  it("huella del fragmento es la del emisor", () => {
    expect(Array.from(fragmento.huellaEmisor)).toEqual(Array.from(huella(emisor.publica)));
  });
  it("cortado a la mitad del fragmento -> incompleto", () => {
    const corte = url.slice(0, url.indexOf("#") + 1 + 30);
    expect(() => leerEnlace(corte)).toThrowError(expect.objectContaining({ motivo: "incompleto" }));
    expect(() => leerEnlace(corte)).toThrow(ErrorEnlace);
  });
  const [pre, frag] = url.split("#") as [string, string];
  const [k, h] = frag.split(".") as [string, string];
  const malos: Record<string, string> = {
    "sin fragmento": pre,
    "fragmento vacio": pre + "#",
    "sin punto": pre + "#" + k + h,
    "dos puntos": pre + "#" + k + "." + h + ".x",
    "dos almohadillas": url + "#x",
    "k corta": pre + "#" + k.slice(1) + "." + h,
    "huella larga": pre + "#" + k + "." + h + "A",
    "relleno": pre + "#" + k + "=." + h,
    "caracter invalido": pre + "#" + k.slice(0, 42) + "+." + h,
    "bits no canonicos": pre + "#" + k.slice(0, 42) + "B." + h,
    "id corto": url.replace("/i/" + registro.id, "/i/" + registro.id.slice(1)),
    "ruta distinta": url.replace("/i/", "/x/"),
    "ruta extra": url.replace("/i/", "/a/i/"),
    "barra final": pre + "/#" + frag,
    "con query": pre + "?a=1#" + frag,
    "vacio": "",
  };
  for (const [nombre, u] of Object.entries(malos)) {
    it(`rechaza: ${nombre}`, () => {
      expect(() => leerEnlace(u)).toThrow(ErrorEnlace);
    });
  }
  it("la base es solo el origen: sin ruta ni barra final", () => {
    expect(() => formatearEnlace("https://x.example/", registro.id, fragmento)).toThrow();
    expect(() => formatearEnlace("https://x.example/app", registro.id, fragmento)).toThrow();
    expect(() => formatearEnlace("", registro.id, fragmento)).toThrow();
    expect(leerEnlace(formatearEnlace("http://localhost:3000", registro.id, fragmento)).id).toBe(registro.id);
  });
});
