import { describe, expect, it } from 'vitest';
import { Frasco } from '../src/frasco.js';
import type { CookieExportada } from '../src/frasco.js';

const URL_PANEL = 'https://panel.cliente.com:2083/x';
const URL_API = 'https://api.cliente.com/v1';

const exp = (o: Partial<CookieExportada>): CookieExportada => ({
  name: 'n', value: 'v', domain: 'panel.cliente.com', path: '/', expires: -1,
  httpOnly: false, secure: true, ...o,
});

describe('Frasco', () => {
  it('una HttpOnly va en cabecera y nunca en paraNavegador', () => {
    const f = new Frasco();
    f.guardar(['sid=secreto; Path=/; HttpOnly; Secure', 'csrftoken=abc; Path=/; Secure'], URL_PANEL);
    expect(f.cabecera(URL_PANEL)).toContain('sid=secreto');
    expect(f.cabecera(URL_PANEL)).toContain('csrftoken=abc');
    const salida = f.paraNavegador(URL_PANEL).join('\n');
    expect(salida).not.toContain('sid');
    expect(salida).not.toContain('secreto');
  });

  it('csrftoken sale sin Domain, con Secure, sin HttpOnly, con Path y SameSite', () => {
    const f = new Frasco();
    f.guardar(['csrftoken=abc; Domain=.cliente.com; Path=/app; SameSite=Lax'], URL_PANEL);
    const [c] = f.paraNavegador('https://panel.cliente.com:2083/app/y');
    expect(c).toMatch(/^csrftoken=abc;/);
    expect(c).not.toMatch(/domain/i);
    expect(c).toMatch(/; Secure/);
    expect(c).not.toMatch(/httponly/i);
    expect(c).toMatch(/; Path=\/app/);
    expect(c).toMatch(/; SameSite=Lax/);
  });

  it('conserva la vigencia (Max-Age y Expires)', () => {
    const f = new Frasco();
    f.guardar(['a=1; Max-Age=3600; Path=/'], URL_PANEL);
    const [c] = f.paraNavegador(URL_PANEL);
    expect(c).toMatch(/Max-Age=(3600|3599)/);
    expect(c).toMatch(/Expires=/);
  });

  it('sincronizar solo actualiza nombres conocidos no HttpOnly', () => {
    const f = new Frasco();
    f.guardar(['csrftoken=viejo; Path=/', 'sid=real; Path=/; HttpOnly'], URL_PANEL);
    f.sincronizar('csrftoken=nuevo; sid=robado; __Host-sys-pase=x; otra=y', URL_PANEL);
    const cab = f.cabecera(URL_PANEL);
    expect(cab).toContain('csrftoken=nuevo');
    expect(cab).toContain('sid=real');
    expect(cab).not.toContain('robado');
    expect(cab).not.toContain('__Host-sys-pase');
    expect(cab).not.toContain('otra');
  });

  it('un nombre ausente del navegador queda intacto; cabecera undefined no falla', () => {
    const f = new Frasco();
    f.guardar(['a=1; Path=/', 'b=2; Path=/'], URL_PANEL);
    f.sincronizar('a=9', URL_PANEL);
    f.sincronizar(undefined, URL_PANEL);
    const cab = f.cabecera(URL_PANEL);
    expect(cab).toContain('a=9');
    expect(cab).toContain('b=2');
  });

  it('el pase nunca se guarda ni sale, venga de donde venga', () => {
    const f = new Frasco();
    f.guardar(['__Host-sys-pase=malo; Path=/'], URL_PANEL);
    f.importar([exp({ name: '__Host-sys-pase', value: 'peor' })]);
    expect(f.cabecera(URL_PANEL)).toBe('');
    expect(f.paraNavegador(URL_PANEL)).toEqual([]);
  });

  it('Domain=.cliente.com puesta por panel viaja a api; sin Domain no', () => {
    const f = new Frasco();
    f.guardar(['amplia=1; Domain=.cliente.com; Path=/', 'local=2; Path=/'], URL_PANEL);
    expect(f.cabecera(URL_API)).toBe('amplia=1');
    expect(f.cabecera(URL_PANEL)).toContain('local=2');
  });

  it('una vencida no viaja', () => {
    const f = new Frasco();
    f.importar([
      exp({ name: 'vieja', value: '1', expires: Math.floor(Date.now() / 1000) - 100 }),
      exp({ name: 'viva', value: '2', expires: Math.floor(Date.now() / 1000) + 1000 }),
    ]);
    expect(f.cabecera(URL_PANEL)).toBe('viva=2');
  });

  it('borrar con Max-Age=0 la quita', () => {
    const f = new Frasco();
    f.guardar(['a=1; Path=/'], URL_PANEL);
    f.guardar(['a=; Path=/; Max-Age=0'], URL_PANEL);
    expect(f.cabecera(URL_PANEL)).toBe('');
  });

  it('importar respeta dominio con punto, HttpOnly y sesion (-1)', () => {
    const f = new Frasco();
    f.importar([
      exp({ name: 'sid', value: 's', domain: '.cliente.com', httpOnly: true }),
      exp({ name: 'tema', value: 'oscuro', domain: '.cliente.com' }),
    ]);
    expect(f.cabecera(URL_API)).toBe('sid=s; tema=oscuro');
    const sal = f.paraNavegador(URL_API);
    expect(sal).toHaveLength(1);
    expect(sal[0]).toMatch(/^tema=oscuro;/);
    expect(sal[0]).not.toMatch(/Expires|Max-Age/);
  });

  it('perdioSesion: true si borran una HttpOnly importada', () => {
    const f = new Frasco();
    f.importar([exp({ name: 'sid', value: 's', httpOnly: true })]);
    expect(f.perdioSesion(['sid=; Max-Age=0; Path=/'])).toBe(true);
    expect(f.perdioSesion(['sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'])).toBe(true);
  });

  it('perdioSesion: false para otras cosas', () => {
    const f = new Frasco();
    f.importar([
      exp({ name: 'sid', value: 's', httpOnly: true }),
      exp({ name: 'tema', value: 't' }),
    ]);
    expect(f.perdioSesion(['sid=nuevo; Path=/'])).toBe(false);
    expect(f.perdioSesion(['tema=; Max-Age=0'])).toBe(false);
    expect(f.perdioSesion(['otra=; Max-Age=0'])).toBe(false);
    expect(f.perdioSesion([])).toBe(false);
  });

  it('vaciar deja el frasco sin nada', () => {
    const f = new Frasco();
    f.guardar(['a=1; Path=/'], URL_PANEL);
    f.vaciar();
    expect(f.cabecera(URL_PANEL)).toBe('');
  });
});
