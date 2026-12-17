import { describe, it, expect } from 'vitest';
import { leerMyCnf, leerSshConfig, detectarDesdeTexto, detectarDestino, sugerirAlias, puedeOfrecerBorrar } from '../src/cli/importar.js';
import { ALIAS } from '../src/cli/comun.js';

describe('leerMyCnf', () => {
  it('clave entre comillas con # = y espacios se lee entera', () => {
    const r = leerMyCnf('[client]\nuser=neri\npassword="a#b = c"\n');
    expect(r.clave).toBe('a#b = c');
    expect(r.usuario).toBe('neri');
  });
  it('comentario al final de un valor sin comillas', () => {
    expect(leerMyCnf('[client]\npassword=abc # comentario\n').clave).toBe('abc');
  });
  it('comentario despues de las comillas', () => {
    expect(leerMyCnf("[client]\npassword='x y' # nota\n").clave).toBe('x y');
  });
  it('comillas sin cerrar se rechazan', () => {
    expect(() => leerMyCnf('[client]\npassword="abc\n')).toThrow(/comillas/);
  });
  it('host, puerto y socket; otros grupos', () => {
    const r = leerMyCnf('[client]\nhost=db\nport=3307\nsocket=/x.sock\n[mysqldump]\nquick\n');
    expect(r).toMatchObject({ host: 'db', puerto: 3307, socket: '/x.sock', otrosGrupos: true });
    expect(leerMyCnf('[client]\nuser=a\n').otrosGrupos).toBe(false);
  });
  it('grupo elegido', () => {
    expect(leerMyCnf('[client]\nuser=a\n[otro]\nuser=b\n', 'otro').usuario).toBe('b');
  });
  it('!include se rechaza', () => {
    expect(() => leerMyCnf('!include /etc/x.cnf\n[client]\n')).toThrow(/!include/);
  });
});

describe('leerSshConfig', () => {
  const t = 'Host *\n  User otro\nHost prod prod2\n  HostName 10.0.0.5\n  Port 2222\n  User deploy\n  IdentityFile ~/.ssh/id_prod\nHost web\n  HostName w.x\n';
  it('varios patrones, exacto', () => {
    const home = process.env.HOME;
    process.env.HOME = '/home/t';
    try {
      expect(leerSshConfig(t, 'prod2')).toEqual({ hostName: '10.0.0.5', puerto: 2222, usuario: 'deploy', identityFile: '/home/t/.ssh/id_prod' });
    } finally {
      process.env.HOME = home;
    }
    expect(leerSshConfig(t, 'web')).toEqual({ hostName: 'w.x', puerto: 22 });
  });
  it('host inexistente', () => {
    expect(() => leerSshConfig(t, 'x')).toThrow('No hay un Host «x» en ese archivo');
    expect(() => leerSshConfig(t, 'pro')).toThrow(/No hay un Host/);
  });
});

describe('deteccion', () => {
  it('texto', () => {
    expect(detectarDesdeTexto('-----BEGIN OPENSSH PRIVATE KEY-----\nx')).toBe('ssh-llave');
    expect(detectarDesdeTexto('[client]\nuser=a\n')).toBe('mysql');
    expect(detectarDesdeTexto('hola')).toBeNull();
  });
  it('destino', () => {
    expect(detectarDestino('neri@srv.ejemplo.com:22')).toEqual({ tipo: 'ssh', usuario: 'neri', host: 'srv.ejemplo.com', puerto: 22 });
    expect(detectarDestino('neri@srv')).toEqual({ tipo: 'ssh', usuario: 'neri', host: 'srv' });
    expect(detectarDestino('https://api.x/v1')).toEqual({ tipo: 'http', base: 'https://api.x/v1' });
    expect(detectarDestino('http://api.x/v1')).toBeNull();
    expect(detectarDestino('mysql')).toEqual({ tipo: 'mysql' });
    expect(detectarDestino('hola mundo')).toBeNull();
  });
});

describe('alias y borrado', () => {
  it('sugerencias validas', () => {
    expect(sugerirAlias('mysql', { usuario: 'micuenta_santoprueba' })).toBe('mysql-micuenta_santoprueba');
    expect(sugerirAlias('ssh', { host: 'servidor-x.ejemplo.com' })).toBe('ssh-servidor-x');
    expect(sugerirAlias('http', { host: 'api.x.com' })).toBe('http-api.x.com');
    for (const a of [sugerirAlias('ssh', { host: '' }), sugerirAlias('mysql', { usuario: 'ñ$ x' }), sugerirAlias('http', { host: 'a'.repeat(100) })])
      expect(ALIAS.test(a)).toBe(true);
  });
  it('borrar', () => {
    expect(puedeOfrecerBorrar('/h/.ssh/config', 'ssh-config')).toBe(false);
    expect(puedeOfrecerBorrar('/h/.ssh/config', 'ssh-llave')).toBe(false);
    expect(puedeOfrecerBorrar('/h/.my.cnf', 'mysql', true)).toBe(false);
    expect(puedeOfrecerBorrar('/h/.my.cnf', 'mysql', false)).toBe(true);
    expect(puedeOfrecerBorrar('/h/id_x', 'ssh-llave')).toBe(true);
  });
});
