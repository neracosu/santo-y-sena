// Carga de las extensiones nombradas en RELEVO_EXTENSIONES: rutas absolutas de modulos ESM, separadas por «:»,
// que exportan `crearExtension(opciones)`. Sin la variable no se carga nada.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Extension, OpcionesExtension } from './extensiones.js';

export async function cargarExtensiones(lista: string | undefined, opciones: OpcionesExtension): Promise<Extension[]> {
  const extensiones: Extension[] = [];
  for (const ruta of (lista ?? '').split(':').filter((r) => r !== '')) {
    if (!isAbsolute(ruta)) throw new Error(`RELEVO_EXTENSIONES: la ruta de cada extension debe ser absoluta (${ruta})`);
    const modulo = (await import(/* @vite-ignore */ pathToFileURL(ruta).href)) as { crearExtension?: unknown };
    if (typeof modulo.crearExtension !== 'function') throw new Error(`RELEVO_EXTENSIONES: ${ruta} no exporta crearExtension`);
    extensiones.push((await (modulo.crearExtension as (o: OpcionesExtension) => Extension | Promise<Extension>)(opciones)));
  }
  return extensiones;
}
