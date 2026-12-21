import { describe, it, expect } from "vitest";
import {
  validarPolitica, politicaVacia, leerHorario, dentroDeHorario, finDeFranja,
  politicaEnPalabras, politicaCorta, ErrorPolitica, TOPE_MIN, TOPE_MAX,
} from "../src/politica.js";

function motivoDe(f: () => unknown): string {
  try { f(); } catch (e) { if (e instanceof ErrorPolitica) return e.motivo; throw e; }
  return "no lanzo";
}

const LV = leerHorario("lun-vie 08:00-18:00");
// 2026-12-21 es lunes
const d = (dia: number, h: number, m = 0, s = 0) => new Date(2026, 11, dia, h, m, s);

describe("leerHorario", () => {
  it("lee rangos, listas, todos y rangos que cruzan domingo", () => {
    expect(leerHorario("lun-vie 08:00-18:00")).toEqual({ dias: [1, 2, 3, 4, 5], desde: "08:00", hasta: "18:00" });
    expect(leerHorario("lun,mie,vie 09:00-13:00").dias).toEqual([1, 3, 5]);
    expect(leerHorario("todos 07:00-22:00").dias).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(leerHorario("sab-dom 10:00-12:00").dias).toEqual([0, 6]);
  });
  it("rechaza lo mal formado con motivo horario", () => {
    for (const t of ["lun-vie 18:00-08:00", "lun-vie 08:00-08:00", "lun-vie 8-18", "lun-vie 24:00-25:00", "xyz 08:00-18:00", ""]) {
      expect(motivoDe(() => leerHorario(t)), t).toBe("horario");
    }
  });
});

describe("validarPolitica", () => {
  it("acepta los casos validos", () => {
    expect(validarPolitica({})).toEqual({});
    expect(validarPolitica({ tope: 1 })).toEqual({ tope: 1 });
    expect(validarPolitica({ tope: 1000 })).toEqual({ tope: 1000 });
    expect(validarPolitica({ siempre: true })).toEqual({ siempre: true });
    expect(TOPE_MIN).toBe(1);
    expect(TOPE_MAX).toBe(1000);
  });
  it("normaliza dias: ordena y quita repetidos", () => {
    const p = validarPolitica({ horario: { dias: [5, 1, 1, 3], desde: "09:00", hasta: "10:00" } });
    expect(p.horario?.dias).toEqual([1, 3, 5]);
  });
  it("rechaza tope fuera de rango o de otro tipo", () => {
    for (const tope of [0, 1001, 1.5, "30"]) expect(motivoDe(() => validarPolitica({ tope })), String(tope)).toBe("tope");
  });
  it("rechaza siempre false, campos desconocidos y no objetos con motivo forma", () => {
    expect(motivoDe(() => validarPolitica({ siempre: false }))).toBe("forma");
    expect(motivoDe(() => validarPolitica({ otro: 1 }))).toBe("forma");
    expect(motivoDe(() => validarPolitica(null))).toBe("forma");
    expect(motivoDe(() => validarPolitica([]))).toBe("forma");
  });
  it("rechaza dias vacios o con 7", () => {
    expect(motivoDe(() => validarPolitica({ horario: { dias: [], desde: "08:00", hasta: "18:00" } }))).toBe("horario");
    expect(motivoDe(() => validarPolitica({ horario: { dias: [7], desde: "08:00", hasta: "18:00" } }))).toBe("horario");
  });
  it("descarta campos de mas dentro del horario", () => {
    const p = validarPolitica({ horario: { dias: [1], desde: "08:00", hasta: "09:00", x: 1 } });
    expect(p.horario).toEqual({ dias: [1], desde: "08:00", hasta: "09:00" });
  });
});

describe("politicaVacia", () => {
  it("vacia solo sin horario, tope ni siempre", () => {
    expect(politicaVacia(undefined)).toBe(true);
    expect(politicaVacia({})).toBe(true);
    expect(politicaVacia({ tope: 5 })).toBe(false);
    expect(politicaVacia({ siempre: true })).toBe(false);
    expect(politicaVacia({ horario: LV })).toBe(false);
  });
});

describe("dentroDeHorario y finDeFranja", () => {
  it("desde inclusive, hasta exclusive, en hora local", () => {
    expect(dentroDeHorario(LV, d(21, 8, 0, 0))).toBe(true);
    expect(dentroDeHorario(LV, d(21, 7, 59, 59))).toBe(false);
    expect(dentroDeHorario(LV, d(25, 17, 59, 59))).toBe(true);
    expect(dentroDeHorario(LV, d(25, 18, 0, 0))).toBe(false);
    expect(dentroDeHorario(LV, d(26, 12))).toBe(false); // sabado
  });
  it("fin de franja", () => {
    expect(finDeFranja(LV, d(21, 17))).toBe(d(21, 18).getTime());
    expect(finDeFranja(LV, d(26, 12))).toBeNull();
    expect(finDeFranja(LV, d(21, 18))).toBeNull();
  });
});

describe("textos", () => {
  it("en palabras", () => {
    expect(politicaEnPalabras({ horario: LV, tope: 30 })).toBe("lunes a viernes, de 08:00 a 18:00, hora del servidor · hasta 30 usos por hora");
    expect(politicaEnPalabras({})).toBe("sin política");
    expect(politicaEnPalabras({ siempre: true })).toBe("pide siempre al teléfono");
    expect(politicaEnPalabras({ horario: LV, tope: 30, siempre: true })).toBe(
      "lunes a viernes, de 08:00 a 18:00, hora del servidor · hasta 30 usos por hora · pide siempre al teléfono");
  });
  it("dias sueltos y todos", () => {
    expect(politicaEnPalabras({ horario: leerHorario("lun,mie,vie 09:00-13:00") })).toBe("lunes, miércoles y viernes, de 09:00 a 13:00, hora del servidor");
    expect(politicaEnPalabras({ horario: leerHorario("todos 07:00-22:00") })).toBe("todos los días, de 07:00 a 22:00, hora del servidor");
    expect(politicaEnPalabras({ horario: leerHorario("sab-dom 10:00-12:00") })).toBe("domingo y sábado, de 10:00 a 12:00, hora del servidor");
  });
  it("corta", () => {
    expect(politicaCorta({ horario: LV, tope: 30 })).toBe("lun-vie 08:00-18:00 · 30 usos/h");
    expect(politicaCorta({ horario: LV, tope: 30, siempre: true })).toBe("lun-vie 08:00-18:00 · 30 usos/h · siempre teléfono");
    expect(politicaCorta({})).toBe("");
    expect(politicaCorta({ horario: leerHorario("lun,mie,vie 09:00-13:00") })).toBe("lun,mie,vie 09:00-13:00");
  });
  it("la forma corta se vuelve a leer igual", () => {
    for (const t of ["lun-vie 08:00-18:00", "lun,mie,vie 09:00-13:00", "todos 07:00-22:00", "sab-dom 10:00-12:00"]) {
      const h = leerHorario(t);
      expect(leerHorario(politicaCorta({ horario: h }))).toEqual(h);
    }
  });
});
