// Archivos adjuntos: sobre, escalones de relleno y cifrado por trozos.
import { describe, it, expect } from "vitest";
import {
  TROZO, MAX_NOMBRE, MAX_TIPO, MAX_NOTA_SOBRE, ErrorArchivo, armarArchivo, cifrarTrozo, codificarSobre, descifrarTrozo,
  esSobre, largoTrozoCifrado, leerSobre, nombreSeguro, planDesdeCifrado, planDeTrozos, prepararArchivo, tamanoRelleno,
  trozoClaro, type PlanTrozos, type Sobre,
} from "../src/archivo.js";
import { ErrorCifrado } from "../src/errores.js";
import { azar, b64u, concatenar, descifrarConNonce, sha256, type Bytes } from "../src/primitivas.js";
import * as enlaces from "../src/enlaces.js";
import * as equipos from "../src/equipos.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const lista = (b: Bytes): number[] => Array.from(b);
const motivo = async (f: () => unknown): Promise<string | undefined> => {
  try { await f(); } catch (e) { return e instanceof ErrorArchivo ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};
const META = { nombre: "llave.pem", tipo: "application/x-pem-file", nota: "la del servidor ñ 🔑" };
const sobreDe = (cambios: Partial<Sobre> = {}): Sobre => ({ kArchivo: azar(32), hash: azar(32), tamano: 600_000, ...META, ...cambios });
const clarosDe = (datos: Bytes, plan: PlanTrozos): Bytes[] =>
  Array.from({ length: plan.trozos }, (_, i) => trozoClaro(datos, plan, i));

describe("escalones y plan de trozos", () => {
  it("escalones", () => {
    expect([1, 1024, 1025, 2048, 262144, 262145, 1048576, 1048577, 3 * 1048576].map(tamanoRelleno))
      .toEqual([1024, 1024, 2048, 2048, 262144, 524288, 1048576, 2097152, 3145728]);
    expect(() => tamanoRelleno(0)).toThrow(ErrorArchivo);
  });

  it("un tamano que no es un entero de 1 a 2^40 no tiene escalon", async () => {
    expect(await motivo(() => tamanoRelleno(0))).toBe("vacio");
    for (const t of [-1, 1.5, NaN, Infinity, 2 ** 40 + 1]) expect(await motivo(() => tamanoRelleno(t)), String(t)).toBe("tamano");
    expect(tamanoRelleno(2 ** 40)).toBe(2 ** 40);
  });

  it("plan de trozos", () => {
    expect(planDeTrozos(10)).toEqual({ relleno: 1024, trozos: 1, bytesCifrados: 1040 });
    expect(planDeTrozos(1048576)).toEqual({ relleno: 1048576, trozos: 4, bytesCifrados: 1048576 + 64 });
    expect(planDesdeCifrado(4, 1048576 + 64)).toEqual(planDeTrozos(1048576));
    expect(planDesdeCifrado(4, 1048576 + 65)).toBeNull();
    expect(planDesdeCifrado(1, 1500 + 16)).toBeNull(); // 1500 no es un escalon
  });

  it("planDesdeCifrado devuelve null, sin lanzar, con numeros que no salen de ningun archivo", () => {
    const casos: [number, number][] = [[0, 0], [1, 16], [1, 512 + 16], [-1, 1040], [1.5, 1048], [1, NaN], [NaN, 1040], [3, 1048576 + 48], [5, 1048576 + 80], [2, 1024 + 32]];
    for (const [t, b] of casos) expect(planDesdeCifrado(t, b), `${t}/${b}`).toBeNull();
  });

  it("largo de cada trozo cifrado: la suma es bytesCifrados y un indice de mas lanza", async () => {
    for (const t of [10, 5000, 262144, 262145, 1048577]) {
      const plan = planDeTrozos(t);
      const largos = Array.from({ length: plan.trozos }, (_, i) => largoTrozoCifrado(plan, i));
      expect(largos.reduce((a, b) => a + b, 0)).toBe(plan.bytesCifrados);
    }
    expect(largoTrozoCifrado(planDeTrozos(10), 0)).toBe(1040);
    expect(largoTrozoCifrado(planDeTrozos(1048576), 3)).toBe(TROZO + 16);
    for (const i of [4, -1, 0.5]) expect(await motivo(() => largoTrozoCifrado(planDeTrozos(1048576), i))).toBe("trozo");
  });

  it("trozoClaro rellena con ceros y no recorta en silencio unos datos mayores que el plan", async () => {
    const datos = azar(10);
    const claro = trozoClaro(datos, planDeTrozos(10), 0);
    expect(claro.length).toBe(1024);
    expect(lista(claro.subarray(0, 10))).toEqual(lista(datos));
    expect(claro.subarray(10).every((b) => b === 0)).toBe(true);
    expect(await motivo(() => trozoClaro(datos, planDeTrozos(10), 1))).toBe("trozo");
    expect(await motivo(() => trozoClaro(new Uint8Array(1025), planDeTrozos(10), 0))).toBe("tamano");
  });
});

describe("sobre", () => {
  it("el sobre va y vuelve, empieza por 0xFF y no acepta bytes de sobra", async () => {
    const s = sobreDe();
    const m = codificarSobre(s);
    expect(m[0]).toBe(0xff);
    expect(esSobre(m)).toBe(true);
    expect(esSobre(utf8("texto"))).toBe(false);
    expect(esSobre(new Uint8Array(0))).toBe(false);
    expect(leerSobre(m)).toEqual(s);
    expect(await motivo(() => leerSobre(concatenar(m, Uint8Array.of(0))))).toBe("sobre");
  });

  it("formato byte a byte", () => {
    const s = sobreDe({ tamano: 0x0102030405, nombre: "a.b", tipo: "t/u", nota: "ñ" });
    expect(lista(codificarSobre(s))).toEqual(lista(concatenar(
      Uint8Array.of(0xff, 1), s.kArchivo, s.hash, Uint8Array.of(0, 0, 0, 1, 2, 3, 4, 5),
      Uint8Array.of(3), utf8("a.b"), Uint8Array.of(3), utf8("t/u"), Uint8Array.of(0, 2), utf8("ñ"),
    )));
  });

  it("limites: los maximos van y vuelven, tipo y nota pueden ir vacios, y se conserva un BOM", () => {
    for (const s of [
      sobreDe({ nombre: "n".repeat(MAX_NOMBRE), tipo: "t".repeat(MAX_TIPO), nota: "x".repeat(MAX_NOTA_SOBRE), tamano: 2 ** 40 }),
      sobreDe({ nombre: "n", tipo: "", nota: "", tamano: 1 }),
      sobreDe({ nota: "\uFEFFhola" }),
    ]) expect(leerSobre(codificarSobre(s))).toEqual(s);
  });

  it("codificarSobre rechaza cada campo fuera de rango (en bytes, no en caracteres)", async () => {
    const casos: [Partial<Sobre>, string][] = [
      [{ nombre: "" }, "nombre"], [{ nombre: "ñ".repeat(128) }, "nombre"], [{ tipo: "t".repeat(128) }, "tipo"],
      [{ nota: "x".repeat(4097) }, "nota"], [{ tamano: 0 }, "vacio"], [{ tamano: 2 ** 40 + 1 }, "tamano"],
      [{ kArchivo: azar(31) }, "sobre"], [{ hash: azar(33) }, "sobre"],
    ];
    for (const [c, m] of casos) expect(await motivo(() => codificarSobre(sobreDe(c))), m).toBe(m);
  });

  it("leerSobre rechaza version, tamano, largos, UTF-8 invalido y cualquier corte", async () => {
    const m = codificarSobre(sobreDe({ nombre: "abc", tipo: "", nota: "" }));
    const con = (pos: number, ...v: number[]): Bytes => { const x = m.slice(); x.set(v, pos); return x; };
    const cola = (...v: number[]): Bytes => concatenar(m.subarray(0, 74), Uint8Array.from(v));
    const casos: Record<string, Bytes> = {
      marca: con(0, 0xfe), version: con(1, 2), "tamano 0": con(66, 0, 0, 0, 0, 0, 0, 0, 0),
      "tamano 2^40+1": con(66, 0, 0, 1, 0, 0, 0, 0, 1), "tamano 2^64-1": con(66, ...new Array<number>(8).fill(255)),
      "nombre vacio": cola(0, 0, 0, 0), "nombre utf8": con(75, 0xff),
      "tipo de 128": cola(1, 97, 128, ...new Array<number>(128).fill(97), 0, 0),
      "nota de 4097": cola(1, 97, 0, 0x10, 0x01, ...new Array<number>(4097).fill(97)),
    };
    for (const [n, x] of Object.entries(casos)) expect(await motivo(() => leerSobre(x)), n).toBe("sobre");
    for (let n = 0; n < m.length; n++) expect(await motivo(() => leerSobre(m.subarray(0, n))), `corte ${n}`).toBe("sobre");
  });
});

describe("cifrado por trozos", () => {
  const id = b64u(azar(16));
  const k = azar(32);

  it("ida y vuelta de un archivo de 600 000 bytes: prepararArchivo, cifrar cada trozo, descifrar, armarArchivo devuelve los mismos bytes", async () => {
    const datos = azar(600_000);
    const { sobre, plan } = await prepararArchivo(datos, META);
    expect(plan).toEqual(planDeTrozos(600_000));
    expect(sobre).toMatchObject({ tamano: 600_000, ...META });
    expect(lista(sobre.hash)).toEqual(lista(sha256(datos)));
    const recibido = leerSobre(codificarSobre(sobre));
    const claros = clarosDe(datos, plan).map((claro, i) => {
      const c = cifrarTrozo(sobre.kArchivo, id, i, plan.trozos, claro);
      expect(c.length).toBe(largoTrozoCifrado(plan, i));
      return descifrarTrozo(recibido.kArchivo, id, i, plan.trozos, c);
    });
    const vuelta = await armarArchivo(recibido, claros);
    expect(vuelta.length).toBe(datos.length);
    expect(lista(sha256(vuelta))).toEqual(lista(sha256(datos)));
  });

  it("ida y vuelta en los bordes de un escalon", async () => {
    for (const n of [1, 1024, 1025, TROZO, TROZO + 1]) {
      const datos = azar(n);
      const { sobre, plan } = await prepararArchivo(datos, META);
      const vuelta = await armarArchivo(sobre, clarosDe(datos, plan));
      expect(vuelta.length).toBe(n);
      expect(lista(sha256(vuelta))).toEqual(lista(sha256(datos)));
    }
  });

  it("nonce = 19 ceros || uint32(indice) || ultimo, aad = etiqueta || id; volver a cifrar da los mismos bytes", () => {
    const claro = azar(100);
    const aad = concatenar(utf8("SyS v1 archivo"), Uint8Array.from(atob(id.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    const nonce = (...fin: number[]): Bytes => { const n = new Uint8Array(24); n.set(fin, 19); return n; };
    const medio = cifrarTrozo(k, id, 0x0102, 0x0104, claro);
    expect(lista(descifrarConNonce(k, nonce(0, 0, 1, 2, 0), medio, aad))).toEqual(lista(claro));
    const ultimo = cifrarTrozo(k, id, 0x0103, 0x0104, claro);
    expect(lista(descifrarConNonce(k, nonce(0, 0, 1, 3, 1), ultimo, aad))).toEqual(lista(claro));
    expect(lista(cifrarTrozo(k, id, 0x0102, 0x0104, claro))).toEqual(lista(medio));
  });

  it("no abre un trozo reordenado, repetido, de otro id, con otra llave, alterado ni un final cortado", () => {
    const c = [0, 1, 2].map((i) => cifrarTrozo(k, id, i, 3, Uint8Array.of(i, i, i)));
    expect(lista(descifrarTrozo(k, id, 1, 3, c[1]!))).toEqual([1, 1, 1]);
    const alterado = c[1]!.slice();
    alterado[0]! ^= 1;
    const casos: Record<string, () => Bytes> = {
      "trozo 0 como trozo 1": () => descifrarTrozo(k, id, 1, 3, c[0]!),
      "el trozo 1 otra vez, como trozo 2": () => descifrarTrozo(k, id, 2, 3, c[1]!),
      "otro id": () => descifrarTrozo(k, b64u(azar(16)), 1, 3, c[1]!),
      "penultimo como ultimo (final cortado)": () => descifrarTrozo(k, id, 1, 2, c[1]!),
      "ultimo como intermedio (final alargado)": () => descifrarTrozo(k, id, 2, 4, c[2]!),
      "otra llave": () => descifrarTrozo(azar(32), id, 1, 3, c[1]!),
      alterado: () => descifrarTrozo(k, id, 1, 3, alterado),
      vacio: () => descifrarTrozo(k, id, 1, 3, new Uint8Array(0)),
    };
    for (const [n, f] of Object.entries(casos)) expect(f, n).toThrow(ErrorCifrado);
  });

  it("indice o total fuera de rango: ErrorArchivo('trozo') al cifrar y al descifrar", async () => {
    for (const [i, t] of [[1, 1], [2, 1], [-1, 1], [0.5, 1], [0, 0], [0, 2 ** 32], [0, 1.5]] as const) {
      expect(await motivo(() => cifrarTrozo(k, id, i, t, azar(8))), `${i}/${t}`).toBe("trozo");
      expect(await motivo(() => descifrarTrozo(k, id, i, t, azar(24))), `${i}/${t}`).toBe("trozo");
    }
    expect(() => cifrarTrozo(k, id, 2 ** 32 - 2, 2 ** 32 - 1, azar(8))).not.toThrow();
  });
});

describe("prepararArchivo y armarArchivo: casos malos", () => {
  it("prepararArchivo rechaza un archivo vacio y unos metadatos fuera de rango; la llave es nueva cada vez", async () => {
    expect(await motivo(() => prepararArchivo(new Uint8Array(0), META))).toBe("vacio");
    expect(await motivo(() => prepararArchivo(azar(5), { ...META, nombre: "" }))).toBe("nombre");
    expect(await motivo(() => prepararArchivo(azar(5), { ...META, tipo: "t".repeat(128) }))).toBe("tipo");
    expect(await motivo(() => prepararArchivo(azar(5), { ...META, nota: "x".repeat(4097) }))).toBe("nota");
    const datos = azar(5);
    const a = await prepararArchivo(datos, META);
    const b = await prepararArchivo(datos, META);
    expect(a.sobre.kArchivo.length).toBe(32);
    expect(lista(a.sobre.kArchivo)).not.toEqual(lista(b.sobre.kArchivo));
  });

  it("armarArchivo comprueba el relleno, el hash, el tamano y el numero de trozos", async () => {
    const datos = azar(600_000);
    const { sobre, plan } = await prepararArchivo(datos, META);
    const claros = clarosDe(datos, plan);

    // Relleno distinto de cero: justo tras el final, en el ultimo byte y en un trozo que es todo relleno.
    for (const [t, pos] of [[2, 600_000 - 2 * TROZO], [3, 0], [3, TROZO - 1]] as const) {
      const sucios = claros.map((c) => c.slice());
      sucios[t]![pos] = 1;
      expect(await motivo(() => armarArchivo(sobre, sucios)), `${t}:${pos}`).toBe("relleno");
    }
    const hash = sobre.hash.slice();
    hash[0]! ^= 1;
    expect(await motivo(() => armarArchivo({ ...sobre, hash }, claros))).toBe("hash");
    const cambiado = claros.map((c) => c.slice());
    cambiado[0]![0]! ^= 1;
    expect(await motivo(() => armarArchivo(sobre, cambiado))).toBe("hash");

    expect(await motivo(() => armarArchivo(sobre, claros.slice(0, 3)))).toBe("trozo");
    expect(await motivo(() => armarArchivo(sobre, [...claros, claros[3]!]))).toBe("trozo");
    expect(await motivo(() => armarArchivo(sobre, []))).toBe("trozo");
    expect(await motivo(() => armarArchivo(sobre, [...claros.slice(0, 3), claros[3]!.subarray(1)]))).toBe("tamano");
  });

  it("tamano del sobre mayor que el relleno recibido", async () => {
    const datos = azar(10);
    const { sobre, plan } = await prepararArchivo(datos, META);
    expect(await motivo(() => armarArchivo({ ...sobre, tamano: 1025 }, clarosDe(datos, plan)))).toBe("tamano");
  });
});

describe("nombreSeguro", () => {
  it.each([
    ["../../etc/passwd", "passwd"],
    ["C:\\Users\\x\\llave.pem", "llave.pem"],
    ["a\u202Eexe.txt", "aexe.txt"],
    ["...", "archivo"],
    ["CON.txt", "archivo"],
    ["", "archivo"],
    ["carpeta/", "archivo"],
    ["nul", "archivo"],
    ["lpt9.tar.gz", "archivo"],
    ["CON .txt", "archivo"],
    ["CONTRATO.txt", "CONTRATO.txt"],
    [" .oculto. ", "oculto"],
    ["a<b>c:d\"e|f?g*h\n\u0000.txt", "abcdefgh.txt"],
    ["a\u2028b\u2029c.txt", "abc.txt"],
    ["informe an\u0303o.pdf", "informe a\u00F1o.pdf"],
  ])("%j -> %j", (entrada, salida) => {
    expect(nombreSeguro(entrada)).toBe(salida);
  });

  it("recorta a 200 caracteres y conserva la extension", () => {
    const n = nombreSeguro("a".repeat(300) + ".pem");
    expect(n.length).toBe(200);
    expect(n.endsWith("a.pem")).toBe(true);
    expect(nombreSeguro("a".repeat(300))).toBe("a".repeat(200));
    // Mas de 16 caracteres tras el punto no es una extension.
    expect(nombreSeguro("b".repeat(190) + "." + "x".repeat(17))).toBe("b".repeat(190) + "." + "x".repeat(9));
    // Ni un punto al final tras recortar, ni medio emoji.
    expect(nombreSeguro("c".repeat(199) + "." + "x".repeat(17))).toBe("c".repeat(199));
    expect(Array.from(nombreSeguro("🔑".repeat(201)))).toEqual(new Array<string>(200).fill("🔑"));
  });
});

it("todo sale por la entrada de enlaces, y abrirAprobadaBytes tambien por la de equipos", () => {
  for (const n of [
    "TROZO", "MAX_NOMBRE", "MAX_TIPO", "MAX_NOTA_SOBRE", "ErrorArchivo", "esSobre", "codificarSobre", "leerSobre", "tamanoRelleno",
    "planDeTrozos", "largoTrozoCifrado", "planDesdeCifrado", "cifrarTrozo", "descifrarTrozo", "trozoClaro", "prepararArchivo",
    "armarArchivo", "nombreSeguro", "crearInvitacionBytes", "abrirAprobadaBytes",
  ]) expect(enlaces, n).toHaveProperty(n);
  expect(equipos.abrirAprobadaBytes).toBe(enlaces.abrirAprobadaBytes);
});
