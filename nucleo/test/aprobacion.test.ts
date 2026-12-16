import { describe, it, expect, afterEach } from "vitest";
import { aprobar, abrir, derivarK, olvidarAprobacion, rechazar } from "../src/aprobacion.js";
import { crearInvitacion, cabecera } from "../src/invitacion.js";
import { iniciarApertura, nuevoReto, calcularCodigo } from "../src/codigo.js";
import { cifrar, descifrar, fijarAzar, firmaNueva, azar, sha256 } from "../src/primitivas.js";
import { ErrorAprobacion, ErrorCifrado, ErrorCodigo, ErrorServidor } from "../src/errores.js";

afterEach(() => fijarAzar(null));
const SECRETO = "Clave: ñandú 🔑 áéí";
const AHORA = 1_800_000_000_000;

async function escenario() {
  const emisor = firmaNueva();
  const inv = crearInvitacion(SECRETO, emisor, AHORA);
  const r = await iniciarApertura();
  const nE = nuevoReto();
  const codigo = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nE, r.estado.nR);
  const base = {
    emisor, guardado: inv.guardado, registro: inv.registro, publicaR: r.estado.publica, nE,
    nR: r.estado.nR, compromiso: r.compromiso, ahora: AHORA + 1000,
  };
  return { emisor, inv, r, nE, codigo, base };
}
const malo = (c: string) => (c === "0000" ? "0001" : "0000");

