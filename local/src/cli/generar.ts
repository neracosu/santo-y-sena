import { ErrorCli, linea, pedirAgente, validarAlias, type IoCompleta } from './comun.js';
import { ESPERANDO_TELEFONO } from '../protocolo.js';

const USO = 'santo generar mysql <alias-cpanel> [<alias-nuevo>] --usuario <nombre> --base <nombre> [--solo-lectura]';

// Pide al agente un usuario MySQL nuevo (11.7). Lo aprueba el telefono; la clave solo se ve alli, una vez.
export async function generar(args: string[], io: IoCompleta): Promise<number> {
  if (args[0] !== 'mysql') throw new ErrorCli(`Por ahora solo se genera mysql. Uso: ${USO}`, 2);
  const pos: string[] = [];
  let usuario: string | undefined;
  let base: string | undefined;
  let soloLectura = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--solo-lectura') soloLectura = true;
    else if (a === '--usuario' || a === '--base') {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new ErrorCli(`${a} necesita un valor. Uso: ${USO}`, 2);
      if (a === '--usuario') usuario = v;
      else base = v;
    } else if (a.startsWith('--')) throw new ErrorCli(`Opción desconocida: ${a}. Uso: ${USO}`, 2);
    else pos.push(a);
  }
  if (pos.length < 1 || pos.length > 2) throw new ErrorCli(`Uso: ${USO}`, 2);
  if (usuario === undefined || base === undefined) throw new ErrorCli(`Faltan --usuario y --base. Uso: ${USO}`, 2);
  const admin = validarAlias(pos[0], USO);
  // sin segundo argumento, el alias es el --usuario tal como se escribio (el agente lo valida)
  const nuevo = pos[1] === undefined ? undefined : validarAlias(pos[1], USO);
  const r = await pedirAgente({ op: 'generar', tipo: 'mysql', admin, ...(nuevo !== undefined ? { nuevo } : {}), usuario, base, soloLectura, origen: 'cli' }, (m) => {
    if (m.t === 'esperando') linea(io.error, ESPERANDO_TELEFONO);
  });
  if (!r.ok) throw new ErrorCli(r.mensaje);
  const alias = (r.datos as { alias?: string } | undefined)?.alias ?? nuevo ?? usuario;
  linea(io.salida, `Listo: credencial «${alias}» creada. La clave la ves una sola vez en tu teléfono.`);
  return 0;
}
