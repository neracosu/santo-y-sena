// Nomina del equipo (fase 3): formato canonico, firma del administrador, cadena y nombres cifrados.
import { describe, it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  abrirNombre, buscarMiembro, cifrarNombre, eslabonNomina, firmarNomina, leerNomina, nominaInicial, nominaSiguiente,
  verificarCadena, verificarNominaInicial, verificarNominaSiguiente,
  ETIQUETA_ESLABON, ETIQUETA_NOMINA, LARGO_MIEMBRO, LARGO_NOMBRE_CIFRADO, MAX_NOMBRE,
  type Miembro, type Rol,
} from "../src/nomina.js";
import { ErrorEquipo } from "../src/errores-equipos.js";
import { azar, concatenar, firmaNueva, hpkeNuevo, type Bytes } from "../src/primitivas.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const motivo = (f: () => unknown): string | undefined => {
  try { f(); } catch (e) { return e instanceof ErrorEquipo ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};

interface Persona { firma: { publica: Bytes; privada: Bytes }; hpke: Bytes; nombre: string }
async function persona(nombre: string): Promise<Persona> {
  return { firma: firmaNueva(), hpke: (await hpkeNuevo()).publica, nombre };
}
function miembro(kEquipo: Bytes, equipo: Bytes, p: Persona, rol: Rol): Miembro {
  return { ik: p.firma.publica, hpke: p.hpke, rol, nombreCifrado: cifrarNombre(kEquipo, equipo, p.firma.publica, p.nombre) };
}
async function equipoDeTres() {
  const equipo = azar(16);
  const kEquipo = azar(32);
  const ana = await persona("Ana");
  const beto = await persona("Beto");
  const caro = await persona("Carolina Pérez");
  const m = (p: Persona, rol: Rol) => miembro(kEquipo, equipo, p, rol);
  const n1 = nominaInicial({ equipo, admin: ana.firma, miembros: [m(ana, "admin")] });
  const n2 = nominaSiguiente({ anterior: n1, admin: ana.firma, miembros: [m(ana, "admin"), m(beto, "miembro")] });
  const n3 = nominaSiguiente({ anterior: n2, admin: ana.firma, miembros: [m(ana, "admin"), m(beto, "admin"), m(caro, "miembro")] });
  return { equipo, kEquipo, ana, beto, caro, m, n1, n2, n3 };
}

