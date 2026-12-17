import { readFile, stat } from 'node:fs/promises';
import type { Clave, FuenteDeClaves } from './tipos.js';

// Fuente de claves de PRUEBA: un JSON { "<alias>": Clave } con modo 600, fuera del repo.
// Se vuelve a leer en cada consulta para que un cambio de modo se note de inmediato.
export function fuenteDeArchivo(ruta: string): FuenteDeClaves {
  return {
    async obtener(alias: string): Promise<Clave> {
      const info = await stat(ruta);
      if ((info.mode & 0o777) !== 0o600) {
        throw new Error('El archivo de claves de prueba debe tener permisos 600');
      }
      let todas: Record<string, Clave>;
      try {
        todas = JSON.parse(await readFile(ruta, 'utf8')) as Record<string, Clave>;
      } catch {
        // mensaje fijo: el SyntaxError de Node trae un trozo del texto, que podria ser una clave
        throw new Error('El archivo de claves de prueba no es JSON válido');
      }
      const clave = Object.hasOwn(todas, alias) ? todas[alias] : undefined;
      if (!clave) throw new Error(`No hay clave de prueba para «${alias}»`);
      return clave;
    },
  };
}
