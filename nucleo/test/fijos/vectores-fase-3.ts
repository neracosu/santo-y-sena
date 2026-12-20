// Vectores de la fase 3 (nomina, pase de plan y aprobadores de respaldo). Mismo metodo que vectores.ts: el azar se
// sustituye por el generador de la semilla SOLO mientras corre generarVectoresFase3. Flujo de azar propio:
// semilla_fase_3 = SHA-256("SyS v1 nomina" || semilla). Como en v1, enc y ct de HPKE quedan fuera.
import { ed25519 } from "@noble/curves/ed25519.js";
import { fijarAzar } from "../../src/azar-interno.js";
import { derivarK, recibirSolicitud } from "../../src/aprobacion.js";
import { calcularCodigo } from "../../src/codigo.js";
import { ETIQUETA_COMPROMISO } from "../../src/constantes.js";
import { crearInvitacion, formatearEnlace, idCrudo } from "../../src/invitacion.js";
import {
  cifrarNombre, eslabonNomina, nominaInicial, nominaSiguiente, ETIQUETA_NOMBRES, ETIQUETA_NOMINA, type Miembro, type Rol,
} from "../../src/nomina.js";
import { codificarInvitacionEquipo, ETIQUETA_ALTA, ETIQUETA_BAJA, firmarAlta, firmarBaja } from "../../src/alta.js";
import { ETIQUETA_BITACORA_CADENA, ETIQUETA_BITACORA_ENTRADA, firmarEntrada, sellarEntrada, TIPOS_BITACORA, type TipoBitacora } from "../../src/bitacora.js";
import { emitirPase, ETIQUETA_PASE } from "../../src/pase.js";
import { azar, b64u, concatenar, deB64u, hkdf, hpkeNuevoDesde, sha256, type Bytes } from "../../src/primitivas.js";
import {
  abrirCustodia, aprobarComoRespaldo, crearCustodia,
  ETIQUETA_CUSTODIA, ETIQUETA_DELEGACION, ETIQUETA_RESPALDO_APROBACION, ETIQUETA_RESPALDO_ENTREGA,
} from "../../src/respaldo.js";
import { AHORA_VECTORES, generadorDesdeSemilla, SECRETO_VECTORES } from "./vectores.js";

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);
const hex = (b: Bytes): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const NOTAS =
  "Vectores deterministas de la fase 3 de Santo y Sena (nomina, pase de plan, aprobadores de respaldo, alta y bitacora). Todo es hex " +
  "salvo donde se indica. El azar sale del generador de vectores-v1.json (bloque i = SHA-256(semilla_fase_3 || uint32_be(i)), " +
  "flujo continuo) con semilla_fase_3 = SHA-256(\"SyS v1 nomina\" || semilla), en este orden: por cada persona (ana, beto, " +
  "caro) sk (32, semilla Ed25519) e ikm_hpke (32); equipo (16); k_equipo (32); el nonce del nombre de ana, de beto y de caro " +
  "(24 cada uno); sk_emision (32); de la invitacion de ana: id (16), k_enlace (32), k_aprob (32), nonce (24); ikm_R (32); " +
  "n_R (32); n_B (32, el reto que genera el respaldo al recibir C); de dani, que pide el alta: sk (32), ikm_hpke (32) y el " +
  "nonce de su nombre (24). La bitacora y la baja no usan azar. Las llaves HPKE son DeriveKeyPair(ikm) (RFC 9180, 0x0020). " +
  "enc y ct de HPKE NO se incluyen (la clave efimera de Seal no se puede fijar): van la llave publica, info, aad y plano de " +
  "cada sellado. El nombre cifrado de cada persona es el mismo en todas las nominas. Datos de prueba: nada es real.";

