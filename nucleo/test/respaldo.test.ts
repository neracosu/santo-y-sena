// Aprobadores de respaldo (fase 3, opcion B): custodia, delegacion y apertura aprobada por un respaldo.
import { describe, it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  abrirAprobada, abrirAprobadaBytes, abrirConRespaldo, abrirCustodia, aprobarComoRespaldo, codificarAprobacionRespaldo, codificarCustodia,
  codificarDelegacion, crearCustodia, leerAprobacionRespaldo, leerCustodia, leerDelegacion,
  ETIQUETA_CUSTODIA, ETIQUETA_DELEGACION, ETIQUETA_RESPALDO_APROBACION, ETIQUETA_RESPALDO_ENTREGA, LARGO_DELEGACION,
  type Custodia, type EntregaRespaldo,
} from "../src/respaldo.js";
import { abrir, aprobar, olvidarAprobacion, rechazar, recibirSolicitud } from "../src/aprobacion.js";
import { crearInvitacion, idCrudo } from "../src/invitacion.js";
import { calcularCodigo, codigoReceptor, iniciarApertura } from "../src/codigo.js";
import { MAX_INTENTOS } from "../src/constantes.js";
import { ErrorMensaje } from "../src/errores.js";
import { azar, concatenar, firmaNueva, hpkeAbrir, hpkeNuevo, hpkeSellar, type Bytes } from "../src/primitivas.js";

const SECRETO = "Clave del banco: ñandú 🔑";
const AHORA = 1_800_000_000_000;
const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const motivo = async (f: () => unknown): Promise<string | undefined> => {
  try { await f(); } catch (e) { return (e as { motivo?: string }).motivo ?? `otro:${String(e)}`; }
  return undefined;
};
const malo = (c: string) => (c === "0000" ? "0001" : "0000");

async function respaldoNuevo() {
  return { firma: firmaNueva(), hpke: await hpkeNuevo() };
}

/** E crea la invitacion y la custodia para B; B la abre. */
async function escenario() {
  const emisor = firmaNueva();
  const inv = crearInvitacion(SECRETO, emisor, AHORA);
  const b = await respaldoNuevo();
  const custodia = await crearCustodia({
    emisor, guardado: inv.guardado, registro: inv.registro, respaldo: { ik: b.firma.publica, hpke: b.hpke.publica }, ahora: AHORA,
  });
  const abierta = await abrirCustodia({
    custodia, respaldo: { publica: b.firma.publica, par: b.hpke.par }, emisorPublica: emisor.publica, ahora: AHORA,
  });
  return { emisor, inv, b, custodia, abierta };
}

/** R pide; el respaldo recibe C, genera su reto y R calcula el codigo. */
async function ronda(e: Awaited<ReturnType<typeof escenario>>) {
  const r = await iniciarApertura();
  const nB = recibirSolicitud(e.abierta.guardado, r.compromiso, AHORA);
  const codigo = codigoReceptor(e.inv.registro, e.inv.fragmento, r.estado, nB);
  const base = {
    respaldo: e.b.firma, custodia: e.abierta, registro: e.inv.registro, publicaR: r.estado.publica, nR: r.estado.nR, ahora: AHORA + 1000,
  };
  return { r, nB, codigo, base };
}

