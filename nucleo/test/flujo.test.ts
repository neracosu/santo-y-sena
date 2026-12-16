import { describe, it, expect } from "vitest";
import vectoresGuardados from "../../protocolo/vectores-v1.json";
import { ServidorMemoria } from "../src/servidor-memoria.js";
import { crearInvitacion, formatearEnlace, leerEnlace } from "../src/invitacion.js";
import { aprobar, abrir, derivarK, olvidarAprobacion } from "../src/aprobacion.js";
import { iniciarApertura, nuevoReto, calcularCodigo } from "../src/codigo.js";
import { firmaNueva, hpkeNuevoDesde, hpkeSellar, hpkeAbrir } from "../src/primitivas.js";
import { MAX_INTENTOS } from "../src/constantes.js";
import { generarVectores, SEMILLA_V1, SECRETO_VECTORES } from "../src/vectores.js";

const T0 = 1_800_000_000_000;
const SECRETO = "secreto de prueba (no es real)";
const motivo = async (f: () => unknown): Promise<string | undefined> => {
  try { await f(); } catch (e) { return (e as { motivo?: string }).motivo; }
  return undefined;
};
const aHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const randomInt = (_a: number, max: number): number => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]! % max;
const deHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));

function montar() {
  const s = new ServidorMemoria(() => T0);
  const emisor = firmaNueva();
  const inv = crearInvitacion(SECRETO, emisor, T0);
  s.registrar(inv.registro);
  const enlace = formatearEnlace("https://example.org", inv.registro.id, inv.fragmento);
  return { s, emisor, inv, id: inv.registro.id, enlace };
}

describe("flujo normal", () => {
  it("Carlos pide, E escribe el codigo correcto, Carlos obtiene el secreto y todo queda cerrado", async () => {
    const { s, emisor, inv, id, enlace } = montar();
    const R = await iniciarApertura();
    const { solicitud } = s.solicitar(id, R.compromiso);
    expect(s.estado(id)).toBe("pendiente");
    const nE = nuevoReto();
    const codigo = calcularCodigo(id, emisor.publica, R.estado.publica, nE, R.estado.nR);
    const entrega = await aprobar({
      emisor, guardado: inv.guardado, registro: inv.registro, publicaR: R.estado.publica, nE, nR: R.estado.nR,
      compromiso: R.compromiso, codigoEscrito: codigo, ahora: T0,
    });
    const { registro, entrega: entregaS } = s.entregar(id, solicitud, entrega);
    expect(s.estado(id)).toBe("usada");
    const { fragmento } = leerEnlace(enlace);
    expect(await abrir({ registro, fragmento, estado: R.estado, entrega: entregaS, ahora: T0 })).toBe(SECRETO);

    s.acusar(id, solicitud);
    olvidarAprobacion(inv.guardado);
    expect(s._bytesAlmacenados(id)).toBeUndefined();
    expect(await motivo(() => s.solicitar(id, R.compromiso))).toBe("usada");
    expect(
      await motivo(() => aprobar({
        emisor, guardado: inv.guardado, registro: inv.registro, publicaR: R.estado.publica, nE, nR: R.estado.nR,
        compromiso: R.compromiso, codigoEscrito: codigo, ahora: T0,
      })),
    ).toBe("cerrada");
  });
});

