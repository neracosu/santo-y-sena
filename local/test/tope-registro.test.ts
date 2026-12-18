// El peor caso de la respuesta a `registro` (13.3, 13.7): lo mas grande que arma la puerta (TOPE_DATOS_REGISTRO bytes
// de `datos`) tiene que caber en lo que el agente acepta como r-panel (TOPE_TEXTO_PANEL), sin recortarse, y ya
// sellado y en base64url, dentro del mensaje de 65 536 bytes del relevo. Solo calculo, sin red ni boveda.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { b64u, hpkeNuevo, hpkeSellarAuth } from '@santo-y-sena/nucleo/primitivas';
import { infoRelevo } from '../src/emparejamiento.js';
import { TOPE_TEXTO_PANEL, textoRespuesta } from '../src/puerta/panel.js';

// el tope de la puerta, leido de su fuente para que no se desincronice
const TOPE_DATOS_REGISTRO = Number(/export const TOPE_DATOS_REGISTRO = ([\d_]+);/.exec(readFileSync(new URL('../../puerta/src/servidor.ts', import.meta.url), 'utf8'))?.[1]?.replaceAll('_', ''));
const TOPE_MENSAJE_RELEVO = Number(/export const TOPE_MENSAJE = (\d+);/.exec(readFileSync(new URL('../../relevo/src/servidor.ts', import.meta.url), 'utf8'))?.[1]);

// {ok:true, filas:[...]} de exactamente `bytes` bytes de JSON, con filas de contenido que sube al maximo por byte
// (caracteres multibyte y escapes: el peor caso para el tamano)
function datosDe(bytes: number): { ok: true; filas: Array<{ ruta: string }> } {
  const filas: Array<{ ruta: string }> = [];
  const medida = (): number => Buffer.byteLength(JSON.stringify({ ok: true, filas }));
  while (medida() < bytes - 2000) filas.push({ ruta: '\u00e9\u20ac"\\'.repeat(100) });
  const ultima = { ruta: '' };
  filas.push(ultima);
  ultima.ruta = 'a'.repeat(bytes - medida());
  return { ok: true, filas };
}

describe('el peor caso de registro cabe en un r-panel', () => {
  it('las constantes se leyeron', () => {
    expect(TOPE_DATOS_REGISTRO).toBe(47_000);
    expect(TOPE_MENSAJE_RELEVO).toBe(65_536);
  });

  it('47 000 bytes de datos con el sobre completo caben en TOPE_TEXTO_PANEL y no se recortan', () => {
    const datos = datosDe(TOPE_DATOS_REGISTRO);
    expect(Buffer.byteLength(JSON.stringify(datos))).toBe(TOPE_DATOS_REGISTRO);
    const ts = 9_999_999_999_999; // el ts mas largo que cabe en un Date de hoy
    const texto = textoRespuesta(ts, datos);
    expect(texto).toBe(JSON.stringify({ t: 'r-panel', ts, ok: true, datos })); // entero, sin recortar filas
    expect(Buffer.byteLength(texto!)).toBeLessThanOrEqual(TOPE_TEXTO_PANEL);
  });

  it('sellado y en base64url cabe en el mensaje del relevo', async () => {
    const datos = datosDe(TOPE_DATOS_REGISTRO);
    const texto = textoRespuesta(9_999_999_999_999, datos)!;
    const tel = await hpkeNuevo();
    const ag = await hpkeNuevo();
    const x = await hpkeSellarAuth(tel.publica, ag.par, infoRelevo('r-panel'), new Uint8Array(0), new TextEncoder().encode(texto));
    const cuerpo = { t: 'r-panel', enc: b64u(x.enc), ct: b64u(x.ct) };
    const tamano = Buffer.byteLength(JSON.stringify(cuerpo));
    expect(tamano).toBeLessThanOrEqual(TOPE_MENSAJE_RELEVO);
    // y el tope del propio agente (48 000) tambien cabe, con margen para el sobre
    expect(Math.ceil(((TOPE_TEXTO_PANEL + 16) * 4) / 3) + 200).toBeLessThanOrEqual(TOPE_MENSAJE_RELEVO);
  });
});