describe("delegacion y custodia: formato", () => {
  it("la delegacion mide 121 bytes y la firma IK_E sobre etiqueta || D", async () => {
    const { emisor, inv, b, custodia } = await escenario();
    expect(LARGO_DELEGACION).toBe(121);
    expect(ETIQUETA_DELEGACION).toBe("SyS v1 delegacion");
    expect(ETIQUETA_CUSTODIA).toBe("SyS v1 custodia");
    expect(ETIQUETA_RESPALDO_APROBACION).toBe("SyS v1 respaldo-aprobacion");
    expect(ETIQUETA_RESPALDO_ENTREGA).toBe("SyS v1 respaldo-entrega");
    const vence = new Uint8Array(8);
    new DataView(vence.buffer).setBigUint64(0, BigInt(inv.registro.vence), false);
    // D = version || id || IK_E || IK_B || SHA-256(nonce || c) || vence
    const D = concatenar(
      Uint8Array.of(1), idCrudo(inv.registro.id), emisor.publica, b.firma.publica,
      sha256(concatenar(inv.registro.nonce, inv.registro.cifrado)), vence,
    );
    expect(Array.from(custodia.delegacion)).toEqual(Array.from(D));
    expect(ed25519.verify(custodia.firmaDelegacion, concatenar(utf8("SyS v1 delegacion"), D), emisor.publica, { zip215: false })).toBe(true);
    expect(custodia.id).toBe(inv.registro.id);
    expect(custodia.enc.length).toBe(32);
    expect(custodia.ct.length).toBe(48);
    const d = leerDelegacion(custodia.delegacion);
    expect(d).toMatchObject({ version: 1, id: inv.registro.id, vence: inv.registro.vence });
    expect(Array.from(d.respaldoPublica)).toEqual(Array.from(b.firma.publica));
    expect(Array.from(codificarDelegacion(d))).toEqual(Array.from(D));
  });

  it("la custodia es k_aprob sellada con HPKE para la llave del respaldo, con info = etiqueta || id y aad = D || firma", async () => {
    const { inv, b, custodia } = await escenario();
    const info = concatenar(utf8("SyS v1 custodia"), idCrudo(inv.registro.id));
    const plano = await hpkeAbrir(b.hpke.par, custodia.enc, info, concatenar(custodia.delegacion, custodia.firmaDelegacion), custodia.ct);
    expect(Array.from(plano)).toEqual(Array.from(inv.guardado.kAprob));
  });

  it("abrir la custodia le deja al respaldo lo que la seccion 7 exige: id, k_aprob, vence, hash y contador propio", async () => {
    const { inv, abierta, emisor } = await escenario();
    expect(abierta.guardado.id).toBe(inv.registro.id);
    expect(Array.from(abierta.guardado.kAprob)).toEqual(Array.from(inv.guardado.kAprob));
    expect(abierta.guardado.vence).toBe(inv.guardado.vence);
    expect(Array.from(abierta.guardado.hashCifrado)).toEqual(Array.from(inv.guardado.hashCifrado));
    expect(abierta.guardado.fallos).toBe(0);
    expect(abierta.guardado.solicitudActiva).toBeNull();
    expect(Array.from(abierta.emisorPublica)).toEqual(Array.from(emisor.publica));
  });
});

describe("crear la custodia: rechazos de E", () => {
  it("no delega en si mismo, ni con una invitacion cerrada, vencida o de otro registro", async () => {
    const emisor = firmaNueva();
    const inv = crearInvitacion(SECRETO, emisor, AHORA);
    const b = await respaldoNuevo();
    const base = { emisor, guardado: inv.guardado, registro: inv.registro, respaldo: { ik: b.firma.publica, hpke: b.hpke.publica }, ahora: AHORA };
    expect(await motivo(() => crearCustodia({ ...base, respaldo: { ik: emisor.publica, hpke: b.hpke.publica } }))).toBe("delegacion");
    expect(await motivo(() => crearCustodia({ ...base, respaldo: { ik: azar(31), hpke: b.hpke.publica } }))).toBe("delegacion");
    expect(await motivo(() => crearCustodia({ ...base, respaldo: { ik: b.firma.publica, hpke: azar(31) } }))).toBe("delegacion");
    const otra = crearInvitacion(SECRETO, emisor, AHORA);
    expect(await motivo(() => crearCustodia({ ...base, registro: otra.registro }))).toBe("registro-ajeno");
    expect(await motivo(() => crearCustodia({ ...base, emisor: firmaNueva() }))).toBe("registro-ajeno");
    expect(await motivo(() => crearCustodia({ ...base, ahora: inv.registro.vence * 1000 }))).toBe("vencida");
    const viva = crearInvitacion(SECRETO, emisor, AHORA);
    olvidarAprobacion(viva.guardado);
    expect(await motivo(() => crearCustodia({ ...base, guardado: viva.guardado, registro: viva.registro }))).toBe("cerrada");
  });

  it("crear la custodia no cambia el estado de E ni su aprobacion normal", async () => {
    const { emisor, inv } = await escenario();
    expect(inv.guardado.fallos).toBe(0);
    expect(inv.guardado.aprobadaPara).toBeNull();
    const r = await iniciarApertura();
    const nE = recibirSolicitud(inv.guardado, r.compromiso, AHORA);
    const codigo = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nE, r.estado.nR);
    const e = await aprobar({ emisor, guardado: inv.guardado, registro: inv.registro, publicaR: r.estado.publica, nR: r.estado.nR, codigoEscrito: codigo, ahora: AHORA });
    expect(await abrir({ registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA })).toBe(SECRETO);
    const res = await abrirAprobada({ registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA });
    expect(res).toEqual({ secreto: SECRETO, aprobador: "emisor" });
  });
});

