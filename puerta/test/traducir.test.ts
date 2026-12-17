import { describe, expect, it } from 'vitest';
import { Origenes } from '../src/origenes.js';
import { mapaDe, traducirTexto } from '../src/traducir.js';
import type { Sistema } from '../src/tipos.js';

const secreto = new Uint8Array(32).fill(7);
const sis = (id: string, inicio: string, extra: Partial<Sistema> = {}): Sistema => ({ id, nombre: id, inicio, alias: id, ...extra });

function montar() {
  const o = new Origenes('puerta.test', secreto, [
    sis('a', 'https://panel.cliente.com:2083/'),
    sis('b', 'https://otro.org/'),
  ]);
  return { o, mapa: mapaDe(o, 'a') };
}

describe('mapaDe', () => {
  it('aPuerta conserva ruta, query y fragmento', () => {
    const { o, mapa } = montar();
    const h = o.hostDe('a', 'https://panel.cliente.com:2083')!;
    expect(mapa.aPuerta('https://panel.cliente.com:2083/a/b?x=1#f')).toBe(`https://${h}/a/b?x=1#f`);
  });

  it('aPuerta da null para origenes no permitidos', () => {
    const { mapa } = montar();
    expect(mapa.aPuerta('https://malo.net/x')).toBeNull();
    expect(mapa.aPuerta('no es url')).toBeNull();
  });

  it('aPuerta asigna host a un origen permitido nuevo (otro puerto)', () => {
    const { mapa } = montar();
    const r = mapa.aPuerta('https://panel.cliente.com:2087/x');
    expect(r).toMatch(/^https:\/\/p-[0-9a-f]{10}\.puerta\.test\/x$/);
  });

  it('aReal invierte, y solo responde por hosts del mismo sistema', () => {
    const { o, mapa } = montar();
    const p = mapa.aPuerta('https://panel.cliente.com:2083/a?b=1#c')!;
    expect(mapa.aReal(p)).toBe('https://panel.cliente.com:2083/a?b=1#c');
    const ajeno = `https://${o.hostDe('b', 'https://otro.org')}/x`;
    expect(mapa.aReal(ajeno)).toBeNull();
    expect(mapa.aReal('https://desconocido.puerta.test/')).toBeNull();
    expect(mapa.aReal('basura')).toBeNull();
  });

  it('ws y wss usan el esquema de la puerta', () => {
    const o = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/')]);
    const s = mapaDe(o, 'a', 'https');
    const w = s.aPuerta('wss://panel.cliente.com:2083/sock?x=1')!;
    expect(w).toMatch(/^wss:\/\/p-[0-9a-f]{10}\.puerta\.test\/sock\?x=1$/);
    expect(s.aReal(w)).toBe('wss://panel.cliente.com:2083/sock?x=1');
    const h = mapaDe(o, 'a', 'http');
    expect(h.aPuerta('wss://panel.cliente.com:2083/s')).toMatch(/^ws:\/\//);
    expect(h.aPuerta('https://panel.cliente.com:2083/s')).toMatch(/^http:\/\//);
  });

  it('pares lista los asignados, el origen real mas largo primero', () => {
    const o = new Origenes('puerta.test', secreto, [sis('a', 'https://h.cliente.com/', { permitidos: ['cliente.com'] })]);
    const m = mapaDe(o, 'a');
    m.aPuerta('https://largo.sub.cliente.com:2087/');
    const p = m.pares();
    expect(p).toHaveLength(2);
    expect(p[0]!.real).toBe('https://largo.sub.cliente.com:2087');
    expect(p[1]!.real).toBe('https://h.cliente.com');
    expect(p[0]!.puerta).toMatch(/^https:\/\/p-[0-9a-f]{10}\.puerta\.test$/);
  });
});

describe('traducirTexto', () => {
  const { o, mapa } = montar();
  const h = o.hostDe('a', 'https://panel.cliente.com:2083')!;

  it('cambia la forma literal, escapada, codificada y sin esquema', () => {
    expect(traducirTexto('ver https://panel.cliente.com:2083/x', mapa)).toBe(`ver https://${h}/x`);
    expect(traducirTexto('"https:\\/\\/panel.cliente.com:2083\\/x"', mapa)).toBe(`"https:\\/\\/${h}\\/x"`);
    expect(traducirTexto('u=https%3A%2F%2Fpanel.cliente.com%3A2083%2Fx', mapa)).toBe(`u=https%3A%2F%2F${h}%2Fx`);
    expect(traducirTexto('src="//panel.cliente.com:2083/x"', mapa)).toBe(`src="//${h}/x"`);
  });

  it('no toca prefijos engañosos', () => {
    const t = 'https://panel.cliente.com:20831/x https://panel.cliente.com:2083.malo.net/ https://panel.cliente.com:2083-x/';
    expect(traducirTexto(t, mapa)).toBe(t);
    const o2 = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com/')]);
    const m2 = mapaDe(o2, 'a');
    const t2 = 'https://panel.cliente.com.malo.net/x https://panel.cliente.com:8080/x https://xpanel.cliente.com/';
    expect(traducirTexto(t2, m2)).toBe(t2);
  });

  it('cada origen va a su host', () => {
    const o3 = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/', { permitidos: ['cliente.com'] })]);
    const m = mapaDe(o3, 'a');
    m.aPuerta('https://panel.cliente.com:2087/');
    const a = o3.hostDe('a', 'https://panel.cliente.com:2083');
    const b = o3.hostDe('a', 'https://panel.cliente.com:2087');
    expect(traducirTexto('https://panel.cliente.com:2083/ y https://panel.cliente.com:2087/', m)).toBe(`https://${a}/ y https://${b}/`);
  });

  it('sin coincidencias devuelve el mismo texto', () => {
    const t = 'nada que ver aqui';
    expect(traducirTexto(t, mapa)).toBe(t);
  });

  it('no distingue mayusculas en el host', () => {
    expect(traducirTexto('https://PANEL.cliente.com:2083/', mapa)).toBe(`https://${h}/`);
  });

  it('un origen real prefijo de otro: cada uno va a su host', () => {
    const o4 = new Origenes('puerta.test', secreto, [sis('a', 'https://h.cliente.com/', { permitidos: ['cliente.com'] })]);
    const m = mapaDe(o4, 'a');
    m.aPuerta('https://h.cliente.com:8443/');
    const corto = o4.hostDe('a', 'https://h.cliente.com');
    const largo = o4.hostDe('a', 'https://h.cliente.com:8443');
    expect(traducirTexto('https://h.cliente.com/a https://h.cliente.com:8443/b', m)).toBe(`https://${corto}/a https://${largo}/b`);
  });
});
