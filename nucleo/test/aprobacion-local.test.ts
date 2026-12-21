import { describe, it, expect } from "vitest";
import vectoresGuardados from "../../protocolo/vectores-v1.json";
import {
  codificarSolicitud, decodificarSolicitud, retoDe, retoDeCanonica, codigoEmparejar, transcripcionEmparejar,
  macEmparejar, verificarAsercion, RP_ID, ORIGEN, VIGENCIA_LOCAL_MS, type Solicitud,
} from "../src/aprobacion-local.js";
import { ErrorProtocolo } from "../src/errores.js";
import { concatenar, sha256, type Bytes } from "../src/primitivas.js";
import { autenticadorNuevo } from "./fijos/autenticador.js";

const aHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const deHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const utf8 = (s: string) => new TextEncoder().encode(s);

const CREADA = 1_800_000_000_000;
function solicitud(extra: Partial<Solicitud> = {}): Solicitud {
  return {
    id: new Uint8Array(16).fill(1),
    tipo: "permiso",
    detalle: '{"alias":"bd-prod","tipo":"mysql","destino":"localhost"}',
    quien: "mcp@servidor",
    pkEfimera: new Uint8Array(0),
    creada: CREADA,
    vence: CREADA + 300_000,
    ...extra,
  };
}

describe("constantes", () => {
  it("rp, origen y vigencia", () => {
    expect(RP_ID).toBe("app.santoysena.app");
    expect(ORIGEN).toBe("https://app.santoysena.app");
    expect(VIGENCIA_LOCAL_MS).toBe(300_000);
  });
});

describe("solicitud", () => {
  it("ida y vuelta", () => {
    const s = solicitud();
    const b = codificarSolicitud(s);
    expect(decodificarSolicitud(b)).toEqual(s);
    const d = solicitud({ tipo: "desbloquear", detalle: "{}", pkEfimera: new Uint8Array(32).fill(9) });
    expect(decodificarSolicitud(codificarSolicitud(d))).toEqual(d);
  });
  it("formato: campos con uint16_be de largo, en orden", () => {
    const s = solicitud({ detalle: "{}", quien: "cli@a" });
    const u16 = (n: number) => Uint8Array.of(n >> 8, n & 255);
    const u64 = (n: number) => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
      return b;
    };
    const esperado = concatenar(
      u16(16), s.id, u16(7), utf8("permiso"), u16(2), utf8("{}"), u16(5), utf8("cli@a"), u16(0),
      u16(8), u64(CREADA), u16(8), u64(CREADA + 300_000),
    );
    expect(aHex(codificarSolicitud(s))).toBe(aHex(esperado));
    expect(aHex(retoDe(s))).toBe(aHex(sha256(utf8("SyS v1 aprobar-local"), esperado)));
    expect(aHex(retoDeCanonica(esperado))).toBe(aHex(retoDe(s)));
  });
  it("un byte de mas o de menos lanza", () => {
    const b = codificarSolicitud(solicitud());
    expect(() => decodificarSolicitud(concatenar(b, Uint8Array.of(0)))).toThrow(ErrorProtocolo);
    expect(() => decodificarSolicitud(b.subarray(0, b.length - 1))).toThrow(ErrorProtocolo);
    expect(() => decodificarSolicitud(new Uint8Array(0))).toThrow(ErrorProtocolo);
  });
  it("rechaza tipo desconocido, pk_efimera que no corresponde, vence distinto y detalle que no es objeto", () => {
    const mal: Partial<Solicitud>[] = [
      { tipo: "borrar" as never },
      { pkEfimera: new Uint8Array(32) },
      { tipo: "desbloquear", detalle: "{}", pkEfimera: new Uint8Array(0) },
      { tipo: "desbloquear", detalle: "{}", pkEfimera: new Uint8Array(31) },
      { vence: CREADA + 299_999 },
      { detalle: "[]" },
      { detalle: "null" },
      { detalle: "{" },
      { detalle: "{}" + " ".repeat(4095) },
      { quien: "" },
      { quien: "x".repeat(256) },
      { id: new Uint8Array(15) },
    ];
    for (const m of mal) {
      expect(() => codificarSolicitud(solicitud(m)), JSON.stringify(m)).toThrow(ErrorProtocolo);
    }
  });
  it("los tipos de politica (politica, tope, uso) se codifican y se leen de vuelta; otra sigue rechazada", () => {
    for (const tipo of ["politica", "tope", "uso"] as const) {
      const s = solicitud({ tipo, detalle: '{"alias":"bd-prod"}' });
      expect(decodificarSolicitud(codificarSolicitud(s))).toEqual(s);
    }
    expect(() => codificarSolicitud(solicitud({ tipo: "otra" as never }))).toThrow(ErrorProtocolo);
  });
  it("el decodificador rechaza un tipo alterado y un detalle que no es UTF-8", () => {
    const b = codificarSolicitud(solicitud());
    const t = b.slice();
    t[2 + 16 + 2] = "q".charCodeAt(0); // "permiso" -> "qermiso"
    expect(() => decodificarSolicitud(t)).toThrow(ErrorProtocolo);
    const d = codificarSolicitud(solicitud({ detalle: '{"a":"xx"}' }));
    const i = aHex(d).indexOf(aHex(utf8("xx"))) / 2;
    d[i] = 0xff;
    expect(() => decodificarSolicitud(d)).toThrow(ErrorProtocolo);
  });
  it("retoDe igual al vector", () => {
    const v = (vectoresGuardados as Record<string, any>)["aprobacion_local"];
    const canonica = deHex(v.solicitud_canonica);
    const s = decodificarSolicitud(canonica);
    expect(aHex(codificarSolicitud(s))).toBe(v.solicitud_canonica);
    expect(aHex(retoDe(s))).toBe(v.challenge);
    expect(aHex(retoDeCanonica(canonica))).toBe(v.challenge);
  });
});