// No admite llamadas solapadas: fijarAzar es global.
export async function generarVectoresFase3(semilla: Bytes): Promise<Record<string, unknown>> {
  const semillaFase3 = sha256(utf8(ETIQUETA_NOMINA), semilla);
  fijarAzar(generadorDesdeSemilla(semillaFase3));
  try {
    const persona = async (nombre: string) => {
      const privada = azar(32);
      const ikm = azar(32);
      return { nombre, firma: { privada, publica: ed25519.getPublicKey(privada) }, ikm, hpke: await hpkeNuevoDesde(ikm) };
    };
    const ana = await persona("Ana");
    const beto = await persona("Beto");
    const caro = await persona("Carolina Pérez");
    const equipo = azar(16);
    const kEquipo = azar(32);

    // ---------- nomina ----------
    const cifrados = new Map<string, Bytes>();
    for (const p of [ana, beto, caro]) cifrados.set(p.nombre, cifrarNombre(kEquipo, equipo, p.firma.publica, p.nombre));
    const m = (p: typeof ana, rol: Rol): Miembro => ({ ik: p.firma.publica, hpke: p.hpke.publica, rol, nombreCifrado: cifrados.get(p.nombre)! });
    const n1 = nominaInicial({ equipo, admin: ana.firma, miembros: [m(ana, "admin")] });
    const n2 = nominaSiguiente({ anterior: n1, admin: ana.firma, miembros: [m(ana, "admin"), m(beto, "miembro")] });
    const n3 = nominaSiguiente({ anterior: n2, admin: ana.firma, miembros: [m(ana, "admin"), m(beto, "admin"), m(caro, "miembro")] });
    const n4 = nominaSiguiente({ anterior: n3, admin: beto.firma, miembros: [m(beto, "admin"), m(caro, "miembro")] });
    const verPersona = (p: typeof ana) => {
      const c = cifrados.get(p.nombre)!;
      const plano = new Uint8Array(65);
      plano[0] = utf8(p.nombre).length;
      plano.set(utf8(p.nombre), 1);
      return {
        nombre_texto: p.nombre, sk: hex(p.firma.privada), ik: hex(p.firma.publica), ikm_hpke: hex(p.ikm), hpke: hex(p.hpke.publica),
        nombre_nonce: hex(c.subarray(0, 24)), nombre_plano: hex(plano), nombre_aad: hex(concatenar(equipo, p.firma.publica)),
        nombre_cifrado: hex(c),
      };
    };
    const verNomina = (doc: Bytes, firmante: string, miembros: string[]) => {
      const cuerpo = doc.subarray(0, doc.length - 64);
      return {
        firmante, miembros_en_orden: miembros, cuerpo: hex(cuerpo), mensaje_firmado: hex(concatenar(utf8(ETIQUETA_NOMINA), cuerpo)),
        firma: hex(doc.subarray(doc.length - 64)), documento: hex(doc), eslabon: hex(eslabonNomina(doc)),
      };
    };
    const orden = (ps: Array<[typeof ana, Rol]>): string[] =>
      [...ps].sort(([a], [b]) => (hex(a.firma.publica) < hex(b.firma.publica) ? -1 : 1)).map(([p, rol]) => `${p.nombre}:${rol}`);

    // ---------- pase de plan ----------
    const skEmision = azar(32);
    const desde = AHORA_VECTORES / 1000;
    const hasta = desde + 365 * 86400;
    const pase = emitirPase({ equipo, plan: "equipo", cupo: 8, desde, hasta }, skEmision);

    // ---------- respaldo: ana envia, beto aprueba ----------
    const inv = crearInvitacion(SECRETO_VECTORES, ana.firma, AHORA_VECTORES);
    const { registro, fragmento, guardado } = inv;
    const kAprob = guardado.kAprob.slice();
    const custodia = await crearCustodia({
      emisor: ana.firma, guardado, registro, respaldo: { ik: beto.firma.publica, hpke: beto.hpke.publica }, ahora: AHORA_VECTORES,
    });
    const abierta = await abrirCustodia({
      custodia, respaldo: { publica: beto.firma.publica, par: beto.hpke.par }, emisorPublica: ana.firma.publica, ahora: AHORA_VECTORES,
    });
    const ikmR = azar(32);
    const R = await hpkeNuevoDesde(ikmR);
    const nR = azar(32);
    const compromiso = sha256(utf8(ETIQUETA_COMPROMISO), R.publica, nR);
    const nB = recibirSolicitud(abierta.guardado, compromiso, AHORA_VECTORES);
    const codigo = calcularCodigo(registro.id, ana.firma.publica, R.publica, nB, nR);
    const entrega = await aprobarComoRespaldo({
      respaldo: beto.firma, custodia: abierta, registro, publicaR: R.publica, nR, codigoEscrito: codigo, ahora: AHORA_VECTORES,
    });
    const id = idCrudo(registro.id);
    const D = custodia.delegacion;

    // ---------- alta: dani recibio la invitacion al equipo y pide entrar ----------
    const dani = await persona("Dani");
    const nombreDani = cifrarNombre(kEquipo, equipo, dani.firma.publica, dani.nombre);
    cifrados.set(dani.nombre, nombreDani);
    const alta = firmarAlta({ equipo, hpke: dani.hpke.publica, nombreCifrado: nombreDani }, dani.firma);

    // ---------- baja: caro deja el equipo; nombra la ultima nomina (la serie 4), donde figura ----------
    const baja = firmarBaja({ equipo, eslabon: eslabonNomina(n4) }, caro.firma);

    // ---------- bitacora: tres entradas selladas por S, una cada segundo ----------
    const hechos: Array<{ tipo: TipoBitacora; actor: typeof ana; id?: string; sujeto?: Bytes }> = [
      { tipo: "alta", actor: ana, sujeto: beto.firma.publica },
      { tipo: "enlace-respaldo", actor: ana, id: registro.id, sujeto: beto.firma.publica },
      { tipo: "aprobar", actor: beto, id: registro.id },
    ];
    const u64 = (n: number): Bytes => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), false); return b; };
    let hashPrevio: Bytes = new Uint8Array(32);
    const bitacora = hechos.map((h, k) => {
      const ts = AHORA_VECTORES + k * 1000;
      const sello = ts + 250;
      const entrada = firmarEntrada({ equipo, tipo: h.tipo, ts, ...(h.id ? { id: h.id } : {}), ...(h.sujeto ? { sujeto: h.sujeto } : {}) }, h.actor.firma);
      const r = sellarEntrada(k + 1, hashPrevio, entrada, sello);
      const fila = {
        n: r.n, tipo: h.tipo, tipo_byte: TIPOS_BITACORA[h.tipo], actor: h.actor.nombre.toLowerCase(), id_hex: h.id ? hex(idCrudo(h.id)) : hex(new Uint8Array(16)),
        sujeto: hex(h.sujeto ?? new Uint8Array(32)), ts, cuerpo: hex(entrada.subarray(0, 106)),
        mensaje_firmado: hex(concatenar(utf8(ETIQUETA_BITACORA_ENTRADA), entrada.subarray(0, 106))), firma: hex(entrada.subarray(106)), entrada: hex(entrada),
        sello, anterior: hex(hashPrevio), cadena_entrada_hash: hex(concatenar(utf8(ETIQUETA_BITACORA_CADENA), hashPrevio, entrada, u64(sello))), hash: hex(deB64u(r.hash)),
        registro: r,
      };
      hashPrevio = deB64u(r.hash);
      return fila;
    });

    return {
      version: 1,
      notas: NOTAS,
      semilla: hex(semilla),
      semilla_fase_3: hex(semillaFase3),
      ahora_ms: AHORA_VECTORES,
      nomina: {
        equipo: hex(equipo),
        k_equipo: hex(kEquipo),
        k_nombres: hex(hkdf(kEquipo, equipo, ETIQUETA_NOMBRES, 32)),
        llave_admin_fijada: hex(ana.firma.publica),
        personas: { ana: verPersona(ana), beto: verPersona(beto), caro: verPersona(caro) },
        cadena: [
          verNomina(n1, "ana", orden([[ana, "admin"]])),
          verNomina(n2, "ana", orden([[ana, "admin"], [beto, "miembro"]])),
          verNomina(n3, "ana", orden([[ana, "admin"], [beto, "admin"], [caro, "miembro"]])),
          verNomina(n4, "beto", orden([[beto, "admin"], [caro, "miembro"]])),
        ],
      },
      pase: {
        sk_emision: hex(skEmision),
        pk_emision: hex(ed25519.getPublicKey(skEmision)),
        equipo: hex(equipo),
        plan: "equipo",
        plan_byte: 1,
        cupo: 8,
        desde,
        hasta,
        cuerpo: hex(pase.subarray(0, 38)),
        mensaje_firmado: hex(concatenar(utf8(ETIQUETA_PASE), pase.subarray(0, 38))),
        firma: hex(pase.subarray(38)),
        pase: hex(pase),
      },
      respaldo: {
        secreto_texto: SECRETO_VECTORES,
        emisor: "ana",
        respaldo: "beto",
        id: registro.id,
        id_hex: hex(id),
        IK_E: hex(ana.firma.publica),
        IK_B: hex(beto.firma.publica),
        hpke_B: hex(beto.hpke.publica),
        k_enlace: hex(fragmento.kEnlace),
        k_aprob: hex(kAprob),
        K: hex(derivarK(fragmento.kEnlace, kAprob, registro.id)),
        nonce: hex(registro.nonce),
        c: hex(registro.cifrado),
        hash_cifrado: hex(sha256(registro.nonce, registro.cifrado)),
        creada: registro.creada,
        vence: registro.vence,
        enlace: formatearEnlace("https://example.org", registro.id, fragmento),
        D: hex(D),
        delegacion_mensaje_firmado: hex(concatenar(utf8(ETIQUETA_DELEGACION), D)),
        firma_D: hex(custodia.firmaDelegacion),
        custodia_hpke_info: hex(concatenar(utf8(ETIQUETA_CUSTODIA), id)),
        custodia_hpke_aad: hex(concatenar(D, custodia.firmaDelegacion)),
        custodia_hpke_plano: hex(kAprob),
        ikm_R: hex(ikmR),
        pk_R: hex(R.publica),
        n_R: hex(nR),
        C: hex(compromiso),
        n_B: hex(nB),
        code: codigo,
        A: hex(entrega.aprobado),
        aprobacion_mensaje_firmado: hex(concatenar(utf8(ETIQUETA_RESPALDO_APROBACION), entrega.aprobado, D)),
        firma: hex(entrega.firma),
        entrega_hpke_info: hex(concatenar(utf8(ETIQUETA_RESPALDO_ENTREGA), id)),
        entrega_hpke_aad: hex(concatenar(entrega.aprobado, D)),
        entrega_hpke_plano: hex(kAprob),
      },
      alta: {
        invitacion_texto: codificarInvitacionEquipo({ equipo, llaveAdmin: ana.firma.publica, kEquipo }),
        invitacion_partes_b64u: [b64u(equipo), b64u(ana.firma.publica), b64u(kEquipo)],
        candidato: verPersona(dani),
        cuerpo: hex(alta.subarray(0, 186)),
        mensaje_firmado: hex(concatenar(utf8(ETIQUETA_ALTA), alta.subarray(0, 186))),
        firma: hex(alta.subarray(186)),
        alta: hex(alta),
      },
      bitacora,
      baja: {
        quien: "caro", ik: hex(caro.firma.publica), serie: 4, eslabon: hex(eslabonNomina(n4)), cuerpo: hex(baja.subarray(0, 81)),
        mensaje_firmado: hex(concatenar(utf8(ETIQUETA_BAJA), baja.subarray(0, 81))), firma: hex(baja.subarray(81)), baja: hex(baja),
      },
    };
  } finally {
    fijarAzar(null);
  }
}
