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

  it('quita rastros del proxy y fija accept-encoding', () => {
    const r = haciaReal(entrada, ctx);
    for (const k of ['x-forwarded-for', 'x-forwarded-proto', 'forwarded', 'via', 'connection']) expect(r).not.toHaveProperty(k);
    expect(r['accept-encoding']).toBe('gzip, br');
    expect(r.accept).toBe('text/html');
  });

  it('sin Origin ni Referer no los inventa; sin cookie de contexto no manda Cookie', () => {
    const r = haciaReal({ host: H }, { ...ctx, cookie: '' });
    expect(r).not.toHaveProperty('origin');
    expect(r).not.toHaveProperty('referer');
    expect(r).not.toHaveProperty('cookie');
  });

  it('Origin o Referer que no se pueden traducir caen al origen real', () => {
    const r = haciaReal({ origin: 'https://otro.net', referer: 'https://otro.net/x' }, ctx);
    expect(r.origin).toBe(REAL);
    expect(r.referer).toBe(`${REAL}/`);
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
});
