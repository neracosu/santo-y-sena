// Escribe protocolo/vectores-fase-3.json. Igual que vectores.mjs: carga test/fijos/vectores-fase-3.ts con vite (SSR).
import { createServer } from "vite";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const destino = fileURLToPath(new URL("../../protocolo/vectores-fase-3.json", import.meta.url));
const servidor = await createServer({ root: raiz, appType: "custom", server: { middlewareMode: true }, logLevel: "error" });
try {
  const { SEMILLA_V1 } = await servidor.ssrLoadModule("/test/fijos/vectores.ts");
  const { generarVectoresFase3 } = await servidor.ssrLoadModule("/test/fijos/vectores-fase-3.ts");
  writeFileSync(destino, JSON.stringify(await generarVectoresFase3(SEMILLA_V1), null, 2) + "\n");
  console.log("escrito " + destino);
} finally {
  await servidor.close();
}
