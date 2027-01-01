import { beforeEach, describe, expect, it } from 'vitest';
import { RAIZ, Recorrido, conBarra, pestanaDe, pestanasDe } from '../src/navegacion.js';

const T = { conectado: false, miembro: false, puerta: false, haEnviado: false, equipos: false, enEquipo: false };

describe('pestanas', () => {
  it('pestanas por telefono', () => {
    expect(pestanasDe(T)).toEqual([]);
    expect(pestanasDe({ ...T, haEnviado: true })).toEqual(['inicio', 'enviar']);
    expect(pestanasDe({ ...T, equipos: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, enEquipo: true, equipos: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true, puerta: true })).toEqual(['inicio', 'enviar', 'negocio', 'mas']);
    expect(pestanasDe({ ...T, miembro: true })).toEqual(['inicio', 'enviar', 'mas']);
    expect(pestanasDe({ ...T, conectado: true, miembro: true, puerta: true })).toEqual(['inicio', 'enviar', 'negocio', 'mas']);
  });

  it('en un equipo sin que el servidor ofrezca equipos no sale Mas', () => {
    expect(pestanasDe({ ...T, enEquipo: true })).toEqual(['inicio', 'enviar']);
  });

  it('cada pestana tiene su pantalla raiz', () => {
    expect(RAIZ).toEqual({ inicio: 'inicio', enviar: 'enlaces', negocio: 'negocio', mas: 'mas' });
  });

  it('la barra no sale en las pantallas de tarea', () => {
    for (const v of ['enviar', 'subiendo', 'enlace-creado', 'detalle', 'aprobar-enlace', 'emparejar', 'codigo', 'persona', 'sistema-nuevo']) expect(conBarra(v)).toBe(false);
    for (const v of ['inicio', 'sin-enlace', 'miembro', 'enlaces', 'negocio', 'mas', 'equipo', 'sistemas', 'hoy', 'registro', 'mi-equipo', 'respaldos']) expect(conBarra(v)).toBe(true);
  });

  it('cada lista enciende su pestana', () => {
    for (const v of ['inicio', 'sin-enlace', 'miembro']) expect(pestanaDe(v)).toBe('inicio');
    expect(pestanaDe('enlaces')).toBe('enviar');
    for (const v of ['negocio', 'equipo', 'sistemas', 'hoy', 'registro']) expect(pestanaDe(v)).toBe('negocio');
    for (const v of ['mas', 'mi-equipo', 'respaldos']) expect(pestanaDe(v)).toBe('mas');
    expect(pestanaDe('detalle')).toBeNull();
  });
});

describe('Recorrido', () => {
  type V = { v: string; dato?: number };
  let llamadas: unknown[][];
  let r: Recorrido<V>;

  beforeEach(() => {
    llamadas = [];
    r = new Recorrido<V>({
      pushState: (e) => { llamadas.push(['push', e]); },
      replaceState: (e) => { llamadas.push(['replace', e]); },
      back: () => { llamadas.push(['back']); },
    });
  });

  it('la primera vista reemplaza la entrada del navegador con { n: 0 }', () => {
    expect(r.actual()).toBeNull();
    r.ir({ v: 'inicio' });
    expect(llamadas).toEqual([['replace', { n: 0 }]]);
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('de una lista a otra apila', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enlaces' });
  });

  it('la misma lista otra vez reemplaza con los datos nuevos', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'inicio', dato: 2 });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['replace', { n: 0 }]]);
    expect(r.actual()).toEqual({ v: 'inicio', dato: 2 });
    expect(r.hayAnterior()).toBe(false);
  });

  it('de una pantalla de tarea se sale reemplazando', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enviar' });
    r.ir({ v: 'enlaces' });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }], ['replace', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enlaces' });
    expect(r.alRetroceder({ n: 2 })).toEqual({ t: 'desconocida' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
  });

  it('volver al mismo inicio desde un detalle no lo duplica', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio', dato: 2 });
    expect(llamadas).toEqual([['replace', { n: 0 }], ['push', { n: 1 }], ['back']]);
    expect(r.actual()).toEqual({ v: 'inicio', dato: 2 });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'nada' });
    expect(r.hayAnterior()).toBe(false);
  });

  it('la pantalla de tarea que se dejo con back no revive al adelantar', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'detalle' });
    r.ir({ v: 'inicio' });
    r.alRetroceder({ n: 0 });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('atras devuelve la vista anterior', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'inicio' } });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('una pantalla de tarea que se deja con atras no revive al adelantar', () => {
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'detalle' });
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'vista', v: { v: 'enlaces' } });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'enlaces' });
  });

  it('una lista que se deja con atras si vuelve al adelantar', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.alRetroceder({ n: 0 });
    expect(r.alRetroceder({ n: 1 })).toEqual({ t: 'vista', v: { v: 'enlaces' } });
  });

  it('despues de un atras, ir a otra lista corta lo que habia por delante', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.ir({ v: 'mas' });
    r.alRetroceder({ n: 0 });
    llamadas.length = 0;
    r.ir({ v: 'negocio' });
    expect(llamadas).toEqual([['push', { n: 1 }]]);
    expect(r.alRetroceder({ n: 2 })).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'negocio' });
  });

  it('una entrada que no conoce (recarga) es desconocida', () => {
    expect(r.alRetroceder({ n: 3 })).toEqual({ t: 'desconocida' });
    expect(r.alRetroceder(null)).toEqual({ t: 'desconocida' });
    r.ir({ v: 'inicio' });
    for (const e of [undefined, 'n', {}, { n: '0' }, { n: -1 }, { n: 0.5 }]) expect(r.alRetroceder(e)).toEqual({ t: 'desconocida' });
    expect(r.actual()).toEqual({ v: 'inicio' });
  });

  it('quedarse vuelve a apilar la misma entrada', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enviar' });
    llamadas.length = 0;
    r.quedarse();
    expect(llamadas).toEqual([['push', { n: 1 }]]);
    expect(r.actual()).toEqual({ v: 'enviar' });
  });

  it('quedarse sin vista actual no toca el historial', () => {
    r.quedarse();
    expect(llamadas).toEqual([]);
  });

  it('hayAnterior es false en el indice 0 y true despues de apilar', () => {
    expect(r.hayAnterior()).toBe(false);
    r.ir({ v: 'inicio' });
    expect(r.hayAnterior()).toBe(false);
    r.ir({ v: 'enlaces' });
    expect(r.hayAnterior()).toBe(true);
  });

  it('reiniciar olvida todo', () => {
    r.ir({ v: 'inicio' });
    r.ir({ v: 'enlaces' });
    r.reiniciar();
    expect(r.actual()).toBeNull();
    expect(r.hayAnterior()).toBe(false);
    expect(r.alRetroceder({ n: 0 })).toEqual({ t: 'desconocida' });
    llamadas.length = 0;
    r.ir({ v: 'mas' });
    expect(llamadas).toEqual([['replace', { n: 0 }]]);
  });
});
