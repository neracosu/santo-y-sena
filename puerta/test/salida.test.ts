import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as https, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorDestino, esInterna, salidaPara } from '../src/salida.js';
import type { Sistema } from '../src/tipos.js';
import { panelClasico, type SistemaDeMentira } from './fijos/sistemas.js';

const sis = (extra: Partial<Sistema> = {}): Sistema => ({
  id: 's', nombre: 's', inicio: 'http://panel.sistema.test/', alias: 's', ...extra,
});

describe('esInterna', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::', 'ff02::1', '::ffff:7f00:1', '64:ff9b::7f00:1', 'basura'])(
    '%s es interna',
    (ip) => expect(esInterna(ip)).toBe(true),
  );
  it.each(['8.8.8.8', '2606:4700::1', '::ffff:8.8.8.8', '172.32.0.1', '100.128.0.1'])('%s no es interna', (ip) =>
    expect(esInterna(ip)).toBe(false),
  );
});

describe('salidaPara', () => {
  let panel: SistemaDeMentira;
  beforeAll(async () => {
    panel = await panelClasico();
  });
  afterAll(async () => {
    await panel.cerrar();
  });

  const puerto = (): string => new URL(panel.url).port;

  it('rechaza un nombre que resuelve a una IP interna sin abrir conexion', async () => {
    const d = salidaPara(sis({ inicio: 'https://panel.sistema.test/' }), async () => ['127.0.0.1']);
    await expect(request(`https://panel.sistema.test:${puerto()}/`, { dispatcher: d })).rejects.toBeInstanceOf(ErrorDestino);
    await d.close();
    expect(panel.vistos).toHaveLength(0);
  });

  it('rechaza si alguna de las direcciones es interna', async () => {
    const d = salidaPara(sis(), async () => ['8.8.8.8', '127.0.0.1']);
    await expect(request(`https://panel.sistema.test:${puerto()}/`, { dispatcher: d })).rejects.toBeInstanceOf(ErrorDestino);
    await d.close();
    expect(panel.vistos).toHaveLength(0);
  });

  it('rechaza una IP interna literal y http sin permitirInternos', async () => {
    const d = salidaPara(sis());
    await expect(request(`http://127.0.0.1:${puerto()}/`, { dispatcher: d })).rejects.toBeInstanceOf(ErrorDestino);
    await expect(request(`https://127.0.0.1:${puerto()}/`, { dispatcher: d })).rejects.toBeInstanceOf(ErrorDestino);
    await expect(request(`https://[::1]:${puerto()}/`, { dispatcher: d })).rejects.toBeInstanceOf(ErrorDestino);
    await d.close();
    expect(panel.vistos).toHaveLength(0);
  });

  it('con permitirInternos conecta a la IP resuelta y envia el nombre en Host', async () => {
    const d = salidaPara(sis({ permitirInternos: true }), async () => ['127.0.0.1']);
    const r = await request(`http://panel.sistema.test:${puerto()}/`, { dispatcher: d });
    expect(r.statusCode).toBe(200);
    await r.body.dump();
    await d.close();
    expect(panel.vistos.at(-1)?.cabeceras.host).toBe(`panel.sistema.test:${puerto()}`);
  });

  describe('huellaCert', () => {
    let servidor: Server;
    let tmp: string;
    let huella: string;
    let puertoTls: number;
    beforeAll(async () => {
      tmp = mkdtempSync(join(tmpdir(), 'puerta-cert-'));
      const llave = join(tmp, 'llave.pem');
      const cert = join(tmp, 'cert.pem');
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=panel.sistema.test',
          '-addext', 'subjectAltName=DNS:panel.sistema.test', '-days', '1', '-keyout', llave, '-out', cert],
        { stdio: 'ignore' },
      );
      huella = createHash('sha256').update(new X509Certificate(readFileSync(cert)).raw).digest('hex');
      servidor = https({ key: readFileSync(llave), cert: readFileSync(cert) }, (_req, res) => res.end('ok'));
      await new Promise<void>((r) => servidor.listen(0, '127.0.0.1', r));
      puertoTls = (servidor.address() as AddressInfo).port;
    });
    afterAll(async () => {
      servidor.closeAllConnections();
      await new Promise<void>((r) => servidor.close(() => r()));
      rmSync(tmp, { recursive: true, force: true });
    });

    const pedir = async (extra: Partial<Sistema>): Promise<string> => {
      const d = salidaPara(sis({ permitirInternos: true, ...extra }), async () => ['127.0.0.1']);
      try {
        const r = await request(`https://panel.sistema.test:${puertoTls}/`, { dispatcher: d });
        return await r.body.text();
      } finally {
        await d.close();
      }
    };

    it('con la huella correcta (en mayusculas y con dos puntos) conecta', async () => {
      expect(await pedir({ huellaCert: huella })).toBe('ok');
      expect(await pedir({ huellaCert: huella.toUpperCase().replace(/(..)(?!$)/g, '$1:') })).toBe('ok');
    });

    it('con una huella equivocada la conexion TLS falla', async () => {
      await expect(pedir({ huellaCert: 'ab'.repeat(32) })).rejects.toThrow();
    });

    it('sin huella un autofirmado no se acepta', async () => {
      await expect(pedir({})).rejects.toThrow();
    });
  });
});