describe("abrir la custodia: verificaciones del respaldo", () => {
  async function partes() {
    const e = await escenario();
    const abrirCon = (c: Custodia, extra: Partial<{ emisorPublica: Bytes; publica: Bytes; par: CryptoKeyPair; ahora: number }> = {}) =>
      motivo(() => abrirCustodia({
        custodia: c, respaldo: { publica: extra.publica ?? e.b.firma.publica, par: extra.par ?? e.b.hpke.par },
        emisorPublica: extra.emisorPublica ?? e.emisor.publica, ahora: extra.ahora ?? AHORA,
      }));
    return { ...e, abrirCon };
  }

  it("rechaza la delegacion firmada por otro, para otro respaldo o de otro emisor", async () => {
    const { emisor, inv, b, custodia, abrirCon } = await partes();
    // S cambia la firma de la delegacion por la de su propia llave
    const intruso = firmaNueva();
    const firmaIntruso = ed25519.sign(concatenar(utf8("SyS v1 delegacion"), custodia.delegacion), intruso.privada);
    expect(await abrirCon({ ...custodia, firmaDelegacion: firmaIntruso })).toBe("delegacion");
    // el respaldo espera a otro emisor (el de su nomina)
    expect(await abrirCon(custodia, { emisorPublica: intruso.publica })).toBe("delegacion");
    // la custodia es para otro respaldo
    const otro = await respaldoNuevo();
    expect(await abrirCon(custodia, { publica: otro.firma.publica, par: otro.hpke.par })).toBe("delegacion");
    // delegacion de un emisor falso, bien firmada por el, sobre el mismo id
    const falsa = crearInvitacion(SECRETO, intruso, AHORA);
    const cFalsa = await crearCustodia({ emisor: intruso, guardado: falsa.guardado, registro: falsa.registro, respaldo: { ik: b.firma.publica, hpke: b.hpke.publica }, ahora: AHORA });
    expect(await abrirCon(cFalsa)).toBe("delegacion");
    void emisor; void inv;
  });

  it("rechaza un bit cambiado en la delegacion, el id que no es el de la delegacion y la version", async () => {
    const { custodia, abrirCon } = await partes();
    for (const pos of [0, 5, 20, 60, 100, 120]) {
      const d = custodia.delegacion.slice();
      d[pos]! ^= 1;
      expect(await abrirCon({ ...custodia, delegacion: d }), `pos ${pos}`).toBe("delegacion");
    }
    const otra = crearInvitacion(SECRETO, firmaNueva(), AHORA);
    expect(await abrirCon({ ...custodia, id: otra.registro.id })).toBe("delegacion");
    expect(await abrirCon({ ...custodia, version: 2 as 1 })).toBe("delegacion");
    expect(await abrirCon({ ...custodia, delegacion: custodia.delegacion.slice(0, 120) })).toBe("delegacion");
  });

  it("rechaza la custodia que no abre: sellada para otra llave, con otra delegacion o alterada", async () => {
    const { emisor, inv, b, custodia, abrirCon } = await partes();
    const otro = await hpkeNuevo();
    expect(await abrirCon(custodia, { par: otro.par })).toBe("custodia");
    const ct = custodia.ct.slice();
    ct[0]! ^= 1;
    expect(await abrirCon({ ...custodia, ct })).toBe("custodia");
    expect(await abrirCon({ ...custodia, enc: azar(31) })).toBe("custodia");
    // S pega el sellado de otra invitacion del mismo emisor para el mismo respaldo
    const inv2 = crearInvitacion(SECRETO, emisor, AHORA);
    const c2 = await crearCustodia({ emisor, guardado: inv2.guardado, registro: inv2.registro, respaldo: { ik: b.firma.publica, hpke: b.hpke.publica }, ahora: AHORA });
    expect(await abrirCon({ ...custodia, enc: c2.enc, ct: c2.ct })).toBe("custodia");
    // alguien sella otra cosa de largo distinto con la delegacion verdadera
    const info = concatenar(utf8("SyS v1 custodia"), idCrudo(inv.registro.id));
    const raro = await hpkeSellar(b.hpke.publica, info, concatenar(custodia.delegacion, custodia.firmaDelegacion), azar(31));
    expect(await abrirCon({ ...custodia, ...raro })).toBe("custodia");
  });

  it("rechaza la custodia de una invitacion vencida", async () => {
    const { inv, custodia, abrirCon } = await partes();
    expect(await abrirCon(custodia, { ahora: inv.registro.vence * 1000 })).toBe("vencida");
  });
});

