// El boton de atras: que hace la app con cada resultado del recorrido y con lo que protege la salida.
import { describe, expect, it } from 'vitest';
import { retroceder } from '../src/durante-subida.js';
import type { Retroceso } from '../src/navegacion.js';

const montar = (r: Retroceso<string>, x: { guardia?: boolean; hoja?: boolean } = {}) => {
  const hecho: string[] = [];
  retroceder<string>({
    resultado: () => { hecho.push('recorrido'); return r; },
    hoja: x.hoja ? () => void hecho.push('cerrar la hoja') : null,
    guardia: x.guardia ? { click: () => void hecho.push('preguntar') } : null,
    quedarse: () => void hecho.push('quedarse'),
    mostrar: (v) => void hecho.push(`mostrar ${v}`),
    reiniciar: () => void hecho.push('reiniciar'),
  });
  return hecho;
};

describe('retroceder', () => {
  it('con guardia se queda y abre la pregunta, sin mover el recorrido', () => {
    expect(montar({ t: 'vista', v: 'inicio' }, { guardia: true })).toEqual(['quedarse', 'preguntar']);
  });

  it('con una hoja a la vista se queda y la cierra, sin navegar', () => {
    expect(montar({ t: 'vista', v: 'inicio' }, { hoja: true })).toEqual(['quedarse', 'cerrar la hoja']);
    expect(montar({ t: 'vista', v: 'inicio' }, { hoja: true, guardia: true })).toEqual(['quedarse', 'cerrar la hoja']);
  });

  it('sin guardia muestra la vista anterior', () => {
    expect(montar({ t: 'vista', v: 'inicio' })).toEqual(['recorrido', 'mostrar inicio']);
  });

  it('una entrada desconocida reinicia', () => {
    expect(montar({ t: 'desconocida' })).toEqual(['recorrido', 'reiniciar']);
  });

  it('nada no hace nada', () => {
    expect(montar({ t: 'nada' })).toEqual(['recorrido']);
  });
});
