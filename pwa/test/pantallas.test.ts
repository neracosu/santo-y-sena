// Pantallas del telefono: lo que corta o borra pregunta antes (conHoja).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { olvidarHojas } from '../src/dom.js';
import * as P from '../src/pantallas.js';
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

const inicio = (desbloqueada: boolean | null, hechos: unknown[] = []): Elemento =>
  P.pantallaInicio({
    pendientes: [],
    estado: desbloqueada === null ? null : { desbloqueada, permisos: desbloqueada ? [{ alias: 'correo', vence: null }] : [], recibido: 0 },
    generadas: [], ahora: 0, avisos: false, alAbrir: () => undefined,
    alRevocar: async (a) => void hechos.push(`quitar ${a}`), alBloquear: async () => void hechos.push('cerrar'),
    alAvisos: async () => undefined, alVerGenerada: () => undefined, alOlvidar: async () => undefined,
  } as P.VistaInicio) as unknown as Elemento;

describe('inicio', () => {
  it('«Cerrar la bóveda» pregunta antes', async () => {
    const hechos: unknown[] = [];
    await pideHoja(inicio(true, hechos), hechos, {
      abrir: 'Cerrar la bóveda', titulo: '¿Cerrar la bóveda?',
      texto: 'Se corta lo que esté usando una clave ahora. Para abrirla hará falta aprobar de nuevo.',
      si: 'Sí, cerrar', no: 'No, dejarla abierta', hecho: 'cerrar',
    });
  });

  it('Cerrar la bóveda se dibuja tambien cuando el telefono cree que esta cerrada', () => {
    expect(botonCon(inicio(false), 'Cerrar la bóveda')).toBeDefined();
    expect(botonCon(inicio(null), 'Cerrar la bóveda')).toBeDefined();
  });

  it('dice «cerrada» y «se cierre», no «bloqueada»', () => {
    expect(inicio(false).textContent).toContain('La bóveda está cerrada');
    expect(inicio(true).textContent).toContain('Hasta que la bóveda se cierre');
  });

  it('«Quitar» un permiso pregunta antes, con su nombre', async () => {
    const hechos: unknown[] = [];
    await pideHoja(inicio(true, hechos), hechos, {
      abrir: 'Quitar', titulo: '¿Quitar el permiso de «correo»?', texto: 'Lo que la esté usando deja de poder hacerlo.',
      si: 'Sí, quitar', no: 'No', hecho: 'quitar correo',
    });
  });
});

describe('clave generada', () => {
  it('«Borrarla de este teléfono» pregunta antes', async () => {
    const hechos: unknown[] = [];
    const p = P.pantallaGenerada({ alMostrar: async () => 'x', alOlvidar: async () => void hechos.push('borrar'), alVolver: () => undefined }) as unknown as Elemento;
    await pideHoja(p, hechos, {
      abrir: 'Borrarla de este teléfono', titulo: '¿Borrar esta clave del teléfono?',
      texto: 'No se puede volver a ver. Cópiala antes si la necesitas.', si: 'Sí, borrar', no: 'No', hecho: 'borrar',
    });
  });
});
