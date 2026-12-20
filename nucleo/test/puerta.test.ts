import { describe, it, expect } from "vitest";
import vectoresGuardados from "../../protocolo/vectores-v1.json";
import {
  abrirAlta, abrirVale, bytesPanel, codificarEntrada, codigoAlta, enlaceMiembro, firmarVale, leerEnlaceMiembro,
  macAlta, retoEntrada, sellarAlta, ETIQUETA_ENTRAR, ETIQUETA_MIEMBRO, ETIQUETA_VALE, VIGENCIA_ENTRADA_MS,
  VIGENCIA_VALE_MS, type EntradaPuerta, type Vale,
} from "../src/puerta.js";
import { codificarSolicitud, decodificarSolicitud, type Solicitud, type TipoSolicitud } from "../src/aprobacion-local.js";
import { ErrorProtocolo } from "../src/errores.js";
import { b64u, concatenar, firmaNueva, firmar, hpkeNuevo, sha256, type Bytes } from "../src/primitivas.js";
import { generarVectores, SEMILLA_V1 } from "./fijos/vectores.js";

const aHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const deHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const utf8 = (s: string) => new TextEncoder().encode(s);
const u16 = (n: number) => Uint8Array.of(n >> 8, n & 255);
const u64 = (n: number) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), false);
  return b;
};
const campo = (x: Uint8Array) => concatenar(u16(x.length), x);

const T0 = 1_800_000_000_000;
const entrada = (extra: Partial<EntradaPuerta> = {}): EntradaPuerta => ({
  id: new Uint8Array(16).fill(1),
  credId: new Uint8Array(20).fill(2),
  idSistema: "cpanel-1",
  desde: "Chrome en Windows · 203.0.113.5",
  elegido: 42,
  creada: T0,
  vence: T0 + VIGENCIA_ENTRADA_MS,
  ...extra,
});
const vale = (extra: Partial<Vale> = {}): Vale => ({
  id: new Uint8Array(16).fill(3),
  host: "p-0123456789.santoysena.example",
  idPersona: "AbCdEfGhIjK",
  idSistema: "cpanel-1",
  ip: "203.0.113.5",
  vence: T0 + VIGENCIA_VALE_MS,
  tope: T0 + 8 * 3600e3,
  ...extra,
});

describe("constantes", () => {
  it("etiquetas y vigencias", () => {
    expect(ETIQUETA_ENTRAR).toBe("SyS v1 entrar");
    expect(ETIQUETA_VALE).toBe("SyS v1 vale");
    expect(ETIQUETA_MIEMBRO).toBe("SyS v1 miembro");
    expect(VIGENCIA_ENTRADA_MS).toBe(120_000);
    expect(VIGENCIA_VALE_MS).toBe(60_000);
  });
});