describe("nomina: formato canonico", () => {
  it("el documento es cuerpo || firma con los largos fijos de la especificacion", async () => {
    const { n1, n3, equipo, ana } = await equipoDeTres();
    const cabeza = 1 + 16 + 8 + 32 + 32 + 2;
    expect(LARGO_NOMBRE_CIFRADO).toBe(24 + 1 + MAX_NOMBRE + 16);
    expect(LARGO_MIEMBRO).toBe(32 + 32 + 1 + LARGO_NOMBRE_CIFRADO);
    expect(n1.length).toBe(cabeza + LARGO_MIEMBRO + 64);
    expect(n3.length).toBe(cabeza + 3 * LARGO_MIEMBRO + 64);
    expect(n1[0]).toBe(1);
    expect(Array.from(n1.subarray(1, 17))).toEqual(Array.from(equipo));
    expect(Array.from(n1.subarray(17, 25))).toEqual([0, 0, 0, 0, 0, 0, 0, 1]); // serie 1, uint64_be
    expect(n1.subarray(25, 57).every((b) => b === 0)).toBe(true); // sin anterior
    expect(Array.from(n1.subarray(57, 89))).toEqual(Array.from(ana.firma.publica)); // firmante
    expect(Array.from(n1.subarray(89, 91))).toEqual([0, 1]);
  });

  it("la firma es Ed25519 sobre etiqueta || cuerpo y el eslabon es SHA-256(etiqueta || documento)", async () => {
    const { n1, n2, ana } = await equipoDeTres();
    const cuerpo = n1.subarray(0, n1.length - 64);
    const firma = n1.subarray(n1.length - 64);
    expect(ETIQUETA_NOMINA).toBe("SyS v1 nomina");
    expect(ETIQUETA_ESLABON).toBe("SyS v1 eslabon");
    expect(ed25519.verify(firma, concatenar(utf8("SyS v1 nomina"), cuerpo), ana.firma.publica, { zip215: false })).toBe(true);
    const esl = sha256(concatenar(utf8("SyS v1 eslabon"), n1));
    expect(Array.from(eslabonNomina(n1))).toEqual(Array.from(esl));
    expect(Array.from(leerNomina(n2).anterior)).toEqual(Array.from(esl));
    expect(leerNomina(n2).serie).toBe(2);
  });

  it("los miembros salen ordenados por ik sin importar el orden de entrada, y leer devuelve lo firmado", async () => {
    const { equipo, ana, beto, caro, m } = await equipoDeTres();
    const lista = [m(caro, "miembro"), m(ana, "admin"), m(beto, "miembro")];
    const a = leerNomina(nominaInicial({ equipo, admin: ana.firma, miembros: lista }));
    const b = leerNomina(nominaInicial({ equipo, admin: ana.firma, miembros: [...lista].reverse() }));
    const hex = (x: Bytes) => Array.from(x, (v) => v.toString(16).padStart(2, "0")).join("");
    const iks = a.miembros.map((x) => hex(x.ik));
    expect(iks).toEqual([...iks].sort());
    expect(b.miembros.map((x) => hex(x.ik))).toEqual(iks);
    expect(a.miembros.length).toBe(3);
    expect(buscarMiembro(a, ana.firma.publica)?.rol).toBe("admin");
    expect(buscarMiembro(a, beto.firma.publica)?.rol).toBe("miembro");
    expect(Array.from(buscarMiembro(a, beto.firma.publica)!.hpke)).toEqual(Array.from(beto.hpke));
    expect(buscarMiembro(a, azar(32))).toBeNull();
  });

  it("firmar la misma nomina dos veces da los mismos bytes (determinista)", async () => {
    const { equipo, ana, m } = await equipoDeTres();
    const miembros = [m(ana, "admin")];
    const x = nominaInicial({ equipo, admin: ana.firma, miembros });
    const y = nominaInicial({ equipo, admin: ana.firma, miembros });
    expect(Array.from(x)).toEqual(Array.from(y));
  });
});

describe("nomina: rechazos al crear", () => {
  it("miembro duplicado, equipo sin admin, lista vacia, rol desconocido y largos malos", async () => {
    const { equipo, ana, beto, m } = await equipoDeTres();
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [m(ana, "admin"), m(ana, "miembro")] }))).toBe("nomina:duplicado");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [m(ana, "miembro"), m(beto, "miembro")] }))).toBe("nomina:sin-admin");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [] }))).toBe("nomina:sin-admin");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [{ ...m(ana, "admin"), rol: "jefe" as Rol }] }))).toBe("nomina:rol");
    expect(motivo(() => nominaInicial({ equipo: azar(15), admin: ana.firma, miembros: [m(ana, "admin")] }))).toBe("nomina:forma");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [{ ...m(ana, "admin"), hpke: azar(31) }] }))).toBe("nomina:forma");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [{ ...m(ana, "admin"), nombreCifrado: azar(40) }] }))).toBe("nomina:forma");
  });

  it("la primera nomina exige que quien firma sea admin en ella", async () => {
    const { equipo, ana, beto, m } = await equipoDeTres();
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [m(beto, "admin")] }))).toBe("nomina:firmante");
    expect(motivo(() => nominaInicial({ equipo, admin: ana.firma, miembros: [m(ana, "miembro"), m(beto, "admin")] }))).toBe("nomina:firmante");
  });

  it("la siguiente exige que quien firma sea admin en la ANTERIOR", async () => {
    const { n2, n3, ana, beto, caro, m } = await equipoDeTres();
    // beto es miembro (no admin) en n2: no puede firmar la que sigue a n2
    expect(motivo(() => nominaSiguiente({ anterior: n2, admin: beto.firma, miembros: [m(beto, "admin")] }))).toBe("nomina:firmante");
    // caro no esta en n2
    expect(motivo(() => nominaSiguiente({ anterior: n2, admin: caro.firma, miembros: [m(caro, "admin")] }))).toBe("nomina:firmante");
    // beto ya es admin en n3: puede firmar la 4 y sacar a ana
    const n4 = nominaSiguiente({ anterior: n3, admin: beto.firma, miembros: [m(beto, "admin"), m(caro, "miembro")] });
    expect(leerNomina(n4).serie).toBe(4);
    expect(buscarMiembro(leerNomina(n4), ana.firma.publica)).toBeNull();
  });
});

