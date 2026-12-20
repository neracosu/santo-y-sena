import { describe, expect, it } from 'vitest';
import { Origenes } from '../src/origenes.js';
import { mapaDe } from '../src/traducir.js';
import { haciaPersona, haciaReal } from '../src/cabeceras.js';
import type { Sistema } from '../src/tipos.js';

const secreto = new Uint8Array(32).fill(7);
const sis = (id: string, inicio: string): Sistema => ({ id, nombre: id, inicio, alias: id });
const o = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com:2083/')]);
const mapa = mapaDe(o, 'a');
const H = o.hostDe('a', 'https://panel.cliente.com:2083')!;
const REAL = 'https://panel.cliente.com:2083';

describe('haciaReal', () => {
  const ctx = { mapa, origenReal: REAL, ua: 'UA-fijo/1', cookie: 'sid=1; t=2' };
  const entrada = {
    host: H,
    origin: `https://${H}`,
    referer: `https://${H}/a?b=1`,
    cookie: 'navegador=secreto',
    'user-agent': 'Otro/9',
    'x-forwarded-for': '1.2.3.4',
    'x-forwarded-proto': 'https',
    forwarded: 'for=1.2.3.4',
    via: '1.1 x',
    'x-real-ip': '1.2.3.4',
    'cf-connecting-ip': '1.2.3.4',
    'x-client-ip': '1.2.3.4',
    connection: 'keep-alive',
    'accept-encoding': 'gzip, deflate, zstd',
    accept: 'text/html',
  };

  it('Host, Origin y Referer quedan con el nombre real', () => {
    const r = haciaReal(entrada, ctx);
    expect(r.host).toBe('panel.cliente.com:2083');
    expect(r.origin).toBe(REAL);
    expect(r.referer).toBe(`${REAL}/a?b=1`);
  });

  it('Cookie y User-Agent salen del contexto', () => {
    const r = haciaReal(entrada, ctx);
    expect(r.cookie).toBe('sid=1; t=2');
    expect(r['user-agent']).toBe('UA-fijo/1');
  });

  it('quita las cabeceras con que algunos sistemas cambian la ruta que atienden (las reglas vieron otra)', () => {
    const r = haciaReal({ ...entrada, 'x-original-url': '/admin/clave', 'x-rewrite-url': '/admin/clave', 'x-original-uri': '/admin/clave' }, ctx);
    for (const k of ['x-original-url', 'x-rewrite-url', 'x-original-uri']) expect(r).not.toHaveProperty(k);
    // el secreto entre Apache y la puerta nunca sale hacia el sistema real
    expect(haciaReal({ ...entrada, 'x-santo-proxy': 'SECRETO' }, ctx)).not.toHaveProperty('x-santo-proxy');
  });

  it('quita rastros del proxy y fija accept-encoding', () => {
    const r = haciaReal(entrada, ctx);
    for (const k of ['x-forwarded-for', 'x-forwarded-proto', 'forwarded', 'via', 'connection', 'x-real-ip', 'cf-connecting-ip', 'x-client-ip']) expect(r).not.toHaveProperty(k);
    expect(r['accept-encoding']).toBe('gzip, br');
    expect(r.accept).toBe('text/html');
  });

  it('sin Origin ni Referer no los inventa; sin cookie de contexto no manda Cookie', () => {
    const r = haciaReal({ host: H }, { ...ctx, cookie: '' });
    expect(r).not.toHaveProperty('origin');
    expect(r).not.toHaveProperty('referer');
    expect(r).not.toHaveProperty('cookie');
  });

  it('un Origin ajeno no se convierte en el origen real: se quita (I5); el Referer ajeno tambien se quita', () => {
    const r = haciaReal({ origin: 'https://otro.net', referer: 'https://otro.net/x' }, ctx);
    expect(r).not.toHaveProperty('origin');
    expect(r).not.toHaveProperty('referer');
  });

  it('Origin null pasa como null', () => {
    expect(haciaReal({ origin: 'null' }, ctx).origin).toBe('null');
  });

  it('quita cabeceras hop-by-hop', () => {
    const r = haciaReal({ 'keep-alive': '5', te: 'trailers', upgrade: 'h2c', 'proxy-authorization': 'x', 'transfer-encoding': 'chunked' }, ctx);
    for (const k of ['keep-alive', 'te', 'upgrade', 'proxy-authorization', 'transfer-encoding']) expect(r).not.toHaveProperty(k);
  });
});

