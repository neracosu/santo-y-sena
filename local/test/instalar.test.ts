import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const leer = (n: string) => readFileSync(new URL(`../instalar/${n}`, import.meta.url), 'utf8');

// instalar.sh lleva la unidad y el lanzador fijos en heredocs; los archivos del repo son las copias de referencia
function heredoc(script: string, marca: string): string {
  const apertura = `<< '${marca}'\n`;
  expect(script.split(apertura).length).toBe(2);
  const desde = script.indexOf(apertura) + apertura.length;
  const hasta = script.indexOf(`\n${marca}\n`, desde);
  expect(hasta).toBeGreaterThan(desde);
  return script.slice(desde, hasta + 1);
}

describe('archivos fijos de instalar.sh', () => {
  it('el heredoc UNIDAD es identico byte a byte a santo-agente.service', () => {
    expect(heredoc(leer('instalar.sh'), 'UNIDAD')).toBe(leer('santo-agente.service'));
  });

  it('el heredoc LANZADOR es identico byte a byte a lanzador-santo.sh', () => {
    expect(heredoc(leer('instalar.sh'), 'LANZADOR')).toBe(leer('lanzador-santo.sh'));
  });

  it('si falla la comprobacion muestra dueno, grupo y modo antes y CageFS solo si existe y el usuario esta dentro', () => {
    const i = leer('instalar.sh');
    const falla = i.slice(i.indexOf("falló como $USUARIO_IA"));
    expect(falla.indexOf("stat -c '  %U:%G %a  %n' /run/santo \"$SOCKET\"")).toBeGreaterThan(-1);
    expect(falla.indexOf('stat -c')).toBeLessThan(falla.indexOf('CageFS'));
    expect(falla).toContain('[ -x "$CAGEFS" ] && "$CAGEFS" --user-status "$USUARIO_IA"');
    expect(falla.indexOf('CAGEFS=/usr/sbin/cagefsctl')).toBeLessThan(falla.indexOf('CageFS'));
    // el texto de CageFS esta dentro del if, no suelto
    expect(falla.slice(0, falla.indexOf('CageFS'))).toContain('if [ -x');
  });

  it('el lanzador fija LANG=C.UTF-8 sin heredarlo del perfil', () => {
    expect(leer('lanzador-santo.sh')).toContain('LANG=C.UTF-8 ');
    expect(leer('lanzador-santo.sh')).not.toContain('${LANG');
  });

  it('el lanzador limpia el entorno y usa rutas absolutas', () => {
    const l = leer('lanzador-santo.sh');
    expect(l.startsWith('#!/bin/sh\n')).toBe(true);
    const exec = l.split('\n').filter((x) => x.startsWith('exec '));
    expect(exec).toEqual([
      'exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$HOME" LANG=C.UTF-8 TERM="${TERM:-dumb}" /usr/bin/node /opt/santo/local/bin/santo.mjs "$@"',
    ]);
  });

  it('la unidad lleva el endurecimiento de M6', () => {
    const u = leer('santo-agente.service');
    for (const o of [
      'ProtectProc=invisible',
      'CapabilityBoundingSet=',
      'RestrictNamespaces=yes',
      'ProtectKernelModules=yes',
      'ProtectClock=yes',
      'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
      'SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect',
      'SystemCallErrorNumber=EPERM',
      'SystemCallArchitectures=native',
    ]) {
      expect(u.split('\n')).toContain(o);
    }
  });
});
