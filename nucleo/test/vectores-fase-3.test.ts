// Vectores de la fase 3: el JSON publicado coincide con lo que genera el codigo, se recalcula sin src/ (solo
// @noble y lo que dice la especificacion) y lo aceptan los verificadores.
import { describe, it, expect } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import guardados from "../../protocolo/vectores-fase-3.json";
import vectoresV1 from "../../protocolo/vectores-v1.json";
import { generarVectoresFase3 } from "./fijos/vectores-fase-3.js";
import { generarVectores, SEMILLA_V1 } from "./fijos/vectores.js";
import { abrirNombre, buscarMiembro, verificarCadena, verificarNominaSiguiente } from "../src/nomina.js";
import { verificarPase } from "../src/pase.js";
import { leerInvitacionEquipo, miembroDeAlta, verificarAlta, verificarBaja } from "../src/alta.js";
import { bitacoraACsv, verificarBitacora } from "../src/bitacora.js";
import { abrirConRespaldo, abrirCustodia, leerDelegacion } from "../src/respaldo.js";
import { leerEnlace } from "../src/invitacion.js";
import { hpkeAbrir, hpkeNuevoDesde, hpkeSellar } from "../src/primitivas.js";

const deHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const aHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const u8 = (t: string): Uint8Array => new TextEncoder().encode(t);
const cat = (...p: Uint8Array[]): Uint8Array => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let n = 0; for (const x of p) { o.set(x, n); n += x.length; } return o; };
const u64 = (n: number): Uint8Array => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), false); return b; };
const b64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const firmaValida = (firma: string, mensaje: Uint8Array, pk: string): boolean => ed25519.verify(deHex(firma), mensaje, deHex(pk), { zip215: false });

const N = guardados.nomina;
const P = guardados.pase;
const B = guardados.respaldo;
type Persona = typeof N.personas.ana;
const personas: Record<string, Persona> = N.personas;