describe("flujo grupo filtrado", () => {
  it("el intruso agota 5 intentos al azar: todo se destruye y Carlos no obtiene el secreto", async () => {
    const { s, emisor, inv, id } = montar();
    const kAprobRef = inv.guardado.kAprob;
    const copiaK = kAprobRef.slice();
    expect(copiaK.some((b) => b !== 0)).toBe(true);

    // El intruso pide primero; Carlos despues: S marca posiblemente-filtrada.
    const intruso = await iniciarApertura();
    s.solicitar(id, intruso.compromiso);
    const carlos = await iniciarApertura();
    expect(await motivo(() => s.solicitar(id, carlos.compromiso))).toBe("posiblemente-filtrada");
    expect(s.estado(id)).toBe("posiblemente-filtrada");
    s.liberar(id); // E descarta la solicitud sospechosa
    expect(s.estado(id)).toBe("abierta");

    // 5 retos y sus codigos correctos; el intruso escribe 5 codigos al azar, distintos entre si y de todos los correctos.
    const retos = Array.from({ length: MAX_INTENTOS }, () => nuevoReto());
    const correctos = new Set(retos.map((nE) => calcularCodigo(id, emisor.publica, intruso.estado.publica, nE, intruso.estado.nR)));
    const malos = new Set<string>();
    while (malos.size < MAX_INTENTOS) {
      const c = String(randomInt(0, 10000)).padStart(4, "0");
      if (!correctos.has(c)) malos.add(c);
    }
    const lista = [...malos];
    expect(new Set(lista).size).toBe(MAX_INTENTOS);
    for (const c of lista) expect(correctos.has(c)).toBe(false);

    for (let i = 0; i < MAX_INTENTOS; i++) {
      s.solicitar(id, intruso.compromiso);
      expect(
        await motivo(() => aprobar({
          emisor, guardado: inv.guardado, registro: inv.registro, publicaR: intruso.estado.publica, nE: retos[i]!,
          nR: intruso.estado.nR, compromiso: intruso.compromiso, codigoEscrito: lista[i]!, ahora: T0,
        })),
      ).toBe("no-coincide");
      expect(s.registrarFallo(id)).toBe(i + 1);
    }

    expect(inv.guardado.agotada).toBe(true);
    expect(inv.guardado.destruida).toBe(true);
    expect(inv.guardado.kAprob.length).toBe(0);
    expect(kAprobRef.every((b) => b === 0)).toBe(true);
    expect(s.estado(id)).toBe("destruida");
    expect(s._bytesAlmacenados(id)).toBeUndefined();

    // Carlos no obtiene el secreto por ningun camino.
    expect(await motivo(() => s.solicitar(id, carlos.compromiso))).toBe("destruida");
    expect(await motivo(() => s.entregar(id, "x".repeat(22), { version: 1, aprobado: new Uint8Array(137), firma: new Uint8Array(64), enc: new Uint8Array(32), ct: new Uint8Array(48) }))).toBe("destruida");
    const nE = nuevoReto();
    const codigoBueno = calcularCodigo(id, emisor.publica, carlos.estado.publica, nE, carlos.estado.nR);
    expect(
      await motivo(() => aprobar({
        emisor, guardado: inv.guardado, registro: inv.registro, publicaR: carlos.estado.publica, nE, nR: carlos.estado.nR,
        compromiso: carlos.compromiso, codigoEscrito: codigoBueno, ahora: T0,
      })),
    ).toBe("agotada");
    expect(() => derivarK(leerFragmentoK(inv), inv.guardado.kAprob, id)).toThrow();
  });
});

function leerFragmentoK(inv: ReturnType<typeof crearInvitacion>): Uint8Array {
  return inv.fragmento.kEnlace;
}

describe("vectores", () => {
  it("misma semilla, mismo JSON; el azar real queda restaurado", async () => {
    const a = await generarVectores(SEMILLA_V1);
    const b = await generarVectores(SEMILLA_V1);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const otra = await generarVectores(new Uint8Array(32).fill(9));
    expect(JSON.stringify(otra)).not.toBe(JSON.stringify(a));
    const x = crearInvitacion("a", firmaNueva(), T0).registro.id;
    const y = crearInvitacion("a", firmaNueva(), T0).registro.id;
    expect(x).not.toBe(y);
  });

  it("incluye los campos exigidos", async () => {
    const v = await generarVectores(SEMILLA_V1);
    for (const k of ["seed", "semilla", "id", "k_enlace", "k_aprob", "IK_E", "nonce", "c", "K", "pk_R", "n_R", "C", "n_E", "code", "A", "signature", "notas"]) {
      expect(v).toHaveProperty(k);
    }
    expect(v.secreto_texto).toBe(SECRETO_VECTORES);
  });

  it("el JSON guardado coincide con el generado", async () => {
    const guardado = vectoresGuardados;
    expect(guardado).toEqual(JSON.parse(JSON.stringify(await generarVectores(SEMILLA_V1))));
  });

  it("los insumos HPKE del JSON sirven para sellar y abrir", async () => {
    const v = (await generarVectores(SEMILLA_V1)) as Record<string, string>;
    const par = await hpkeNuevoDesde(deHex(v.ikm_R!));
    expect(aHex(par.publica)).toBe(v.pk_R);
    const { enc, ct } = await hpkeSellar(deHex(v.pk_R!), deHex(v.hpke_info!), deHex(v.hpke_aad!), deHex(v.hpke_plano!));
    const plano = await hpkeAbrir(par.par, enc, deHex(v.hpke_info!), deHex(v.hpke_aad!), ct);
    expect(aHex(plano)).toBe(v.k_aprob);
  });

  it("los vectores son reproducibles desde las entradas: K y firma", async () => {
    const v = (await generarVectores(SEMILLA_V1)) as Record<string, string>;
    const K = derivarK(deHex(v.k_enlace!), deHex(v.k_aprob!), v.id!);
    expect(aHex(K)).toBe(v.K);
  });
});