describe("entrada", () => {
  it("formato: campos con uint16_be de largo, en orden", () => {
    const e = entrada();
    const esperado = concatenar(
      campo(e.id), campo(e.credId), campo(utf8("cpanel-1")), campo(utf8(e.desde)), campo(Uint8Array.of(42)),
      campo(u64(T0)), campo(u64(T0 + 120_000)),
    );
    expect(aHex(codificarEntrada(e))).toBe(aHex(esperado));
    expect(aHex(retoEntrada(e))).toBe(aHex(sha256(utf8("SyS v1 entrar"), esperado)));
  });
  it("portal y modo telefono van con campos vacios", () => {
    const e = entrada({ idSistema: "", elegido: null });
    const b = codificarEntrada(e);
    const esperado = concatenar(
      campo(e.id), campo(e.credId), campo(new Uint8Array(0)), campo(utf8(e.desde)), campo(new Uint8Array(0)),
      campo(u64(T0)), campo(u64(T0 + 120_000)),
    );
    expect(aHex(b)).toBe(aHex(esperado));
  });
  it("el reto cambia si cambia cualquiera de los siete campos", () => {
    const base = aHex(retoEntrada(entrada()));
    const variantes: Partial<EntradaPuerta>[] = [
      { id: new Uint8Array(16).fill(9) },
      { credId: new Uint8Array(20).fill(9) },
      { idSistema: "otro" },
      { desde: "Safari en iPhone · 203.0.113.5" },
      { elegido: 43 },
      { creada: T0 + 1, vence: T0 + 1 + VIGENCIA_ENTRADA_MS },
    ];
    for (const v of variantes) expect(aHex(retoEntrada(entrada(v)))).not.toBe(base);
    // el septimo, vence, esta atado a creada: no se puede variar solo
    expect(() => retoEntrada(entrada({ vence: T0 + 1 }))).toThrow(ErrorProtocolo);
    expect(aHex(retoEntrada(entrada({ elegido: null })))).not.toBe(base);
  });
  it("lanza con valores fuera de 13.5", () => {
    for (const elegido of [9, 100, 1.5, -1, Number.NaN]) expect(() => codificarEntrada(entrada({ elegido }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ elegido: 10 }))).not.toThrow();
    expect(() => codificarEntrada(entrada({ elegido: 99 }))).not.toThrow();
    expect(() => codificarEntrada(entrada({ id: new Uint8Array(15) }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ credId: new Uint8Array(0) }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ credId: new Uint8Array(1024) }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ credId: new Uint8Array(1023) }))).not.toThrow();
    expect(() => codificarEntrada(entrada({ idSistema: "portal" }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ idSistema: "Mayus" }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ idSistema: "a".repeat(33) }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ desde: "" }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ desde: "a".repeat(256) }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ desde: "a".repeat(255) }))).not.toThrow();
    expect(() => codificarEntrada(entrada({ desde: "\ud800" }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ vence: T0 + 119_999 }))).toThrow(ErrorProtocolo);
    expect(() => codificarEntrada(entrada({ creada: -1, vence: 119_999 }))).toThrow(ErrorProtocolo);
  });
});

describe("vale", () => {
  const { publica, privada } = firmaNueva();
  it("ida y vuelta, con y sin sistema", () => {
    const v = vale();
    expect(abrirVale(publica, firmarVale(privada, v))).toEqual(v);
    const p = vale({ idSistema: "" });
    expect(abrirVale(publica, firmarVale(privada, p))).toEqual(p);
  });
  it("formato: base64url(canonico) . base64url(firma de 64 bytes)", () => {
    const v = vale();
    const vf = firmarVale(privada, v);
    const [a, b] = vf.split(".");
    const canonico = concatenar(
      campo(v.id), campo(utf8(v.host)), campo(utf8(v.idPersona)), campo(utf8(v.idSistema)), campo(utf8(v.ip)),
      campo(u64(v.vence)), campo(u64(v.tope)),
    );
    expect(a).toBe(b64u(canonico));
    expect(b).toHaveLength(86);
  });
  it("null con un byte cambiado en cualquier campo del canonico", () => {
    const vf = firmarVale(privada, vale());
    const [a, b] = vf.split(".") as [string, string];
    const canonico = Uint8Array.from(atob(a.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (a.length % 4)) % 4)), (c) => c.charCodeAt(0));
    for (let i = 0; i < canonico.length; i++) {
      const c = canonico.slice();
      c[i]! ^= 1;
      expect(abrirVale(publica, `${b64u(c)}.${b}`)).toBeNull();
    }
  });
  it("null con firma de otra clave, firma cambiada, bytes de mas y un punto de mas", () => {
    const v = vale();
    const vf = firmarVale(privada, v);
    expect(abrirVale(firmaNueva().publica, vf)).toBeNull();
    expect(abrirVale(publica, firmarVale(firmaNueva().privada, v))).toBeNull();
    const [a, b] = vf.split(".") as [string, string];
    expect(abrirVale(publica, `${a}.${b.slice(0, -2)}AA`)).toBeNull();
    expect(abrirVale(publica, `${a}.${b.slice(0, -1)}`)).toBeNull();
    expect(abrirVale(publica, `${vf}.`)).toBeNull();
    expect(abrirVale(publica, `${vf}.${b}`)).toBeNull();
    expect(abrirVale(publica, `.${vf}`)).toBeNull();
    expect(abrirVale(publica, a)).toBeNull();
    expect(abrirVale(publica, "")).toBeNull();
    expect(abrirVale(publica, `${vf}=`)).toBeNull();
    expect(abrirVale(publica, `${a}A.${b}`)).toBeNull();
    // bytes de mas dentro del canonico, bien firmados: tampoco es un vale
    const canonico = deHex(aHex(Uint8Array.from(atob(a.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (a.length % 4)) % 4)), (c) => c.charCodeAt(0))));
    const mas = concatenar(canonico, Uint8Array.of(0));
    const sig = b64u(
      firmar(privada, concatenar(utf8("SyS v1 vale"), mas)),
    );
    expect(abrirVale(publica, `${b64u(mas)}.${sig}`)).toBeNull();
    expect(abrirVale(new Uint8Array(5), vf)).toBeNull();
    expect(abrirVale(publica, undefined as unknown as string)).toBeNull();
  });
  it("lanza al firmar con campos fuera de forma", () => {
    for (const x of [
      { host: "Mayus.example" }, { host: "a/b" }, { host: "" }, { idPersona: "corto" }, { idPersona: "AbCdEfGhIj+" },
      { idSistema: "portal" }, { ip: "no es ip" }, { ip: "" }, { id: new Uint8Array(15) }, { vence: -1 }, { tope: 1.5 },
    ]) expect(() => firmarVale(privada, vale(x))).toThrow(ErrorProtocolo);
  });
});

