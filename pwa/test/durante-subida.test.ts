// El boton de atras: que hace la app con cada resultado del recorrido y con lo que protege la salida.
import { describe, expect, it, vi } from 'vitest';
import { AccionesEnMarcha, AccionesPorVista, avisarMientrasSube, NavegacionAplazada, repintadoLibre, retroceder, frenoAntesDeEnviar, AVISO_DEL_FRENO } from '../src/durante-subida.js';
import type { Retroceso } from '../src/navegacion.js';

const montar = (r: Retroceso<string>, x: { guardia?: boolean; hoja?: boolean; entradaDeHoja?: boolean } = {}) => {
  const hecho: string[] = [];
  retroceder<string>({
    resultado: () => { hecho.push('recorrido'); return r; },
    entradaDeHoja: () => x.entradaDeHoja ?? false,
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

  it('el atras que saca la entrada de una hoja solo la cierra: no repone ni mueve el recorrido', () => {
    expect(montar({ t: 'nada' }, { entradaDeHoja: true, hoja: true, guardia: true })).toEqual(['cerrar la hoja']);
    expect(montar({ t: 'nada' }, { entradaDeHoja: true })).toEqual([]);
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

describe('avisarMientrasSube', () => {
  type Oyente = (e: { preventDefault(): void; returnValue?: unknown }) => void;
  const ventana = () => {
    const oyentes = new Set<Oyente>();
    return {
      oyentes,
      addEventListener: (t: string, f: Oyente) => { if (t === 'beforeunload') oyentes.add(f); },
      removeEventListener: (t: string, f: Oyente) => { if (t === 'beforeunload') oyentes.delete(f); },
    };
  };
  const cerrar = (v: ReturnType<typeof ventana>) => {
    let frenado = 0;
    const e = { preventDefault: () => void frenado++, returnValue: undefined as unknown };
    for (const f of v.oyentes) f(e);
    return { frenado, returnValue: e.returnValue };
  };

  it('mientras sube, cerrar o recargar pregunta', () => {
    const v = ventana();
    avisarMientrasSube(v, new AbortController().signal);
    expect(cerrar(v)).toEqual({ frenado: 1, returnValue: '' });
  });

  it('al terminar o fallar se quita', () => {
    const v = ventana();
    const quitar = avisarMientrasSube(v, new AbortController().signal);
    quitar();
    expect(v.oyentes.size).toBe(0);
  });

  it('al detener la subida se quita en el momento, sin esperar a que acabe de deshacerse', () => {
    const v = ventana();
    const ctl = new AbortController();
    avisarMientrasSube(v, ctl.signal);
    ctl.abort();
    expect(v.oyentes.size).toBe(0);
  });
});

// la pantalla de resultado de aprobar se queda hasta «Listo»
describe('con el resultado a la vista', () => {
  it('lo que se abre solo espera, y sale una sola vez despues', () => {
    const a = new NavegacionAplazada<string>();
    expect(a.aplazar({ v: 'resultado' }, 'emparejado')).toBe(true);
    expect(a.tomar()).toBe('emparejado');
    expect(a.tomar()).toBeNull();
    expect(a.aplazar({ v: 'detalle' }, 'emparejado')).toBe(false);
  });

  it('ningun repintado que nadie pidio la toca', () => {
    let pintadas = 0;
    repintadoLibre({ vista: () => 'resultado', editado: () => false, pintar: () => void pintadas++ })();
    expect(pintadas).toBe(0);
    repintadoLibre({ vista: () => 'inicio', editado: () => false, pintar: () => void pintadas++ })();
    expect(pintadas).toBe(1);
  });
});

describe('AccionesEnMarcha', () => {
  it('sin acciones, corre enseguida', () => {
    const f = vi.fn();
    new AccionesEnMarcha().alQuedarLibre(f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('con una en marcha espera a que termine', async () => {
    const a = new AccionesEnMarcha();
    let terminar!: () => void;
    const hecha = a.correr(() => new Promise<void>((ok) => (terminar = ok)));
    const f = vi.fn();
    a.alQuedarLibre(f);
    expect(a.ocupado).toBe(true);
    expect(f).not.toHaveBeenCalled();
    terminar();
    await hecha;
    expect(f).toHaveBeenCalledWith(undefined);
    expect(a.ocupado).toBe(false);
  });

  it('si la accion falla, le pasa el fallo y el error sigue su camino', async () => {
    const a = new AccionesEnMarcha();
    const fallo = new Error('x');
    const f = vi.fn();
    const hecha = a.correr(async () => {
      a.alQuedarLibre(f);
      throw fallo;
    });
    await expect(hecha).rejects.toBe(fallo);
    expect(f).toHaveBeenCalledWith(fallo);
  });
});

describe('AccionesPorVista: volver a la app', () => {
  const enMarcha = () => {
    const a = new AccionesPorVista();
    const v = { v: 'detalle' };
    let bien!: () => void;
    let mal!: (e: Error) => void;
    const hecha = a.correr(v, () => new Promise<void>((ok, no) => ((bien = ok), (mal = no))));
    return { a, v, hecha, bien, mal };
  };

  it('sin nada en marcha repinta enseguida', () => {
    const f = vi.fn();
    new AccionesPorVista().alVolver({}, f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('con la huella en marcha espera a que termine', async () => {
    const { a, v, hecha, bien } = enMarcha();
    const f = vi.fn();
    expect(a.ocupada(v)).toBe(true);
    a.alVolver(v, f);
    expect(f).not.toHaveBeenCalled();
    bien();
    await hecha;
    expect(f).toHaveBeenCalledTimes(1);
    expect(a.ocupada(v)).toBe(false);
  });

  it('si la accion falla no se repinta: el motivo sigue a la vista', async () => {
    const { a, v, hecha, mal } = enMarcha();
    const f = vi.fn();
    a.alVolver(v, f);
    mal(new Error('x'));
    await expect(hecha).rejects.toThrow('x');
    expect(f).not.toHaveBeenCalled();
  });

  it('la accion de otra pantalla no frena a esta', () => {
    const { a } = enMarcha();
    const f = vi.fn();
    a.alVolver({ v: 'inicio' }, f);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('antes de mandar lo decidido sobre un enlace', () => {
  const vista = { desde: 100 };
  const igual = { desde: 100, filtrada: false };

  it('la misma solicitud pasa; otra, o ninguna, frena y lo distingue', () => {
    for (const aprobar of [true, false]) {
      expect(frenoAntesDeEnviar(vista, igual, { aprobar })).toBeNull();
      expect(frenoAntesDeEnviar(vista, { desde: 101, filtrada: false }, { aprobar })).toBe('cambio');
      expect(frenoAntesDeEnviar(vista, undefined, { aprobar })).toBe('cerrada');
    }
  });

  it('el aviso de cada freno: cerrada no manda a revisar nada', () => {
    expect(AVISO_DEL_FRENO.cerrada).toBe('Esa solicitud ya se cerró. Pídele que abra el enlace de nuevo.');
    expect(AVISO_DEL_FRENO.cambio).toBe('La solicitud cambió. Revísala antes de seguir.');
    expect(AVISO_DEL_FRENO['dos-aparatos']).toBeUndefined();
  });

  it('dos aparatos sin «Seguir» frena aprobar, no rechazar', () => {
    const dos = { desde: 100, filtrada: true };
    expect(frenoAntesDeEnviar(vista, dos, { aprobar: true })).toBe('dos-aparatos');
    expect(frenoAntesDeEnviar(vista, dos, { aprobar: true, sigue: 99 })).toBe('dos-aparatos');
    expect(frenoAntesDeEnviar(vista, dos, { aprobar: true, sigue: 100 })).toBeNull();
    expect(frenoAntesDeEnviar(vista, dos, { aprobar: false })).toBeNull();
  });
});
