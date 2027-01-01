// Ayudantes comunes de las pruebas de punta a punta: el certificado propio de un dia y el terminador TLS minimo
// (como Apache) que reenvia en crudo a un http local.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as pedirHttp } from 'node:http';
import { createServer as crearHttps, type Server as ServidorHttps } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { Page } from 'playwright-core';

export interface Certificado {
  llave: Buffer;
  cert: Buffer;
  /** rutas de los dos archivos PEM */
  llaveArch: string;
  certArch: string;
  /** sha256 en base64 de la llave publica: lo que recibe --ignore-certificate-errors-spki-list */
  huella: string;
}

/** Certificado propio de un dia (P-256) para esos nombres, en `dir`. */
export function certificado(dir: string, nombres: string[]): Certificado {
  const llaveArch = join(dir, 'llave.pem');
  const certArch = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=${nombres[0]}`,
      '-addext', `subjectAltName=${nombres.map((n) => `DNS:${n}`).join(',')}`, '-days', '1', '-keyout', llaveArch, '-out', certArch,
    ],
    { stdio: 'ignore' },
  );
  return certificadoDe(llaveArch, certArch);
}

/** Lee un certificado ya generado (por ejemplo, el de tls-global.ts). */
export function certificadoDe(llaveArch: string, certArch: string): Certificado {
  const cert = readFileSync(certArch);
  const huella = createHash('sha256').update(createPublicKey(cert).export({ type: 'spki', format: 'der' })).digest('base64');
  return { llave: readFileSync(llaveArch), cert, llaveArch, certArch, huella };
}

// Terminador TLS como Apache: https hacia el http de `destino`, con la IP del cliente al final de X-Forwarded-For.
// Tambien pasa el `upgrade` (WebSocket). `destino` puede ser una funcion: el puerto se conoce despues.
export function levantarTerminador(llave: Buffer, cert: Buffer, destino: number | (() => number)): Promise<ServidorHttps> {
  const puerto = (): number => (typeof destino === 'number' ? destino : destino());
  const xff = (crudo: string | undefined, dir: string | undefined): string => (crudo ? `${crudo}, ${dir ?? ''}` : (dir ?? ''));
  const srv = crearHttps({ key: llave, cert }, (req, res) => {
    const cab = { ...req.headers, 'x-forwarded-for': xff(req.headers['x-forwarded-for'] as string | undefined, req.socket.remoteAddress) };
    const salida = pedirHttp({ host: '127.0.0.1', port: puerto(), method: req.method, path: req.url, headers: cab }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    salida.on('error', () => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end())));
    res.on('close', () => salida.destroy());
    req.pipe(salida);
  });
  srv.on('upgrade', (req, socket, cabeza) => {
    const previo = req.headers['x-forwarded-for'] as string | undefined;
    const lineas = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]!.toLowerCase() !== 'x-forwarded-for') lineas.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    lineas.push(`X-Forwarded-For: ${xff(previo, req.socket.remoteAddress)}`);
    const dest = connect(puerto(), '127.0.0.1');
    dest.on('error', () => socket.destroy());
    socket.on('error', () => dest.destroy());
    dest.write(lineas.join('\r\n') + '\r\n\r\n');
    if (cabeza.length > 0) dest.write(cabeza);
    dest.pipe(socket);
    socket.pipe(dest);
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

/** Cierra un servidor https con sus conexiones vivas. */
export function cerrarServidor(srv: ServidorHttps | undefined): Promise<void> {
  if (!srv) return Promise.resolve();
  srv.closeAllConnections();
  return new Promise<void>((ok) => srv.close(() => ok()));
}

/**
 * Del codigo confirmado a Inicio: en el paso 4 se dice «Ahora no» a los avisos y de «Listo. Este telefono ya
 * aprueba.» se va al inicio.
 */
export async function terminarConexion(p: Page, espera: number): Promise<void> {
  await p.getByText('Paso 4 de 4', { exact: true }).waitFor({ timeout: espera });
  await p.getByRole('heading', { name: 'Deja que te avisemos', exact: true }).waitFor({ timeout: espera });
  await p.getByRole('button', { name: 'Activar avisos', exact: true }).waitFor({ timeout: espera });
  await p.getByRole('button', { name: 'Ahora no', exact: true }).click();
  await p.getByRole('heading', { name: 'Listo. Este teléfono ya aprueba.', exact: true }).waitFor({ timeout: espera });
  await p.getByRole('button', { name: 'Ir al inicio', exact: true }).click();
}
