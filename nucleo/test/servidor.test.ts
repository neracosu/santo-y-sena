import { describe, it, expect } from "vitest";
import { ServidorMemoria } from "../src/servidor-memoria.js";
import { crearInvitacion } from "../src/invitacion.js";
import { aprobar, abrir, recibirSolicitud } from "../src/aprobacion.js";
import { iniciarApertura, calcularCodigo } from "../src/codigo.js";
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
  it("limite de 72 h: 1 ms antes funciona; exacto y despues es vencida", () => {
    const a = montar();
    a.avanzar(VIGENCIA_INVITACION_MS - 1);
    expect(a.s.solicitar(a.id, C).solicitud).toHaveLength(22);
    const e = montar();
    e.avanzar(VIGENCIA_INVITACION_MS);
    expect(motivo(() => e.s.solicitar(e.id, C))).toBe("vencida");
    const b = montar();
    b.avanzar(VIGENCIA_INVITACION_MS + 1);
    expect(motivo(() => b.s.solicitar(b.id, C))).toBe("vencida");
    expect(b.s.estado(b.id)).toBe("vencida");
  });

  it("al vencer se borra el cifrado en cero", () => {
    const { s, id, avanzar } = montar();
    const ref = s._bytesAlmacenados(id)!;
    avanzar(VIGENCIA_INVITACION_MS + 1);
    s.estado(id);
    expect(ref.cifrado.every((b) => b === 0)).toBe(true);
    expect(s._bytesAlmacenados(id)).toBeUndefined();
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
    expect(s.entregar(id, n, entrega).entrega).toEqual(entrega);
  });

  it("5 fallos destruyen: el cifrado se pone en cero y se suelta", () => {
    const { s, id } = montar();
    const ref = s._bytesAlmacenados(id)!.cifrado;
    for (let i = 1; i < MAX_INTENTOS; i++) expect(s.registrarFallo(id)).toBe(i);
    expect(ref.some((b) => b !== 0)).toBe(true);
    expect(s.registrarFallo(id)).toBe(MAX_INTENTOS);
    expect(s.estado(id)).toBe("destruida");
    expect(ref.every((b) => b === 0)).toBe(true);
    expect(s._bytesAlmacenados(id)).toBeUndefined();
    expect(motivo(() => s.solicitar(id, C))).toBe("destruida");
  });

  it("un fallo libera la solicitud pendiente (R pide otra sin quedar filtrada)", () => {
    const { s, id } = montar();
    s.solicitar(id, C);
    s.registrarFallo(id);
    expect(s.estado(id)).toBe("abierta");
    expect(() => s.solicitar(id, C)).not.toThrow();
  });

  it("entregar: usada, conserva el cifrado hasta el acuse, devuelve copias profundas intactas", () => {
    const { s, inv, id } = montar();
    const reg = inv.registro;
    const orig = { c: reg.cifrado.slice(), n: reg.nonce.slice(), k: reg.emisorPublica.slice() };
    const { solicitud } = s.solicitar(id, C);
    const r = s.entregar(id, solicitud, entrega);
    expect(r.registro.nonce).toEqual(orig.n);
    expect(r.registro.emisorPublica).toEqual(orig.k);
    expect(r.registro.cifrado).toEqual(orig.c);
    expect(r.registro.nonce.some((b) => b !== 0)).toBe(true);
    expect(s.estado(id)).toBe("usada");
    expect(motivo(() => s.solicitar(id, C))).toBe("usada");
    const guardado = s._bytesAlmacenados(id)!;
    expect(guardado.cifrado).toEqual(orig.c);
    // el buffer del llamador no se toca
    expect(reg.cifrado).toEqual(orig.c);
    // la copia devuelta no es la interna
    expect(r.registro.cifrado).not.toBe(guardado.cifrado);
    expect(r.entrega).not.toBe(entrega);
    r.registro.nonce.fill(0);
    expect(s._bytesAlmacenados(id)!.nonce).toEqual(orig.n);
    // reintento de R con la misma solicitud: misma entrega; con otra: usada
    const r2 = s.entregar(id, solicitud, entrega);
    expect(r2.registro.nonce).toEqual(orig.n);
    expect(motivo(() => s.entregar(id, "y".repeat(22), entrega))).toBe("usada");
    // acuse: cero y se suelta; luego ya no hay reintento
    s.acusar(id, solicitud);
    expect(guardado.cifrado.every((b) => b === 0)).toBe(true);
    expect(s._bytesAlmacenados(id)).toBeUndefined();
    expect(motivo(() => s.entregar(id, solicitud, entrega))).toBe("usada");
    expect(() => s.acusar(id, solicitud)).not.toThrow();
    expect(s.estado(id)).toBe("usada");
  });

  it("acusar con solicitud equivocada o sin entrega lanza y no borra", () => {
    const { s, id } = montar();
    expect(motivo(() => s.acusar(id, "x"))).toBe("solicitud-invalida");
    const { solicitud } = s.solicitar(id, C);
    expect(motivo(() => s.acusar(id, solicitud))).toBe("solicitud-invalida");
    s.entregar(id, solicitud, entrega);
    expect(motivo(() => s.acusar(id, "z".repeat(22)))).toBe("usada");
    expect(s._bytesAlmacenados(id)).toBeDefined();
    expect(motivo(() => s.acusar("A".repeat(22), "x"))).toBe("vencida");
  });

  it("una usada sin acuse borra el cifrado al vencer", () => {
    const { s, id, avanzar } = montar();
    const { solicitud } = s.solicitar(id, C);
    s.entregar(id, solicitud, entrega);
    const ref = s._bytesAlmacenados(id)!.cifrado;
    avanzar(VIGENCIA_INVITACION_MS);
    expect(s.estado(id)).toBe("usada");
    expect(ref.every((b) => b === 0)).toBe(true);
    expect(motivo(() => s.entregar(id, solicitud, entrega))).toBe("usada");
  });

  it("S copia al registrar: mutar el buffer del llamador no cambia a S", () => {
    const { s, inv, id } = montar();
    const original = inv.registro.cifrado.slice();
    inv.registro.cifrado.fill(9);
    inv.registro.nonce.fill(9);
    expect(s._bytesAlmacenados(id)!.cifrado).toEqual(original);
    const { solicitud } = s.solicitar(id, C);
    expect(s.entregar(id, solicitud, entrega).registro.cifrado).toEqual(original);
  });

  it("el registro entregado abre con aprobacion.abrir", async () => {
    const emisor = firmaNueva();
    let t = T0;
    const s = new ServidorMemoria(() => t);
    const inv = crearInvitacion("hola", emisor, T0);
    s.registrar(inv.registro);
    const r = await iniciarApertura();
    const { solicitud } = s.solicitar(inv.registro.id, r.compromiso);
    const nE = recibirSolicitud(inv.guardado, r.compromiso, T0);
    const codigo = calcularCodigo(inv.registro.id, emisor.publica, r.estado.publica, nE, r.estado.nR);
    const ent = await aprobar({
      emisor, guardado: inv.guardado, registro: inv.registro, publicaR: r.estado.publica,
      nR: r.estado.nR, codigoEscrito: codigo, ahora: T0 + 1000,
    });
    t = T0 + 2000;
    const out = s.entregar(inv.registro.id, solicitud, ent);
    const m = await abrir({ registro: out.registro, fragmento: inv.fragmento, estado: r.estado, entrega: out.entrega, ahora: t });
    expect(m).toBe("hola");
  });

  it("entregar con id de solicitud equivocado o sin solicitud lanza ErrorServidor", () => {
    const { s, id } = montar();
    expect(motivo(() => s.entregar(id, "x", entrega))).toBe("solicitud-invalida");
    const sol = s.solicitar(id, C).solicitud;
    expect(motivo(() => s.entregar(id, sol, { ...entrega, version: 2 as unknown as 1 }))).toBe("entrega-invalida");
    expect(s.estado(id)).toBe("pendiente");
    expect(motivo(() => s.entregar(id, "x".repeat(22), entrega))).toBe("solicitud-invalida");
    expect(s.estado(id)).toBe("pendiente");
  });

  it("id inexistente: mismo motivo y mensaje que vencida y usada para el usuario", () => {
    const { s, id } = montar();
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
    expect(motivo(() => s.registrar({ ...otro, nonce: new Uint8Array(12) }))).toBe("registro-invalido");
    expect(motivo(() => s.registrar({ ...otro, emisorPublica: new Uint8Array(31) }))).toBe("registro-invalido");
    expect(motivo(() => s.registrar({ ...otro, creada: 1, vence: 100 }))).toBe("registro-invalido");
    expect(() => s.registrar(otro)).not.toThrow();
  });
});
