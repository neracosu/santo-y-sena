// La hoja de confirmacion (conHoja) sobre el DOM de mentira.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cajaError, conHoja } from '../src/dom.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

beforeEach(() => void vi.stubGlobal('document', documentoFalso));
afterEach(() => void vi.unstubAllGlobals());

const O = { abrir: 'Cerrar la bóveda', clase: 'btn btn-r', titulo: '¿Cerrar la bóveda?', texto: 'Habrá que abrirla de nuevo.', si: 'Sí, cerrar', no: 'No, dejarla abierta' };
const armar = (accion: () => Promise<void> | void, errores?: HTMLElement): Elemento =>
  conHoja({ ...O, accion }, errores) as unknown as Elemento;
const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');
const botones = (r: Elemento) => todos(r).filter((x) => x.tag === 'button');
const abrir = async (r: Elemento) => botonCon(r, O.abrir)!.click();

describe('conHoja', () => {
  it('abre la hoja y no ejecuta nada al primer toque', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    expect(r.attrs.class).toBe('con-hoja');
    expect(botonCon(r, O.abrir)!.attrs.class).toBe(O.clase);
    expect(hoja(r)).toBeUndefined();
    await abrir(r);
    expect(accion).not.toHaveBeenCalled();
    expect(hoja(r)!.textContent).toContain(O.titulo);
    expect(hoja(r)!.textContent).toContain(O.texto);
  });

  it('el primer boton de la hoja es el No', async () => {
    const r = armar(vi.fn());
    await abrir(r);
    const [no, si] = botones(hoja(r)!);
    expect([no!.textContent, no!.attrs.class]).toEqual([O.no, 'btn btn-b']);
    expect([si!.textContent, si!.attrs.class]).toEqual([O.si, 'btn btn-r']);
  });

  it('un doble toque rapido en el boton que abre no ejecuta la accion', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    const opener = botonCon(r, O.abrir)!;
    await opener.click();
    await botones(r)[0]!.click(); // el segundo toque cae donde estaba el boton
    expect(accion).not.toHaveBeenCalled();
  });

  it('No restaura el boton inicial', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    await abrir(r);
    await botonCon(r, O.no)!.click();
    expect(hoja(r)).toBeUndefined();
    expect(botones(r).map((b) => b.textContent)).toEqual([O.abrir]);
    expect(botonCon(r, O.abrir)!.disabled).toBe(false);
    expect(accion).not.toHaveBeenCalled();
  });

  it('Si ejecuta la accion una sola vez, y el No no cierra mientras corre', async () => {
    let terminar = (): void => undefined;
    const accion = vi.fn(() => new Promise<void>((ok) => void (terminar = ok)));
    const r = armar(accion);
    await abrir(r);
    const si = botonCon(r, O.si)!;
    const no = botonCon(r, O.no)!;
    const primero = si.click();
    await si.click();
    await no.click();
    expect(hoja(r)).toBeDefined();
    terminar();
    await primero;
    expect(accion).toHaveBeenCalledTimes(1);
    expect(hoja(r)).toBeUndefined();
    expect(botonCon(r, O.abrir)).toBeDefined();
  });

  it('si la accion falla, el error queda en la hoja y sigue abierta', async () => {
    const accion = vi.fn(async () => {
      throw new Error('Sin conexión');
    });
    const fuera = cajaError() as unknown as Elemento;
    const r = armar(accion, fuera as unknown as HTMLElement);
    await abrir(r);
    await botonCon(r, O.si)!.click();
    const caja = conClase(hoja(r)!, 'alerta');
    expect([caja.hidden, caja.textContent]).toEqual([false, 'Sin conexión']);
    expect(fuera.textContent).toBe('');
    expect(botonCon(r, O.no)!.disabled).toBe(false);
    await botonCon(r, O.si)!.click();
    expect(accion).toHaveBeenCalledTimes(2);
  });

  it('al abrir limpia el error de fuera', async () => {
    const fuera = cajaError() as unknown as Elemento;
    fuera.textContent = 'algo viejo';
    fuera.hidden = false;
    await abrir(armar(vi.fn(), fuera as unknown as HTMLElement));
    expect([fuera.hidden, fuera.textContent]).toEqual([true, '']);
  });
});