describe("aprobacion y apertura", () => {
  it("ida y vuelta devuelve el secreto identico", async () => {
    const { inv, r, codigo, base } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    expect(e.aprobado.length).toBe(137);
    expect(e.enc.length).toBe(32);
    expect(e.ct.length).toBe(48);
    expect(await abrir({ registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA + 2000 })).toBe(SECRETO);
  });
  it("acepta espacios y guiones en el codigo", async () => {
    const { codigo, base } = await escenario();
    await aprobar({ ...base, codigoEscrito: `${codigo.slice(0, 2)}-${codigo.slice(2)} ` });
  });
  it("entrega de A no abre con el estado de B", async () => {
    const { inv, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    const b = await iniciarApertura();
    const err = await abrir({ registro: inv.registro, fragmento: inv.fragmento, estado: b.estado, entrega: e, ahora: AHORA }).catch((x) => x);
    expect(err).toBeInstanceOf(ErrorAprobacion);
    expect(["firma", "otro-dispositivo"]).toContain(err.motivo);
  });
  it("huella distinta -> ErrorAprobacion('huella')", async () => {
    const { inv, r, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    const huellaEmisor = inv.fragmento.huellaEmisor.slice(); huellaEmisor[0]! ^= 1;
    await expect(abrir({ registro: inv.registro, fragmento: { ...inv.fragmento, huellaEmisor }, estado: r.estado, entrega: e, ahora: AHORA }))
      .rejects.toMatchObject({ motivo: "huella" });
  });
  it("cifrado alterado -> firma", async () => {
    const { inv, r, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    const cifrado = inv.registro.cifrado.slice(); cifrado[0]! ^= 1;
    await expect(abrir({ registro: { ...inv.registro, cifrado }, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA }))
      .rejects.toMatchObject({ name: "ErrorAprobacion", motivo: "firma" });
  });
  it("vence alterado o vencido -> falla", async () => {
    const { inv, r, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    await expect(abrir({ registro: { ...inv.registro, vence: inv.registro.vence + 1 }, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA }))
      .rejects.toMatchObject({ motivo: "firma" });
    await expect(abrir({ registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: (inv.registro.vence + 1) * 1000 }))
      .rejects.toMatchObject({ motivo: "vencida" });
  });
  it("firma, enc o ct alterados fallan", async () => {
    const { inv, r, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    const args = { registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, ahora: AHORA };
    const f = e.firma.slice(); f[3]! ^= 1;
    await expect(abrir({ ...args, entrega: { ...e, firma: f } })).rejects.toBeInstanceOf(ErrorAprobacion);
    const c = e.ct.slice(); c[3]! ^= 1;
    await expect(abrir({ ...args, entrega: { ...e, ct: c } })).rejects.toBeInstanceOf(ErrorAprobacion);
    const n = e.enc.slice(); n[3]! ^= 1;
    await expect(abrir({ ...args, entrega: { ...e, enc: n } })).rejects.toBeInstanceOf(ErrorAprobacion);
  });
  it("sin entrega: k_enlace con kAprob en ceros no descifra", async () => {
    const { inv } = await escenario();
    const K = derivarK(inv.fragmento.kEnlace, new Uint8Array(32), inv.registro.id);
    expect(() => descifrar(K, inv.registro.nonce, inv.registro.cifrado, cabecera(1, inv.registro.id, inv.registro.emisorPublica)))
      .toThrow(ErrorCifrado);
    expect(() => derivarK(inv.fragmento.kEnlace, new Uint8Array(0), inv.registro.id)).toThrow();
  });
});

describe("reglas de E", () => {
  it("codigo equivocado -> no-coincide; '42a1' -> invalido sin contar", async () => {
    const { codigo, base } = await escenario();
    await expect(aprobar({ ...base, codigoEscrito: malo(codigo) })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "no-coincide" });
    expect(base.guardado.fallos).toBe(1);
    await expect(aprobar({ ...base, codigoEscrito: "42a1" })).rejects.toMatchObject({ motivo: "invalido" });
    expect(base.guardado.fallos).toBe(1);
  });
  it("invalidos no cuentan: muchos seguidos y luego aprueba", async () => {
    const { codigo, base } = await escenario();
    for (let i = 0; i < 10; i++) await expect(aprobar({ ...base, codigoEscrito: "12" })).rejects.toBeInstanceOf(ErrorCodigo);
    expect(base.guardado.fallos).toBe(0);
    await aprobar({ ...base, codigoEscrito: codigo });
  });
  it("5 fallos destruyen k_aprob; el 6.o intento con el codigo correcto da agotada", async () => {
    const { codigo, base } = await escenario();
    const k = base.guardado.kAprob;
    for (let i = 0; i < 5; i++) await expect(aprobar({ ...base, codigoEscrito: malo(codigo) })).rejects.toMatchObject({ motivo: "no-coincide" });
    expect(k.every((v) => v === 0)).toBe(true);
    expect(base.guardado.kAprob.length).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "agotada" });
  });
  it("compromiso que no coincide cuenta fallo y lanza 'compromiso'", async () => {
    const { codigo, base } = await escenario();
    const otro = (await iniciarApertura()).compromiso;
    await expect(aprobar({ ...base, compromiso: otro, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "compromiso" });
    expect(base.guardado.fallos).toBe(1);
    for (let i = 0; i < 4; i++) await expect(aprobar({ ...base, compromiso: otro, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "compromiso" });
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "agotada" });
  });
  it("vencida: lanza vencida y borra k_aprob", async () => {
    const { codigo, base } = await escenario();
    await expect(aprobar({ ...base, ahora: base.registro.vence * 1000, codigoEscrito: codigo }))
      .rejects.toMatchObject({ name: "ErrorServidor", motivo: "vencida" });
    expect(base.guardado.kAprob.length).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "cerrada" });
  });
  it("olvidarAprobacion borra y bloquea", async () => {
    const { codigo, base } = await escenario();
    const k = base.guardado.kAprob;
    olvidarAprobacion(base.guardado);
    expect(k.every((v) => v === 0)).toBe(true);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "cerrada" });
  });

  it("registro ajeno al guardado o a la identidad -> ErrorAprobacion", async () => {
    const { codigo, base } = await escenario();
    await expect(aprobar({ ...base, registro: { ...base.registro, id: "A".repeat(22) }, codigoEscrito: codigo })).rejects.toBeInstanceOf(ErrorAprobacion);
    await expect(aprobar({ ...base, emisor: firmaNueva(), codigoEscrito: codigo })).rejects.toBeInstanceOf(ErrorAprobacion);
    await expect(aprobar({ ...base, registro: { ...base.registro, emisorPublica: firmaNueva().publica }, codigoEscrito: codigo })).rejects.toBeInstanceOf(ErrorAprobacion);
  });
  it("cifrado o nonce distintos de los que creo E -> registro-ajeno, sin contar fallo", async () => {
    const { codigo, base } = await escenario();
    const cifrado = base.registro.cifrado.slice(); cifrado[0]! ^= 1;
    const nonce = base.registro.nonce.slice(); nonce[0]! ^= 1;
    await expect(aprobar({ ...base, registro: { ...base.registro, cifrado }, codigoEscrito: codigo }))
      .rejects.toMatchObject({ name: "ErrorAprobacion", motivo: "registro-ajeno" });
    await expect(aprobar({ ...base, registro: { ...base.registro, nonce }, codigoEscrito: codigo }))
      .rejects.toMatchObject({ name: "ErrorAprobacion", motivo: "registro-ajeno" });
    expect(base.guardado.fallos).toBe(0);
    expect(base.guardado.aprobadaPara).toBeNull();
  });
  it("S no puede alargar la vida: registro.vence distinto del guardado -> error; vencida usa el guardado", async () => {
    const { codigo, base } = await escenario();
    const largo = { ...base.registro, vence: base.registro.vence + 1000 };
    await expect(aprobar({ ...base, registro: largo, ahora: base.registro.vence * 1000 + 1, codigoEscrito: codigo })).rejects.toMatchObject({ name: "ErrorAprobacion" });
    expect(base.guardado.kAprob.length).toBe(32);
  });
  it("una sola aprobacion: segunda pk_R no obtiene entrega ni cuenta fallo", async () => {
    const { codigo, base, emisor, inv, nE } = await escenario();
    await aprobar({ ...base, codigoEscrito: codigo });
    const r2 = await iniciarApertura();
    const c2 = calcularCodigo(inv.registro.id, emisor.publica, r2.estado.publica, nE, r2.estado.nR);
    await expect(aprobar({ ...base, publicaR: r2.estado.publica, nR: r2.estado.nR, compromiso: r2.compromiso, codigoEscrito: c2 }))
      .rejects.toMatchObject({ name: "ErrorCodigo", motivo: "ya-aprobada" });
    expect(base.guardado.fallos).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "ya-aprobada" });
  });
  it("concurrencia: dos receptores distintos, solo uno obtiene entrega", async () => {
    const { base, emisor, inv, nE, codigo } = await escenario();
    const r2 = await iniciarApertura();
    const c2 = calcularCodigo(inv.registro.id, emisor.publica, r2.estado.publica, nE, r2.estado.nR);
    const res = await Promise.allSettled([
      aprobar({ ...base, codigoEscrito: codigo }),
      aprobar({ ...base, publicaR: r2.estado.publica, nR: r2.estado.nR, compromiso: r2.compromiso, codigoEscrito: c2 }),
    ]);
    expect(res.filter((x) => x.status === "fulfilled").length).toBe(1);
    const rech = res.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(rech.reason).toMatchObject({ name: "ErrorCodigo", motivo: "ya-aprobada" });
  });
  it("rechazar cuenta fallo; al 5.o destruye k_aprob", async () => {
    const { codigo, base } = await escenario();
    for (let i = 0; i < 4; i++) rechazar(base.guardado);
    expect(base.guardado.fallos).toBe(4);
    expect(base.guardado.kAprob.length).toBe(32);
    rechazar(base.guardado);
    expect(base.guardado.kAprob.length).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "agotada" });
  });
});

