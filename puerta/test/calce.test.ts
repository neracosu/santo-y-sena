import { describe, expect, it } from 'vitest';
import { traducirParaCalce, origenNoTraducible, leerConfig, hermanoDe, deshabilitarClavesNuevas, SELECTOR_CLAVE_NUEVA } from '../calce/calce.js';

const P = 'https://p-0123456789.puerta.test';
const P2 = 'https://p-aaaaaaaaaa.puerta.test';
const P3 = 'https://p-bbbbbbbbbb.puerta.test';
const pares = [
  { real: 'https://panel.cliente.com:2083', puerta: P },
  { real: 'https://h', puerta: P2 },
  { real: 'https://h:8443', puerta: P3 },
];
const base = P + '/inicio';

describe('traducirParaCalce', () => {
  it('traduce una absoluta al origen real hacia la puerta, con ruta, consulta y hash', () => {
    expect(traducirParaCalce('https://panel.cliente.com:2083/a/b?x=1#z', base, pares)).toBe(P + '/a/b?x=1#z');
    expect(traducirParaCalce('https://panel.cliente.com:2083', base, pares)).toBe(P + '/');
  });
  it('traduce wss:// real a wss:// de la puerta, y ws:// a ws:// cuando la puerta es http', () => {
    expect(traducirParaCalce('wss://panel.cliente.com:2083/sock', base, pares)).toBe('wss://p-0123456789.puerta.test/sock');
    const http = [{ real: 'http://r.test:8080', puerta: 'http://p-1234567890.puerta.test:3060' }];
    expect(traducirParaCalce('ws://r.test:8080/s', 'http://p-1234567890.puerta.test:3060/', http)).toBe('ws://p-1234567890.puerta.test:3060/s');
  });
  it('deja identicas las relativas, data: y blob:', () => {
    for (const u of ['/a/b', 'a/b?x', '?q', '#h', '', 'data:text/plain,hola', 'blob:https://panel.cliente.com:2083/uuid', 'javascript:void(0)']) {
      expect(traducirParaCalce(u, base, pares)).toBe(u);
    }
  });
  it('deja identica una absoluta de origen desconocido', () => {
    expect(traducirParaCalce('https://otro.com/x', base, pares)).toBe('https://otro.com/x');
  });
  it('traduce la forma sin esquema //host/x', () => {
    expect(traducirParaCalce('//panel.cliente.com:2083/x?y', base, pares)).toBe(P + '/x?y');
    expect(traducirParaCalce('//otro.com/x', base, pares)).toBe('//otro.com/x');
  });
  it('un origen real que es prefijo de otro no se confunde', () => {
    expect(traducirParaCalce('https://h/x', base, pares)).toBe(P2 + '/x');
    expect(traducirParaCalce('https://h:8443/x', base, pares)).toBe(P3 + '/x');
    expect(traducirParaCalce('https://h:8444/x', base, pares)).toBe('https://h:8444/x');
    expect(traducirParaCalce('https://h.evil.com/x', base, pares)).toBe('https://h.evil.com/x');
  });
  it('ignora mayusculas en esquema y host, y el puerto por defecto', () => {
    expect(traducirParaCalce('HTTPS://Panel.Cliente.COM:2083/Ruta', base, pares)).toBe(P + '/Ruta');
    expect(traducirParaCalce('https://H:443/x', base, pares)).toBe(P2 + '/x');
  });
  it('no toca URLs con userinfo', () => {
    const u = 'https://usuario:clave@panel.cliente.com:2083/x';
    expect(traducirParaCalce(u, base, pares)).toBe(u);
  });
  it('no lanza con basura', () => {
    expect(traducirParaCalce('http://[::', base, pares)).toBe('http://[::');
    expect(traducirParaCalce('https://panel.cliente.com:2083/x', 'no es base', pares)).toBe(P + '/x');
  });
});

describe('origenNoTraducible', () => {
  it('da el origen solo de absolutas ajenas y sin traducir', () => {
    expect(origenNoTraducible('https://otro.com/secreto?t=1', base, pares)).toBe('https://otro.com');
    expect(origenNoTraducible('wss://otro.com:9/x', base, pares)).toBe('wss://otro.com:9');
  });
  it('da null para relativas, del propio origen, traducibles, data: y con userinfo', () => {
    for (const u of ['/x', P + '/x', 'https://panel.cliente.com:2083/x', 'data:,a', 'https://u:p@otro.com/x', 'mailto:a@b.c']) {
      expect(origenNoTraducible(u, base, pares)).toBeNull();
    }
  });
});

