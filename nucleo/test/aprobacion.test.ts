import { fijarAzar } from "../src/azar-interno.js";
import { describe, it, expect, afterEach } from "vitest";
import { aprobar, abrir, derivarK, liberarSolicitud, olvidarAprobacion, rechazar, recibirSolicitud } from "../src/aprobacion.js";
import { crearInvitacion, cabecera } from "../src/invitacion.js";
import { iniciarApertura, calcularCodigo } from "../src/codigo.js";
import { cifrar, descifrar, firmaNueva, azar, sha256 } from "../src/primitivas.js";
import { ErrorAprobacion, ErrorCifrado, ErrorCodigo } from "../src/errores.js";
import { VIGENCIA_SOLICITUD_MS } from "../src/constantes.js";

afterEach(() => fijarAzar(null));
const SECRETO = "Clave: ñandú 🔑 áéí";
const AHORA = 1_800_000_000_000;

async function escenario() {
  const emisor = firmaNueva();
  const inv = crearInvitacion(SECRETO, emisor, AHORA);
  const r = await iniciarApertura();
  const nE = recibirSolicitud(inv.guardado, r.compromiso, AHORA);
  const codigo = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nE, r.estado.nR);
  const base = {
    emisor, guardado: inv.guardado, registro: inv.registro, publicaR: r.estado.publica, nR: r.estado.nR, ahora: AHORA + 1000,
  };
  // Nueva solicitud del mismo R (tras un fallo, que cierra la activa): devuelve el codigo nuevo.
  const otraRonda = (): string =>
    calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, recibirSolicitud(inv.guardado, r.compromiso, AHORA), r.estado.nR);
  return { emisor, inv, r, nE, codigo, base, otraRonda };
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
    const { codigo, base, otraRonda } = await escenario();
    await expect(aprobar({ ...base, codigoEscrito: malo(codigo) })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "no-coincide" });
    expect(base.guardado.fallos).toBe(1);
    otraRonda();
    await expect(aprobar({ ...base, codigoEscrito: "42a1" })).rejects.toMatchObject({ motivo: "invalido" });
    expect(base.guardado.fallos).toBe(1);
  });
  it("invalidos no cuentan ni cierran la solicitud: muchos seguidos y luego aprueba", async () => {
    const { codigo, base } = await escenario();
    for (let i = 0; i < 10; i++) await expect(aprobar({ ...base, codigoEscrito: "12" })).rejects.toBeInstanceOf(ErrorCodigo);
    expect(base.guardado.fallos).toBe(0);
    expect(base.guardado.solicitudActiva).not.toBeNull();
    await aprobar({ ...base, codigoEscrito: codigo });
  });
  it("5 fallos destruyen k_aprob; el 6.o intento con el codigo correcto da agotada", async () => {
    const { codigo, base, otraRonda } = await escenario();
    const k = base.guardado.kAprob;
    let c = codigo;
    for (let i = 0; i < 5; i++) {
      if (i > 0) c = otraRonda();
      await expect(aprobar({ ...base, codigoEscrito: malo(c) })).rejects.toMatchObject({ motivo: "no-coincide" });
    }
    expect(k.every((v) => v === 0)).toBe(true);
    expect(base.guardado.kAprob.length).toBe(0);
    expect(base.guardado.solicitudActiva).toBeNull();
    await expect(aprobar({ ...base, codigoEscrito: c })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "agotada" });
    expect(() => recibirSolicitud(base.guardado, new Uint8Array(32), AHORA)).toThrow(expect.objectContaining({ motivo: "agotada" }));
  });
  it("compromiso que no coincide cuenta fallo, cierra la solicitud y lanza 'compromiso'", async () => {
    const { inv, emisor, r, base } = await escenario();
    liberarSolicitud(base.guardado);
    const otro = (await iniciarApertura()).compromiso;
    for (let i = 0; i < 5; i++) {
      // S entrega a E un C ajeno; la revelacion es la de R: no coincide.
      const nE = recibirSolicitud(base.guardado, otro, AHORA);
      const c = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nE, r.estado.nR);
      await expect(aprobar({ ...base, codigoEscrito: c })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "compromiso" });
      expect(base.guardado.fallos).toBe(i + 1);
      expect(base.guardado.solicitudActiva).toBeNull();
    }
    await expect(aprobar({ ...base, codigoEscrito: "0000" })).rejects.toMatchObject({ motivo: "agotada" });
  });
  it("vencida: lanza vencida y borra k_aprob", async () => {
    const { codigo, base } = await escenario();
    await expect(aprobar({ ...base, ahora: base.registro.vence * 1000, codigoEscrito: codigo }))
      .rejects.toMatchObject({ name: "ErrorServidor", motivo: "vencida" });
    expect(base.guardado.kAprob.length).toBe(0);
    expect(base.guardado.solicitudActiva).toBeNull();
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "cerrada" });
  });
  it("olvidarAprobacion borra y bloquea, tambien la solicitud activa", async () => {
    const { codigo, base } = await escenario();
    const k = base.guardado.kAprob;
    const nE = base.guardado.solicitudActiva!.nE;
    olvidarAprobacion(base.guardado);
    expect(k.every((v) => v === 0)).toBe(true);
    expect(nE.every((v) => v === 0)).toBe(true);
    expect(base.guardado.solicitudActiva).toBeNull();
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "cerrada" });
    expect(() => recibirSolicitud(base.guardado, new Uint8Array(32), AHORA)).toThrow(expect.objectContaining({ motivo: "cerrada" }));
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
  it("una sola aprobacion: segunda pk_R no obtiene solicitud ni entrega ni cuenta fallo", async () => {
    const { codigo, base, emisor, inv, nE } = await escenario();
    await aprobar({ ...base, codigoEscrito: codigo });
    expect(base.guardado.solicitudActiva).toBeNull();
    const r2 = await iniciarApertura();
    expect(() => recibirSolicitud(base.guardado, r2.compromiso, AHORA)).toThrow(expect.objectContaining({ name: "ErrorCodigo", motivo: "ya-aprobada" }));
    const c2 = calcularCodigo(inv.registro.id, emisor.publica, r2.estado.publica, nE, r2.estado.nR);
    await expect(aprobar({ ...base, publicaR: r2.estado.publica, nR: r2.estado.nR, codigoEscrito: c2 }))
      .rejects.toMatchObject({ name: "ErrorCodigo", motivo: "ya-aprobada" });
    expect(base.guardado.fallos).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "ya-aprobada" });
  });
  it("concurrencia: dos aprobaciones sobre la misma solicitud, solo una obtiene entrega", async () => {
    const { base, codigo } = await escenario();
    const res = await Promise.allSettled([aprobar({ ...base, codigoEscrito: codigo }), aprobar({ ...base, codigoEscrito: codigo })]);
    expect(res.filter((x) => x.status === "fulfilled").length).toBe(1);
    const rech = res.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(rech.reason).toMatchObject({ name: "ErrorCodigo", motivo: "ya-aprobada" });
  });
  it("rechazar cuenta fallo y cierra la solicitud; al 5.o destruye k_aprob", async () => {
    const { codigo, base, otraRonda } = await escenario();
    rechazar(base.guardado);
    expect(base.guardado.solicitudActiva).toBeNull();
    for (let i = 0; i < 3; i++) { otraRonda(); rechazar(base.guardado); }
    expect(base.guardado.fallos).toBe(4);
    expect(base.guardado.kAprob.length).toBe(32);
    rechazar(base.guardado);
    expect(base.guardado.kAprob.length).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ motivo: "agotada" });
  });
});