describe('haciaPersona', () => {
  const ctx = { mapa, nonceCalce: 'N0NCE' };

  it('traduce Location permitido', () => {
    const r = haciaPersona({ location: `${REAL}/login?x=1` }, ctx);
    expect(r.cabeceras.location).toBe(`https://${H}/login?x=1`);
    expect(r.fuera).toBeNull();
  });

  it('Location a dominio no permitido se quita y se informa', () => {
    const r = haciaPersona({ location: 'https://fuera.ejemplo/x' }, ctx);
    expect(r.cabeceras).not.toHaveProperty('location');
    expect(r.fuera).toBe('https://fuera.ejemplo/x');
  });

  it('Location relativo pasa intacto', () => {
    const r = haciaPersona({ location: '/dentro?a=1' }, ctx);
    expect(r.cabeceras.location).toBe('/dentro?a=1');
    expect(r.fuera).toBeNull();
  });

  it('Set-Cookie va aparte', () => {
    const r = haciaPersona({ 'set-cookie': ['a=1; Path=/', 'b=2; HttpOnly'], 'content-type': 'text/html' }, ctx);
    expect(r.setCookie).toEqual(['a=1; Path=/', 'b=2; HttpOnly']);
    expect(r.cabeceras).not.toHaveProperty('set-cookie');
    expect(r.cabeceras['content-type']).toBe('text/html');
  });

  it('quita HSTS, service-worker-allowed, content-length, content-encoding y hop-by-hop', () => {
    const r = haciaPersona(
      { 'strict-transport-security': 'max-age=1', 'service-worker-allowed': '/', 'content-length': '5', 'content-encoding': 'gzip', connection: 'close', 'keep-alive': 'timeout=5', 'transfer-encoding': 'chunked', etag: '"x"' },
      ctx,
    );
    expect(Object.keys(r.cabeceras)).toEqual(['etag']);
    expect(r.setCookie).toEqual([]);
  });

  it('quita Clear-Site-Data (con "cookies" borraria el pase) y Alt-Svc', () => {
    const r = haciaPersona({ 'clear-site-data': '"cookies", "storage"', 'alt-svc': 'h3=":443"', etag: '"x"' }, ctx);
    expect(Object.keys(r.cabeceras)).toEqual(['etag']);
  });

  it('CSP: traduce origenes y agrega nonce a script-src', () => {
    const r = haciaPersona({ 'content-security-policy': `default-src 'self'; script-src 'self' ${REAL}; img-src ${REAL}` }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe(`default-src 'self'; script-src 'self' https://${H} 'nonce-N0NCE'; img-src https://${H}`);
  });

  it('CSP sin script-src pero con default-src: crea script-src', () => {
    const r = haciaPersona({ 'content-security-policy': `default-src 'self' ${REAL}; img-src data:` }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe(`default-src 'self' https://${H}; img-src data:; script-src 'self' https://${H} 'nonce-N0NCE'`);
  });

  it('sin CSP no inventa una; CSP sin script-src ni default-src queda igual', () => {
    expect(haciaPersona({}, ctx).cabeceras).not.toHaveProperty('content-security-policy');
    const r = haciaPersona({ 'content-security-policy': 'img-src data:' }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe('img-src data:');
  });

  it('traduce frame-ancestors y access-control-allow-origin', () => {
    const r = haciaPersona({ 'content-security-policy': `frame-ancestors 'self' ${REAL}`, 'access-control-allow-origin': REAL }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe(`frame-ancestors 'self' https://${H}`);
    expect(r.cabeceras['access-control-allow-origin']).toBe(`https://${H}`);
    expect(haciaPersona({ 'access-control-allow-origin': '*' }, ctx).cabeceras['access-control-allow-origin']).toBe('*');
  });

  // --- ronda 1 ---
  it("CSP con 'unsafe-inline' en script-src: sin nonce, con 'self'", () => {
    const a = haciaPersona({ 'content-security-policy': "script-src 'unsafe-inline' 'unsafe-eval'" }, ctx);
    expect(a.cabeceras['content-security-policy']).toBe("script-src 'unsafe-inline' 'unsafe-eval' 'self'");
    const b = haciaPersona({ 'content-security-policy': "script-src 'self' 'unsafe-inline'" }, ctx);
    expect(b.cabeceras['content-security-policy']).toBe("script-src 'self' 'unsafe-inline'");
  });

  it("'unsafe-inline' con nonce, hash o strict-dynamic ya presentes: se agrega el nonce", () => {
    for (const x of ["'nonce-abc'", "'sha256-AAA='", "'strict-dynamic'"]) {
      const r = haciaPersona({ 'content-security-policy': `script-src 'unsafe-inline' ${x}` }, ctx);
      expect(r.cabeceras['content-security-policy']).toBe(`script-src 'unsafe-inline' ${x} 'nonce-N0NCE'`);
    }
  });

  it("default-src con 'unsafe-inline' y sin script-src: no hay nonce, script-src copia y agrega 'self'", () => {
    const a = haciaPersona({ 'content-security-policy': "default-src 'unsafe-inline' data:" }, ctx);
    expect(a.cabeceras['content-security-policy']).toBe("default-src 'unsafe-inline' data:; script-src 'unsafe-inline' data: 'self'");
    const b = haciaPersona({ 'content-security-policy': "default-src 'self' 'unsafe-inline'" }, ctx);
    expect(b.cabeceras['content-security-policy']).toBe("default-src 'self' 'unsafe-inline'");
  });

  it('script-src-elem recibe el nonce', () => {
    const r = haciaPersona({ 'content-security-policy': "script-src-elem 'self'" }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe("script-src-elem 'self' 'nonce-N0NCE'");
  });

  it('Location con barra invertida o caracteres de control sale por fuera', () => {
    for (const l of ['/\\evil.com/x', '\\\\evil.com', '/\t/evil.com', '/\n/evil.com']) {
      const r = haciaPersona({ location: l }, ctx);
      expect(r.cabeceras).not.toHaveProperty('location');
      expect(r.fuera).toBe('//evil.com' + (l.endsWith('/x') ? '/x' : ''));
    }
  });

  it('Location //host y mailto:', () => {
    const r = haciaPersona({ location: `//panel.cliente.com:2083/p` }, ctx);
    expect(r.cabeceras.location).toBe(`https://${H}/p`);
    const m = haciaPersona({ location: 'mailto:a@b.c' }, ctx);
    expect(m.fuera).toBe('mailto:a@b.c');
    expect(m.cabeceras).not.toHaveProperty('location');
  });

  it('//host usa el esquema de origenReal cuando viene', () => {
    const oh = new Origenes('puerta.test', secreto, [{ id: 'h', nombre: 'h', inicio: 'http://127.0.0.1:5000/', alias: 'h', permitirInternos: true }]);
    const mh = mapaDe(oh, 'h');
    const hh = oh.hostDe('h', 'http://127.0.0.1:5000')!;
    const r = haciaPersona({ location: '//127.0.0.1:5000/z' }, { mapa: mh, nonceCalce: 'n', origenReal: 'http://127.0.0.1:5000' });
    expect(r.cabeceras.location).toBe(`https://${hh}/z`);
    expect(r.fuera).toBeNull();
  });

  it('traduce Refresh, Link y Content-Location', () => {
    const r = haciaPersona(
      { refresh: `0; url=${REAL}/x`, link: `<${REAL}/s.css>; rel=preload`, 'content-location': `${REAL}/y` },
      ctx,
    );
    expect(r.cabeceras.refresh).toBe(`0; url=https://${H}/x`);
    expect(r.cabeceras.link).toBe(`<https://${H}/s.css>; rel=preload`);
    expect(r.cabeceras['content-location']).toBe(`https://${H}/y`);
  });

  it('varias politicas CSP separadas por coma, o en arreglo, se tratan por separado', () => {
    const esperado = "script-src 'self' 'nonce-N0NCE', default-src 'self'; script-src 'self' 'nonce-N0NCE'";
    const a = haciaPersona({ 'content-security-policy': "script-src 'self', default-src 'self'" }, ctx);
    expect(a.cabeceras['content-security-policy']).toBe(esperado);
    const b = haciaPersona({ 'content-security-policy': ["script-src 'self'", "default-src 'self'"] }, ctx);
    expect(b.cabeceras['content-security-policy']).toBe(esperado);
  });

  it('CSP: hosts sin esquema (con o sin puerto) de origenes asignados se traducen; comodines no', () => {
    const r = haciaPersona({ 'content-security-policy': "img-src panel.cliente.com:2083 *.cliente.com otro.net; connect-src PANEL.cliente.com:2083" }, ctx);
    expect(r.cabeceras['content-security-policy']).toBe(`img-src ${H} *.cliente.com otro.net; connect-src ${H}`);
    const o2 = new Origenes('puerta.test', secreto, [sis('a', 'https://panel.cliente.com/')]);
    const H2 = o2.hostDe('a', 'https://panel.cliente.com')!;
    const r2 = haciaPersona({ 'content-security-policy': 'img-src panel.cliente.com' }, { mapa: mapaDe(o2, 'a'), nonceCalce: 'n' });
    expect(r2.cabeceras['content-security-policy']).toBe(`img-src ${H2}`);
  });

  // --- Task 9: destinos de fuera que se colaban ---
  it('Location con espacios o controles al inicio (o al final) tambien sale por fuera', () => {
    for (const l of [' //evil.example/x', '\x00//evil.example/x', '\x1f \x0c//evil.example/x', '//evil.example/x \x00']) {
      const r = haciaPersona({ location: l }, ctx);
      expect(r.cabeceras).not.toHaveProperty('location');
      expect(r.fuera).toBe('//evil.example/x');
    }
    const t = haciaPersona({ location: `  ${REAL}/dentro` }, ctx);
    expect(t.cabeceras.location).toBe(`https://${H}/dentro`);
    expect(t.fuera).toBeNull();
  });

  it('Refresh hacia un destino de fuera se quita y sale por fuera', () => {
    for (const [v, destino] of [
      ['0; url=https://fuera.ejemplo/x', 'https://fuera.ejemplo/x'],
      ["5;URL='//fuera.ejemplo/y'", '//fuera.ejemplo/y'],
      ['3, url= \x00//fuera.ejemplo', '//fuera.ejemplo'],
      ['0;url="https://fuera.ejemplo/z"', 'https://fuera.ejemplo/z'],
      ['1; https://fuera.ejemplo/w', 'https://fuera.ejemplo/w'],
    ] as const) {
      const r = haciaPersona({ refresh: v }, ctx);
      expect(r.cabeceras, v).not.toHaveProperty('refresh');
      expect(r.fuera, v).toBe(destino);
    }
  });

  it('Refresh sin url o con url relativa queda; con url del sistema se traduce', () => {
    expect(haciaPersona({ refresh: '30' }, ctx).cabeceras.refresh).toBe('30');
    expect(haciaPersona({ refresh: '5; url=/otra?a=1' }, ctx).cabeceras.refresh).toBe('5; url=/otra?a=1');
    const r = haciaPersona({ refresh: `2;URL='${REAL}/x'` }, ctx);
    expect(r.cabeceras.refresh).toBe(`2; url=https://${H}/x`);
    expect(r.fuera).toBeNull();
  });

  it('content-security-policy-report-only se traduce sin nonce', () => {
    const r = haciaPersona({ 'content-security-policy-report-only': `script-src ${REAL}` }, ctx);
    expect(r.cabeceras['content-security-policy-report-only']).toBe(`script-src https://${H}`);
  });
});
