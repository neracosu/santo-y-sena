// Escribe protocolo/vectores-relevo.json. Igual que vectores-archivo.mjs: carga el codigo con vite (SSR). Las entradas
// son fijas y todo sale igual en cada corrida, menos la prueba de alta (`registro.enc` y `registro.ct`): HPKE usa una
// llave efimera al azar, asi que lo publicado es un sobre que debe abrir, no uno que se compare byte a byte.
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

  const pkLectura = p256.getPublicKey(tramo(1, 32), false);
  const idTelefono = idBuzonTelefono(pkLectura);
  const codigo = b64u(tramo(0xa0, 16));

  const ikmRelevo = tramo(0x20, 32);
  const ikmAgente = tramo(0x40, 32);
  const relevo = await hpkeNuevoDesde(ikmRelevo);
  const agente = await hpkeNuevoDesde(ikmAgente);
  const idAgente = b64u(agente.publica);
  const publicaEd = ed25519.getPublicKey(tramo(0x60, 32));
  const sobre = await sellarRegistro(relevo.publica, agente.par, publicaEd);

  // "SyS v1 relevo" || metodo || ruta sin query || u64be(ts) || SHA-256(cuerpo)
  const firmado = (nombre, metodo, ruta, ts, objeto) => {
    const cuerpo = JSON.stringify(objeto);
    const t = new Uint8Array(8);
    new DataView(t.buffer).setBigUint64(0, BigInt(ts));
    const bytes = concatenar(utf8(ETIQUETA_RELEVO), utf8(metodo), utf8(ruta), t, sha256(utf8(cuerpo)));
    return { nombre, metodo, ruta, ts, cuerpo, bytes_hex: hex(bytes) };
  };

  const firmados = [
    firmado("acuse", "POST", `/api/buzon/${idTelefono}/acuse`, TS, { epoca: b64u(tramo(0x80, 8)), hasta: 3 }),
    firmado("respaldo", "PUT", `/api/buzon/${idAgente}/telefonos`, TS + 1000, {
      telefonos: [idTelefono], sesiones: [{ id: b64u(tramo(0xc0, 32)), dura: 900 }],
    }),
    firmado("deposito", "POST", `/api/buzon/${idTelefono}/mensajes`, TS + 2000, { t: "aviso", enc: "AAAA", ct: "BBBB" }),
  ];

  const vectores = {
    id_buzon: { pk_lectura_p256: hex(pkLectura), id: idTelefono },
    alta: { codigo, huella: huellaAlta(codigo) },
    firmados,
    registro: {
      ikm_relevo: hex(ikmRelevo), ikm_agente: hex(ikmAgente), publica_ed25519: hex(publicaEd),
      enc: hex(sobre.enc), ct: hex(sobre.ct),
    },
  };
  writeFileSync(destino, JSON.stringify(vectores, null, 2) + "\n");
  console.log("escrito " + destino);
} finally {
  await servidor.close();
}