describe("alta de miembro", () => {
  const secreto = new Uint8Array(32).fill(7);
  const idInv = new Uint8Array(16).fill(8);
  const spki = new Uint8Array(91).fill(9);
  const credId = new Uint8Array(20).fill(10);

  it("mac: HMAC(secreto, etiqueta ‖ idInv ‖ spki ‖ credId)", async () => {
    const { hmac } = await import("@noble/hashes/hmac.js");
    const { sha256: h } = await import("@noble/hashes/sha2.js");
    const esperado = hmac(h, secreto, concatenar(utf8("SyS v1 miembro"), idInv, spki, credId));
    expect(aHex(macAlta(secreto, idInv, spki, credId))).toBe(aHex(esperado));
  });
  it("codigo: 6 digitos, con ceros a la izquierda, y cambia con la transcripcion", () => {
    const c = codigoAlta(secreto, idInv, spki, credId);
    expect(c).toMatch(/^\d{6}$/);
    let ceros = 0;
    const vistos = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const cid = new Uint8Array(20).fill(10);
      new DataView(cid.buffer).setUint32(0, i, false);
      const k = codigoAlta(secreto, idInv, spki, cid);
      expect(k).toMatch(/^\d{6}$/);
      if (k.startsWith("0")) ceros++;
      vistos.add(k);
    }
    expect(ceros).toBeGreaterThan(0);
    expect(vistos.size).toBeGreaterThan(390);
    expect(codigoAlta(new Uint8Array(32).fill(1), idInv, spki, credId)).not.toBe(c);
    const otroSpki = spki.slice();
    otroSpki[50]! ^= 1;
    expect(codigoAlta(secreto, idInv, otroSpki, credId)).not.toBe(c);
  });
  it("rechaza largos fuera de forma", () => {
    expect(() => macAlta(new Uint8Array(31), idInv, spki, credId)).toThrow(ErrorProtocolo);
    expect(() => macAlta(secreto, new Uint8Array(15), spki, credId)).toThrow(ErrorProtocolo);
    expect(() => macAlta(secreto, idInv, new Uint8Array(90), credId)).toThrow(ErrorProtocolo);
    expect(() => codigoAlta(secreto, idInv, spki, new Uint8Array(0))).toThrow(ErrorProtocolo);
    expect(() => codigoAlta(secreto, idInv, spki, new Uint8Array(1024))).toThrow(ErrorProtocolo);
  });
});