describe("nomina: verificacion de la cadena desde la llave fijada", () => {
  it("acepta la cadena completa y devuelve la ultima", async () => {
    const { equipo, ana, beto, caro, n1, n2, n3 } = await equipoDeTres();
    const ancla = { equipo, llaveAdmin: ana.firma.publica };
    expect(verificarNominaInicial(n1, ancla).serie).toBe(1);
    expect(verificarNominaSiguiente(n1, n2).serie).toBe(2);
    const ultima = verificarCadena([n1, n2, n3], ancla);
    expect(ultima.serie).toBe(3);
    expect(ultima.miembros.length).toBe(3);
    expect(buscarMiembro(ultima, beto.firma.publica)?.rol).toBe("admin");
    expect(buscarMiembro(ultima, caro.firma.publica)?.rol).toBe("miembro");
    expect(Array.from(ultima.eslabon)).toEqual(Array.from(eslabonNomina(n3)));
  });

  it("cambio de administradores: la firma vale si quien firma era admin en la anterior, aunque ya no este", async () => {
    const { equipo, ana, beto, caro, m, n1, n2, n3 } = await equipoDeTres();
    const ancla = { equipo, llaveAdmin: ana.firma.publica };
    // beto (admin desde n3) saca a ana; despues caro pasa a admin y saca a beto
    const n4 = nominaSiguiente({ anterior: n3, admin: beto.firma, miembros: [m(beto, "admin"), m(caro, "admin")] });
    const n5 = nominaSiguiente({ anterior: n4, admin: caro.firma, miembros: [m(caro, "admin")] });
    expect(verificarCadena([n1, n2, n3, n4, n5], ancla).serie).toBe(5);
    // ana ya no es admin en n4: una nomina 5 firmada por ella se rechaza
    const cuerpoMalo = firmarNomina(
      { equipo, serie: 5, anterior: eslabonNomina(n4), miembros: [m(ana, "admin")] }, ana.firma,
    );
    expect(motivo(() => verificarNominaSiguiente(n4, cuerpoMalo))).toBe("nomina:firmante");
    expect(motivo(() => verificarCadena([n1, n2, n3, n4, cuerpoMalo], ancla))).toBe("nomina:firmante");
  });

  it("rechaza la primera si no la firma la llave fijada o es de otro equipo o no es la serie 1", async () => {
    const { equipo, ana, beto, m, n1, n2 } = await equipoDeTres();
    expect(motivo(() => verificarNominaInicial(n1, { equipo, llaveAdmin: beto.firma.publica }))).toBe("nomina:firmante");
    expect(motivo(() => verificarNominaInicial(n1, { equipo: azar(16), llaveAdmin: ana.firma.publica }))).toBe("nomina:equipo");
    expect(motivo(() => verificarNominaInicial(n2, { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:serie");
    // S inventa un equipo con su propia llave: no encadena con la fijada
    const falsa = nominaInicial({ equipo, admin: beto.firma, miembros: [m(beto, "admin")] });
    expect(motivo(() => verificarNominaInicial(falsa, { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:firmante");
    // serie 1 con `anterior` distinto de cero
    const conAnterior = firmarNomina({ equipo, serie: 1, anterior: azar(32), miembros: [m(ana, "admin")] }, ana.firma);
    expect(motivo(() => verificarNominaInicial(conAnterior, { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:eslabon");
    expect(motivo(() => verificarCadena([], { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:forma");
  });

  it("rechaza la serie que no sube, la que salta y la repetida", async () => {
    const { equipo, ana, m, n1, n2, n3 } = await equipoDeTres();
    const lista = [m(ana, "admin")];
    const con = (serie: number, anterior: Bytes) => firmarNomina({ equipo, serie, anterior, miembros: lista }, ana.firma);
    expect(motivo(() => verificarNominaSiguiente(n2, con(2, eslabonNomina(n2))))).toBe("nomina:serie"); // no sube
    expect(motivo(() => verificarNominaSiguiente(n2, con(1, eslabonNomina(n2))))).toBe("nomina:serie"); // baja
    expect(motivo(() => verificarNominaSiguiente(n2, con(4, eslabonNomina(n2))))).toBe("nomina:serie"); // salta
    expect(motivo(() => verificarNominaSiguiente(n2, n2))).toBe("nomina:serie");
    expect(motivo(() => verificarNominaSiguiente(n3, n2))).toBe("nomina:serie"); // retroceso
    expect(motivo(() => verificarCadena([n1, n3], { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:serie");
  });

  it("rechaza el hash que no encadena", async () => {
    const { equipo, ana, m, n1, n2 } = await equipoDeTres();
    const lista = [m(ana, "admin")];
    // serie correcta, pero `anterior` es el eslabon de otra nomina
    const otra = firmarNomina({ equipo, serie: 3, anterior: eslabonNomina(n1), miembros: lista }, ana.firma);
    expect(motivo(() => verificarNominaSiguiente(n2, otra))).toBe("nomina:eslabon");
    const ceros = firmarNomina({ equipo, serie: 3, anterior: new Uint8Array(32), miembros: lista }, ana.firma);
    expect(motivo(() => verificarNominaSiguiente(n2, ceros))).toBe("nomina:eslabon");
  });

  it("rechaza la siguiente de otro equipo", async () => {
    const { ana, m, n2 } = await equipoDeTres();
    const otra = firmarNomina({ equipo: azar(16), serie: 3, anterior: eslabonNomina(n2), miembros: [m(ana, "admin")] }, ana.firma);
    expect(motivo(() => verificarNominaSiguiente(n2, otra))).toBe("nomina:equipo");
  });

  it("rechaza la firma mala: cualquier bit cambiado en el cuerpo o en la firma", async () => {
    const { equipo, ana, n1, n2 } = await equipoDeTres();
    const ancla = { equipo, llaveAdmin: ana.firma.publica };
    for (const pos of [n1.length - 1, n1.length - 64, 100, 200]) {
      const mala = n1.slice();
      mala[pos]! ^= 1;
      expect(motivo(() => verificarNominaInicial(mala, ancla)), `pos ${pos}`).toBe("nomina:firma");
    }
    const mala2 = n2.slice();
    mala2[n2.length - 3]! ^= 0x40;
    expect(motivo(() => verificarNominaSiguiente(n1, mala2))).toBe("nomina:firma");
  });

  it("un miembro que S agrega a mano rompe la firma; S no puede inventar miembros", async () => {
    const { equipo, kEquipo, ana, n1 } = await equipoDeTres();
    const intruso = await persona("Intruso");
    const extra = miembro(kEquipo, equipo, intruso, "admin");
    const cuerpo = n1.slice(0, n1.length - 64);
    cuerpo[90] = 2; // n = 2
    const fila = concatenar(extra.ik, extra.hpke, Uint8Array.of(1), extra.nombreCifrado);
    // se arma ordenado para que solo falle la firma
    const filaAna = cuerpo.slice(91);
    const menor = extra.ik.some((v, i) => v !== ana.firma.publica[i]) && compara(extra.ik, ana.firma.publica) < 0;
    const filas = menor ? concatenar(fila, filaAna) : concatenar(filaAna, fila);
    const doc = concatenar(cuerpo.slice(0, 91), filas, n1.slice(n1.length - 64));
    expect(motivo(() => verificarNominaInicial(doc, { equipo, llaveAdmin: ana.firma.publica }))).toBe("nomina:firma");
  });
});

function compara(a: Bytes, b: Bytes): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

describe("nomina: lectura estricta de documentos firmados validamente pero mal formados", () => {
  // Un admin malicioso (o un cliente con errores) puede firmar cualquier cosa: el lector no se fia de la firma.
  async function crudo(armar: (x: Awaited<ReturnType<typeof equipoDeTres>>) => Bytes) {
    const e = await equipoDeTres();
    const cuerpo = armar(e);
    const firma = ed25519.sign(concatenar(utf8("SyS v1 nomina"), cuerpo), e.ana.firma.privada);
    return { ...e, doc: concatenar(cuerpo, firma) };
  }
  const fila = (x: Miembro, rol: number) => concatenar(x.ik, x.hpke, Uint8Array.of(rol), x.nombreCifrado);
  const cabeza = (equipo: Bytes, firmante: Bytes, n: number, version = 1) =>
    concatenar(Uint8Array.of(version), equipo, Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1), new Uint8Array(32), firmante, Uint8Array.of(n >> 8, n & 255));

  it("miembro duplicado y orden no canonico", async () => {
    const dup = await crudo((e) => concatenar(cabeza(e.equipo, e.ana.firma.publica, 2), fila(e.m(e.ana, "admin"), 1), fila(e.m(e.ana, "admin"), 1)));
    expect(motivo(() => verificarNominaInicial(dup.doc, { equipo: dup.equipo, llaveAdmin: dup.ana.firma.publica }))).toBe("nomina:duplicado");
    const des = await crudo((e) => {
      const [x, y] = [e.m(e.ana, "admin"), e.m(e.beto, "miembro")].sort((p, q) => compara(q.ik, p.ik)) as [Miembro, Miembro];
      return concatenar(cabeza(e.equipo, e.ana.firma.publica, 2), fila(x, x.rol === "admin" ? 1 : 2), fila(y, y.rol === "admin" ? 1 : 2));
    });
    expect(motivo(() => leerNomina(des.doc))).toBe("nomina:orden");
  });

  it("equipo sin admin, rol desconocido, version desconocida", async () => {
    const sin = await crudo((e) => concatenar(cabeza(e.equipo, e.ana.firma.publica, 1), fila(e.m(e.ana, "miembro"), 2)));
    expect(motivo(() => leerNomina(sin.doc))).toBe("nomina:sin-admin");
    const vacia = await crudo((e) => cabeza(e.equipo, e.ana.firma.publica, 0));
    expect(motivo(() => leerNomina(vacia.doc))).toBe("nomina:sin-admin");
    const rol = await crudo((e) => concatenar(cabeza(e.equipo, e.ana.firma.publica, 1), fila(e.m(e.ana, "admin"), 3)));
    expect(motivo(() => leerNomina(rol.doc))).toBe("nomina:rol");
    const rol0 = await crudo((e) => concatenar(cabeza(e.equipo, e.ana.firma.publica, 1), fila(e.m(e.ana, "admin"), 0)));
    expect(motivo(() => leerNomina(rol0.doc))).toBe("nomina:rol");
    const ver = await crudo((e) => concatenar(cabeza(e.equipo, e.ana.firma.publica, 1, 2), fila(e.m(e.ana, "admin"), 1)));
    expect(motivo(() => leerNomina(ver.doc))).toBe("nomina:version");
  });

  it("bytes de mas, bytes de menos y cuenta que no cuadra", async () => {
    const { n1, n3 } = await equipoDeTres();
    expect(motivo(() => leerNomina(concatenar(n1, Uint8Array.of(0))))).toBe("nomina:forma");
    expect(motivo(() => leerNomina(n1.slice(0, n1.length - 1)))).toBe("nomina:forma");
    expect(motivo(() => leerNomina(new Uint8Array(0)))).toBe("nomina:forma");
    expect(motivo(() => leerNomina(n1.slice(0, 50)))).toBe("nomina:forma");
    const cuenta = n3.slice();
    cuenta[90] = 2; // dice 2 y trae 3
    expect(motivo(() => leerNomina(cuenta))).toBe("nomina:forma");
  });

  it("serie 0 o fuera del rango seguro", async () => {
    const e = await equipoDeTres();
    const con = (serie: number[]) => {
      const cuerpo = concatenar(
        Uint8Array.of(1), e.equipo, Uint8Array.from(serie), new Uint8Array(32), e.ana.firma.publica, Uint8Array.of(0, 1),
        fila(e.m(e.ana, "admin"), 1),
      );
      return concatenar(cuerpo, ed25519.sign(concatenar(utf8("SyS v1 nomina"), cuerpo), e.ana.firma.privada));
    };
    expect(motivo(() => leerNomina(con([0, 0, 0, 0, 0, 0, 0, 0])))).toBe("nomina:serie");
    expect(motivo(() => leerNomina(con([0, 0x20, 0, 0, 0, 0, 0, 0])))).toBe("nomina:serie"); // 2^53
    expect(leerNomina(con([0, 0x1f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])).serie).toBe(Number.MAX_SAFE_INTEGER);
    expect(motivo(() => firmarNomina({ equipo: e.equipo, serie: 0, anterior: new Uint8Array(32), miembros: [e.m(e.ana, "admin")] }, e.ana.firma))).toBe("nomina:serie");
    expect(motivo(() => firmarNomina({ equipo: e.equipo, serie: 1.5, anterior: new Uint8Array(32), miembros: [e.m(e.ana, "admin")] }, e.ana.firma))).toBe("nomina:serie");
  });
});

describe("nomina: nombres cifrados con la llave del equipo", () => {
  it("ida y vuelta, con largo fijo que no revela el largo del nombre", async () => {
    const { equipo, kEquipo, ana, caro, n3 } = await equipoDeTres();
    const n = leerNomina(n3);
    expect(abrirNombre(kEquipo, equipo, buscarMiembro(n, ana.firma.publica)!)).toBe("Ana");
    expect(abrirNombre(kEquipo, equipo, buscarMiembro(n, caro.firma.publica)!)).toBe("Carolina Pérez");
    const corto = cifrarNombre(kEquipo, equipo, ana.firma.publica, "A");
    const largo = cifrarNombre(kEquipo, equipo, ana.firma.publica, "ñ".repeat(32)); // 64 bytes
    expect(corto.length).toBe(LARGO_NOMBRE_CIFRADO);
    expect(largo.length).toBe(LARGO_NOMBRE_CIFRADO);
    expect(abrirNombre(kEquipo, equipo, { ik: ana.firma.publica, nombreCifrado: largo })).toBe("ñ".repeat(32));
  });

  it("rechaza nombre vacio o de mas de 64 bytes", async () => {
    const { equipo, kEquipo, ana } = await equipoDeTres();
    expect(motivo(() => cifrarNombre(kEquipo, equipo, ana.firma.publica, ""))).toBe("nombre:largo");
    expect(motivo(() => cifrarNombre(kEquipo, equipo, ana.firma.publica, "a".repeat(65)))).toBe("nombre:largo");
    expect(motivo(() => cifrarNombre(kEquipo, equipo, ana.firma.publica, "ñ".repeat(33)))).toBe("nombre:largo");
    expect(motivo(() => cifrarNombre(azar(31), equipo, ana.firma.publica, "Ana"))).toBe("nombre:llave");
  });

  it("no abre con otra llave, ni el nombre de otro miembro, ni el de otro equipo", async () => {
    const { equipo, kEquipo, ana, beto } = await equipoDeTres();
    const c = cifrarNombre(kEquipo, equipo, ana.firma.publica, "Ana");
    expect(motivo(() => abrirNombre(azar(32), equipo, { ik: ana.firma.publica, nombreCifrado: c }))).toBe("nombre:descifrado");
    expect(motivo(() => abrirNombre(kEquipo, equipo, { ik: beto.firma.publica, nombreCifrado: c }))).toBe("nombre:descifrado");
    expect(motivo(() => abrirNombre(kEquipo, azar(16), { ik: ana.firma.publica, nombreCifrado: c }))).toBe("nombre:descifrado");
    const tocado = c.slice();
    tocado[30]! ^= 1;
    expect(motivo(() => abrirNombre(kEquipo, equipo, { ik: ana.firma.publica, nombreCifrado: tocado }))).toBe("nombre:descifrado");
  });

  it("S no ve los nombres: el texto no aparece en el documento", async () => {
    const { n3 } = await equipoDeTres();
    const texto = new TextDecoder("latin1").decode(n3);
    expect(texto.includes("Carolina")).toBe(false);
    expect(texto.includes("Beto")).toBe(false);
  });
});
