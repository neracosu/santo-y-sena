import { describe, expect, it } from 'vitest';
import { COOKIE_PASE, Pases } from '../src/pases.js';

const MIN = 60_000;
const HORA = 60 * MIN;
const HOST = 'p-0123456789.puerta.example';
const OTRO = 'p-abcdef0123.puerta.example';
const IP = '203.0.113.7';

function nuevo(o: { duraMs?: number; jornadaMs?: number } = {}) {
  let t = 1_000_000;
  const p = new Pases({ reloj: () => t, ...o });
  return { p, avanzar: (ms: number) => { t += ms; } };
}
const entrar = (p: Pases, persona = 'ana', sis = 'sis1', host = HOST, ip = IP) => {
  const pase = p.canjear(p.crearVale(persona, sis, host), host, ip);
  if (!pase) throw new Error('canje fallo');
  return pase;
};

describe('vales', () => {
  it('se canjea una vez y la segunda da null', () => {
    const { p } = nuevo();
    const v = p.crearVale('ana', 'sis1', HOST);
    expect(p.canjear(v, HOST, IP)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.canjear(v, HOST, IP)).toBeNull();
  });
  it('es de 32 bytes en base64url y distinto cada vez', () => {
    const { p } = nuevo();
    const a = p.crearVale('ana', 'sis1', HOST);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.crearVale('ana', 'sis1', HOST)).not.toBe(a);
  });
  it('a los 60 s sigue valiendo y a los 61 s da null', () => {
    const a = nuevo();
    const v1 = a.p.crearVale('ana', 'sis1', HOST);
    a.avanzar(60_000);
    expect(a.p.canjear(v1, HOST, IP)).not.toBeNull();
    const b = nuevo();
    const v2 = b.p.crearVale('ana', 'sis1', HOST);
    b.avanzar(61_000);
    expect(b.p.canjear(v2, HOST, IP)).toBeNull();
  });
  it('en otro host da null y lo consume', () => {
    const { p } = nuevo();
    const v = p.crearVale('ana', 'sis1', HOST);
    expect(p.canjear(v, OTRO, IP)).toBeNull();
    expect(p.canjear(v, HOST, IP)).toBeNull();
  });
  it('un valor malformado o desconocido da null sin lanzar', () => {
    const { p } = nuevo();
    for (const v of ['', 'x', 'a'.repeat(44), '!'.repeat(43), 'A'.repeat(43)]) {
      expect(p.canjear(v, HOST, IP)).toBeNull();
    }
  });
  it('tope de vales pendientes: falla cerrado', () => {
    const { p } = nuevo();
    for (let i = 0; i < 10_000; i++) p.crearVale('ana', 'sis1', HOST);
    expect(() => p.crearVale('ana', 'sis1', HOST)).toThrow('Demasiados vales pendientes');
  });
  it('los vales vencidos liberan cupo', () => {
    const { p, avanzar } = nuevo();
    for (let i = 0; i < 10_000; i++) p.crearVale('ana', 'sis1', HOST);
    avanzar(61_000);
    expect(() => p.crearVale('ana', 'sis1', HOST)).not.toThrow();
  });
});

describe('pases', () => {
  it('verificar devuelve persona y sistema', () => {
    const { p } = nuevo();
    const pase = entrar(p);
    expect(p.verificar(pase, HOST, IP)).toEqual({ persona: 'ana', idSistema: 'sis1' });
  });
  it('verifica a los 14 min y eso lo renueva (vive a los 28 min)', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    avanzar(14 * MIN);
    expect(p.verificar(pase, HOST, IP)).not.toBeNull();
    avanzar(14 * MIN);
    expect(p.verificar(pase, HOST, IP)).not.toBeNull();
  });
  it('sin uso muere a los 15 min y 1 s', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    avanzar(15 * MIN + 1000);
    expect(p.verificar(pase, HOST, IP)).toBeNull();
  });
  it('muere a las 8 h aunque se use, contadas desde el canje', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    for (let i = 0; i < 34; i++) {
      avanzar(14 * MIN); // hasta 476 min, dentro de las 8 h
      expect(p.verificar(pase, HOST, IP)).not.toBeNull();
    }
    avanzar(14 * MIN); // 490 min: pasado el tope, aunque se uso hace 14 min
    expect(p.verificar(pase, HOST, IP)).toBeNull();
  });
  it('la renovacion no pasa del tope de jornada', () => {
    const { p, avanzar } = nuevo({ jornadaMs: 20 * MIN });
    const pase = entrar(p);
    avanzar(14 * MIN);
    expect(p.verificar(pase, HOST, IP)).not.toBeNull(); // vence a los 20, no a los 29
    avanzar(6 * MIN + 1000); // 20 min y 1 s desde el canje
    expect(p.verificar(pase, HOST, IP)).toBeNull();
  });
  it('desde otra IP da null y no lo renueva ni lo revoca', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    avanzar(10 * MIN);
    expect(p.verificar(pase, HOST, '198.51.100.9')).toBeNull();
    avanzar(6 * MIN); // 16 min desde el canje: si se hubiera renovado seguiria vivo
    expect(p.verificar(pase, HOST, IP)).toBeNull();
    const otro = entrar(p, 'bea');
    expect(p.verificar(otro, HOST, '198.51.100.9')).toBeNull();
    expect(p.verificar(otro, HOST, IP)).not.toBeNull(); // no se revoco
  });
  it('en otro host da null (y en el suyo sigue vivo)', () => {
    const { p } = nuevo();
    const pase = entrar(p);
    expect(p.verificar(pase, OTRO, IP)).toBeNull();
    expect(p.verificar(pase, HOST, IP)).not.toBeNull();
  });
  it('undefined, vacio o malformado da null sin lanzar', () => {
    const { p } = nuevo();
    entrar(p);
    for (const v of [undefined, '', 'abc', 'a'.repeat(42), 'a'.repeat(44), '+'.repeat(43), 'é'.repeat(43)]) {
      expect(p.verificar(v, HOST, IP)).toBeNull();
    }
  });
  it('un vale no sirve como pase', () => {
    const { p } = nuevo();
    const v = p.crearVale('ana', 'sis1', HOST);
    expect(p.verificar(v, HOST, IP)).toBeNull();
  });
});

