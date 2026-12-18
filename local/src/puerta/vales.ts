// Clave de los vales de la puerta (spec 13.6): Ed25519 propia en <estado>/firma-puerta.json (600), distinta de
// la identidad del agente ante el relevo. Se crea la primera vez que hace falta.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { azar, b64u, deB64u, firmaNueva, firmar, verificar, type Bytes } from '@santo-y-sena/nucleo/primitivas';
import { firmarVale, VIGENCIA_VALE_MS } from '@santo-y-sena/nucleo/puerta';
import { escribirAtomico600 } from '../telefonos.js';

const utf8 = (s: string): Bytes => new TextEncoder().encode(s);

type ArchivoFirma = { version: 1; privada: string; publica: string };

export class ErrorFirmaPuerta extends Error {
  constructor(m = 'El archivo de la firma de la puerta (firma-puerta.json) no es válido.') {
    super(m);
    this.name = 'ErrorFirmaPuerta';
  }
}

function bytes32(s: unknown): Bytes {
  if (typeof s !== 'string') throw new ErrorFirmaPuerta();
  let b: Bytes;
  try {
    b = deB64u(s);
  } catch {
    throw new ErrorFirmaPuerta();
  }
  if (b.length !== 32) throw new ErrorFirmaPuerta();
  return b;
}

function leer(ruta: string): { publica: Bytes; privada: Bytes } {
  // lleva una llave privada: con permisos abiertos no se usa
  if ((statSync(ruta).mode & 0o077) !== 0) {
    throw new ErrorFirmaPuerta('firma-puerta.json tiene permisos abiertos; debe ser 600 y del usuario santo.');
  }
  let j: Partial<ArchivoFirma>;
  try {
    j = JSON.parse(readFileSync(ruta, 'utf8')) as Partial<ArchivoFirma>;
  } catch {
    throw new ErrorFirmaPuerta();
  }
  if (j.version !== 1) throw new ErrorFirmaPuerta();
  const privada = bytes32(j.privada);
  const publica = bytes32(j.publica);
  const prueba = utf8('SyS v1 vale prueba');
  if (!verificar(publica, prueba, firmar(privada, prueba))) throw new ErrorFirmaPuerta();
  return { publica, privada };
}

async function cargar(ruta: string): Promise<{ publica: Bytes; privada: Bytes }> {
  if (existsSync(ruta)) return leer(ruta);
  const f = firmaNueva();
  const archivo: ArchivoFirma = { version: 1, privada: b64u(f.privada), publica: b64u(f.publica) };
  try {
    await escribirAtomico600(ruta, utf8(JSON.stringify(archivo) + '\n'), { sinPisar: true });
  } catch (e) {
    // otro proceso la creo a la vez: vale la suya
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return leer(ruta);
    throw e;
  }
  return f;
}

export type DatosVale = { host: string; idPersona: string; idSistema: string; ip: string; tope: number };

/** La firma de los vales: se carga (o se crea) una sola vez. */
export class FirmaVales {
  private lista: Promise<{ publica: Bytes; privada: Bytes }> | undefined;

  constructor(
    private readonly ruta: string,
    private readonly reloj: () => number,
  ) {}

  private par(): Promise<{ publica: Bytes; privada: Bytes }> {
    if (!this.lista) {
      const p = cargar(this.ruta);
      this.lista = p;
      // si fallo, el proximo pedido vuelve a intentar
      p.catch(() => {
        if (this.lista === p) this.lista = undefined;
      });
    }
    return this.lista;
  }

  async publica(): Promise<Bytes> {
    return (await this.par()).publica.slice();
  }

  /** vf de un vale nuevo: idVale al azar, vence a los 60 s. */
  async firmar(d: DatosVale): Promise<string> {
    const { privada } = await this.par();
    return firmarVale(privada, { id: azar(16), ...d, vence: this.reloj() + VIGENCIA_VALE_MS });
  }
}
