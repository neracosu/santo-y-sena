import { describe, it, expect } from "vitest";
import vectoresGuardados from "../../protocolo/vectores-v1.json";
import { ServidorMemoria } from "../src/servidor-memoria.js";
import { crearInvitacion, crearInvitacionBytes, formatearEnlace, leerEnlace } from "../src/invitacion.js";
import { aprobar, abrir, liberarSolicitud, olvidarAprobacion, recibirSolicitud } from "../src/aprobacion.js";
import { iniciarApertura, calcularCodigo, codigoReceptor } from "../src/codigo.js";
import { firmaNueva, hpkeNuevoDesde, hpkeSellar, hpkeAbrir } from "../src/primitivas.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { MAX_INTENTOS, MAX_SECRETO } from "../src/constantes.js";
import { codificarSobre, leerSobre, prepararArchivo } from "../src/archivo.js";
import { abrirAprobada, abrirAprobadaBytes } from "../src/respaldo.js";
import { ErrorCifrado, ErrorSecreto } from "../src/errores.js";
import { generarVectores, SEMILLA_V1, SECRETO_VECTORES } from "./fijos/vectores.js";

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
    // S reenvia C a E; E genera n_E recien ahora y lo guarda con C.
    const nE = recibirSolicitud(inv.guardado, R.compromiso, T0);
    // R calcula el codigo con el registro (copia de lo que sirve S) y la huella de su enlace: la verifica primero.
    const codigo = codigoReceptor({ ...inv.registro }, leerEnlace(enlace).fragmento, R.estado, nE);
    const entrega = await aprobar({
      emisor, guardado: inv.guardado, registro: inv.registro, publicaR: R.estado.publica, nR: R.estado.nR,
      codigoEscrito: codigo, ahora: T0,
    });
    const { registro, entrega: entregaS } = s.entregar(id, solicitud, entrega);
    expect(s.estado(id)).toBe("usada");
    const { fragmento } = leerEnlace(enlace);
    expect(await abrir({ registro, fragmento, estado: R.estado, entrega: entregaS, ahora: T0 })).toBe(SECRETO);

    s.acusar(id, solicitud);
    olvidarAprobacion(inv.guardado);
    expect(s._bytesAlmacenados(id)).toBeUndefined();
    expect(await motivo(() => s.solicitar(id, R.compromiso))).toBe("usada");
    expect(await motivo(() => recibirSolicitud(inv.guardado, R.compromiso, T0))).toBe("cerrada");
    expect(
      await motivo(() => aprobar({
        emisor, guardado: inv.guardado, registro: inv.registro, publicaR: R.estado.publica, nR: R.estado.nR,
        codigoEscrito: codigo, ahora: T0,
      })),
    ).toBe("cerrada");
  });
});

