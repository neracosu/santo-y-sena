import { describe, it, expect } from "vitest";
import { ServidorMemoria } from "../src/servidor-memoria.js";
import { crearInvitacion } from "../src/invitacion.js";
import { firmaNueva } from "../src/primitivas.js";
import { ErrorServidor } from "../src/errores.js";
import { MAX_INTENTOS, VIGENCIA_INVITACION_MS, VIGENCIA_SOLICITUD_MS } from "../src/constantes.js";
import type { Entrega } from "../src/aprobacion.js";

const T0 = 1_800_000_000_000;
const C = new Uint8Array(32).fill(7);
const entrega: Entrega = { version: 1, aprobado: new Uint8Array(137), firma: new Uint8Array(64), enc: new Uint8Array(32), ct: new Uint8Array(48) };

function montar() {
  let t = T0;
  const s = new ServidorMemoria(() => t);
  const inv = crearInvitacion("secreto", firmaNueva(), T0);
  s.registrar(inv.registro);
  return { s, inv, id: inv.registro.id, avanzar: (ms: number) => { t += ms; } };
}
const motivo = (f: () => unknown): string | undefined => { try { f(); } catch (e) { return (e as ErrorServidor).motivo; } return undefined; };
const mensaje = (f: () => unknown): string | undefined => { try { f(); } catch (e) { return (e as Error).message; } return undefined; };