describe("limites de R y errores tipados", () => {
  async function conSecretoCrudo(m: Uint8Array) {
    const { inv, r, base, codigo } = await escenario();
    const K = derivarK(inv.fragmento.kEnlace, inv.guardado.kAprob, inv.registro.id);
    const { nonce, cifrado } = cifrar(K, m, cabecera(1, inv.registro.id, inv.registro.emisorPublica));
    const registro = { ...inv.registro, nonce, cifrado };
    inv.guardado.hashCifrado = sha256(nonce, cifrado); // E creo este cifrado: lo guarda como suyo
    const e = await aprobar({ ...base, registro, codigoEscrito: codigo });
    return { registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA + 2000 };
  }
  it("secreto de 64 KiB abre; 64 KiB + 1 y vacio se rechazan", async () => {
    expect((await abrir(await conSecretoCrudo(new Uint8Array(65536).fill(97)))).length).toBe(65536);
    await expect(abrir(await conSecretoCrudo(new Uint8Array(65537).fill(97)))).rejects.toMatchObject({ name: "ErrorCifrado", motivo: "muy-grande" });
    await expect(abrir(await conSecretoCrudo(new Uint8Array(0)))).rejects.toMatchObject({ name: "ErrorCifrado", motivo: "vacio" });
  });
  it("UTF-8 invalido -> ErrorCifrado", async () => {
    await expect(abrir(await conSecretoCrudo(Uint8Array.of(0xff, 0xfe)))).rejects.toMatchObject({ name: "ErrorCifrado" });
  });
  it("registro con campos malformados solo lanza errores tipados", async () => {
    const { inv, r, base, codigo } = await escenario();
    const e = await aprobar({ ...base, codigoEscrito: codigo });
    const args = { registro: inv.registro, fragmento: inv.fragmento, estado: r.estado, entrega: e, ahora: AHORA };
    for (const registro of [
      { ...inv.registro, id: "x" }, { ...inv.registro, vence: -1 }, { ...inv.registro, vence: NaN },
      { ...inv.registro, emisorPublica: new Uint8Array(3) },
    ]) {
      const err = await abrir({ ...args, registro }).catch((x) => x);
      expect(err).toBeInstanceOf(Error);
      expect(err.motivo).toBeTypeOf("string");
      if (err.motivo === "registro") expect(err.cause).toBeDefined();
    }
  });
});