describe("variantes en bytes (archivos adjuntos)", () => {
  async function aprobada(crear: (emisor: ReturnType<typeof firmaNueva>) => ReturnType<typeof crearInvitacionBytes>) {
    const emisor = firmaNueva();
    const inv = crear(emisor);
    const R = await iniciarApertura();
    const nE = recibirSolicitud(inv.guardado, R.compromiso, T0);
    const entrega = await aprobar({
      emisor, guardado: inv.guardado, registro: inv.registro, publicaR: R.estado.publica, nR: R.estado.nR,
      codigoEscrito: codigoReceptor(inv.registro, inv.fragmento, R.estado, nE), ahora: T0,
    });
    return { registro: inv.registro, fragmento: inv.fragmento, estado: R.estado, entrega, ahora: T0 };
  }

  it("un sobre se crea y se abre en bytes; quien solo espera texto recibe ErrorCifrado('utf8')", async () => {
    const { sobre } = await prepararArchivo(new Uint8Array(10).fill(7), { nombre: "a.bin", tipo: "", nota: "" });
    const m = codificarSobre(sobre);
    const datos = await aprobada((emisor) => crearInvitacionBytes(m, emisor, T0));
    const r = await abrirAprobadaBytes(datos);
    expect(r.aprobador).toBe("emisor");
    expect(r.respaldo).toBeUndefined();
    expect(aHex(r.m)).toBe(aHex(m));
    expect(leerSobre(r.m)).toEqual(sobre);
    await expect(abrir(datos)).rejects.toThrow(ErrorCifrado);
    expect(await motivo(() => abrir(datos))).toBe("utf8");
    expect(await motivo(() => abrirAprobada(datos))).toBe("utf8");
  });

  it("un texto creado con crearInvitacion se abre en bytes y decodifica al texto", async () => {
    const r = await abrirAprobadaBytes(await aprobada((emisor) => crearInvitacion(SECRETO, emisor, T0)));
    expect(new TextDecoder("utf-8", { fatal: true }).decode(r.m)).toBe(SECRETO);
  });

  it("crearInvitacionBytes conserva los errores de vacio y muy grande", async () => {
    const emisor = firmaNueva();
    expect(() => crearInvitacionBytes(new Uint8Array(0), emisor, T0)).toThrow(ErrorSecreto);
    expect(await motivo(() => crearInvitacionBytes(new Uint8Array(0), emisor, T0))).toBe("vacio");
    expect(await motivo(() => crearInvitacionBytes(new Uint8Array(MAX_SECRETO + 1), emisor, T0))).toBe("muy-grande");
  });
});

