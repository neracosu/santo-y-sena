#!/usr/bin/env python3
"""Comprueba protocolo/vectores-archivo.json con otra implementacion (PyNaCl / libsodium y hashlib).

No usa nada del codigo del repositorio: de cada caso toma solo la semilla y los datos declarados (tamano, nombre,
tipo, nota), rehace todo lo demas y lo compara campo por campo con el JSON.
"""
import base64
import hashlib
import json
import pathlib
import struct
import sys

from nacl.bindings import crypto_aead_xchacha20poly1305_ietf_encrypt as cifrar

TROZO = 262144
MIB = 1048576
ETIQUETA = b"SyS v1 archivo"
TAMANOS = [10, 300000, 1048577]


def flujo(semilla, largo):
    """Bloque i = SHA-256(semilla || uint32_be(i)), como un solo flujo continuo."""
    bloques = (hashlib.sha256(semilla + struct.pack(">I", i)).digest() for i in range((largo + 31) // 32))
    return b"".join(bloques)[:largo]


def escalon(tamano):
    if tamano > MIB:
        return (tamano + MIB - 1) // MIB * MIB
    r = 1024
    while r < tamano:
        r *= 2
    return r


def rehacer(caso, primero):
    semilla = bytes.fromhex(caso["semilla"])
    tamano = caso["tamano"]
    azar = flujo(semilla, 16 + 32 + tamano)
    id_crudo, llave, datos = azar[:16], azar[16:48], azar[48:]
    nombre, tipo, nota = (caso[c].encode("utf-8") for c in ("nombre", "tipo", "nota"))
    resumen = hashlib.sha256(datos).digest()
    sobre = b"".join([
        b"\xff\x01", llave, resumen, struct.pack(">Q", tamano),
        struct.pack(">B", len(nombre)), nombre,
        struct.pack(">B", len(tipo)), tipo,
        struct.pack(">H", len(nota)), nota,
    ])
    relleno = escalon(tamano)
    claro = datos + bytes(relleno - tamano)
    total = (relleno + TROZO - 1) // TROZO
    aad = ETIQUETA + id_crudo
    trozos, cifrados = [], []
    for i in range(total):
        nonce = bytes(19) + struct.pack(">I", i) + (b"\x01" if i == total - 1 else b"\x00")
        cifrado = cifrar(claro[i * TROZO:(i + 1) * TROZO], aad, nonce, llave)
        cifrados.append(cifrado)
        trozos.append({
            "indice": i, "nonce": nonce.hex(), "aad": aad.hex(),
            "sha256_cifrado": hashlib.sha256(cifrado).hexdigest(),
        })
    esperado = {
        "semilla": semilla.hex(),
        "id": base64.urlsafe_b64encode(id_crudo).rstrip(b"=").decode("ascii"),
        "k_archivo": llave.hex(),
        "tamano": tamano,
        "nombre": caso["nombre"],
        "tipo": caso["tipo"],
        "nota": caso["nota"],
        "sha256": resumen.hex(),
        "sobre": sobre.hex(),
        "relleno": relleno,
        "trozos": trozos,
    }
    if primero:
        esperado["cifrado"] = b"".join(cifrados).hex()
    return esperado


def diferencia(esperado, publicado, ruta):
    """La ruta del primer campo distinto, o None."""
    if isinstance(esperado, dict) and isinstance(publicado, dict):
        for k in sorted(set(esperado) | set(publicado)):
            if k not in esperado or k not in publicado:
                return f"{ruta}.{k}"
            d = diferencia(esperado[k], publicado[k], f"{ruta}.{k}")
            if d:
                return d
        return None
    if isinstance(esperado, list) and isinstance(publicado, list):
        if len(esperado) != len(publicado):
            return ruta
        for i, (e, p) in enumerate(zip(esperado, publicado)):
            d = diferencia(e, p, f"{ruta}[{i}]")
            if d:
                return d
        return None
    return None if type(esperado) is type(publicado) and esperado == publicado else ruta


def fallar(mensaje):
    print(f"vectores de archivo: {mensaje}", file=sys.stderr)
    sys.exit(1)


def main():
    ruta = pathlib.Path(__file__).with_name("vectores-archivo.json")
    casos = json.loads(ruta.read_text(encoding="utf-8"))["casos"]
    if [c.get("tamano") for c in casos] != TAMANOS:
        fallar("no coincide el campo casos[].tamano")
    total = 0
    for n, caso in enumerate(casos):
        try:
            esperado = rehacer(caso, n == 0)
        except (KeyError, ValueError, AttributeError) as e:
            fallar(f"falta o no se puede leer un campo de casos[{n}]: {e}")
        d = diferencia(esperado, caso, f"casos[{n}]")
        if d:
            fallar(f"no coincide el campo {d}")
        total += len(esperado["trozos"])
    print(f"vectores de archivo: {len(casos)} casos, {total} trozos, todo coincide")


if __name__ == "__main__":
    main()