describe('vigente (sin efectos)', () => {
  it('dice lo mismo que verificar pero no renueva: a los 14 min sigue y a los 15 min 1 s muere', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    avanzar(14 * MIN);
    expect(p.vigente(pase, HOST, IP)).toBe(true);
    avanzar(MIN + 1000); // 15 min 1 s desde el canje: vigente no lo renovo
    expect(p.vigente(pase, HOST, IP)).toBe(false);
    expect(p.verificar(pase, HOST, IP)).toBeNull();
  });
  it('otra IP, otro host, malformado o desconocido: false, sin revocar ni renovar', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    expect(p.vigente(pase, HOST, '198.51.100.1')).toBe(false);
    expect(p.vigente(pase, OTRO, IP)).toBe(false);
    expect(p.vigente(undefined, HOST, IP)).toBe(false);
    expect(p.vigente('x', HOST, IP)).toBe(false);
    expect(p.vigente(p.crearVale('ana', 'sis1', HOST), HOST, IP)).toBe(false);
    avanzar(14 * MIN);
    expect(p.vigente(pase, HOST, IP)).toBe(true);
    avanzar(2 * MIN);
    expect(p.vigente(pase, HOST, IP)).toBe(false); // lo de arriba no lo renovo
  });
  it('respeta el tope de jornada y un pase revocado', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    for (let i = 0; i < 34; i++) {
      avanzar(14 * MIN);
      expect(p.verificar(pase, HOST, IP)).not.toBeNull();
    }
    avanzar(5 * MIN); // 481 min: pasado el tope de 8 h
    expect(p.vigente(pase, HOST, IP)).toBe(false);
    const q = entrar(p, 'luis');
    p.revocar('luis');
    expect(p.vigente(q, HOST, IP)).toBe(false);
  });
});

describe('revocar', () => {
  it('cierra todos los pases de la persona y devuelve cuantos', () => {
    const { p } = nuevo();
    const a = entrar(p, 'ana', 'sis1');
    const b = entrar(p, 'ana', 'sis2', OTRO);
    const c = entrar(p, 'bea', 'sis1');
    expect(p.revocar('ana')).toBe(2);
    expect(p.verificar(a, HOST, IP)).toBeNull();
    expect(p.verificar(b, OTRO, IP)).toBeNull();
    expect(p.verificar(c, HOST, IP)).not.toBeNull();
  });
  it('con idSistema cierra solo los de ese sistema', () => {
    const { p } = nuevo();
    const a = entrar(p, 'ana', 'sis1');
    const b = entrar(p, 'ana', 'sis2', OTRO);
    expect(p.revocar('ana', 'sis1')).toBe(1);
    expect(p.verificar(a, HOST, IP)).toBeNull();
    expect(p.verificar(b, OTRO, IP)).not.toBeNull();
  });
  it('tambien cierra los vales pendientes de la persona', () => {
    const { p } = nuevo();
    const v = p.crearVale('ana', 'sis1', HOST);
    const w = p.crearVale('bea', 'sis1', HOST);
    p.revocar('ana');
    expect(p.canjear(v, HOST, IP)).toBeNull();
    expect(p.canjear(w, HOST, IP)).not.toBeNull();
  });
  it('sin nada que cerrar devuelve 0', () => {
    expect(nuevo().p.revocar('nadie')).toBe(0);
  });
});

