import { dirname, join } from 'node:path';

const INSTALACION = '/opt/santo/';
const ESTADO_DEFECTO = '/var/lib/santo';
const SOCKET_DEFECTO = '/run/santo/agente.sock';
const SOCKET_PUERTA_DEFECTO = '/run/santo/puerta.sock';
// el relevo corre en este mismo servidor; Apache lo publica en https://app.santoysena.app/api/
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
  /** socket de la puerta (13.7); sin el, el agente no lo abre */
  socketPuerta?: string;
  /** clave Ed25519 de los vales (13.6, 600); por defecto junto a la boveda */
  firmaPuerta?: string;
  /** ids de personas cortadas (13.1, 600); por defecto junto a la boveda */
  cortadas?: string;
  /** caja de programas (fase 4, 600); por defecto junto a la boveda */
  programas?: string;
  /** llave de la caja de programas (600); por defecto junto a la boveda */
  llaveProgramas?: string;
  /** copia de los horarios por credencial (600, sin secretos); por defecto junto a la boveda */
  horarios?: string;
  /** codigo de alta ante el relevo (600), que deja instalar.sh; por defecto en `estado` */
  alta?: string;
};

/**
 * Rutas de la boveda, el registro, el socket y la URL del relevo. Instalado en /opt/santo (el punto de
 * entrada o este mismo modulo), el entorno no cuenta: un SANTO_SOCKET puesto en el perfil de micuenta
 * llevaria la frase a un socket falso (I2). Fuera de /opt/santo (las pruebas) se usan SANTO_ESTADO,
 * SANTO_SOCKET, SANTO_SOCKET_PUERTA y SANTO_RELEVO.
 */
export function rutas(): Rutas {
  const instalado = esInstalado(entrada) || esInstalado(import.meta.url);
  const estado = (!instalado && process.env.SANTO_ESTADO) || ESTADO_DEFECTO;
  const socket = (!instalado && process.env.SANTO_SOCKET) || SOCKET_DEFECTO;
  const relevo = (!instalado && process.env.SANTO_RELEVO) || RELEVO_DEFECTO;
  // fuera de /opt/santo, junto al socket del agente salvo que se diga otro (las pruebas nunca tocan /run/santo)
  const socketPuerta = instalado ? SOCKET_PUERTA_DEFECTO : process.env.SANTO_SOCKET_PUERTA || join(dirname(socket), 'puerta.sock');
  return {
    estado,
    boveda: join(estado, 'boveda.syb'),
    registro: join(estado, 'registro.jsonl'),
    socket,
    dispositivo: join(estado, 'dispositivo.json'),
    telefonos: join(estado, 'telefonos.json'),
    relevo,
    socketPuerta,
    firmaPuerta: join(estado, 'firma-puerta.json'),
    cortadas: join(estado, 'cortadas.json'),
    programas: join(estado, 'programas.syp'),
    llaveProgramas: join(estado, 'programas.llave'),
    horarios: join(estado, 'horarios.json'),
    alta: join(estado, 'alta.codigo'),
  };
}