describe("ServidorMemoria", () => {
  it("solicitud a las 72 h exactas o despues: vencida; antes funciona", () => {
    const a = montar();
    a.avanzar(VIGENCIA_INVITACION_MS - 1000);
    expect(a.s.solicitar(a.id, C).solicitud).toHaveLength(22);
    const b = montar();
    b.avanzar(VIGENCIA_INVITACION_MS + 1);
    expect(motivo(() => b.s.solicitar(b.id, C))).toBe("vencida");
    expect(b.s.estado(b.id)).toBe("vencida");
  });

  it("al vencer se borra el cifrado en cero", () => {
    const { s, inv, id, avanzar } = montar();
    const ref = inv.registro.cifrado;
    avanzar(VIGENCIA_INVITACION_MS + 1);
    s.estado(id);
    expect(ref.every((b) => b === 0)).toBe(true);
  });

  it("solicitud pendiente de 24 h caduca y deja pedir otra", () => {
    const { s, id, avanzar } = montar();
    const { solicitud } = s.solicitar(id, C);
    expect(s.estado(id)).toBe("pendiente");
    avanzar(VIGENCIA_SOLICITUD_MS);
    expect(s.estado(id)).toBe("abierta");
    expect(motivo(() => s.entregar(id, solicitud, entrega))).toBe("solicitud-invalida");
    expect(s.solicitar(id, C).solicitud).not.toBe(solicitud);
  });

  it("2.a solicitud: posiblemente-filtrada y entregar bloqueado hasta liberar", () => {
    const { s, id } = montar();
    const { solicitud } = s.solicitar(id, C);
    expect(motivo(() => s.solicitar(id, C))).toBe("posiblemente-filtrada");
    expect(s.estado(id)).toBe("posiblemente-filtrada");
    expect(motivo(() => s.entregar(id, solicitud, entrega))).toBe("posiblemente-filtrada");
    s.liberar(id);
    expect(s.estado(id)).toBe("abierta");
    const n = s.solicitar(id, C).solicitud;
    expect(s.entregar(id, n, entrega).entrega).toBe(entrega);
  });

  it("5 fallos destruyen: el cifrado se pone en cero y se suelta", () => {
    const { s, inv, id } = montar();
    const ref = inv.registro.cifrado;
    for (let i = 1; i < MAX_INTENTOS; i++) expect(s.registrarFallo(id)).toBe(i);
    expect(ref.some((b) => b !== 0)).toBe(true);
    expect(s.registrarFallo(id)).toBe(MAX_INTENTOS);
    expect(s.estado(id)).toBe("destruida");
    expect(ref.every((b) => b === 0)).toBe(true);
    expect(motivo(() => s.solicitar(id, C))).toBe("destruida");
  });

  it("un fallo libera la solicitud pendiente (R pide otra sin quedar filtrada)", () => {
    const { s, id } = montar();
    s.solicitar(id, C);
    s.registrarFallo(id);
    expect(s.estado(id)).toBe("abierta");
    expect(() => s.solicitar(id, C)).not.toThrow();
  });

  it("entregar: borra el cifrado, devuelve copia intacta, pasa a usada", () => {
    const { s, inv, id } = montar();
    const ref = inv.registro.cifrado;
    const original = ref.slice();
    const { solicitud } = s.solicitar(id, C);
    const r = s.entregar(id, solicitud, entrega);
    expect(r.registro.cifrado).toEqual(original);
    expect(ref.every((b) => b === 0)).toBe(true);
    expect(s.estado(id)).toBe("usada");
    expect(motivo(() => s.solicitar(id, C))).toBe("usada");
    expect(motivo(() => s.entregar(id, solicitud, entrega))).toBe("usada");
  });

  it("entregar con id de solicitud equivocado o sin solicitud lanza ErrorServidor", () => {
    const { s, id } = montar();
    expect(motivo(() => s.entregar(id, "x", entrega))).toBe("solicitud-invalida");
    s.solicitar(id, C);
    expect(motivo(() => s.entregar(id, "x".repeat(22), entrega))).toBe("solicitud-invalida");
    expect(s.estado(id)).toBe("pendiente");
  });

  it("id inexistente: mismo motivo y mensaje que vencida y usada para el usuario", () => {
    const { s, id, avanzar } = montar();
    const inex = "A".repeat(22);
    const m = mensaje(() => s.solicitar(inex, C));
    expect(motivo(() => s.solicitar(inex, C))).toBe("vencida");
    expect(s.estado(inex)).toBe("vencida");
    expect(motivo(() => s.entregar(inex, "x", entrega))).toBe("vencida");
    expect(motivo(() => s.registrarFallo(inex))).toBe("vencida");
    expect(motivo(() => s.liberar(inex))).toBe("vencida");
    const sol = s.solicitar(id, C).solicitud;
    s.entregar(id, sol, entrega);
    expect(mensaje(() => s.solicitar(id, C))).toBe(m);
    const v = montar();
    v.avanzar(VIGENCIA_INVITACION_MS + 1);
    expect(mensaje(() => v.s.solicitar(v.id, C))).toBe(m);
    avanzar(0);
  });

  it("registrarFallo no resucita usada, vencida ni destruida", () => {
    const u = montar();
    u.s.entregar(u.id, u.s.solicitar(u.id, C).solicitud, entrega);
    expect(motivo(() => u.s.registrarFallo(u.id))).toBe("usada");
    expect(u.s.estado(u.id)).toBe("usada");
    const v = montar();
    v.avanzar(VIGENCIA_INVITACION_MS + 1);
    expect(motivo(() => v.s.registrarFallo(v.id))).toBe("vencida");
    const d = montar();
    for (let i = 0; i < MAX_INTENTOS; i++) d.s.registrarFallo(d.id);
    expect(motivo(() => d.s.registrarFallo(d.id))).toBe("destruida");
    expect(d.s.estado(d.id)).toBe("destruida");
  });

  it("registrar rechaza duplicados, vigencia > 7 dias y cifrado fuera de limites", () => {
    const { s, inv } = montar();
    expect(motivo(() => s.registrar(inv.registro))).toBe("duplicado");
    const otro = crearInvitacion("x", firmaNueva(), T0).registro;
    expect(motivo(() => s.registrar({ ...otro, vence: otro.creada + 7 * 86400 + 1 }))).toBe("registro-invalido");
    expect(motivo(() => s.registrar({ ...otro, cifrado: new Uint8Array(65553) }))).toBe("registro-invalido");
    expect(motivo(() => s.registrar({ ...otro, cifrado: new Uint8Array(16) }))).toBe("registro-invalido");
    expect(motivo(() => s.registrar({ ...otro, id: "corto" }))).toBe("registro-invalido");
    expect(() => s.registrar(otro)).not.toThrow();
  });
});