describe("codigo de emparejamiento", () => {
  const partes = () => ({
    idSesion: new Uint8Array(16).fill(1),
    pkAgente: new Uint8Array(32).fill(2),
    spki: autenticadorNuevo(new Uint8Array(32).fill(3)).spki,
    credId: new Uint8Array(20).fill(4),
    pkLecturaX25519: new Uint8Array(32).fill(5),
    pkLecturaP256: new Uint8Array(65).fill(6),
    pkEntregaX25519: new Uint8Array(32).fill(7),
  });
  it("6 digitos y cambia si cambia un byte de la transcripcion", () => {
    const secreto = new Uint8Array(32).fill(8);
    const t = transcripcionEmparejar(partes());
    expect(t).toHaveLength(16 + 32 + 91 + 20 + 32 + 65 + 32);
    const c = codigoEmparejar(secreto, t);
    expect(c).toMatch(/^\d{6}$/);
    let distintos = 0;
    for (let i = 0; i < t.length; i += 7) {
      const t2 = t.slice();
      t2[i]! ^= 1;
      if (codigoEmparejar(secreto, t2) !== c) distintos++;
    }
    // con 10^6 codigos posibles, a lo sumo una coincidencia casual
    expect(distintos).toBeGreaterThanOrEqual(Math.ceil(t.length / 7) - 1);
    const t3 = t.slice();
    t3[t3.length - 1]! ^= 0x80;
    expect(codigoEmparejar(secreto, t3)).not.toBe(c);
  });
  it("es HKDF(secreto, SHA-256(transcripcion), 'SyS v1 emparejar', 4) mod 10^6, igual al vector", () => {
    const v = (vectoresGuardados as Record<string, any>)["aprobacion_local"];
    expect(codigoEmparejar(deHex(v.secreto), deHex(v.transcripcion))).toBe(v.codigo);
    expect(aHex(macEmparejar(deHex(v.secreto), deHex(v.transcripcion)))).toBe(v.mac);
  });
  it("transcripcion rechaza largos malos", () => {
    expect(() => transcripcionEmparejar({ ...partes(), credId: new Uint8Array(0) })).toThrow(ErrorProtocolo);
    expect(() => transcripcionEmparejar({ ...partes(), credId: new Uint8Array(1024) })).toThrow(ErrorProtocolo);
    expect(() => transcripcionEmparejar({ ...partes(), pkAgente: new Uint8Array(31) })).toThrow(ErrorProtocolo);
    const spkiMal = partes().spki.slice();
    spkiMal[5]! ^= 1;
    expect(() => transcripcionEmparejar({ ...partes(), spki: spkiMal })).toThrow(ErrorProtocolo);
    // prefijo correcto pero punto fuera de la curva
    const fuera = partes().spki.slice();
    fuera[fuera.length - 1]! ^= 1;
    expect(() => transcripcionEmparejar({ ...partes(), spki: fuera })).toThrow(ErrorProtocolo);
  });
  it("secreto de largo distinto de 32 lanza", () => {
    expect(() => codigoEmparejar(new Uint8Array(31), new Uint8Array(10))).toThrow(ErrorProtocolo);
  });
});

