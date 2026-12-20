// La entrada @santo-y-sena/nucleo/equipos reexporta lo de la fase 3.
import { describe, it, expect } from "vitest";
import * as equipos from "../src/equipos.js";
import paquete from "../package.json";

describe("entrada equipos", () => {
  it("reexporta nomina, alta, pase, bitacora y respaldo", () => {
    const nombres = [
      "ErrorEquipo",
      "nominaInicial", "nominaSiguiente", "firmarNomina", "leerNomina", "eslabonNomina", "buscarMiembro",
      "verificarNominaInicial", "verificarNominaSiguiente", "verificarCadena", "cifrarNombre", "abrirNombre",
      "firmarAlta", "leerAlta", "verificarAlta", "miembroDeAlta", "codificarInvitacionEquipo", "leerInvitacionEquipo",
      "firmarEntrada", "leerEntrada", "verificarEntrada", "eslabonBitacora", "sellarEntrada", "verificarBitacora", "bitacoraACsv",
      "emitirPase", "leerPase", "verificarPase",
      "crearCustodia", "abrirCustodia", "aprobarComoRespaldo", "abrirConRespaldo", "abrirAprobada",
      "codificarDelegacion", "leerDelegacion", "codificarCustodia", "leerCustodia",
      "codificarAprobacionRespaldo", "leerAprobacionRespaldo",
    ];
    for (const n of nombres) expect(typeof (equipos as Record<string, unknown>)[n], n).toBe("function");
    expect(equipos.ETIQUETA_NOMINA).toBe("SyS v1 nomina");
    expect(equipos.ETIQUETA_PASE).toBe("SyS v1 pase-plan");
    expect(equipos.ETIQUETA_DELEGACION).toBe("SyS v1 delegacion");
    expect(equipos.ETIQUETA_BITACORA_ENTRADA).toBe("SyS v1 bitacora-entrada");
    expect(equipos.ETIQUETA_BITACORA_CADENA).toBe("SyS v1 bitacora-cadena");
  });

  it("las etiquetas nuevas son distintas entre si y ninguna es prefijo de otra, ni de las de v1", () => {
    const nuevas = Object.entries(equipos).filter(([k]) => k.startsWith("ETIQUETA_")).map(([, v]) => v as string);
    expect(nuevas.length).toBe(12);
    const v1 = [
      "SyS v1 secreto", "SyS v1 compromiso", "SyS v1 codigo", "SyS v1 aprobacion", "SyS v1 entrega", "SyS v1 aprobar-local",
      "SyS v1 desbloqueo", "SyS v1 emparejar", "SyS v1 prf", "SyS v1 ktel", "SyS v1 ranura", "SyS v1 relevo", "SyS v1 entrar",
      "SyS v1 vale", "SyS v1 miembro",
    ];
    const todas = [...nuevas, ...v1];
    expect(new Set(todas).size).toBe(todas.length);
    for (const a of nuevas) for (const b of todas) if (a !== b) {
      expect(a.startsWith(b), `${a} / ${b}`).toBe(false);
      expect(b.startsWith(a), `${b} / ${a}`).toBe(false);
    }
  });

  it("el paquete publica la entrada ./equipos", () => {
    expect((paquete.exports as Record<string, unknown>)["./equipos"]).toEqual({ types: "./src/equipos.ts", default: "./dist/equipos.js" });
  });
});
