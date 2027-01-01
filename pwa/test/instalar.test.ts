// Instalar la app: que sabe el instalador segun lo que diga el navegador, con una ventana de mentira.
import { describe, expect, it } from 'vitest';
import { crearInstalador } from '../src/instalar.js';

function ventana(o: { standalone?: boolean; display?: boolean } = {}) {
  const oyentes: Record<string, Array<(e: unknown) => void>> = {};
  const consultas: string[] = [];
  return {
    consultas,
    addEventListener: (t: string, f: (e: unknown) => void) => void (oyentes[t] ??= []).push(f),
    matchMedia: (q: string) => {
      consultas.push(q);
      return { matches: o.display === true };
    },
    navigator: o.standalone === undefined ? {} : { standalone: o.standalone },
    emitir: (t: string, e: unknown = {}) => {
      for (const f of oyentes[t] ?? []) f(e);
    },
  };
}

function evento(outcome: 'accepted' | 'dismissed') {
  const hechos: string[] = [];
  return {
    hechos,
    preventDefault: () => void hechos.push('preventDefault'),
    prompt: async () => void hechos.push('prompt'),
    userChoice: Promise.resolve({ outcome }),
  };
}

describe('crearInstalador', () => {
  it('sin el evento del navegador no se puede instalar', async () => {
    const i = crearInstalador(ventana());
    expect(i.sePuede()).toBe(false);
    expect(i.instalada()).toBe(false);
    expect(await i.instalar()).toBe('rechazada');
  });

  it('con el evento si, y frena el aviso del navegador', () => {
    const v = ventana();
    const i = crearInstalador(v);
    const e = evento('accepted');
    v.emitir('beforeinstallprompt', e);
    expect(e.hechos).toEqual(['preventDefault']);
    expect(i.sePuede()).toBe(true);
  });

  it('«instalar» muestra el dialogo una sola vez y dice que contesto', async () => {
    for (const [outcome, si] of [['accepted', 'aceptada'], ['dismissed', 'rechazada']] as const) {
      const v = ventana();
      const i = crearInstalador(v);
      const e = evento(outcome);
      v.emitir('beforeinstallprompt', e);
      const uno = i.instalar();
      // ya se gasto, aunque la persona no haya contestado todavia
      expect(i.sePuede()).toBe(false);
      expect(await uno).toBe(si);
      expect(await i.instalar()).toBe('rechazada');
      expect(e.hechos).toEqual(['preventDefault', 'prompt']);
    }
  });

  it('un evento nuevo vuelve a permitirlo', async () => {
    const v = ventana();
    const i = crearInstalador(v);
    v.emitir('beforeinstallprompt', evento('dismissed'));
    await i.instalar();
    v.emitir('beforeinstallprompt', evento('accepted'));
    expect(i.sePuede()).toBe(true);
    expect(await i.instalar()).toBe('aceptada');
  });

  it('si el navegador no deja mostrar el dialogo, es un fallo y no un no', async () => {
    const lanza = () => {
      throw new Error('no');
    };
    for (const prompt of [async () => lanza(), lanza]) {
      const v = ventana();
      const i = crearInstalador(v);
      v.emitir('beforeinstallprompt', { ...evento('accepted'), prompt });
      expect(await i.instalar()).toBe('fallo');
    }
  });

  it('tras «appinstalled» esta instalada y ya no se ofrece', () => {
    const v = ventana();
    const i = crearInstalador(v);
    v.emitir('beforeinstallprompt', evento('accepted'));
    v.emitir('appinstalled');
    expect(i.instalada()).toBe(true);
    expect(i.sePuede()).toBe(false);
  });

  it('abierta como app: por display-mode o por navigator.standalone (iPhone)', () => {
    const v = ventana({ display: true });
    expect(crearInstalador(v).instalada()).toBe(true);
    expect(v.consultas).toContain('(display-mode: standalone)');
    expect(crearInstalador(ventana({ standalone: true })).instalada()).toBe(true);
    expect(crearInstalador(ventana({ standalone: false })).instalada()).toBe(false);
  });
});
