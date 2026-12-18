import { describe, expect, it } from 'vitest';
import { contieneClave, cookiesSinClave, llegadaSinClave } from '../src/entrada/fuga.js';
import type { CookieExportada } from '../src/frasco.js';

const c = { usuario: 'admin', clave: 'p@ss w0rd/ñ' };
const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');

describe('contieneClave', () => {
  it('ve la clave literal, codificada, de formulario y en base64', () => {
    expect(contieneClave('x p@ss w0rd/ñ y', c)).toBe(true);
    expect(contieneClave(`?c=${encodeURIComponent(c.clave)}`, c)).toBe(true);
    expect(contieneClave(`?${new URLSearchParams({ c: c.clave })}`, c)).toBe(true);
    expect(contieneClave(`Basic ${b64('admin:p@ss w0rd/ñ')}`, c)).toBe(true);
    expect(contieneClave(b64(c.clave).replace(/=+$/, ''), c)).toBe(true);
    expect(contieneClave(Buffer.from(c.clave).toString('base64url'), c)).toBe(true);
  });
  it('no ve lo que no la lleva', () => {
    expect(contieneClave('https://panel.ejemplo.com/inicio?x=1', c)).toBe(false);
    expect(contieneClave('%E0%A4%A', c)).toBe(false); // codificacion rota: no lanza
  });
});

describe('llegadaSinClave', () => {
  it('quita consulta y fragmento cuando la llevan (formulario GET)', () => {
    const u = `https://r.ejemplo.com/entrar?u=admin&c=${encodeURIComponent(c.clave)}#x`;
    expect(llegadaSinClave(u, c)).toBe('https://r.ejemplo.com/entrar');
  });
  it('null si la lleva la ruta; intacta si no la lleva', () => {
    expect(llegadaSinClave(`https://r.ejemplo.com/${encodeURIComponent(c.clave)}/inicio`, c)).toBeNull();
    expect(llegadaSinClave('https://r.ejemplo.com/inicio?x=1', c)).toBe('https://r.ejemplo.com/inicio?x=1');
  });
});

describe('cookiesSinClave', () => {
  const k = (o: Partial<CookieExportada>): CookieExportada => ({ name: 'n', value: 'v', domain: 'r.ejemplo.com', path: '/', expires: -1, httpOnly: false, secure: true, ...o });
  it('una cookie legible con la clave pasa a HttpOnly; las demas quedan igual', () => {
    const r = cookiesSinClave([k({ name: 'Authorization', value: `Basic ${b64('admin:p@ss w0rd/ñ')}` }), k({ name: 'tema', value: 'oscuro' }), k({ name: 'sid', value: 'x', httpOnly: true })], c);
    expect(r.map((x) => [x.name, x.httpOnly])).toEqual([['Authorization', true], ['tema', false], ['sid', true]]);
  });
});
