import { describe, it, expect } from "vitest";
import {
  codificarRegistro, leerRegistro, leerRegistroServido, codificarSolicitud, leerSolicitud, codificarReto, leerReto,
  codificarRevelacion, leerRevelacion, codificarAprobacion, leerAprobacion, codificarAcuse, leerAcuse,
  codificarRechazo, leerRechazo,
} from "../src/mensajes-enlace.js";
import * as enlaces from "../src/enlaces.js";
import { crearInvitacion } from "../src/invitacion.js";
import { ErrorMensaje } from "../src/errores.js";
import { b64u, firmaNueva } from "../src/primitivas.js";

const T0 = 1_800_000_000_000;
const ID = b64u(new Uint8Array(16).fill(3));
const relleno = (n: number, v = 1) => new Uint8Array(n).fill(v);
const motivo = (f: () => unknown): string | undefined => {
  try { f(); } catch (e) { return e instanceof ErrorMensaje ? e.motivo : `otro:${String(e)}`; }
  return undefined;
};
/** Copia del objeto con un campo cambiado (o quitado si el valor es undefined). */
const con = (o: object, campo: string, valor?: unknown): Record<string, unknown> => {
  const c: Record<string, unknown> = { ...o };
  if (valor === undefined) delete c[campo];
  else c[campo] = valor;
  return c;
};

