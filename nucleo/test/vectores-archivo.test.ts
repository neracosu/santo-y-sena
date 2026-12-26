// Vectores de los archivos adjuntos: el nucleo reproduce byte a byte lo publicado en protocolo/vectores-archivo.json.
// El contenido de cada archivo no esta en el JSON: sale del flujo determinista de la seccion 10, despues de id (16)
// y k_archivo (32). Con otra implementacion lo comprueba protocolo/verificar-vectores-archivo.py.
import { describe, it, expect } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import guardados from "../../protocolo/vectores-archivo.json";
import { generadorDesdeSemilla } from "./fijos/vectores.js";
import {
  armarArchivo, cifrarTrozo, codificarSobre, descifrarTrozo, leerSobre, planDeTrozos, trozoClaro,
} from "../src/archivo.js";

const deHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const aHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("vectores de archivos adjuntos", () => {
  it("son tres casos: un trozo, dos trozos y ocho trozos", () => {
    expect(guardados.casos.map((c) => [c.tamano, c.relleno, c.trozos.length])).toEqual([
      [10, 1024, 1], [300_000, 524_288, 2], [1_048_577, 2_097_152, 8],
    ]);
    expect(new Set(guardados.casos.map((c) => c.k_archivo)).size).toBe(3);
  });

  it.each(guardados.casos)("archivo de $tamano bytes: sobre y trozos byte a byte, y se vuelve a armar", async (caso) => {
    const azar = generadorDesdeSemilla(deHex(caso.semilla));
    expect(b64(azar(16))).toBe(caso.id);
    const kArchivo = azar(32);
    expect(aHex(kArchivo)).toBe(caso.k_archivo);
    const datos = azar(caso.tamano);
    const hash = sha256(datos);
    expect(aHex(hash)).toBe(caso.sha256);

    const sobre = { kArchivo, hash, tamano: caso.tamano, nombre: caso.nombre, tipo: caso.tipo, nota: caso.nota };
    expect(aHex(codificarSobre(sobre))).toBe(caso.sobre);
    expect(leerSobre(deHex(caso.sobre))).toEqual(sobre);

    const plan = planDeTrozos(caso.tamano);
    expect([plan.relleno, plan.trozos]).toEqual([caso.relleno, caso.trozos.length]);

    const claros = caso.trozos.map((t, i) => {
      expect(t.indice).toBe(i);
      const claro = trozoClaro(datos, plan, i);
      const cifrado = cifrarTrozo(kArchivo, caso.id, i, plan.trozos, claro);
      expect(aHex(sha256(cifrado)), `trozo ${i}`).toBe(t.sha256_cifrado);
      // nonce y aad publicados son los que usa el nucleo: cifrando con ellos salen los mismos bytes
      const conLoPublicado = xchacha20poly1305(kArchivo, deHex(t.nonce), deHex(t.aad)).encrypt(claro);
      expect(aHex(sha256(conLoPublicado)), `nonce y aad del trozo ${i}`).toBe(t.sha256_cifrado);
      return descifrarTrozo(kArchivo, caso.id, i, plan.trozos, cifrado);
    });
    expect(aHex(sha256(await armarArchivo(sobre, claros)))).toBe(caso.sha256);
  }, 30_000);

  it("el primer caso trae el cifrado entero y se descifra tal cual", async () => {
    const caso = guardados.casos[0]!;
    const cifrado = deHex(caso.cifrado!);
    expect(aHex(sha256(cifrado))).toBe(caso.trozos[0]!.sha256_cifrado);
    const sobre = leerSobre(deHex(caso.sobre));
    const claro = descifrarTrozo(sobre.kArchivo, caso.id, 0, 1, cifrado);
    expect(aHex(sha256(await armarArchivo(sobre, [claro])))).toBe(caso.sha256);
  });
});
