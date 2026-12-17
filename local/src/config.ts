import { join } from 'node:path';

const INSTALACION = '/opt/santo/';
const ESTADO_DEFECTO = '/var/lib/santo';
const SOCKET_DEFECTO = '/run/santo/agente.sock';
// el relevo corre en este mismo servidor; Apache lo publica en https://santoysena.app/api/
const RELEVO_DEFECTO = 'http://127.0.0.1:3050';

// URL del punto de entrada (bin/santo.mjs la fija al arrancar)
let entrada: string | undefined;

/** La fija bin/santo.mjs con su import.meta.url. */
export function fijarEntrada(url: string | undefined): void {
  entrada = url;
}

/** ¿Esta URL de modulo esta dentro de la instalacion de root (/opt/santo/)? */
export function esInstalado(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'file:' && u.pathname.startsWith(INSTALACION);
  } catch {
    return false;
  }
}

export type Rutas = {
  estado: string;
  boveda: string;
  registro: string;
  socket: string;
  /** identidad del agente ante el relevo y para HPKE (600) */
  dispositivo: string;
  /** telefonos emparejados (600) */
  telefonos: string;
  /** URL base del relevo, sin barra final */
  relevo: string;
};

/**
 * Rutas de la boveda, el registro, el socket y la URL del relevo. Instalado en /opt/santo (el punto de
 * entrada o este mismo modulo), el entorno no cuenta: un SANTO_SOCKET puesto en el perfil de micuenta
 * llevaria la frase a un socket falso (I2). Fuera de /opt/santo (las pruebas) se usan SANTO_ESTADO,
 * SANTO_SOCKET y SANTO_RELEVO.
 */
export function rutas(): Rutas {
  const instalado = esInstalado(entrada) || esInstalado(import.meta.url);
  const estado = (!instalado && process.env.SANTO_ESTADO) || ESTADO_DEFECTO;
  const socket = (!instalado && process.env.SANTO_SOCKET) || SOCKET_DEFECTO;
  const relevo = (!instalado && process.env.SANTO_RELEVO) || RELEVO_DEFECTO;
  return {
    estado,
    boveda: join(estado, 'boveda.syb'),
    registro: join(estado, 'registro.jsonl'),
    socket,
    dispositivo: join(estado, 'dispositivo.json'),
    telefonos: join(estado, 'telefonos.json'),
    relevo,
  };
}
