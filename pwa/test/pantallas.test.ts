// Pantallas del telefono: lo que corta o borra pregunta antes (conHoja).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { olvidarHojas } from '../src/dom.js';
import * as P from '../src/pantallas.js';
import { TEXTO_ES_INVITACION } from '../src/pantallas-recibir.js';
import { botonCon, buscar, documentoFalso, Elemento } from './dom-falso.js';

beforeEach(() => {
  vi.stubGlobal('document', documentoFalso);
  olvidarHojas();
});
afterEach(() => void vi.unstubAllGlobals());

const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');

/** un toque no llama a nada y abre la hoja; «No» la quita; «Si» llama una sola vez */
async function pideHoja(r: Elemento, hechos: unknown[], o: { abrir: string; titulo: string; texto: string; si: string; no: string; hecho: unknown }): Promise<void> {
  await botonCon(r, o.abrir)!.click();
  expect(hechos).toEqual([]);
  expect(hoja(r)!.textContent).toContain(o.titulo);
  expect(hoja(r)!.textContent).toContain(o.texto);
  await botonCon(r, o.no)!.click();
  expect(hoja(r)).toBeUndefined();
  expect(hechos).toEqual([]);
  await botonCon(r, o.abrir)!.click();
  await botonCon(r, o.si)!.click();
  expect(hechos).toEqual([o.hecho]);
  expect(hoja(r)).toBeUndefined();
}

describe('conectar este telefono', () => {
  it('lleva «‹ Volver»', async () => {
    const hechos: string[] = [];
    const p = P.pantallaSinEnlace(() => void hechos.push('volver')) as unknown as Elemento;
    await botonCon(p, '‹ Volver')!.click();
    expect(hechos).toEqual(['volver']);
    expect(p.textContent).toContain('Este teléfono todavía no está emparejado');
  });
});

describe('clave nueva', () => {
  it('la pantalla de la clave lleva la etiqueta «Clave nueva»', () => {
    const p = P.pantallaGenerada({ alMostrar: async () => 'x', alOlvidar: async () => undefined, alVolver: () => undefined }) as unknown as Elemento;
    expect(buscar(p, (x) => x.attrs.class === 'eti')!.textContent).toBe('Clave nueva');
  });

  it('«Borrarla de este teléfono» pregunta antes', async () => {
    const hechos: unknown[] = [];
    const p = P.pantallaGenerada({ alMostrar: async () => 'x', alOlvidar: async () => void hechos.push('borrar'), alVolver: () => undefined }) as unknown as Elemento;
    await pideHoja(p, hechos, {
      abrir: 'Borrarla de este teléfono', titulo: '¿Borrar esta clave del teléfono?',
      texto: 'No se puede volver a ver. Cópiala antes si la necesitas.', si: 'Sí, borrar', no: 'No', hecho: 'borrar',
    });
  });
});

describe('los textos que mandan a una pantalla', () => {
  it('la invitacion pegada por error manda a «Más», donde se pega', () => {
    expect(TEXTO_ES_INVITACION).toContain('entra en «Más», toca «Crear un equipo o unirme a uno» y pégala en «La invitación».');
    expect(TEXTO_ES_INVITACION).not.toContain('«Equipo»');
  });
});

describe('emparejado', () => {
  it('el boton para seguir dice «Ir al inicio»', async () => {
    let siguio = 0;
    const p = P.pantallaEmparejado({ avisos: false, alAvisos: async () => undefined, alSeguir: () => void siguio++ }) as unknown as Elemento;
    await botonCon(p, 'Ir al inicio')!.click();
    expect(siguio).toBe(1);
  });
});