describe("mensajes de enlace (spec 6)", () => {
  it("registro: ida y vuelta por JSON con una invitacion real", () => {
    const { registro } = crearInvitacion("secreto", firmaNueva(), T0);
    const cable = JSON.parse(JSON.stringify(codificarRegistro(registro))) as unknown;
    expect(Object.keys(cable as object).sort()).toEqual(["c", "creada", "id", "ik_e", "nonce", "vence", "version"]);
    expect(leerRegistro(cable)).toEqual(registro);
  });

  it("registro: rechaza version, campos faltantes, largos y enteros malos", () => {
    const { registro } = crearInvitacion("secreto", firmaNueva(), T0);
    const ok = codificarRegistro(registro);
    expect(motivo(() => leerRegistro(ok))).toBeUndefined();
    expect(motivo(() => leerRegistro(con(ok, "version", 2)))).toBe("registro:version");
    expect(motivo(() => leerRegistro(con(ok, "version", "1")))).toBe("registro:version");
    expect(motivo(() => leerRegistro(con(ok, "version")))).toBe("registro:version");
    for (const campo of ["id", "c", "nonce", "ik_e", "creada", "vence"]) {
      expect(motivo(() => leerRegistro(con(ok, campo)))).toBe(`registro:${campo}`);
    }
    expect(motivo(() => leerRegistro(con(ok, "id", ID + "A")))).toBe("registro:id");
    expect(motivo(() => leerRegistro(con(ok, "id", ID.slice(0, 21) + "B")))).toBe("registro:id"); // bits finales no canonicos
    expect(motivo(() => leerRegistro(con(ok, "nonce", b64u(relleno(23)))))).toBe("registro:nonce");
    expect(motivo(() => leerRegistro(con(ok, "nonce", b64u(relleno(24)) + "=")))).toBe("registro:nonce");
    expect(motivo(() => leerRegistro(con(ok, "ik_e", b64u(relleno(31)))))).toBe("registro:ik_e");
    expect(motivo(() => leerRegistro(con(ok, "ik_e", 7)))).toBe("registro:ik_e");
    expect(motivo(() => leerRegistro(con(ok, "c", b64u(relleno(16)))))).toBe("registro:c"); // secreto vacio
    expect(motivo(() => leerRegistro(con(ok, "c", b64u(relleno(65536 + 17)))))).toBe("registro:c");
    expect(motivo(() => leerRegistro(con(ok, "c", b64u(relleno(65536 + 16)))))).toBeUndefined();
    expect(motivo(() => leerRegistro(con(ok, "c", "a+b/")))).toBe("registro:c");
    expect(motivo(() => leerRegistro(con(ok, "creada", 1.5)))).toBe("registro:creada");
    expect(motivo(() => leerRegistro(con(ok, "creada", "1800000000")))).toBe("registro:creada");
    expect(motivo(() => leerRegistro(con(ok, "vence", -1)))).toBe("registro:vence");
    expect(motivo(() => leerRegistro(con(ok, "vence", 2 ** 53)))).toBe("registro:vence");
  });

  it("lo que no es un objeto se rechaza", () => {
    for (const x of [null, undefined, 1, "x", [], [{ version: 1, id: ID }]]) {
      expect(motivo(() => leerAcuse(x))).toBe("acuse:forma");
      expect(motivo(() => leerRegistro(x))).toBe("registro:forma");
    }
  });

  it("los campos de mas se ignoran y no salen en lo leido", () => {
    const leido = leerSolicitud({ version: 1, id: ID, compromiso: b64u(relleno(32)), otro: "x", n_e: "y" });
    expect(Object.keys(leido).sort()).toEqual(["compromiso", "id", "version"]);
  });

  it("registro servido a R: sin creada", () => {
    const { registro } = crearInvitacion("secreto", firmaNueva(), T0);
    const { creada: _creada, ...servido } = codificarRegistro(registro);
    expect(motivo(() => leerRegistro(servido))).toBe("registro:creada");
    expect(leerRegistroServido(servido)).toEqual({ ...registro, creada: 0 });
    expect(motivo(() => leerRegistroServido(con(servido, "vence")))).toBe("registro:vence");
  });

  it("solicitud, reto y revelacion: ida y vuelta y largos exactos", () => {
    const c = relleno(32, 9);
    expect(leerSolicitud(codificarSolicitud(ID, c))).toEqual({ version: 1, id: ID, compromiso: c });
    expect(motivo(() => leerSolicitud({ version: 1, id: ID, compromiso: b64u(relleno(33)) }))).toBe("solicitud:compromiso");
    expect(motivo(() => leerSolicitud({ version: 1, id: ID }))).toBe("solicitud:compromiso");
    expect(motivo(() => leerSolicitud({ version: 1, id: "corto", compromiso: b64u(c) }))).toBe("solicitud:id");

    expect(leerReto(codificarReto(ID, c))).toEqual({ version: 1, id: ID, nE: c });
    expect(motivo(() => leerReto({ version: 1, id: ID, n_e: b64u(relleno(31)) }))).toBe("reto:n_e");
    expect(motivo(() => leerReto({ version: 0, id: ID, n_e: b64u(c) }))).toBe("reto:version");

    const pk = relleno(32, 4);
    expect(leerRevelacion(codificarRevelacion(ID, pk, c))).toEqual({ version: 1, id: ID, publicaR: pk, nR: c });
    expect(motivo(() => leerRevelacion({ version: 1, id: ID, pk_r: b64u(pk) }))).toBe("revelacion:n_r");
    expect(motivo(() => leerRevelacion({ version: 1, id: ID, pk_r: b64u(relleno(16)), n_r: b64u(c) }))).toBe("revelacion:pk_r");
  });

  it("aprobacion: ida y vuelta y largos 137, 64, 32 y 48", () => {
    const entrega = { version: 1 as const, aprobado: relleno(137), firma: relleno(64, 2), enc: relleno(32, 3), ct: relleno(48, 4) };
    const cable = codificarAprobacion(ID, entrega);
    expect(leerAprobacion(JSON.parse(JSON.stringify(cable)))).toEqual({ version: 1, id: ID, entrega });
    expect(motivo(() => leerAprobacion(con(cable, "aprobado", b64u(relleno(136)))))).toBe("aprobacion:aprobado");
    expect(motivo(() => leerAprobacion(con(cable, "firma", b64u(relleno(63)))))).toBe("aprobacion:firma");
    expect(motivo(() => leerAprobacion(con(cable, "enc", b64u(relleno(33)))))).toBe("aprobacion:enc");
    expect(motivo(() => leerAprobacion(con(cable, "ct", b64u(relleno(32)))))).toBe("aprobacion:ct");
    expect(motivo(() => leerAprobacion(con(cable, "ct")))).toBe("aprobacion:ct");
    expect(() => codificarAprobacion(ID, { ...entrega, ct: relleno(47) })).toThrow();
  });

  it("acuse y rechazo", () => {
    expect(leerAcuse(codificarAcuse(ID))).toEqual({ version: 1, id: ID });
    expect(motivo(() => leerAcuse({ version: 1 }))).toBe("acuse:id");
    for (const m of ["codigo", "rechazado-por-emisor"] as const) {
      expect(leerRechazo(codificarRechazo(ID, m))).toEqual({ version: 1, id: ID, motivo: m });
    }
    expect(motivo(() => leerRechazo({ version: 1, id: ID, motivo: "otro" }))).toBe("rechazo:motivo");
    expect(motivo(() => leerRechazo({ version: 1, id: ID }))).toBe("rechazo:motivo");
    expect(motivo(() => leerRechazo({ version: 1, id: ID, motivo: ["codigo"] }))).toBe("rechazo:motivo");
  });

  it("codificar no acepta largos malos", () => {
    expect(() => codificarSolicitud(ID, relleno(31))).toThrow();
    expect(() => codificarReto("corto", relleno(32))).toThrow();
    expect(() => codificarRevelacion(ID, relleno(32), relleno(33))).toThrow();
  });

  it("el mensaje del error es apto para mostrar y no trae el contenido", () => {
    try {
      leerReto({ version: 1, id: ID, n_e: "secreto-que-no-debe-salir" });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).toBe("El mensaje recibido no es válido.");
    }
  });

  it("la entrada enlaces reexporta lo necesario", () => {
    for (const n of [
      "crearInvitacion", "formatearEnlace", "leerEnlace", "huella", "iniciarApertura", "codigoReceptor", "normalizarCodigo",
      "recibirSolicitud", "aprobar", "abrir", "rechazar", "liberarSolicitud", "olvidarAprobacion",
      "leerRegistro", "codificarRegistro", "leerRechazo", "ErrorMensaje", "ErrorProtocolo",
    ]) {
      expect(typeof (enlaces as Record<string, unknown>)[n], n).toBe("function");
    }
    expect(enlaces.MAX_INTENTOS).toBe(5);
    expect(enlaces.MAX_SECRETO).toBe(65536);
  });
});