describe("aprobacion de un respaldo y apertura de R", () => {
  it("ida y vuelta: el respaldo aprueba con su llave, R abre y sabe que aprobo un respaldo", async () => {
    const e = await escenario();
    const { r, codigo, base } = await ronda(e);
    const entrega = await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    expect(entrega.aprobado.length).toBe(137);
    expect(entrega.enc.length).toBe(32);
    expect(entrega.ct.length).toBe(48);
    expect(Array.from(entrega.delegacion)).toEqual(Array.from(e.custodia.delegacion));
    // firma de IK_B sobre etiqueta || A || D
    const firmado = concatenar(utf8("SyS v1 respaldo-aprobacion"), entrega.aprobado, entrega.delegacion);
    expect(ed25519.verify(entrega.firma, firmado, e.b.firma.publica, { zip215: false })).toBe(true);
    expect(ed25519.verify(entrega.firma, firmado, e.emisor.publica, { zip215: false })).toBe(false);
    const datos = { registro: e.inv.registro, fragmento: e.inv.fragmento, estado: r.estado, ahora: AHORA + 2000 };
    const res = await abrirConRespaldo({ ...datos, entrega });
    expect(res.secreto).toBe(SECRETO);
    expect(Array.from(res.respaldo)).toEqual(Array.from(e.b.firma.publica));
    const res2 = await abrirAprobada({ ...datos, entrega });
    expect(res2.aprobador).toBe("respaldo");
    expect(res2.secreto).toBe(SECRETO);
    expect(Array.from((res2 as { respaldo: Bytes }).respaldo)).toEqual(Array.from(e.b.firma.publica));
  });

  it("abrirAprobadaBytes con la entrega de un respaldo da los bytes y dice que aprobo un respaldo", async () => {
    const e = await escenario();
    const { r, codigo, base } = await ronda(e);
    const entrega = await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    const res = await abrirAprobadaBytes({
      registro: e.inv.registro, fragmento: e.inv.fragmento, estado: r.estado, entrega, ahora: AHORA + 2000,
    });
    expect(res.aprobador).toBe("respaldo");
    expect(Array.from(res.respaldo!)).toEqual(Array.from(e.b.firma.publica));
    expect(Array.from(res.m)).toEqual(Array.from(utf8(SECRETO)));
  });

  it("el sellado para R usa info = etiqueta || id y aad = A || D: no abre como una entrega normal", async () => {
    const e = await escenario();
    const { r, codigo, base } = await ronda(e);
    const entrega = await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    const id = idCrudo(e.inv.registro.id);
    const k = await hpkeAbrir(r.estado.par, entrega.enc, concatenar(utf8("SyS v1 respaldo-entrega"), id), concatenar(entrega.aprobado, entrega.delegacion), entrega.ct);
    expect(Array.from(k)).toEqual(Array.from(e.inv.guardado.kAprob));
    await expect(hpkeAbrir(r.estado.par, entrega.enc, concatenar(utf8("SyS v1 entrega"), id), entrega.aprobado, entrega.ct)).rejects.toThrow();
    // presentada como aprobacion normal de E (misma firma, mismos enc y ct), R la rechaza
    const comoNormal = { version: 1 as const, aprobado: entrega.aprobado, firma: entrega.firma, enc: entrega.enc, ct: entrega.ct };
    expect(await motivo(() => abrir({ registro: e.inv.registro, fragmento: e.inv.fragmento, estado: r.estado, entrega: comoNormal, ahora: AHORA }))).toBe("firma");
  });

  it("el respaldo aplica las mismas reglas que E: codigo malo cuenta, formato no, una sola aprobacion, tope de 5", async () => {
    const e = await escenario();
    const g = e.abierta.guardado;
    let { r, codigo, base } = await ronda(e);
    expect(await motivo(() => aprobarComoRespaldo({ ...base, codigoEscrito: "12a4" }))).toBe("invalido");
    expect(g.fallos).toBe(0);
    expect(await motivo(() => aprobarComoRespaldo({ ...base, codigoEscrito: malo(codigo) }))).toBe("no-coincide");
    expect(g.fallos).toBe(1);
    expect(g.solicitudActiva).toBeNull();
    expect(await motivo(() => aprobarComoRespaldo({ ...base, codigoEscrito: codigo }))).toBe("sin-solicitud");
    // compromiso que no coincide con lo revelado
    ({ r, codigo, base } = await ronda(e));
    expect(await motivo(() => aprobarComoRespaldo({ ...base, nR: azar(32), codigoEscrito: codigo }))).toBe("compromiso");
    expect(g.fallos).toBe(2);
    // aprueba una vez; la segunda se niega
    ({ r, codigo, base } = await ronda(e));
    await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    expect(await motivo(() => recibirSolicitud(g, r.compromiso, AHORA))).toBe("ya-aprobada");
    expect(await motivo(() => aprobarComoRespaldo({ ...base, codigoEscrito: codigo }))).toBe("ya-aprobada");
  });

  it("al quinto fallo el respaldo borra su k_aprob; el contador de E no se mueve (S cuenta entre aprobadores)", async () => {
    const e = await escenario();
    const g = e.abierta.guardado;
    const ref = g.kAprob;
    for (let i = 0; i < MAX_INTENTOS; i++) {
      const { codigo, base } = await ronda(e);
      expect(await motivo(() => aprobarComoRespaldo({ ...base, codigoEscrito: malo(codigo) }))).toBe("no-coincide");
    }
    expect(g.destruida).toBe(true);
    expect(g.agotada).toBe(true);
    expect(ref.every((x) => x === 0)).toBe(true);
    expect(await motivo(() => recibirSolicitud(g, azar(32), AHORA))).toBe("agotada");
    expect(e.inv.guardado.fallos).toBe(0);
    expect(e.inv.guardado.kAprob.length).toBe(32);
    // el rechazo manual del respaldo tambien cuenta en su contador
    const e2 = await escenario();
    rechazar(e2.abierta.guardado);
    expect(e2.abierta.guardado.fallos).toBe(1);
  });

  it("el respaldo no aprueba con un registro que no es el de la delegacion, ni vencido, ni con una llave que no es la delegada", async () => {
    const e = await escenario();
    const { codigo, base } = await ronda(e);
    const cifrado = e.inv.registro.cifrado.slice();
    cifrado[0]! ^= 1;
    expect(await motivo(() => aprobarComoRespaldo({ ...base, registro: { ...e.inv.registro, cifrado }, codigoEscrito: codigo }))).toBe("registro-ajeno");
    expect(await motivo(() => aprobarComoRespaldo({ ...base, registro: { ...e.inv.registro, vence: e.inv.registro.vence + 1 }, codigoEscrito: codigo }))).toBe("registro-ajeno");
    expect(await motivo(() => aprobarComoRespaldo({ ...base, registro: { ...e.inv.registro, emisorPublica: azar(32) }, codigoEscrito: codigo }))).toBe("registro-ajeno");
    expect(await motivo(() => aprobarComoRespaldo({ ...base, respaldo: firmaNueva(), codigoEscrito: codigo }))).toBe("delegacion");
    expect(e.abierta.guardado.fallos).toBe(0);
    expect(await motivo(() => aprobarComoRespaldo({ ...base, ahora: e.inv.registro.vence * 1000, codigoEscrito: codigo }))).toBe("vencida");
    expect(e.abierta.guardado.destruida).toBe(true);
  });
});

