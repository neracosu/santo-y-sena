import { describe, expect, it } from 'vitest';
import { etiquetaNavegador } from '../src/navegadores.js';

describe('etiquetaNavegador', () => {
  const casos: Array<[string, string]> = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', 'Chrome en Windows'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0', 'Edge en Windows'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'Safari en iPhone'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 'Safari en Mac'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', 'Firefox en Linux'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36', 'Chrome en Android'],
  ];
  for (const [ua, esperado] of casos) it(esperado, () => expect(etiquetaNavegador(ua)).toBe(esperado));
  it('lo desconocido, vacio o enorme es «Otro navegador»', () => {
    expect(etiquetaNavegador(undefined)).toBe('Otro navegador');
    expect(etiquetaNavegador('')).toBe('Otro navegador');
    expect(etiquetaNavegador('curl/8.0')).toBe('Otro navegador');
    expect(etiquetaNavegador('x'.repeat(5000))).toBe('Otro navegador');
    expect(etiquetaNavegador('<script>alert(1)</script> Chrome/1 Windows NT')).toBe('Chrome en Windows');
  });
});
