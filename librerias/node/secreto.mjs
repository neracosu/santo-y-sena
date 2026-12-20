// Santo y Seña: librería para que un programa Node pida una clave a la caja por su alias.
//
//     import { secreto } from '/opt/santo/librerias/node/secreto.mjs';
//     const clave = await secreto('tienda-db');
//
// En tu código y en tu repositorio queda solo el alias; el valor lo entrega el agente de Santo y Seña por su
// socket local y vive en la memoria de este proceso. La credencial se crea en la terminal con
// «santo agregar programa <alias>».
//
// Lo que NO protege: cualquier programa que corra con tu mismo usuario puede pedir la misma clave.
// Ver /opt/santo/librerias/LEEME.md.
//
// Un módulo ESM, sin dependencias. Licencia: AGPL-3.0-only.
import { connect } from 'node:net';

const SOCKET = '/run/santo/agente.sock';
const ALIAS = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ESPERA_MS = 3000;
// el agente guarda valores de hasta 512 KiB; en base64 y con su envoltura caben de sobra en 1 MiB
const TOPE_RESPUESTA = 1024 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const NO_SE_ENTIENDE = 'El agente de Santo y Seña dio una respuesta que no se entiende.';

/**
 * Lo unico que lanzan secreto() e intentar(). `clave` dice que paso: alias-invalido, sin-agente, sin-permiso,
 * tiempo, protocolo, no-existe, pausada o no-disponible. El mensaje esta en español y nunca lleva el valor de una
 * credencial.
 */
export class ErrorSecreto extends Error {
  constructor(clave, mensaje) {
    super(mensaje);
    this.name = 'ErrorSecreto';
    this.clave = clave;
  }
}

// lo ya pedido en este proceso, y los pedidos en vuelo (varios a la vez del mismo alias comparten uno)
const memoria = new Map();
const enVuelo = new Map();

/**
 * El valor de la credencial de programa `alias`. Lo pide al agente la primera vez y despues lo sirve de la
 * memoria de este proceso. Rechaza con ErrorSecreto si no se puede obtener.
 */
export async function secreto(alias) {
  if (typeof alias !== 'string' || !ALIAS.test(alias)) {
    // el alias no se repite en el mensaje: si alguien paso la clave por error, no queda en un registro
    throw new ErrorSecreto('alias-invalido', 'El alias no es válido: minúsculas, números, guion y guion bajo, hasta 64 caracteres.');
  }
  const guardado = memoria.get(alias);
  if (guardado !== undefined) return guardado;
  let p = enVuelo.get(alias);
  if (!p) {
    p = pedir(alias).then(
      (valor) => {
        // si olvidar() llego en el medio, este valor ya no se guarda
        if (enVuelo.get(alias) === p) {
          enVuelo.delete(alias);
          memoria.set(alias, valor);
        }
        return valor;
      },
      (e) => {
        if (enVuelo.get(alias) === p) enVuelo.delete(alias);
        throw e;
      },
    );
    enVuelo.set(alias, p);
  }
  return p;
}

/** Como secreto(), pero resuelve con null en vez de rechazar. */
export async function intentar(alias) {
  try {
    return await secreto(alias);
  } catch (e) {
    if (e instanceof ErrorSecreto) return null;
    throw e;
  }
}

/** Borra lo guardado en la memoria de este proceso: el siguiente secreto() vuelve a pedir al agente. */
export function olvidar() {
  memoria.clear();
  enVuelo.clear();
}

// El error que corresponde a la clave que dio el agente. Los textos son de la libreria: nada de lo recibido se
// copia al mensaje, y una clave desconocida se vuelve «protocolo».
function errorDe(clave, alias) {
  switch (clave) {
    case 'no-existe':
      return new ErrorSecreto(clave, `No hay ninguna credencial de programa con el alias «${alias}». Agrégala en tu terminal con: santo agregar programa ${alias}`);
    case 'pausada':
      return new ErrorSecreto(clave, `La credencial «${alias}» está pausada. Reanúdala en tu terminal con: santo reanudar ${alias}`);
    case 'no-disponible':
      return new ErrorSecreto(clave, 'La caja de programas del agente de Santo y Seña no se pudo abrir; revisa el servicio santo-agente.');
    default:
      return new ErrorSecreto('protocolo', NO_SE_ENTIENDE);
  }
}

// La linea de respuesta, ya completa: el valor o el error.
function leer(linea, alias) {
  let j;
  try {
    j = JSON.parse(linea);
  } catch {
    throw new ErrorSecreto('protocolo', NO_SE_ENTIENDE);
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new ErrorSecreto('protocolo', NO_SE_ENTIENDE);
  if (j.ok === true && typeof j.valor === 'string' && BASE64.test(j.valor)) return Buffer.from(j.valor, 'base64').toString('utf8');
  throw errorDe(j.ok === false && typeof j.error === 'string' ? j.error : '', alias);
}

// Una conexion, un pedido, una linea de respuesta, con un plazo de 3 s para todo.
function pedir(alias) {
  const ruta = process.env.SANTO_SOCKET || SOCKET;
  return new Promise((resolver, rechazar) => {
    const trozos = [];
    let largo = 0;
    let conectado = false;
    let listo = false;
    const s = connect(ruta);
    const terminar = (error, valor) => {
      if (listo) return;
      listo = true;
      clearTimeout(plazo);
      s.destroy();
      if (error) rechazar(error);
      else resolver(valor);
    };
    const plazo = setTimeout(() => terminar(new ErrorSecreto('tiempo', 'El agente de Santo y Seña no respondió en 3 s.')), ESPERA_MS);
    const cerrar = () => {
      try {
        terminar(null, leer(Buffer.concat(trozos).toString('utf8'), alias));
      } catch (e) {
        terminar(e);
      }
    };
    s.once('connect', () => {
      conectado = true;
      s.write(JSON.stringify({ op: 'entregar', alias }) + '\n');
    });
    s.on('data', (b) => {
      const fin = b.indexOf(0x0a);
      if (fin >= 0) {
        trozos.push(b.subarray(0, fin));
        return cerrar();
      }
      trozos.push(b);
      largo += b.length;
      if (largo > TOPE_RESPUESTA) terminar(new ErrorSecreto('protocolo', NO_SE_ENTIENDE));
    });
    // el agente cerro sin terminar la linea
    s.once('end', () => terminar(new ErrorSecreto('protocolo', NO_SE_ENTIENDE)));
    s.once('error', (e) => {
      if (conectado) return terminar(new ErrorSecreto('protocolo', NO_SE_ENTIENDE));
      // el socket esta pero este proceso no puede abrirlo: no es lo mismo que un agente apagado
      if (e && (e.code === 'EACCES' || e.code === 'EPERM')) {
        return terminar(
          new ErrorSecreto(
            'sin-permiso',
            `Este proceso no tiene permiso para abrir el socket del agente de Santo y Seña en ${ruta}. Su usuario tiene que estar en el grupo santo-uso, y un proceso que ya estaba corriendo cuando se agregó el grupo (un servicio, un gestor de procesos y todo lo que maneja) no lo adquiere hasta reiniciarse entero. Compruébalo con: grep Groups /proc/<pid>/status`,
          ),
        );
      }
      terminar(new ErrorSecreto('sin-agente', `No se pudo conectar con el agente de Santo y Seña en ${ruta}. ¿Está corriendo el servicio santo-agente?`));
    });
  });
}