describe("R: que aprobaciones de respaldo NO acepta", () => {
  async function aprobada() {
    const e = await escenario();
    const { r, codigo, base } = await ronda(e);
    const entrega = await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    const datos = { registro: e.inv.registro, fragmento: e.inv.fragmento, estado: r.estado, ahora: AHORA + 2000 };
    const con = (cambios: Partial<EntregaRespaldo>, otros: Partial<typeof datos> = {}) =>
      motivo(() => abrirConRespaldo({ ...datos, ...otros, entrega: { ...entrega, ...cambios } }));
    return { ...e, r, entrega, datos, con, base, codigo };
  }

  it("un respaldo NO delegado: delegacion firmada por el mismo o por cualquier llave que no sea IK_E", async () => {
    const { inv, r, entrega, con, abierta } = await aprobada();
    const m = await respaldoNuevo(); // miembro del equipo sin delegacion; supongamos que ademas consiguio k_aprob
    const d = leerDelegacion(entrega.delegacion);
    const D = codificarDelegacion({ ...d, respaldoPublica: m.firma.publica });
    const firmaD = ed25519.sign(concatenar(utf8("SyS v1 delegacion"), D), m.firma.privada);
    const firma = ed25519.sign(concatenar(utf8("SyS v1 respaldo-aprobacion"), entrega.aprobado, D), m.firma.privada);
    const sello = await hpkeSellar(
      r.estado.publica, concatenar(utf8("SyS v1 respaldo-entrega"), idCrudo(inv.registro.id)), concatenar(entrega.aprobado, D), abierta.guardado.kAprob,
    );
    expect(await con({ delegacion: D, firmaDelegacion: firmaD, firma, ...sello })).toBe("delegacion");
    // con la firma de delegacion verdadera (que nombra a B) y la firma de aprobacion de M
    expect(await con({ firma })).toBe("firma");
    // delegacion verdadera con IK_B cambiado a M: la firma de IK_E ya no vale
    expect(await con({ delegacion: D, firma, ...sello })).toBe("delegacion");
  });

  it("la delegacion de OTRA invitacion del mismo emisor para el mismo respaldo", async () => {
    const { emisor, b, r, inv, entrega, con, abierta } = await aprobada();
    const inv2 = crearInvitacion(SECRETO, emisor, AHORA);
    const c2 = await crearCustodia({ emisor, guardado: inv2.guardado, registro: inv2.registro, respaldo: { ik: b.firma.publica, hpke: b.hpke.publica }, ahora: AHORA });
    // B (o quien tenga su llave) firma A de esta invitacion con la delegacion de la otra
    const firma = ed25519.sign(concatenar(utf8("SyS v1 respaldo-aprobacion"), entrega.aprobado, c2.delegacion), b.firma.privada);
    const sello = await hpkeSellar(
      r.estado.publica, concatenar(utf8("SyS v1 respaldo-entrega"), idCrudo(inv.registro.id)), concatenar(entrega.aprobado, c2.delegacion), inv.guardado.kAprob,
    );
    expect(await con({ delegacion: c2.delegacion, firmaDelegacion: c2.firmaDelegacion, firma, ...sello })).toBe("delegacion");
    void abierta;
  });

  it("la delegacion firmada por un IK_E que no es el de la huella del enlace", async () => {
    const { b, r, inv, entrega, datos } = await aprobada();
    // S monta todo con su propia identidad: registro, delegacion y respaldo; solo la huella del enlace es la verdadera
    const falso = firmaNueva();
    const regFalso = { ...inv.registro, emisorPublica: falso.publica };
    const d = leerDelegacion(entrega.delegacion);
    const D = codificarDelegacion({ ...d, emisorPublica: falso.publica });
    const firmaD = ed25519.sign(concatenar(utf8("SyS v1 delegacion"), D), falso.privada);
    expect(await motivo(() => abrirConRespaldo({ ...datos, registro: regFalso, entrega: { ...entrega, delegacion: D, firmaDelegacion: firmaD } }))).toBe("huella");
    // con el registro verdadero y la delegacion del falso
    expect(await motivo(() => abrirConRespaldo({ ...datos, entrega: { ...entrega, delegacion: D, firmaDelegacion: firmaD } }))).toBe("delegacion");
    void b; void r;
  });

  it("la delegacion cuyo hash o vence no son los del registro recibido, o que nombra al propio emisor", async () => {
    const { emisor, inv, entrega, con, datos } = await aprobada();
    const d = leerDelegacion(entrega.delegacion);
    const firmar = (D: Bytes) => ed25519.sign(concatenar(utf8("SyS v1 delegacion"), D), emisor.privada);
    const dHash = codificarDelegacion({ ...d, hashCifrado: azar(32) });
    expect(await con({ delegacion: dHash, firmaDelegacion: firmar(dHash) })).toBe("delegacion");
    const dVence = codificarDelegacion({ ...d, vence: d.vence + 60 });
    expect(await con({ delegacion: dVence, firmaDelegacion: firmar(dVence) })).toBe("delegacion");
    // S sirve otro cifrado: A ya no es el aprobado (igual que en la apertura normal, sale como `firma`)
    const cifrado = inv.registro.cifrado.slice();
    cifrado[3]! ^= 1;
    expect(await motivo(() => abrirConRespaldo({ ...datos, registro: { ...inv.registro, cifrado }, entrega }))).toBe("firma");
    // delegacion que nombra a IK_E como su propio respaldo: forma invalida
    const propia = concatenar(entrega.delegacion.slice(0, 49), emisor.publica, entrega.delegacion.slice(81));
    expect(await con({ delegacion: propia, firmaDelegacion: firmar(propia) })).toBe("delegacion");
  });

  it("firma de aprobacion alterada, A de otro pk_R, entrega para otro dispositivo, vencida y version", async () => {
    const { inv, entrega, con, datos, r } = await aprobada();
    const firma = entrega.firma.slice();
    firma[10]! ^= 1;
    expect(await con({ firma })).toBe("firma");
    const aprobado = entrega.aprobado.slice();
    aprobado[70]! ^= 1; // dentro de pk_R
    expect(await con({ aprobado })).toBe("firma");
    const otroR = await iniciarApertura();
    expect(await motivo(() => abrirConRespaldo({ ...datos, estado: otroR.estado, entrega }))).toBe("firma");
    const ct = entrega.ct.slice();
    ct[0]! ^= 1;
    expect(await con({ ct })).toBe("otro-dispositivo");
    expect(await con({ enc: azar(31) })).toBe("otro-dispositivo");
    expect(await con({}, { ahora: inv.registro.vence * 1000 })).toBe("vencida");
    expect(await con({ version: 2 as 1 })).toBe("firma");
    // la aprobacion normal de E, presentada como de respaldo con la delegacion verdadera: la firma no es de IK_B
    expect(await con({ firma: ed25519.sign(concatenar(utf8("SyS v1 aprobacion"), entrega.aprobado), r.estado.nR) })).toBe("firma");
  });

  it("abrirAprobada distingue por la forma de la entrega y no deja pasar una mezcla", async () => {
    const { entrega, datos } = await aprobada();
    const sinDelegacion = { version: 1 as const, aprobado: entrega.aprobado, firma: entrega.firma, enc: entrega.enc, ct: entrega.ct };
    expect(await motivo(() => abrirAprobada({ ...datos, entrega: sinDelegacion }))).toBe("firma");
  });
});

