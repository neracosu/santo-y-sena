// Preparacion global (corre una vez, antes de que vitest lance sus procesos de prueba): un certificado propio de un
// dia para los nombres de equipo.test.ts, que tambien queda como raiz de confianza de Node (NODE_EXTRA_CA_CERTS).
// La puerta valida el certificado del sistema real con las raices del proceso y no tiene opcion para otra: el panel de
// mentira de equipo.test.ts va por https con este certificado. Node lee NODE_EXTRA_CA_CERTS solo al arrancar, por eso
// va aqui y no en la prueba. Al terminar se borra.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { certificado } from './comun.js';

/** El dominio de la puerta y el nombre del panel de mentira en equipo.test.ts. */
export const NOMBRES_TLS = ['app.santoysena.app', 'puerta.test', '*.puerta.test', 'panel.sistema.test'];

export default function preparar(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'santo-e2e-tls-'));
  const c = certificado(dir, NOMBRES_TLS);
  process.env.SANTO_E2E_LLAVE = c.llaveArch;
  process.env.SANTO_E2E_CERT = c.certArch;
  process.env.NODE_EXTRA_CA_CERTS = c.certArch;
  return () => rmSync(dir, { recursive: true, force: true });
}
