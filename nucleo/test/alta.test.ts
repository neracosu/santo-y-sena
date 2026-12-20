// Alta firmada de un miembro (fase 3): el candidato firma {equipo, ik, hpke, nombre_cifrado} con su ik.
import { describe, it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  codificarInvitacionEquipo, ETIQUETA_ALTA, LARGO_ALTA, firmarAlta, leerAlta, leerInvitacionEquipo, miembroDeAlta, verificarAlta,
} from "../src/alta.js";
import { ErrorEquipo } from "../src/errores-equipos.js";
import { abrirNombre, cifrarNombre, nominaInicial, leerNomina } from "../src/nomina.js";
import { azar, b64u, concatenar, firmaNueva, type Bytes } from "../src/primitivas.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const motivo = (f: () => unknown): string | undefined => {
  try { f(); } catch (e) { return e instanceof ErrorEquipo ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};

function montar() {
  const equipo = azar(16);
  const kEquipo = azar(32);
  const candidato = firmaNueva();
  const hpke = azar(32);
  const nombreCifrado = cifrarNombre(kEquipo, equipo, candidato.publica, "Ana");
  const alta = firmarAlta({ equipo, hpke, nombreCifrado }, candidato);
  return { equipo, kEquipo, candidato, hpke, nombreCifrado, alta };
}

describe("alta de un miembro", () => {
  it("mide 250 bytes: version, equipo, ik, hpke, nombre cifrado y la firma del candidato sobre etiqueta || cuerpo", () => {
    const { equipo, candidato, hpke, nombreCifrado, alta } = montar();
    expect(ETIQUETA_ALTA).toBe("SyS v1 alta-equipo");
    expect(LARGO_ALTA).toBe(250);
    expect(alta.length).toBe(250);
    expect(alta[0]).toBe(1);
    expect(Array.from(alta.subarray(1, 17))).toEqual(Array.from(equipo));
    expect(Array.from(alta.subarray(17, 49))).toEqual(Array.from(candidato.publica));
    expect(Array.from(alta.subarray(49, 81))).toEqual(Array.from(hpke));
    expect(Array.from(alta.subarray(81, 186))).toEqual(Array.from(nombreCifrado));
    const cuerpo = alta.subarray(0, 186);
    expect(ed25519.verify(alta.subarray(186), concatenar(utf8("SyS v1 alta-equipo"), cuerpo), candidato.publica, { zip215: false })).toBe(true);
  });

  it("verificar devuelve los campos y el admin la incorpora a la nomina con el nombre que el candidato cifro", () => {
    const { equipo, kEquipo, candidato, hpke, alta } = montar();
    const a = verificarAlta(alta, equipo);
    expect(Array.from(a.ik)).toEqual(Array.from(candidato.publica));
    expect(Array.from(a.hpke)).toEqual(Array.from(hpke));
    const admin = firmaNueva();
    const yo = { ik: admin.publica, hpke: azar(32), rol: "admin" as const, nombreCifrado: cifrarNombre(kEquipo, equipo, admin.publica, "Jefa") };
    const n = leerNomina(nominaInicial({ equipo, admin, miembros: [yo, miembroDeAlta(a, "miembro")] }));
    const nuevo = n.miembros.find((m) => m.rol === "miembro")!;
    expect(abrirNombre(kEquipo, equipo, nuevo)).toBe("Ana");
  });

  it("rechaza: largo, version, otro equipo, firma de otra llave, un byte cambiado", () => {
    const { equipo, alta, hpke, nombreCifrado } = montar();
    expect(motivo(() => verificarAlta(alta.subarray(0, 249), equipo))).toBe("alta:forma");
    expect(motivo(() => verificarAlta(concatenar(alta, Uint8Array.of(0)), equipo))).toBe("alta:forma");
    const v2 = alta.slice(); v2[0] = 2;
    expect(motivo(() => verificarAlta(v2, equipo))).toBe("alta:version");
    expect(motivo(() => verificarAlta(alta, azar(16)))).toBe("alta:equipo");
    for (const i of [1, 20, 60, 100, 200]) {
      const mala = alta.slice(); mala[i]! ^= 1;
      expect(motivo(() => verificarAlta(mala, mala.slice(1, 17))), `byte ${i}`).toBe("alta:firma");
    }
    // la firma de otro no sirve para mi ik
    const otro = firmaNueva();
    const ajena = firmarAlta({ equipo, hpke, nombreCifrado }, otro);
    const mezclada = concatenar(alta.subarray(0, 186), ajena.subarray(186));
    expect(motivo(() => verificarAlta(mezclada, equipo))).toBe("alta:firma");
  });

  it("firmar exige la forma; leer no verifica la firma", () => {
    const { equipo, candidato, hpke, nombreCifrado, alta } = montar();
    expect(motivo(() => firmarAlta({ equipo: azar(15), hpke, nombreCifrado }, candidato))).toBe("alta:forma");
    expect(motivo(() => firmarAlta({ equipo, hpke: azar(31), nombreCifrado }, candidato))).toBe("alta:forma");
    expect(motivo(() => firmarAlta({ equipo, hpke, nombreCifrado: azar(104) }, candidato))).toBe("alta:forma");
    const mala = alta.slice(); mala[249]! ^= 1;
    expect(leerAlta(mala).version).toBe(1);
  });
});

describe("invitacion al equipo (el secreto del enlace)", () => {
  it("es un texto: sys-equipo.1.<equipo>.<llave de administracion>.<k_equipo>, en base64url, y se lee de vuelta", () => {
    const equipo = azar(16);
    const llaveAdmin = firmaNueva().publica;
    const kEquipo = azar(32);
    const texto = codificarInvitacionEquipo({ equipo, llaveAdmin, kEquipo });
    expect(texto).toBe(`sys-equipo.1.${b64u(equipo)}.${b64u(llaveAdmin)}.${b64u(kEquipo)}`);
    const l = leerInvitacionEquipo(`  ${texto}\n`);
    expect([b64u(l.equipo), b64u(l.llaveAdmin), b64u(l.kEquipo)]).toEqual([b64u(equipo), b64u(llaveAdmin), b64u(kEquipo)]);
  });

  it("rechaza: otra version, partes de mas o de menos, largos distintos, base64url no canonico, texto cualquiera", () => {
    const partes = [b64u(azar(16)), b64u(azar(32)), b64u(azar(32))];
    const con = (t: string) => motivo(() => leerInvitacionEquipo(t));
    expect(con(`sys-equipo.1.${partes.join(".")}`)).toBeUndefined();
    expect(con(`sys-equipo.2.${partes.join(".")}`)).toBe("invitacion:version");
    expect(con(`sys-equipo.1.${partes.slice(0, 2).join(".")}`)).toBe("invitacion:forma");
    expect(con(`sys-equipo.1.${partes.join(".")}.x`)).toBe("invitacion:forma");
    expect(con(`sys-equipo.1.${partes[1]}.${partes[1]}.${partes[2]}`)).toBe("invitacion:forma");
    expect(con(`sys-equipo.1.${partes[0]}.${partes[1]}.${partes[2]!.slice(0, 42)}=`)).toBe("invitacion:forma");
    expect(con("la clave del wifi")).toBe("invitacion:forma");
    expect(con(42 as never)).toBe("invitacion:forma");
    expect(motivo(() => codificarInvitacionEquipo({ equipo: azar(15), llaveAdmin: azar(32), kEquipo: azar(32) }))).toBe("invitacion:forma");
  });
});
