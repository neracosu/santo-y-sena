import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const leer = (n: string) => readFileSync(new URL(`../instalar/${n}`, import.meta.url), 'utf8');
const leerRelevo = (n: string) => readFileSync(new URL(`../../relevo/instalar/${n}`, import.meta.url), 'utf8');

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

  it('el heredoc UNIDAD_RELEVO es identico byte a byte a santo-relevo.service', () => {
    expect(heredoc(leer('instalar.sh'), 'UNIDAD_RELEVO')).toBe(leerRelevo('santo-relevo.service'));
  });

  it('la unidad del relevo: usuario propio, mismo endurecimiento, sin AF_UNIX y con sus rutas', () => {
    const lineas = leerRelevo('santo-relevo.service').split('\n');
    for (const o of [
      'User=santo-relevo',
      'Group=santo-relevo',
      'StateDirectory=santo-relevo',
      'StateDirectoryMode=0700',
      'ReadWritePaths=/var/lib/santo-relevo',
      'ExecStart=/usr/bin/node /opt/santo/relevo/bin/relevo.mjs',
      'Environment=RELEVO_DATOS=/var/lib/santo-relevo/buzones.json RELEVO_VAPID=/var/lib/santo-relevo/vapid.json RELEVO_PWA=/opt/santo/pwa/dist',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'ProtectProc=invisible',
      'CapabilityBoundingSet=',
      'RestrictNamespaces=yes',
      'RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK',
      'SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect',
      'SystemCallErrorNumber=EPERM',
      'SystemCallArchitectures=native',
    ]) {
      expect(lineas).toContain(o);
    }
    expect(lineas.join('\n')).not.toMatch(/^RuntimeDirectory/m);
    expect(lineas.join('\n')).not.toMatch(/^SupplementaryGroups/m);
  });

  it('el .htaccess de santoysena.app: redireccion de hoy, proxy arriba del bloque de cPanel y sin condicion de archivo', () => {
    const h = leerRelevo('htaccess-santoysena.app');
    const reglas = h.split('\n').filter((l) => /^(Rewrite|<IfModule)/.test(l));
    expect(reglas).toEqual([
      'RewriteEngine On',
      'RewriteCond %{HTTPS} !=on [OR]',
      'RewriteCond %{HTTP_HOST} !^santoysena\\.app$ [NC]',
      'RewriteRule ^ https://santoysena.app%{REQUEST_URI} [R=301,L]',
      'RewriteRule ^app$ https://santoysena.app/app/ [R=301,L]',
      'RewriteRule ^api/(.*)$ http://127.0.0.1:3050/api/$1 [P,L]',
      'RewriteRule ^app/(.*)$ http://127.0.0.1:3050/app/$1 [P,L]',
      '<IfModule mime_module>',
    ]);
    expect(h).not.toContain('REQUEST_FILENAME');
    expect(h.indexOf('[P,L]')).toBeLessThan(h.indexOf('BEGIN cPanel'));
  });

  it('root no hace chown ni chmod sobre el VAPID y el agente solo se reinicia por nucleo/local', () => {
    const i = leer('instalar.sh');
    for (const l of i.split('\n')) {
      if (/^\s*#/.test(l)) continue;
      if (/\b(chown|chmod)\b/.test(l)) expect(l).not.toContain('VAPID');
    }
    expect(i).toContain('CAMBIOS_AGENTE');
    expect(i).toContain('if [ "$CAMBIOS_AGENTE" -eq 1 ] || [ "$CAMBIO_UNIDAD" -eq 1 ]');
  });

  it('el lanzador y el instalador siguen sin tocar la unidad del agente (agente y relevo son archivos distintos)', () => {
    expect(leer('instalar.sh')).toContain('RUTA_UNIDAD_RELEVO');
    expect(leer('santo-agente.service')).not.toContain('santo-relevo');
  });

  it('preparar.sh falla si construir la PWA cambia pwa/HASH (lo servido debe ser lo publicado)', () => {
    const p = leer('preparar.sh');
    const construir = p.indexOf('(cd "$RAIZ/pwa" && npm run --silent construir)');
    const comparar = p.indexOf('git -C "$RAIZ" diff --quiet --exit-code -- pwa/HASH');
    expect(construir).toBeGreaterThan(0);
    expect(comparar).toBeGreaterThan(construir);
    expect(p.slice(comparar, p.indexOf('\n', comparar))).toContain('|| falla');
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