describe("solicitud activa de E", () => {
  it("n_E sale de azar() al recibir C y queda en el estado de E con C", async () => {
    const emisor = firmaNueva();
    const inv = crearInvitacion("x", emisor, AHORA);
    const C = (await iniciarApertura()).compromiso;
    const pedidos: number[] = [];
    fijarAzar((n) => { pedidos.push(n); return new Uint8Array(n).fill(0xab); });
    const nE = recibirSolicitud(inv.guardado, C, AHORA);
    fijarAzar(null);
    expect(pedidos).toEqual([32]);
    expect(nE).toEqual(new Uint8Array(32).fill(0xab));
    expect(inv.guardado.solicitudActiva).toEqual({ compromiso: C, nE, desde: AHORA });
    // Lo devuelto es copia: alterarlo no cambia el estado de E.
    nE.fill(0);
    expect(inv.guardado.solicitudActiva!.nE).toEqual(new Uint8Array(32).fill(0xab));
    C.fill(0);
    expect(inv.guardado.solicitudActiva!.compromiso.some((b) => b !== 0)).toBe(true);
  });
  it("C de largo distinto de 32 se rechaza sin generar n_E", () => {
    const inv = crearInvitacion("x", firmaNueva(), AHORA);
    expect(() => recibirSolicitud(inv.guardado, new Uint8Array(31), AHORA)).toThrow(expect.objectContaining({ name: "ErrorCodigo", motivo: "compromiso" }));
    expect(inv.guardado.solicitudActiva).toBeNull();
    expect(inv.guardado.fallos).toBe(0);
  });
  it("segunda solicitud con una activa: no genera n_E, marca posiblemente filtrada y lanza", async () => {
    const { base, inv } = await escenario();
    const antes = { ...base.guardado.solicitudActiva! };
    let pedidos = 0;
    fijarAzar((n) => { pedidos++; return new Uint8Array(n); });
    const intruso = (await iniciarApertura()).compromiso;
    pedidos = 0;
    expect(() => recibirSolicitud(inv.guardado, intruso, AHORA + 5000))
      .toThrow(expect.objectContaining({ name: "ErrorCodigo", motivo: "posiblemente-filtrada" }));
    fijarAzar(null);
    expect(pedidos).toBe(0);
    expect(inv.guardado.posiblementeFiltrada).toBe(true);
    expect(inv.guardado.solicitudActiva).toEqual(antes);
    expect(inv.guardado.fallos).toBe(0);
  });
  it("liberarSolicitud descarta la activa y el aviso; se puede pedir de nuevo", async () => {
    const { base, inv, codigo } = await escenario();
    expect(() => recibirSolicitud(inv.guardado, new Uint8Array(32), AHORA)).toThrow();
    const nE = base.guardado.solicitudActiva!.nE;
    liberarSolicitud(inv.guardado);
    expect(nE.every((b) => b === 0)).toBe(true);
    expect(inv.guardado.solicitudActiva).toBeNull();
    expect(inv.guardado.posiblementeFiltrada).toBe(false);
    expect(inv.guardado.fallos).toBe(0);
    await expect(aprobar({ ...base, codigoEscrito: codigo })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "sin-solicitud" });
    expect(inv.guardado.fallos).toBe(0);
  });
  it("una activa de 24 h caduca: aprobar da sin-solicitud sin contar fallo y una nueva la reemplaza", async () => {
    const { base, inv, r } = await escenario();
    const vieja = base.guardado.solicitudActiva!;
    const casi = AHORA + VIGENCIA_SOLICITUD_MS - 1;
    expect(() => recibirSolicitud(inv.guardado, r.compromiso, casi)).toThrow(expect.objectContaining({ motivo: "posiblemente-filtrada" }));
    liberarSolicitud(inv.guardado);
    const nE = recibirSolicitud(inv.guardado, r.compromiso, AHORA);
    const c = calcularCodigo(inv.registro.id, base.emisor.publica, r.estado.publica, nE, r.estado.nR);
    const vence = AHORA + VIGENCIA_SOLICITUD_MS;
    await expect(aprobar({ ...base, ahora: vence, codigoEscrito: c })).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "sin-solicitud" });
    expect(base.guardado.fallos).toBe(0);
    expect(base.guardado.solicitudActiva).toBeNull();
    expect(vieja.nE.every((b) => b === 0)).toBe(true);
    // Sin pasar por aprobar: la vencida tambien se reemplaza al llegar otra.
    recibirSolicitud(inv.guardado, r.compromiso, AHORA);
    const nE2 = recibirSolicitud(inv.guardado, r.compromiso, AHORA + VIGENCIA_SOLICITUD_MS);
    expect(base.guardado.solicitudActiva!.desde).toBe(AHORA + VIGENCIA_SOLICITUD_MS);
    expect(base.guardado.posiblementeFiltrada).toBe(false);
    const c2 = calcularCodigo(inv.registro.id, base.emisor.publica, r.estado.publica, nE2, r.estado.nR);
    await aprobar({ ...base, ahora: AHORA + VIGENCIA_SOLICITUD_MS + 1, codigoEscrito: c2 });
  });
  it("aprobar sin solicitud -> sin-solicitud, sin contar fallo", async () => {
    const inv = crearInvitacion("x", firmaNueva(), AHORA);
    const r = await iniciarApertura();
    await expect(aprobar({ emisor: { publica: inv.registro.emisorPublica, privada: new Uint8Array(32) }, guardado: inv.guardado,
      registro: inv.registro, publicaR: r.estado.publica, nR: r.estado.nR, codigoEscrito: "1234", ahora: AHORA }))
      .rejects.toMatchObject({ name: "ErrorCodigo", motivo: "sin-solicitud" });
    expect(inv.guardado.fallos).toBe(0);
  });
  it("aprobar ya no acepta n_E ni C externos: usa los de su solicitud activa", async () => {
    const { base, inv, emisor, r } = await escenario();
    // El atacante elige su propio n_E y calcula el codigo con el.
    let nEfalso = azar(32);
    const propio = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, base.guardado.solicitudActiva!.nE, r.estado.nR);
    while (calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nEfalso, r.estado.nR) === propio) nEfalso = azar(32);
    const forzado = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nEfalso, r.estado.nR);
    const otroC = (await iniciarApertura()).compromiso;
    // @ts-expect-error nE y compromiso ya no son parametros de aprobar
    const p: Parameters<typeof aprobar>[0] = { ...base, nE: nEfalso, compromiso: otroC, codigoEscrito: forzado };
    await expect(aprobar(p)).rejects.toMatchObject({ name: "ErrorCodigo", motivo: "no-coincide" });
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