describe('limpieza de la entrada', () => {
  it('traduce aunque la URL traiga tabuladores, saltos o controles iniciales', () => {
    expect(traducirParaCalce('ht\ttps://panel.cliente.com:2083/x', base, pares)).toBe(P + '/x');
    expect(traducirParaCalce('https://panel.cli\nente.com:2083/x', base, pares)).toBe(P + '/x');
    expect(traducirParaCalce('\u0001 https://panel.cliente.com:2083/x', base, pares)).toBe(P + '/x');
  });
});

describe('origenNoTraducible, hermanos de la puerta', () => {
  it('un hermano de la puerta no se reporta', () => {
    expect(origenNoTraducible('https://p-cccccccccc.puerta.test/api', base, pares)).toBeNull();
  });
});

describe('origenNoTraducible, propio origen', () => {
  it('un WebSocket al propio host no se reporta', () => {
    expect(origenNoTraducible('wss://p-0123456789.puerta.test/ws', base, pares)).toBeNull();
  });
});

describe('leerConfig', () => {
  const con = (config?: string) => ({ dataset: { config } });
  it('lee una config valida', () => {
    expect(leerConfig(con(JSON.stringify({ pares: [{ real: 'https://a', puerta: 'https://b' }], otro: 1 })))).toEqual({
      pares: [{ real: 'https://a', puerta: 'https://b' }],
    });
  });
  it('devuelve null con config ausente, malformada o sin pares', () => {
    expect(leerConfig(null)).toBeNull();
    expect(leerConfig(con(undefined))).toBeNull();
    expect(leerConfig(con('{no es json'))).toBeNull();
    expect(leerConfig(con('{"otro":[]}'))).toBeNull();
    expect(leerConfig(con('null'))).toBeNull();
  });
  it('importar el modulo bajo vitest no toca globales', () => {
    expect(typeof document).toBe('undefined');
    expect(typeof (globalThis as Record<string, unknown>).fetch).toBe('function');
  });
});

describe('hermanoDe', () => {
  it('host de la puerta del mismo dominio y distinto del actual', () => {
    expect(hermanoDe(`${P2}/api?x=1`, base)).toBe('p-aaaaaaaaaa.puerta.test');
    expect(hermanoDe('//p-aaaaaaaaaa.puerta.test/api', base)).toBe('p-aaaaaaaaaa.puerta.test');
  });
  it('no: el propio host, relativas, otro dominio, hosts que no son de la puerta, otros esquemas', () => {
    expect(hermanoDe(`${P}/api`, base)).toBeNull();
    expect(hermanoDe('/api', base)).toBeNull();
    expect(hermanoDe('https://p-aaaaaaaaaa.otra.test/api', base)).toBeNull();
    expect(hermanoDe('https://p-aaaaaaaaaa.puerta.test.evil/api', base)).toBeNull();
    expect(hermanoDe('https://api.puerta.test/x', base)).toBeNull();
    expect(hermanoDe('data:text/plain,x', base)).toBeNull();
    expect(hermanoDe(`${P2}/x`, 'https://otra.test/pagina')).toBeNull();
  });
});

describe('deshabilitarClavesNuevas', () => {
  it('deshabilita los input[autocomplete="new-password"] (en cualquier lugar de la lista y capitalizacion)', () => {
    const campos = [{ disabled: false }, { disabled: true }, { disabled: false }];
    const pedidos: string[] = [];
    const raiz = { querySelectorAll: (sel: string) => (pedidos.push(sel), campos) };
    expect(deshabilitarClavesNuevas(raiz)).toBe(2);
    expect(campos.every((c) => c.disabled)).toBe(true);
    expect(pedidos).toEqual(['input[autocomplete~="new-password" i]']);
    expect(SELECTOR_CLAVE_NUEVA).toBe('input[autocomplete~="new-password" i]');
    // nunca rompe la pagina
    expect(deshabilitarClavesNuevas({ querySelectorAll: () => { throw new Error('x'); } })).toBe(0);
  });
});