describe('cabeceras', () => {
  it('cabeceraSetCookie es exacta', () => {
    const { p } = nuevo();
    const pase = entrar(p);
    expect(p.cabeceraSetCookie(pase)).toBe(`__Host-sys-pase=${pase}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900`);
    expect(COOKIE_PASE).toBe('__Host-sys-pase');
  });
  it('Max-Age sigue a duraMs', () => {
    const { p } = nuevo({ duraMs: 5 * MIN });
    expect(p.cabeceraSetCookie('x')).toContain('Max-Age=300');
  });
  it('cabeceraBorrar es exacta', () => {
    expect(nuevo().p.cabeceraBorrar()).toBe('__Host-sys-pase=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  });
});

describe('memoria acotada', () => {
  it('los pases vencidos se purgan al barrer', () => {
    const { p, avanzar } = nuevo();
    for (let i = 0; i < 50; i++) entrar(p, `u${i}`);
    expect(p.tamano().pases).toBe(50);
    avanzar(16 * MIN);
    p.barrer();
    expect(p.tamano()).toEqual({ pases: 0, vales: 0 });
  });
  it('los vales vencidos se purgan al barrer', () => {
    const { p, avanzar } = nuevo();
    for (let i = 0; i < 5; i++) p.crearVale('ana', 'sis1', HOST);
    avanzar(61_000);
    p.barrer();
    expect(p.tamano().vales).toBe(0);
  });
});

describe('vale de salto (hereda IP y tope del pase que lo pide)', () => {
  it('A -> B -> A no pasa de las 8 h de la primera entrada', () => {
    const { p, avanzar } = nuevo();
    let pase = entrar(p);
    let host = HOST;
    // cada 10 min salta al otro origen: sin la herencia, cada salto daria jornada nueva
    for (let i = 0; i < 47; i++) {
      avanzar(10 * MIN);
      const otro = host === HOST ? OTRO : HOST;
      const vale = p.valeDeSalto(pase, host, IP, otro);
      expect(vale, `salto ${i}`).not.toBeNull();
      pase = p.canjear(vale!, otro, IP)!;
      expect(pase, `canje ${i}`).not.toBeNull();
      host = otro;
    }
    // 7 h 50 min: sigue
    expect(p.verificar(pase, host, IP)).not.toBeNull();
    avanzar(10 * MIN + 1);
    expect(p.verificar(pase, host, IP)).toBeNull();
  });

  it('canjearlo desde otra IP da null y lo consume', () => {
    const { p } = nuevo();
    const pase = entrar(p);
    const vale = p.valeDeSalto(pase, HOST, IP, OTRO)!;
    expect(p.canjear(vale, OTRO, '198.51.100.9')).toBeNull();
    expect(p.canjear(vale, OTRO, IP)).toBeNull();
    const otro = p.valeDeSalto(pase, HOST, IP, OTRO)!;
    expect(p.canjear(otro, OTRO, IP)).not.toBeNull();
  });

  it('con un pase que no vale (otra IP, otro host o vencido) no hay vale', () => {
    const { p, avanzar } = nuevo();
    const pase = entrar(p);
    expect(p.valeDeSalto(pase, HOST, '198.51.100.9', OTRO)).toBeNull();
    expect(p.valeDeSalto(pase, OTRO, IP, HOST)).toBeNull();
    expect(p.valeDeSalto('x', HOST, IP, OTRO)).toBeNull();
    avanzar(16 * MIN);
    expect(p.valeDeSalto(pase, HOST, IP, OTRO)).toBeNull();
  });

  it('el pase canjeado del salto queda en la misma persona y sistema', () => {
    const { p } = nuevo();
    const pase = entrar(p, 'beto', 'sis2');
    const nuevoPase = p.canjear(p.valeDeSalto(pase, HOST, IP, OTRO)!, OTRO, IP)!;
    expect(p.verificar(nuevoPase, OTRO, IP)).toEqual({ persona: 'beto', idSistema: 'sis2' });
  });

  it('el vale inicial sigue sin IP: lo canjea quien lo tenga', () => {
    const { p } = nuevo();
    expect(p.canjear(p.crearVale('ana', 'sis1', HOST), HOST, '198.51.100.9')).not.toBeNull();
  });
});

describe('persona del vale', () => {
  it('crearVale rechaza una persona vacia, larga o con separadores', () => {
    const { p } = nuevo();
    for (const x of ['', 'a\u0000b', 'a b', 'x'.repeat(65), 'ana\nbeto']) expect(() => p.crearVale(x, 'sis1', HOST), JSON.stringify(x)).toThrow();
    expect(p.crearVale('ana.perez@ejemplo-1_x', 'sis1', HOST)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
