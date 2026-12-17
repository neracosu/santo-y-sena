import { describe, expect, it } from 'vitest';
import { Origenes } from '../src/origenes.js';
import type { Sistema } from '../src/tipos.js';

const secreto = new Uint8Array(32).fill(7);
const sis = (id: string, inicio: string, extra: Partial<Sistema> = {}): Sistema => ({ id, nombre: id, inicio, alias: id, ...extra });

describe('Origenes', () => {
  const o = new Origenes('puerta.test', secreto, [
    sis('a', 'https://panel.cliente.com/', { permitidos: ['cdn.otro.org'] }),
    sis('b', 'https://panel.cliente.com/'),
    sis('local', 'http://127.0.0.1:5000/'),
  ]);

  it('mismo (id, origen) da siempre el mismo host con forma opaca', () => {
    const h = o.hostDe('a', 'https://panel.cliente.com');
    expect(h).toMatch(/^p-[0-9a-f]{10}\.puerta\.test$/);
    expect(o.hostDe('a', 'https://panel.cliente.com')).toBe(h);
    expect(o.hostDe('a', 'https://panel.cliente.com/otra/ruta')).toBe(h);
    expect(h).not.toContain('cliente');
  });

  it('puertos distintos dan hosts distintos', () => {
    const x = new Origenes('puerta.test', secreto, [sis('h', 'https://h.cliente.com:2083/')]);
    const a = x.hostDe('h', 'https://h.cliente.com:2083');
    const b = x.hostDe('h', 'https://h.cliente.com:2087');
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  it('otro dominio registrable da null salvo que este en permitidos', () => {
    expect(o.hostDe('a', 'https://evil.com')).toBeNull();
    expect(o.hostDe('b', 'https://cdn.otro.org')).toBeNull();
    expect(o.hostDe('a', 'https://cdn.otro.org')).toMatch(/^p-/);
    expect(o.hostDe('a', 'https://api.cliente.com')).toMatch(/^p-/);
    expect(o.hostDe('a', 'ftp://panel.cliente.com')).toBeNull();
    expect(o.hostDe('a', 'no es url')).toBeNull();
    expect(o.hostDe('noexiste', 'https://panel.cliente.com')).toBeNull();
  });

  it('un sufijo publico no cuenta como dominio propio', () => {
    expect(o.hostDe('a', 'https://otro.com')).toBeNull();
    expect(o.hostDe('a', 'https://cliente.com.evil.com')).toBeNull();
  });

  it('IP y host de una etiqueta solo permiten el mismo host', () => {
    expect(o.hostDe('local', 'http://127.0.0.1:6000')).toMatch(/^p-/);
    expect(o.hostDe('local', 'http://127.0.0.2:5000')).toBeNull();
    expect(o.hostDe('local', 'http://localhost:5000')).toBeNull();
  });

  it('resolver devuelve el sistema y origen real, o null', () => {
    const h = o.hostDe('a', 'https://api.cliente.com')!;
    const r = o.resolver(h);
    expect(r?.sistema.id).toBe('a');
    expect(r?.origenReal).toBe('https://api.cliente.com');
    expect(o.resolver('p-0000000000.puerta.test')).toBeNull();
    expect(o.resolver('otro.host')).toBeNull();
  });

  it('dos sistemas con el mismo origen real reciben hosts distintos', () => {
    expect(o.hostDe('a', 'https://panel.cliente.com')).not.toBe(o.hostDe('b', 'https://panel.cliente.com'));
  });

  it('hermanos lista los origenes asignados al sistema', () => {
    const x = new Origenes('puerta.test', secreto, [sis('a', 'https://p.cliente.com/'), sis('b', 'https://p.cliente.com/')]);
    const h1 = x.hostDe('a', 'https://p.cliente.com')!;
    const h2 = x.hostDe('a', 'https://api.cliente.com')!;
    x.hostDe('b', 'https://p.cliente.com');
    expect(x.hermanos('a')).toEqual(
      expect.arrayContaining([
        { host: h1, origenReal: 'https://p.cliente.com' },
        { host: h2, origenReal: 'https://api.cliente.com' },
      ]),
    );
    expect(x.hermanos('a')).toHaveLength(2);
    expect(x.hermanos('zzz')).toEqual([]);
  });

  it('sistema(id) y validacion de id en el constructor', () => {
    expect(o.sistema('a')?.id).toBe('a');
    expect(o.sistema('x')).toBeUndefined();
    expect(() => new Origenes('puerta.test', secreto, [sis('Mayus', 'https://a.com/')])).toThrow();
    expect(() => new Origenes('puerta.test', secreto, [sis('con.punto', 'https://a.com/')])).toThrow();
    expect(() => new Origenes('puerta.test', secreto, [sis('a', 'https://a.com/'), sis('a', 'https://b.com/')])).toThrow();
  });

  it('un hosting compartido no permite sitios de terceros (sufijos privados)', () => {
    const x = new Origenes('puerta.test', secreto, [sis('h', 'https://panel.herokuapp.com/'), sis('g', 'https://mio.github.io/')]);
    expect(x.hostDe('h', 'https://panel.herokuapp.com')).toMatch(/^p-/);
    expect(x.hostDe('h', 'https://otro.herokuapp.com')).toBeNull();
    expect(x.hostDe('g', 'https://ajeno.github.io')).toBeNull();
  });

  it('registra de entrada el origen de inicio de cada sistema', () => {
    const x = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/inicio')]);
    const esperado = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/inicio')]).hostDe('a', 'https://panel.cliente.com:2083')!;
    expect(x.resolver(esperado)).toMatchObject({ origenReal: 'https://panel.cliente.com:2083' });
    expect(x.hermanos('a')).toHaveLength(1);
  });

  it('tope de 64 origenes por sistema', () => {
    const x = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com/')]);
    for (let i = 0; i < 63; i++) expect(x.hostDe('a', `https://panel.cliente.com:${3000 + i}`)).not.toBeNull();
    expect(x.hermanos('a')).toHaveLength(64);
    expect(x.hostDe('a', 'https://panel.cliente.com:9999')).toBeNull();
    expect(x.hostDe('a', 'https://panel.cliente.com:3000')).not.toBeNull(); // uno ya registrado sigue valiendo
  });

  it('normaliza el dominio de la puerta a minusculas', () => {
    const x = new Origenes('Puerta.TEST', secreto, [sis('a', 'https://panel.cliente.com/')]);
    const h = x.hostDe('a', 'https://panel.cliente.com')!;
    expect(h).toMatch(/^p-[0-9a-f]{10}\.puerta\.test$/);
    expect(x.resolver(h)).not.toBeNull();
  });
});