describe("vectores de la fase 3", () => {
  it("el JSON guardado coincide con el generado, y generar no cambia los vectores v1", async () => {
    expect(guardados).toEqual(JSON.parse(JSON.stringify(await generarVectoresFase3(SEMILLA_V1))));
    expect(vectoresV1).toEqual(JSON.parse(JSON.stringify(await generarVectores(SEMILLA_V1))));
  });

  it("nomina: nombres, cuerpos, firmas y eslabones se recalculan sin src/", () => {
    const equipo = deHex(N.equipo);
    expect(aHex(sha256(cat(u8("SyS v1 nomina"), deHex(guardados.semilla))))).toBe(guardados.semilla_fase_3);
    const kNombres = hkdf(sha256, deHex(N.k_equipo), equipo, u8("SyS v1 nombres"), 32);
    expect(aHex(kNombres)).toBe(N.k_nombres);
    for (const p of Object.values(personas)) {
      expect(aHex(ed25519.getPublicKey(deHex(p.sk)))).toBe(p.ik);
      const texto = u8(p.nombre_texto);
      const plano = new Uint8Array(65);
      plano[0] = texto.length;
      plano.set(texto, 1);
      expect(aHex(plano)).toBe(p.nombre_plano);
      const aad = cat(equipo, deHex(p.ik));
      expect(aHex(aad)).toBe(p.nombre_aad);
      const c = xchacha20poly1305(kNombres, deHex(p.nombre_nonce), aad).encrypt(plano);
      expect(aHex(cat(deHex(p.nombre_nonce), c))).toBe(p.nombre_cifrado);
      expect(p.nombre_cifrado.length).toBe(105 * 2);
    }
    let anterior = new Uint8Array(32);
    N.cadena.forEach((n, i) => {
      const filas = n.miembros_en_orden.map((x) => {
        const [nombre, rol] = x.split(":") as [string, string];
        const p = Object.values(personas).find((q) => q.nombre_texto === nombre)!;
        return cat(deHex(p.ik), deHex(p.hpke), Uint8Array.of(rol === "admin" ? 1 : 2), deHex(p.nombre_cifrado));
      });
      const firmante = personas[n.firmante]!;
      const cuerpo = cat(
        Uint8Array.of(1), equipo, u64(i + 1), anterior, deHex(firmante.ik), Uint8Array.of(0, filas.length), ...filas,
      );
      expect(aHex(cuerpo), `nomina ${i + 1}`).toBe(n.cuerpo);
      expect(aHex(cat(u8("SyS v1 nomina"), cuerpo))).toBe(n.mensaje_firmado);
      expect(firmaValida(n.firma, cat(u8("SyS v1 nomina"), cuerpo), firmante.ik)).toBe(true);
      expect(aHex(ed25519.sign(cat(u8("SyS v1 nomina"), cuerpo), deHex(firmante.sk)))).toBe(n.firma);
      expect(n.documento).toBe(n.cuerpo + n.firma);
      anterior = sha256(cat(u8("SyS v1 eslabon"), deHex(n.documento)));
      expect(aHex(anterior)).toBe(n.eslabon);
    });
    // los ik van en orden ascendente estricto
    for (const n of N.cadena) {
      const iks = n.miembros_en_orden.map((x) => Object.values(personas).find((q) => q.nombre_texto === x.split(":")[0])!.ik);
      expect(iks).toEqual([...iks].sort());
    }
  });

  it("nomina: los verificadores aceptan la cadena publicada y abren los nombres", () => {
    const docs = N.cadena.map((n) => deHex(n.documento));
    const ancla = { equipo: deHex(N.equipo), llaveAdmin: deHex(N.llave_admin_fijada) };
    const ultima = verificarCadena(docs, ancla);
    expect(ultima.serie).toBe(4);
    expect(buscarMiembro(ultima, deHex(N.personas.ana.ik))).toBeNull(); // beto saco a ana
    expect(buscarMiembro(ultima, deHex(N.personas.beto.ik))?.rol).toBe("admin");
    expect(abrirNombre(deHex(N.k_equipo), ancla.equipo, buscarMiembro(ultima, deHex(N.personas.caro.ik))!)).toBe("Carolina Pérez");
    // la 4 no encadena con la 2
    expect(() => verificarNominaSiguiente(docs[1]!, docs[3]!)).toThrow();
  });

  it("pase de plan: se recalcula sin src/ y verificarPase lo acepta dentro de su vigencia", () => {
    expect(aHex(ed25519.getPublicKey(deHex(P.sk_emision)))).toBe(P.pk_emision);
    const cupo = new Uint8Array(4);
    new DataView(cupo.buffer).setUint32(0, P.cupo, false);
    const cuerpo = cat(Uint8Array.of(1), deHex(P.equipo), Uint8Array.of(P.plan_byte), cupo, u64(P.desde), u64(P.hasta));
    expect(cuerpo.length).toBe(38);
    expect(aHex(cuerpo)).toBe(P.cuerpo);
    expect(aHex(cat(u8("SyS v1 pase-plan"), cuerpo))).toBe(P.mensaje_firmado);
    expect(aHex(ed25519.sign(cat(u8("SyS v1 pase-plan"), cuerpo), deHex(P.sk_emision)))).toBe(P.firma);
    expect(P.pase).toBe(P.cuerpo + P.firma);
    expect(P.equipo).toBe(N.equipo);
    const p = verificarPase(deHex(P.pase), { emision: deHex(P.pk_emision), equipo: deHex(P.equipo), ahora: guardados.ahora_ms });
    expect(p).toMatchObject({ plan: P.plan, cupo: P.cupo, desde: P.desde, hasta: P.hasta });
    expect(() => verificarPase(deHex(P.pase), { emision: deHex(P.pk_emision), equipo: deHex(P.equipo), ahora: P.hasta * 1000 })).toThrow();
  });

  it("respaldo: delegacion, codigo, A y firma del respaldo se recalculan sin src/", () => {
    const id = deHex(B.id_hex);
    expect(B.IK_E).toBe(N.personas.ana.ik);
    expect(B.IK_B).toBe(N.personas.beto.ik);
    expect(B.hpke_B).toBe(N.personas.beto.hpke);
    const hc = sha256(cat(deHex(B.nonce), deHex(B.c)));
    expect(aHex(hc)).toBe(B.hash_cifrado);
    // D = version || id || IK_E || IK_B || SHA-256(nonce || c) || vence
    const D = cat(Uint8Array.of(1), id, deHex(B.IK_E), deHex(B.IK_B), hc, u64(B.vence));
    expect(D.length).toBe(121);
    expect(aHex(D)).toBe(B.D);
    expect(aHex(cat(u8("SyS v1 delegacion"), D))).toBe(B.delegacion_mensaje_firmado);
    expect(aHex(ed25519.sign(cat(u8("SyS v1 delegacion"), D), deHex(N.personas.ana.sk)))).toBe(B.firma_D);
    expect(aHex(cat(u8("SyS v1 custodia"), id))).toBe(B.custodia_hpke_info);
    expect(aHex(cat(D, deHex(B.firma_D)))).toBe(B.custodia_hpke_aad);
    expect(B.custodia_hpke_plano).toBe(B.k_aprob);
    // compromiso y codigo: los de v1, con IK_E (no IK_B) y el reto del respaldo
    expect(aHex(sha256(cat(u8("SyS v1 compromiso"), deHex(B.pk_R), deHex(B.n_R))))).toBe(B.C);
    const d = sha256(cat(u8("SyS v1 codigo"), id, deHex(B.IK_E), deHex(B.pk_R), deHex(B.n_B), deHex(B.n_R)));
    const n = ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) >>> 0;
    expect(String(n % 10000).padStart(4, "0")).toBe(B.code);
    // A es el de v1; la firma es de IK_B sobre "SyS v1 respaldo-aprobacion" || A || D
    const cab = cat(Uint8Array.of(1), id, deHex(B.IK_E));
    const A = cat(cab, id, deHex(B.pk_R), hc, u64(B.vence));
    expect(aHex(A)).toBe(B.A);
    const firmado = cat(u8("SyS v1 respaldo-aprobacion"), A, D);
    expect(aHex(firmado)).toBe(B.aprobacion_mensaje_firmado);
    expect(aHex(ed25519.sign(firmado, deHex(N.personas.beto.sk)))).toBe(B.firma);
    expect(firmaValida(B.firma, firmado, B.IK_E)).toBe(false);
    expect(aHex(cat(u8("SyS v1 respaldo-entrega"), id))).toBe(B.entrega_hpke_info);
    expect(aHex(cat(A, D))).toBe(B.entrega_hpke_aad);
    expect(B.entrega_hpke_plano).toBe(B.k_aprob);
    // K y el secreto
    const K = hkdf(sha256, cat(deHex(B.k_enlace), deHex(B.k_aprob)), id, u8("SyS v1 secreto"), 32);
    expect(aHex(K)).toBe(B.K);
    expect(new TextDecoder().decode(xchacha20poly1305(K, deHex(B.nonce), cab).decrypt(deHex(B.c)))).toBe(B.secreto_texto);
  });

  it("respaldo: con los insumos HPKE publicados el respaldo abre la custodia y R abre el secreto", async () => {
    const parB = await hpkeNuevoDesde(deHex(N.personas.beto.ikm_hpke));
    expect(aHex(parB.publica)).toBe(B.hpke_B);
    const parR = await hpkeNuevoDesde(deHex(B.ikm_R));
    expect(aHex(parR.publica)).toBe(B.pk_R);
    // custodia: sellar con lo publicado y abrir con el codigo
    const sC = await hpkeSellar(deHex(B.hpke_B), deHex(B.custodia_hpke_info), deHex(B.custodia_hpke_aad), deHex(B.custodia_hpke_plano));
    const abierta = await abrirCustodia({
      custodia: { version: 1, id: B.id, delegacion: deHex(B.D), firmaDelegacion: deHex(B.firma_D), ...sC },
      respaldo: { publica: deHex(B.IK_B), par: parB.par }, emisorPublica: deHex(B.IK_E), ahora: guardados.ahora_ms,
    });
    expect(aHex(abierta.guardado.kAprob)).toBe(B.k_aprob);
    expect(leerDelegacion(deHex(B.D))).toMatchObject({ id: B.id, vence: B.vence });
    // entrega: sellar con lo publicado y abrir como R
    const sE = await hpkeSellar(deHex(B.pk_R), deHex(B.entrega_hpke_info), deHex(B.entrega_hpke_aad), deHex(B.entrega_hpke_plano));
    expect(aHex(await hpkeAbrir(parR.par, sE.enc, deHex(B.entrega_hpke_info), deHex(B.entrega_hpke_aad), sE.ct))).toBe(B.k_aprob);
    const res = await abrirConRespaldo({
      registro: { version: 1, id: B.id, cifrado: deHex(B.c), nonce: deHex(B.nonce), emisorPublica: deHex(B.IK_E), creada: B.creada, vence: B.vence },
      fragmento: leerEnlace(B.enlace).fragmento,
      estado: { publica: parR.publica, par: parR.par, nR: deHex(B.n_R) },
      entrega: { version: 1, aprobado: deHex(B.A), firma: deHex(B.firma), delegacion: deHex(B.D), firmaDelegacion: deHex(B.firma_D), ...sE },
      ahora: guardados.ahora_ms,
    });
    expect(res.secreto).toBe(B.secreto_texto);
    expect(aHex(res.respaldo)).toBe(B.IK_B);
  });

  it("alta: la invitacion, el nombre, el cuerpo y la firma del candidato se recalculan sin src/, y el verificador la acepta", () => {
    const A = guardados.alta;
    const c = A.candidato;
    const equipo = deHex(N.equipo);
    expect(A.invitacion_texto).toBe(`sys-equipo.1.${b64(equipo)}.${b64(deHex(N.llave_admin_fijada))}.${b64(deHex(N.k_equipo))}`);
    expect(A.invitacion_partes_b64u).toEqual(A.invitacion_texto.split(".").slice(2));
    const inv = leerInvitacionEquipo(A.invitacion_texto);
    expect([aHex(inv.equipo), aHex(inv.llaveAdmin), aHex(inv.kEquipo)]).toEqual([N.equipo, N.llave_admin_fijada, N.k_equipo]);
    expect(aHex(ed25519.getPublicKey(deHex(c.sk)))).toBe(c.ik);
    const cifrado = cat(deHex(c.nombre_nonce), xchacha20poly1305(deHex(N.k_nombres), deHex(c.nombre_nonce), cat(equipo, deHex(c.ik))).encrypt(deHex(c.nombre_plano)));
    expect(aHex(cifrado)).toBe(c.nombre_cifrado);
    const cuerpo = cat(Uint8Array.of(1), equipo, deHex(c.ik), deHex(c.hpke), cifrado);
    expect(cuerpo.length).toBe(186);
    expect(aHex(cuerpo)).toBe(A.cuerpo);
    const firmado = cat(u8("SyS v1 alta-equipo"), cuerpo);
    expect(aHex(firmado)).toBe(A.mensaje_firmado);
    expect(aHex(ed25519.sign(firmado, deHex(c.sk)))).toBe(A.firma);
    expect(A.alta).toBe(A.cuerpo + A.firma);
    const leida = verificarAlta(deHex(A.alta), equipo);
    expect(abrirNombre(deHex(N.k_equipo), equipo, miembroDeAlta(leida, "miembro"))).toBe(c.nombre_texto);
  });

  it("baja: el cuerpo y la firma de quien sale se recalculan sin src/, y el verificador la acepta", () => {
    const J = guardados.baja;
    const equipo = deHex(N.equipo);
    expect(J.ik).toBe(personas[J.quien]!.ik);
    expect(J.eslabon).toBe(N.cadena[J.serie - 1]!.eslabon);
    const cuerpo = cat(Uint8Array.of(1), equipo, deHex(J.ik), deHex(J.eslabon));
    expect(cuerpo.length).toBe(81);
    expect(aHex(cuerpo)).toBe(J.cuerpo);
    const firmado = cat(u8("SyS v1 baja-equipo"), cuerpo);
    expect(aHex(firmado)).toBe(J.mensaje_firmado);
    expect(aHex(ed25519.sign(firmado, deHex(personas[J.quien]!.sk)))).toBe(J.firma);
    expect(J.baja).toBe(J.cuerpo + J.firma);
    expect(J.baja.length).toBe(145 * 2);
    const leida = verificarBaja(deHex(J.baja), equipo);
    expect([aHex(leida.ik), aHex(leida.eslabon)]).toEqual([J.ik, J.eslabon]);
  });

  it("bitacora: cuerpo, firma y cadena de cada entrada se recalculan sin src/, y el verificador acepta la cadena", () => {
    const equipo = deHex(N.equipo);
    let previo = new Uint8Array(32);
    for (const [k, f] of guardados.bitacora.entries()) {
      const actor = personas[f.actor]!;
      const cuerpo = cat(Uint8Array.of(1), equipo, Uint8Array.of(f.tipo_byte), deHex(actor.ik), deHex(f.id_hex), deHex(f.sujeto), u64(f.ts));
      expect(cuerpo.length).toBe(106);
      expect(aHex(cuerpo)).toBe(f.cuerpo);
      const firmado = cat(u8("SyS v1 bitacora-entrada"), cuerpo);
      expect(aHex(firmado)).toBe(f.mensaje_firmado);
      expect(aHex(ed25519.sign(firmado, deHex(actor.sk)))).toBe(f.firma);
      expect(f.entrada).toBe(f.cuerpo + f.firma);
      expect(f.n).toBe(k + 1);
      expect(f.anterior).toBe(aHex(previo));
      const encadenado = cat(u8("SyS v1 bitacora-cadena"), previo, deHex(f.entrada), u64(f.sello));
      expect(aHex(encadenado)).toBe(f.cadena_entrada_hash);
      previo = sha256(encadenado);
      expect(aHex(previo)).toBe(f.hash);
      expect(f.registro).toEqual({
        n: f.n, anterior: b64(deHex(f.anterior)), entrada: b64(deHex(f.entrada)),
        sello: f.sello, hash: b64(deHex(f.hash)),
      });
    }
    const registros = guardados.bitacora.map((f) => f.registro);
    expect(verificarBitacora(registros, equipo).map((e) => e.tipo)).toEqual(["alta", "enlace-respaldo", "aprobar"]);
    expect(bitacoraACsv(registros).split("\r\n")[2]!.split(",").slice(0, 5)).toEqual([
      "2", new Date(guardados.bitacora[1]!.sello).toISOString(), "enlace-respaldo", N.personas.ana.ik, B.id_hex,
    ]);
  });
});