describe("enlace de miembro", () => {
  const idInv = new Uint8Array(16).fill(1);
  const secreto = new Uint8Array(32).fill(2);
  const pk = new Uint8Array(32).fill(3);
  const bueno = enlaceMiembro(idInv, secreto, pk, "puerta.ejemplo.com");

  it("ida y vuelta, con la URL o solo el fragmento", () => {
    expect(bueno).toBe(`https://app.santoysena.app/app/#m=${b64u(idInv)}.${b64u(secreto)}.${b64u(pk)}.puerta.ejemplo.com`);
    const l = leerEnlaceMiembro(bueno)!;
    expect(l.dominio).toBe("puerta.ejemplo.com");
    expect(aHex(l.idInv)).toBe(aHex(idInv));
    expect(aHex(l.secreto)).toBe(aHex(secreto));
    expect(aHex(l.pkAgente)).toBe(aHex(pk));
    expect(leerEnlaceMiembro(bueno.slice(bueno.indexOf("#")))).toEqual(l);
  });
  it("rechaza #p=, otro origen, dos # y desviaciones", () => {
    const frag = bueno.slice(bueno.indexOf("#") + 3);
    const [a, b, c, ...d] = frag.split(".") as [string, string, string, ...string[]];
    const dom = d.join(".");
    expect(leerEnlaceMiembro(`https://app.santoysena.app/app/#p=${a}.${b}.${c}`)).toBeNull();
    expect(leerEnlaceMiembro(`#p=${a}.${b}.${c}.${dom}`)).toBeNull();
    expect(leerEnlaceMiembro(`https://otro.example/app/#m=${frag}`)).toBeNull();
    expect(leerEnlaceMiembro(`${bueno}#`)).toBeNull();
    expect(leerEnlaceMiembro(`#${bueno.slice(bueno.indexOf("#"))}`)).toBeNull();
    expect(leerEnlaceMiembro("")).toBeNull();
    expect(leerEnlaceMiembro(`#m=${frag}.`)).not.toBeNull(); // dominio con punto final cumple [a-z0-9.-]; la espec solo fija ese alfabeto
    expect(leerEnlaceMiembro(`#m=${a}.${b}.${c}`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}.${b}.${c}.`)).toBeNull();
  });
  it("rechaza largos no canonicos", () => {
    const [a, b, c] = [b64u(idInv), b64u(secreto), b64u(pk)];
    expect(leerEnlaceMiembro(`#m=${a.slice(0, -1)}.${b}.${c}.x.com`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}A.${b}.${c}.x.com`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}.${b.slice(0, -1)}.${c}.x.com`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}.${b}.${c}A.x.com`)).toBeNull();
    // bits finales no canonicos: el ultimo caracter de 22 chars (16 bytes) debe tener los 4 bits bajos en cero
    expect(leerEnlaceMiembro(`#m=${a.slice(0, -1)}B.${b}.${c}.x.com`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}.${b.slice(0, -1)}B.${c}.x.com`)).toBeNull();
    expect(leerEnlaceMiembro(`#m=${a}.${b}=.${c}.x.com`)).toBeNull();
  });
  it("rechaza dominio con mayusculas, barra u otros caracteres", () => {
    const [a, b, c] = [b64u(idInv), b64u(secreto), b64u(pk)];
    for (const d of ["Puerta.com", "puerta.com/x", "pu erta.com", "puerta.com:8080", "puerta_x.com", "puertá.com", "", "a".repeat(254)]) {
      expect(leerEnlaceMiembro(`#m=${a}.${b}.${c}.${d}`)).toBeNull();
    }
    expect(() => enlaceMiembro(idInv, secreto, pk, "Puerta.com")).toThrow(ErrorProtocolo);
    expect(() => enlaceMiembro(idInv, secreto, pk, "a/b")).toThrow(ErrorProtocolo);
    expect(() => enlaceMiembro(new Uint8Array(15), secreto, pk, "a.com")).toThrow(ErrorProtocolo);
  });
});

describe("alta sellada", () => {
  const idInv = new Uint8Array(16).fill(8);
  const spki = new Uint8Array(91).fill(9);
  const credId = new Uint8Array(20).fill(10);
  const mac = new Uint8Array(32).fill(11);
  const alta = { idInv, spki, credId, mac, dominio: "puerta.ejemplo.com" };

  it("ida y vuelta", async () => {
    const ag = await hpkeNuevo();
    const { enc, ct } = await sellarAlta(ag.publica, alta);
    const r = await abrirAlta(ag.par, idInv, enc, ct);
    expect(r).toEqual({ spki, credId, mac, dominio: "puerta.ejemplo.com" });
  });
  it("null con otro par de claves, otro idInv, un byte cambiado o un campo truncado; nunca lanza", async () => {
    const ag = await hpkeNuevo();
    const { enc, ct } = await sellarAlta(ag.publica, alta);
    expect(await abrirAlta((await hpkeNuevo()).par, idInv, enc, ct)).toBeNull();
    expect(await abrirAlta(ag.par, new Uint8Array(16).fill(1), enc, ct)).toBeNull();
    expect(await abrirAlta(ag.par, new Uint8Array(15), enc, ct)).toBeNull();
    const ct2 = ct.slice();
    ct2[3]! ^= 1;
    expect(await abrirAlta(ag.par, idInv, enc, ct2)).toBeNull();
    const enc2 = enc.slice();
    enc2[0]! ^= 1;
    expect(await abrirAlta(ag.par, idInv, enc2, ct)).toBeNull();
    expect(await abrirAlta(ag.par, idInv, enc, ct.slice(0, -1))).toBeNull();
    expect(await abrirAlta(ag.par, idInv, enc.slice(0, 10), ct)).toBeNull();
    expect(await abrirAlta(ag.par, idInv, new Uint8Array(0), new Uint8Array(0))).toBeNull();
  });
  it("null si el texto sellado tiene mala forma (campo truncado, bytes de mas, largos fuera de 13.4)", async () => {
    const ag = await hpkeNuevo();
    const info = concatenar(utf8("SyS v1 miembro"), idInv);
    const { hpkeSellar } = await import("../src/primitivas.js");
    const bueno = concatenar(campo(spki), campo(credId), campo(mac), campo(utf8("puerta.ejemplo.com")));
    const casos: Bytes[] = [
      bueno.slice(0, -1),
      concatenar(bueno, Uint8Array.of(0)),
      concatenar(campo(spki.slice(0, 90)), campo(credId), campo(mac), campo(utf8("a.com"))),
      concatenar(campo(spki), campo(new Uint8Array(0)), campo(mac), campo(utf8("a.com"))),
      concatenar(campo(spki), campo(new Uint8Array(1024)), campo(mac), campo(utf8("a.com"))),
      concatenar(campo(spki), campo(credId), campo(mac.slice(0, 31)), campo(utf8("a.com"))),
      concatenar(campo(spki), campo(credId), campo(mac), campo(utf8("A.com"))),
      concatenar(campo(spki), campo(credId), campo(mac), campo(Uint8Array.of(0xff, 0xfe))),
      concatenar(campo(spki), campo(credId), campo(mac)),
      new Uint8Array(0),
    ];
    for (const texto of casos) {
      const s = await hpkeSellar(ag.publica, info, new Uint8Array(0), texto);
      expect(await abrirAlta(ag.par, idInv, s.enc, s.ct)).toBeNull();
    }
    const s = await hpkeSellar(ag.publica, info, new Uint8Array(0), bueno);
    expect(await abrirAlta(ag.par, idInv, s.enc, s.ct)).not.toBeNull();
    // el info lleva el idInv: sellado con otra etiqueta no abre
    const s2 = await hpkeSellar(ag.publica, utf8("SyS v1 relevo"), new Uint8Array(0), bueno);
    expect(await abrirAlta(ag.par, idInv, s2.enc, s2.ct)).toBeNull();
  });
  it("sellarAlta lanza con partes fuera de forma", async () => {
    const ag = await hpkeNuevo();
    await expect(sellarAlta(ag.publica, { ...alta, dominio: "A.com" })).rejects.toThrow(ErrorProtocolo);
    await expect(sellarAlta(ag.publica, { ...alta, mac: new Uint8Array(31) })).rejects.toThrow(ErrorProtocolo);
    await expect(sellarAlta(ag.publica, { ...alta, spki: new Uint8Array(90) })).rejects.toThrow(ErrorProtocolo);
  });
});

describe("bytesPanel", () => {
  it("formato: etiqueta ‖ uint64_be(ts) ‖ campo('panel') ‖ campo(cuerpo)", () => {
    const cuerpo = '{"op":"resumen"}';
    const esperado = concatenar(utf8("SyS v1 relevo"), u64(T0), campo(utf8("panel")), campo(utf8(cuerpo)));
    expect(aHex(bytesPanel(T0, cuerpo))).toBe(aHex(esperado));
    expect(aHex(bytesPanel(T0 + 1, cuerpo))).not.toBe(aHex(esperado));
    expect(aHex(bytesPanel(T0, cuerpo + " "))).not.toBe(aHex(esperado));
  });
  it("lanza con ts invalido o cuerpo que no cabe", () => {
    expect(() => bytesPanel(-1, "{}")).toThrow(ErrorProtocolo);
    expect(() => bytesPanel(1.5, "{}")).toThrow(ErrorProtocolo);
    expect(() => bytesPanel(T0, "a".repeat(65536))).toThrow(ErrorProtocolo);
    expect(() => bytesPanel(T0, "\ud800")).toThrow(ErrorProtocolo);
  });
});

describe("tipos nuevos de solicitud", () => {
  it.each(["persona", "sistema", "jornada", "ruta-web"] as TipoSolicitud[])("%s pasa por codificar y decodificar", (tipo) => {
    const s: Solicitud = {
      id: new Uint8Array(16).fill(1), tipo, detalle: '{"accion":"x"}', quien: "panel@Telefono",
      pkEfimera: new Uint8Array(0), creada: T0, vence: T0 + 300_000,
    };
    expect(decodificarSolicitud(codificarSolicitud(s))).toEqual(s);
  });
  it("un tipo desconocido sigue rechazandose", () => {
    const s = { id: new Uint8Array(16), tipo: "otro", detalle: "{}", quien: "x", pkEfimera: new Uint8Array(0), creada: T0, vence: T0 + 300_000 };
    expect(() => codificarSolicitud(s as unknown as Solicitud)).toThrow(ErrorProtocolo);
  });
});

describe("vectores de puerta_entrega_2", () => {
  const v = (vectoresGuardados as Record<string, any>)["puerta_entrega_2"];
  it("el JSON guardado coincide con el generado", async () => {
    const generado = JSON.parse(JSON.stringify(await generarVectores(SEMILLA_V1)));
    expect(v).toEqual(generado.puerta_entrega_2);
  });
  it("entrada, reto, vale y codigo se recalculan desde los insumos", () => {
    const e: EntradaPuerta = {
      id: deHex(v.entrada.id), credId: deHex(v.entrada.credId), idSistema: v.entrada.idSistema, desde: v.entrada.desde,
      elegido: v.entrada.elegido, creada: v.entrada.creada, vence: v.entrada.vence,
    };
    expect(aHex(codificarEntrada(e))).toBe(v.entrada_canonica);
    expect(aHex(retoEntrada(e))).toBe(v.reto_entrada);
    expect(aHex(sha256(utf8("SyS v1 entrar"), deHex(v.entrada_canonica)))).toBe(v.reto_entrada);
    const vl: Vale = { ...v.vale, id: deHex(v.vale.id) };
    expect(firmarVale(deHex(v.sk_vales), vl)).toBe(v.vf);
    expect(abrirVale(deHex(v.pk_vales), v.vf)).toEqual(vl);
    expect(aHex(macAlta(deHex(v.secreto), deHex(v.idInv), deHex(v.spki), deHex(v.credId)))).toBe(v.mac_alta);
    expect(codigoAlta(deHex(v.secreto), deHex(v.idInv), deHex(v.spki), deHex(v.credId))).toBe(v.codigo_alta);
    expect(aHex(deHex(v.bytes_panel))).toBe(aHex(bytesPanel(v.panel.ts, v.panel.cuerpo)));
    expect(
      leerEnlaceMiembro(v.enlace_miembro),
    ).toEqual({ idInv: deHex(v.idInv), secreto: deHex(v.secreto), pkAgente: deHex(v.pk_agente), dominio: v.dominio });
  });
});