describe("flujo grupo filtrado", () => {
  it("el intruso agota 5 intentos al azar: todo se destruye y Carlos no obtiene el secreto", async () => {
    const { s, emisor, inv, id } = montar();
    const kAprobRef = inv.guardado.kAprob;
    const copiaK = kAprobRef.slice();
    expect(copiaK.some((b) => b !== 0)).toBe(true);

    // Nota: la revelacion (pk_R, n_R) viaja por un canal que ServidorMemoria aun no modela; aqui se pasa
    // directo a E. E usa su propio registro (inv.registro), que es lo que aprobar exige que coincida con lo guardado.
    // El intruso pide primero; Carlos despues: S marca posiblemente-filtrada y E tambien.
    const intruso = await iniciarApertura();
    s.solicitar(id, intruso.compromiso);
    recibirSolicitud(inv.guardado, intruso.compromiso, T0);
    const carlos = await iniciarApertura();
    expect(await motivo(() => s.solicitar(id, carlos.compromiso))).toBe("posiblemente-filtrada");
    expect(s.estado(id)).toBe("posiblemente-filtrada");
    expect(await motivo(() => recibirSolicitud(inv.guardado, carlos.compromiso, T0))).toBe("posiblemente-filtrada");
    expect(inv.guardado.posiblementeFiltrada).toBe(true);
    // E descarta la solicitud sospechosa, en su estado y en S.
    liberarSolicitud(inv.guardado);
    s.liberar(id);
    expect(s.estado(id)).toBe("abierta");
    expect(inv.guardado.solicitudActiva).toBeNull();

    // 5 rondas: E genera un n_E nuevo por solicitud; el intruso escribe un codigo al azar distinto del correcto.
    for (let i = 0; i < MAX_INTENTOS; i++) {
      s.solicitar(id, intruso.compromiso);
      const nE = recibirSolicitud(inv.guardado, intruso.compromiso, T0);
      const correcto = calcularCodigo(id, emisor.publica, intruso.estado.publica, nE, intruso.estado.nR);
      let malo = correcto;
      while (malo === correcto) malo = String(randomInt(0, 10000)).padStart(4, "0");
      expect(
        await motivo(() => aprobar({
          emisor, guardado: inv.guardado, registro: inv.registro, publicaR: intruso.estado.publica,
          nR: intruso.estado.nR, codigoEscrito: malo, ahora: T0,
        })),
      ).toBe("no-coincide");
      expect(inv.guardado.solicitudActiva).toBeNull();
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
    expect(await motivo(() => recibirSolicitud(inv.guardado, carlos.compromiso, T0))).toBe("agotada");
    expect(
      await motivo(() => aprobar({
        emisor, guardado: inv.guardado, registro: inv.registro, publicaR: carlos.estado.publica, nR: carlos.estado.nR,
        codigoEscrito: "0000", ahora: T0,
      })),
    ).toBe("agotada");
    // Intento real de Carlos de abrir con lo que tiene (enlace + una entrega inventada): la firma no verifica.
    const falsa = { version: 1 as const, aprobado: new Uint8Array(137), firma: new Uint8Array(64), enc: new Uint8Array(32), ct: new Uint8Array(48) };
    expect(
      await motivo(() => abrir({ registro: inv.registro, fragmento: inv.fragmento, estado: carlos.estado, entrega: falsa, ahora: T0 })),
    ).toBe("firma");
  });
});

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
    for (const k of ["semilla", "id", "k_enlace", "k_aprob", "IK_E", "nonce", "c", "K", "pk_R", "n_R", "C", "n_E", "code", "A", "signature", "notas"]) {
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

  it("el JSON guardado se recalcula con @noble y la especificacion, sin src/", () => {
    const v = vectoresGuardados as unknown as Record<string, string>;
    const h = (k: string): Uint8Array => deHex(v[k]!);
    const u8 = (t: string): Uint8Array => new TextEncoder().encode(t);
    const cat = (...p: Uint8Array[]): Uint8Array => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let n = 0; for (const x of p) { o.set(x, n); n += x.length; } return o; };
    const id = h("id_hex");
    // C = SHA-256("SyS v1 compromiso" || pk_R || n_R)
    expect(aHex(sha256(cat(u8("SyS v1 compromiso"), h("pk_R"), h("n_R"))))).toBe(v.C);
    // codigo: primeros 4 bytes de SHA-256(etiqueta || id || IK_E || pk_R || n_E || n_R), big-endian, mod 10000
    const d = sha256(cat(u8("SyS v1 codigo"), id, h("IK_E"), h("pk_R"), h("n_E"), h("n_R")));
    const n = ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) >>> 0;
    expect(String(n % 10000).padStart(4, "0")).toBe(v.code);
    // cabecera = version(1) || id || IK_E
    const cab = cat(Uint8Array.of(1), id, h("IK_E"));
    expect(aHex(cab)).toBe(v.cabecera);
    // A = cabecera || id || pk_R || SHA-256(nonce || c) || uint64_be(vence)
    const vence = new Uint8Array(8);
    new DataView(vence.buffer).setBigUint64(0, BigInt(vectoresGuardados.vence), false);
    const A = cat(cab, id, h("pk_R"), sha256(cat(h("nonce"), h("c"))), vence);
    expect(A.length).toBe(137);
    expect(aHex(A)).toBe(v.A);
    // firma Ed25519 sobre "SyS v1 aprobacion" || A
    expect(ed25519.verify(h("signature"), cat(u8("SyS v1 aprobacion"), A), h("IK_E"), { zip215: false })).toBe(true);
    expect(aHex(ed25519.getPublicKey(h("sk_E")))).toBe(v.IK_E);
    // K = HKDF-SHA256(k_enlace || k_aprob, salt = id, info = "SyS v1 secreto")
    const K = hkdf(sha256, cat(h("k_enlace"), h("k_aprob")), id, u8("SyS v1 secreto"), 32);
    expect(aHex(K)).toBe(v.K);
    // c descifra (XChaCha20-Poly1305, aad = cabecera) al texto de muestra
    const m = xchacha20poly1305(K, h("nonce"), cab).decrypt(h("c"));
    expect(new TextDecoder().decode(m)).toBe(v.secreto_texto);
    expect(v.hpke_aad).toBe(v.A);
  });
});
