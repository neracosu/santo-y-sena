// El toque de un aviso: que hace el service worker y que entiende la app. Solo viaja la etiqueta.
import { describe, expect, it } from 'vitest';
import { atenderToque, etiquetaAviso, etiquetaDeHash, etiquetaDeMensaje, type VentanaApp } from '../src/aviso.js';

const ventana = (url: string, hechos: unknown[]): VentanaApp => ({
  url,
  postMessage: (m) => void hechos.push(['mensaje', url, m]),
  focus: async () => void hechos.push(['enfocar', url]),
});

describe('tocar un aviso', () => {
  it('con la app abierta: le manda la etiqueta y la enfoca, sin abrir otra', async () => {
    const hechos: unknown[] = [];
    const ventanas = [ventana('https://x.test/i/abc', hechos), ventana('https://x.test/app/', hechos)];
    await atenderToque('santo-aprobar', ventanas, async (u) => void hechos.push(['abrir', u]));
    expect(hechos).toEqual([
      ['mensaje', 'https://x.test/app/', { t: 'aviso-tocado', etiqueta: 'santo-aprobar' }],
      ['enfocar', 'https://x.test/app/'],
    ]);
  });

  it('sin ventana de la app: la abre con la etiqueta en el fragmento', async () => {
    const hechos: unknown[] = [];
    await atenderToque('santo-aviso', [ventana('https://x.test/i/abc', hechos)], async (u) => void hechos.push(['abrir', u]));
    expect(hechos).toEqual([['abrir', '/app/#aviso=santo-aviso']]);
  });
});

it('cada clase de aviso tiene su etiqueta: una clave nueva no pisa a una solicitud sin leer', () => {
  const de = (t: string) => etiquetaAviso(JSON.stringify({ t }));
  expect(['hay-algo', 'generada', 'aviso', 'enlace', 'otra'].map(de)).toEqual(['santo-aprobar', 'santo-clave', 'santo-aviso', 'santo-enlace', 'santo-aprobar']);
});

describe('lo que la app acepta', () => {
  it('solo las cuatro etiquetas, por el fragmento', () => {
    for (const e of ['santo-aprobar', 'santo-clave', 'santo-aviso', 'santo-enlace']) expect(etiquetaDeHash(`#aviso=${e}`)).toBe(e);
    for (const h of ['', '#aviso=', '#aviso=otra', '#aviso=santo-aprobar&x=1', '#m=santo-aprobar']) expect(etiquetaDeHash(h)).toBeNull();
  });

  it('solo las cuatro etiquetas, por el mensaje del service worker', () => {
    expect(etiquetaDeMensaje({ t: 'aviso-tocado', etiqueta: 'santo-enlace' })).toBe('santo-enlace');
    expect(etiquetaDeMensaje({ t: 'aviso-tocado', etiqueta: 'santo-clave' })).toBe('santo-clave');
    for (const d of [null, 'santo-aprobar', {}, { t: 'otro', etiqueta: 'santo-aprobar' }, { t: 'aviso-tocado', etiqueta: 'x' }]) {
      expect(etiquetaDeMensaje(d)).toBeNull();
    }
  });
});