describe("verificarAsercion", () => {
  const aut = autenticadorNuevo();
  const reto = sha256(utf8("reto de prueba"));
  const op = (extra: Partial<{ spki: Bytes; reto: Bytes; contadorPrevio: number }> = {}) => ({
    spki: aut.spki, reto, rpId: RP_ID, origen: ORIGEN, contadorPrevio: 0, ...extra,
  });

  it("asercion buena: ok", () => {
    expect(verificarAsercion(aut.firmar({ reto }), op())).toEqual({ ok: true, contador: 0 });
    expect(verificarAsercion(aut.firmar({ reto, contador: 8 }), op({ contadorPrevio: 7 }))).toEqual({ ok: true, contador: 8 });
  });
  it("acepta firma con S alto (DER tal cual del autenticador)", () => {
    expect(verificarAsercion(aut.firmar({ reto, sAlto: true }), op()).ok).toBe(true);
  });
  it("otro origen: origen", () => {
    expect(verificarAsercion(aut.firmar({ reto, origen: "https://evil.example" }), op())).toEqual({ ok: false, motivo: "origen" });
    expect(verificarAsercion(aut.firmar({ reto, origen: "https://app.santoysena.app:443" }), op())).toEqual({ ok: false, motivo: "origen" });
  });
  it("crossOrigin true o topOrigin presente: origen", () => {
    expect(verificarAsercion(aut.firmar({ reto, extraCliente: { crossOrigin: true } }), op())).toEqual({ ok: false, motivo: "origen" });
    expect(verificarAsercion(aut.firmar({ reto, extraCliente: { topOrigin: ORIGEN } }), op())).toEqual({ ok: false, motivo: "origen" });
    expect(verificarAsercion(aut.firmar({ reto, extraCliente: { crossOrigin: undefined } }), op()).ok).toBe(true);
  });
  it("otro rpId: rp", () => {
    expect(verificarAsercion(aut.firmar({ reto, rpId: "evil.example" }), op())).toEqual({ ok: false, motivo: "rp" });
  });
  it("UV o UP apagado: marcas", () => {
    expect(verificarAsercion(aut.firmar({ reto, marcas: 0x01 }), op())).toEqual({ ok: false, motivo: "marcas" });
    expect(verificarAsercion(aut.firmar({ reto, marcas: 0x04 }), op())).toEqual({ ok: false, motivo: "marcas" });
    expect(verificarAsercion(aut.firmar({ reto, marcas: 0x1d }), op()).ok).toBe(true);
  });
  it("type webauthn.create: tipo", () => {
    expect(verificarAsercion(aut.firmar({ reto, tipo: "webauthn.create" }), op())).toEqual({ ok: false, motivo: "tipo" });
  });
  it("otro reto: reto", () => {
    expect(verificarAsercion(aut.firmar({ reto: sha256(utf8("otro")) }), op())).toEqual({ ok: false, motivo: "reto" });
    expect(verificarAsercion(aut.firmar({ reto: reto.subarray(0, 31) }), op())).toEqual({ ok: false, motivo: "reto" });
  });
  it("challenge con relleno o no canonico: reto", () => {
    const a = aut.firmar({ reto, extraCliente: { challenge: "AAAA=" } });
    expect(verificarAsercion(a, op())).toEqual({ ok: false, motivo: "reto" });
  });
  it("firma de otra llave: firma", () => {
    const otra = autenticadorNuevo();
    expect(verificarAsercion(otra.firmar({ reto }), op())).toEqual({ ok: false, motivo: "firma" });
  });
  it("firma alterada, DER malo o spki que no es P-256: firma", () => {
    const a = aut.firmar({ reto });
    const f = a.firma.slice();
    f[f.length - 1]! ^= 1;
    expect(verificarAsercion({ ...a, firma: f }, op())).toEqual({ ok: false, motivo: "firma" });
    expect(verificarAsercion({ ...a, firma: new Uint8Array(64) }, op())).toEqual({ ok: false, motivo: "firma" });
    const spki = aut.spki.slice();
    spki[3]! ^= 1;
    expect(verificarAsercion(a, op({ spki }))).toEqual({ ok: false, motivo: "firma" });
    expect(verificarAsercion(a, op({ spki: aut.spki.subarray(0, 90) }))).toEqual({ ok: false, motivo: "firma" });
  });
  it("datos del cliente alterados tras firmar: firma", () => {
    const a = aut.firmar({ reto });
    const cd = utf8(new TextDecoder().decode(a.clientDataJSON).replace("santoysena", "santoysenA"));
    expect(verificarAsercion({ ...a, clientDataJSON: cd }, op())).toEqual({ ok: false, motivo: "firma" });
  });
  it("authenticatorData corto: rp", () => {
    const a = aut.firmar({ reto });
    expect(verificarAsercion({ ...a, authenticatorData: a.authenticatorData.subarray(0, 36) }, op())).toEqual({ ok: false, motivo: "rp" });
  });
  it("contador 5 con previo 7: contador; igual: contador; 0 con previo 0 o 7: ok sin cambiar", () => {
    expect(verificarAsercion(aut.firmar({ reto, contador: 5 }), op({ contadorPrevio: 7 }))).toEqual({ ok: false, motivo: "contador" });
    expect(verificarAsercion(aut.firmar({ reto, contador: 7 }), op({ contadorPrevio: 7 }))).toEqual({ ok: false, motivo: "contador" });
    expect(verificarAsercion(aut.firmar({ reto, contador: 0 }), op({ contadorPrevio: 0 }))).toEqual({ ok: true, contador: 0 });
    expect(verificarAsercion(aut.firmar({ reto, contador: 0 }), op({ contadorPrevio: 7 }))).toEqual({ ok: true, contador: 7 });
  });
  it("clientDataJSON firmado que no es JSON objeto o no es UTF-8: tipo", () => {
    const crudos = [utf8("no json"), utf8("[]"), Uint8Array.of(0x7b, 0xff, 0x7d)];
    for (const clienteCrudo of crudos) {
      expect(verificarAsercion(aut.firmar({ reto, clienteCrudo }), op())).toEqual({ ok: false, motivo: "tipo" });
    }
  });
  it("challenge que no es cadena: reto", () => {
    const a = aut.firmar({ reto, extraCliente: { challenge: 123 } });
    expect(verificarAsercion(a, op())).toEqual({ ok: false, motivo: "reto" });
  });
  it("la asercion del vector verifica", () => {
    const v = (vectoresGuardados as Record<string, any>)["aprobacion_local"];
    const r = verificarAsercion(
      {
        credId: deHex(v.asercion.credId),
        authenticatorData: deHex(v.asercion.authenticatorData),
        clientDataJSON: deHex(v.asercion.clientDataJSON),
        firma: deHex(v.asercion.firma),
      },
      { spki: deHex(v.spki), reto: deHex(v.challenge), rpId: RP_ID, origen: ORIGEN, contadorPrevio: 0 },
    );
    expect(r).toEqual({ ok: true, contador: 0 });
  });
});

describe("caracteres enganosos", () => {
  it("una sola lista: direccion, ancho cero, BOM, separadores y controles", async () => {
    const { CARACTERES_ENGANOSOS, tieneEnganosos } = await import("../src/aprobacion-local.js");
    for (const c of ["\u061C", "\u200B", "\u200C", "\u200D", "\u200E", "\u200F", "\u2028", "\u2029", "\u202A", "\u202E", "\u2066", "\u2069", "\uFEFF", "\u0000", "\u001F", "\u007F", "\u009F"]) {
      expect(tieneEnganosos(`a${c}b`)).toBe(true);
    }
    for (const t of ["Teléfono de Neri", "ñandú-1", "a b"]) expect(tieneEnganosos(t)).toBe(false);
    expect(CARACTERES_ENGANOSOS.flags).toBe("");
  });
});
