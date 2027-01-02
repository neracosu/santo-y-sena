// Escribe protocolo/vectores-relevo.json. Igual que vectores-archivo.mjs: carga el codigo con vite (SSR). Las entradas
// son fijas y todo sale igual en cada corrida, menos la prueba de alta (`registro.enc` y `registro.ct`): HPKE usa una
// llave efimera al azar, asi que lo publicado es un sobre que debe abrir, no uno que se compare byte a byte.
// Cada entrada de `firmados` es una peticion que el relevo acepta tal cual (relevo/test/vectores-relevo.test.ts).
// Las llaves X25519 salen de DeriveKeyPair(ikm); los binarios van en hex y los ids y codigos en base64url.
import { createServer } from "vite";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";

const raiz = fileURLToPath(new URL("..", import.meta.url));
const destino = fileURLToPath(new URL("../../protocolo/vectores-relevo.json", import.meta.url));

const hex = (b) => Buffer.from(b).toString("hex");
const utf8 = (s) => new TextEncoder().encode(s);
const tramo = (desde, largo) => Uint8Array.from({ length: largo }, (_, i) => desde + i);
const TS = 1_800_000_000_000;

const servidor = await createServer({ root: raiz, appType: "custom", server: { middlewareMode: true }, logLevel: "error" });
try {
  const { huellaAlta, idBuzonTelefono, sellarRegistro } = await servidor.ssrLoadModule("/src/buzon.ts");
  const { ETIQUETA_RELEVO } = await servidor.ssrLoadModule("/src/constantes.ts");
  const { b64u, concatenar, hpkeNuevoDesde, sha256 } = await servidor.ssrLoadModule("/src/primitivas.ts");

  const skLectura = tramo(1, 32);
  const pkLectura = p256.getPublicKey(skLectura, false);
  const idTelefono = idBuzonTelefono(pkLectura);
  const codigo = b64u(tramo(0xa0, 16));

  const ikmRelevo = tramo(0x20, 32);
  const ikmAgente = tramo(0x40, 32);
  const relevo = await hpkeNuevoDesde(ikmRelevo);
  const agente = await hpkeNuevoDesde(ikmAgente);
  const idAgente = b64u(agente.publica);
  const skEd = tramo(0x60, 32);
  const publicaEd = ed25519.getPublicKey(skEd);
  const sobre = await sellarRegistro(relevo.publica, agente.par, publicaEd);

  // "SyS v1 relevo" || metodo || ruta sin query || u64be(ts) || SHA-256(cuerpo)
  const conTelefono = (b) => p256.sign(b, skLectura, { prehash: true, lowS: false, format: "compact" });
  const conAgente = (b) => ed25519.sign(b, skEd);
  const firmado = (nombre, metodo, ruta, ts, objeto, firmar, otras = {}) => {
    const cuerpo = JSON.stringify(objeto);
    const t = new Uint8Array(8);
    new DataView(t.buffer).setBigUint64(0, BigInt(ts));
    const bytes = concatenar(utf8(ETIQUETA_RELEVO), utf8(metodo), utf8(ruta), t, sha256(utf8(cuerpo)));
    const cabeceras = { "x-santo-firma": `${ts}.${b64u(firmar(bytes))}`, ...otras };
    return { nombre, metodo, ruta, ts, cuerpo, bytes_hex: hex(bytes), cabeceras };
  };

  const firmados = [
    firmado("acuse", "POST", `/api/buzon/${idTelefono}/acuse`, TS, { epoca: b64u(tramo(0x80, 8)), hasta: 3 }, conTelefono),
    firmado("respaldo", "PUT", `/api/buzon/${idAgente}/telefonos`, TS + 1000, {
      telefonos: [b64u(pkLectura)], sesiones: [{ id: b64u(tramo(0xc0, 16)), dura: 600 }],
    }, conAgente),
    firmado("deposito", "POST", `/api/buzon/${idTelefono}/mensajes`, TS + 2000, {
      cuerpo: { t: "aviso", enc: b64u(tramo(0x10, 32)), ct: b64u(tramo(0x30, 48)) },
    }, conAgente, { "x-santo-de": idAgente }),
  ];

  const vectores = {
    nota: "Datos de ejemplo para pruebas. Las llaves privadas de este archivo (sk_*, ikm_*) son públicas: nunca deben usarse. registro.enc y registro.ct cambian en cada corrida.",
    id_buzon: { sk_lectura_p256: hex(skLectura), pk_lectura_p256: hex(pkLectura), id: idTelefono },
    alta: { codigo, huella: huellaAlta(codigo) },
    firmados,
    registro: {
      ikm_relevo: hex(ikmRelevo), ikm_agente: hex(ikmAgente), sk_ed25519: hex(skEd), publica_ed25519: hex(publicaEd),
      enc: hex(sobre.enc), ct: hex(sobre.ct),
    },
  };
  writeFileSync(destino, JSON.stringify(vectores, null, 2) + "\n");
  console.log("escrito " + destino);
} finally {
  await servidor.close();
}
