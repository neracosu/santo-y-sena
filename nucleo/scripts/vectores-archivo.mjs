// Escribe protocolo/vectores-archivo.json. Igual que vectores.mjs: carga el codigo con vite (SSR). Cada caso tiene su
// semilla y saca del flujo de la seccion 10, en este orden: id (16), k_archivo (32) y el contenido (tamano bytes).
// Se comprueba sin este codigo con: python3 protocolo/verificar-vectores-archivo.py
import { createServer } from "vite";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const destino = fileURLToPath(new URL("../../protocolo/vectores-archivo.json", import.meta.url));

const CASOS = [
  { tamano: 10, nombre: "clave.txt", tipo: "text/plain", nota: "" },
  { tamano: 300_000, nombre: "Contraseñas año 2027.pdf", tipo: "application/pdf", nota: "Ábrelo hoy: después se borra." },
  { tamano: 1_048_577, nombre: "respaldo.bin", tipo: "", nota: "Archivo de prueba (no es real)." },
];

const hex = (b) => Buffer.from(b).toString("hex");

const servidor = await createServer({ root: raiz, appType: "custom", server: { middlewareMode: true }, logLevel: "error" });
try {
  const { generadorDesdeSemilla } = await servidor.ssrLoadModule("/test/fijos/vectores.ts");
  const { cifrarTrozo, codificarSobre, planDeTrozos, trozoClaro } = await servidor.ssrLoadModule("/src/archivo.ts");
  const { ETIQUETA_ARCHIVO } = await servidor.ssrLoadModule("/src/constantes.ts");
  const { idCrudo } = await servidor.ssrLoadModule("/src/invitacion.ts");
  const { b64u, concatenar, sha256 } = await servidor.ssrLoadModule("/src/primitivas.ts");

  const casos = CASOS.map(({ tamano, nombre, tipo, nota }, n) => {
    // semillas distintas: ningun caso repite id ni k_archivo
    const semilla = Uint8Array.from({ length: 32 }, (_, i) => n * 32 + i);
    const azar = generadorDesdeSemilla(semilla);
    const id = b64u(azar(16));
    const kArchivo = azar(32);
    const datos = azar(tamano);
    const hash = sha256(datos);
    const sobre = codificarSobre({ kArchivo, hash, tamano, nombre, tipo, nota });
    const plan = planDeTrozos(tamano);
    const aad = concatenar(new TextEncoder().encode(ETIQUETA_ARCHIVO), idCrudo(id));
    let entero;
    const trozos = Array.from({ length: plan.trozos }, (_, indice) => {
      const cifrado = cifrarTrozo(kArchivo, id, indice, plan.trozos, trozoClaro(datos, plan, indice));
      if (n === 0) entero = cifrado;
      const nonce = new Uint8Array(24);
      new DataView(nonce.buffer).setUint32(19, indice, false);
      nonce[23] = indice === plan.trozos - 1 ? 1 : 0;
      return { indice, nonce: hex(nonce), aad: hex(aad), sha256_cifrado: hex(sha256(cifrado)) };
    });
    return {
      semilla: hex(semilla), id, k_archivo: hex(kArchivo), tamano, nombre, tipo, nota,
      sha256: hex(hash), sobre: hex(sobre), relleno: plan.relleno, trozos,
      ...(entero ? { cifrado: hex(entero) } : {}),
    };
  });
  writeFileSync(destino, JSON.stringify({ casos }, null, 2) + "\n");
  console.log("escrito " + destino);
} finally {
  await servidor.close();
}