describe("mensajes en el cable: custodia y aprobacion-respaldo", () => {
  it("custodia: ida y vuelta por JSON y lectura estricta", async () => {
    const { custodia, inv } = await escenario();
    const cable = JSON.parse(JSON.stringify(codificarCustodia(custodia)));
    expect(Object.keys(cable).sort()).toEqual(["ct", "delegacion", "enc", "firma_delegacion", "id", "version"]);
    const leida = leerCustodia(cable);
    expect(leida.id).toBe(inv.registro.id);
    expect(Array.from(leida.delegacion)).toEqual(Array.from(custodia.delegacion));
    expect(Array.from(leida.firmaDelegacion)).toEqual(Array.from(custodia.firmaDelegacion));
    expect(Array.from(leida.enc)).toEqual(Array.from(custodia.enc));
    expect(Array.from(leida.ct)).toEqual(Array.from(custodia.ct));
    for (const campo of ["id", "delegacion", "firma_delegacion", "enc", "ct"]) {
      const sin = { ...cable };
      delete sin[campo];
      expect(await motivo(() => leerCustodia(sin)), campo).toBe(`custodia:${campo}`);
      expect(await motivo(() => leerCustodia({ ...cable, [campo]: cable[campo] + "A" })), campo).toBe(`custodia:${campo}`);
    }
    expect(await motivo(() => leerCustodia({ ...cable, version: 2 }))).toBe("custodia:version");
    expect(await motivo(() => leerCustodia(null))).toBe("custodia:forma");
    expect(() => leerCustodia({ ...cable, version: 2 })).toThrow(ErrorMensaje);
    expect(Object.keys(leerCustodia({ ...cable, extra: 1 })).sort()).toEqual(["ct", "delegacion", "enc", "firmaDelegacion", "id", "version"]);
  });

  it("aprobacion-respaldo: ida y vuelta por JSON, lectura estricta, y R abre lo leido", async () => {
    const e = await escenario();
    const { r, codigo, base } = await ronda(e);
    const entrega = await aprobarComoRespaldo({ ...base, codigoEscrito: codigo });
    const cable = JSON.parse(JSON.stringify(codificarAprobacionRespaldo(e.inv.registro.id, entrega)));
    expect(Object.keys(cable).sort()).toEqual(["aprobado", "ct", "delegacion", "enc", "firma", "firma_delegacion", "id", "version"]);
    const leida = leerAprobacionRespaldo(cable);
    expect(leida.id).toBe(e.inv.registro.id);
    const res = await abrirConRespaldo({ registro: e.inv.registro, fragmento: e.inv.fragmento, estado: r.estado, entrega: leida.entrega, ahora: AHORA });
    expect(res.secreto).toBe(SECRETO);
    for (const campo of ["id", "aprobado", "delegacion", "firma_delegacion", "firma", "enc", "ct"]) {
      const sin = { ...cable };
      delete sin[campo];
      expect(await motivo(() => leerAprobacionRespaldo(sin)), campo).toBe(`aprobacion-respaldo:${campo}`);
      expect(await motivo(() => leerAprobacionRespaldo({ ...cable, [campo]: (cable[campo] as string).slice(0, -2) })), campo).toBe(`aprobacion-respaldo:${campo}`);
    }
    expect(await motivo(() => leerAprobacionRespaldo({ ...cable, version: "1" }))).toBe("aprobacion-respaldo:version");
    expect(() => codificarCustodia({ ...e.custodia, ct: azar(47) })).toThrow();
    expect(() => codificarAprobacionRespaldo(e.inv.registro.id, { ...entrega, delegacion: azar(120) })).toThrow();
  });
});
