import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const leer = (n: string) => readFileSync(new URL(`../instalar/${n}`, import.meta.url), 'utf8');
const leerRelevo = (n: string) => readFileSync(new URL(`../../relevo/instalar/${n}`, import.meta.url), 'utf8');
const leerPuerta = (n: string) => readFileSync(new URL(`../../puerta/instalar/${n}`, import.meta.url), 'utf8');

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

// ---------- la puerta (Task 16): todo se prueba como texto; ningun script se ejecuta ----------
describe('la puerta: unidad y heredoc', () => {
  it('el heredoc UNIDAD_PUERTA es identico byte a byte a santo-puerta.service', () => {
    expect(heredoc(leer('instalar.sh'), 'UNIDAD_PUERTA')).toBe(leerPuerta('santo-puerta.service'));
  });

  it('la unidad de la puerta: usuario propio, estado 0700, variables de la Task 15 y endurecimiento', () => {
    const u = leerPuerta('santo-puerta.service');
    const lineas = u.split('\n');
    for (const o of [
      'User=santo-puerta',
      'Group=santo-puerta',
      'SupplementaryGroups=santo-puerta',
      'StateDirectory=santo-puerta',
      'StateDirectoryMode=0700',
      'ReadWritePaths=/var/lib/santo-puerta',
      'ExecStart=/usr/bin/node /opt/santo/puerta/bin/puerta.mjs',
      'Environment=PUERTA_PUERTO=3060 PUERTA_SOCKET=/run/santo/puerta.sock PUERTA_ESTADO=/var/lib/santo-puerta',
      'Environment=PUERTA_CHROMIUM=/opt/santo/chromium/chrome-linux64/chrome PUERTA_SANDBOX=1',
      'MemoryMax=1G',
      'TasksMax=256',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'PrivateDevices=yes',
      'ProtectProc=invisible',
      'CapabilityBoundingSet=',
      'AmbientCapabilities=',
      'RestrictSUIDSGID=yes',
      'RestrictRealtime=yes',
      'LockPersonality=yes',
      'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK',
      'SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect',
      'SystemCallErrorNumber=EPERM',
      'SystemCallArchitectures=native',
    ]) {
      expect(lineas).toContain(o);
    }
    // el dominio NO va en el archivo de referencia: instalar.sh lo agrega ya validado
    expect(u).not.toMatch(/^Environment=.*PUERTA_DOMINIO/m);
    // el sandbox de Chromium necesita espacios de nombres de usuario
    expect(u).not.toMatch(/^RestrictNamespaces=yes/m);
    expect(u).not.toMatch(/^RuntimeDirectory/m);
  });

  it('las unidades del agente y del relevo de referencia no cambian (lo de la puerta se agrega al instalar)', () => {
    expect(leer('santo-agente.service')).toContain('\nSupplementaryGroups=santo-uso\n');
    expect(leer('santo-agente.service')).not.toContain('santo-puerta');
    expect(leerRelevo('santo-relevo.service')).not.toContain('RELEVO_PUERTA');
  });
});

describe('la puerta: instalar.sh', () => {
  const i = leer('instalar.sh');
  const lineas = i.split('\n');

  // lineas (sin comentarios) que estan dentro de un bloque 'if [ -n "$PUERTA_DOMINIO" ]; then ... fi' de columna 0
  function dentroDelBloque(): { dentro: string[]; fuera: string[] } {
    const dentro: string[] = [];
    const fuera: string[] = [];
    let en = false;
    for (const l of lineas) {
      if (l === 'if [ -n "$PUERTA_DOMINIO" ]; then') { en = true; continue; }
      if (en && l === 'fi') { en = false; continue; }
      (en ? dentro : fuera).push(l);
    }
    expect(en).toBe(false);
    return { dentro, fuera };
  }

  it('ningun paso de la puerta corre sin --puerta: todos viven dentro del bloque condicionado', () => {
    const { dentro, fuera } = dentroDelBloque();
    const pasosDentro = dentro.filter((l) => /^\s*paso "/.test(l));
    expect(pasosDentro.length).toBeGreaterThanOrEqual(6);
    for (const l of fuera) {
      if (/^\s*#/.test(l) || /^[A-Z_]+=/.test(l) || l.startsWith('trap ')) continue;
      expect(l).not.toMatch(/USUARIO_PUERTA|GRUPO_PUERTA|UNIDAD_PUERTA|unidad_puerta_fijada|CHROMIUM_DESTINO|HOGAR_PUERTA/);
    }
    // los pasos de siempre no cambiaron de cantidad ni de texto en lo que no es de la puerta
    expect(fuera.filter((l) => /^paso "/.test(l)).length).toBe(10);
  });

  it('--puerta y --propias: opciones validadas; sin --puerta, --propias es un error', () => {
    expect(i).toContain('--puerta)');
    expect(i).toContain('--propias)');
    expect(i).toContain('--propias solo se usa junto con --puerta');
    // dominio: minusculas, digitos, guiones y puntos; antes de usarlo en ningun archivo
    expect(i).toMatch(/\^\[a-z0-9\]\(\[a-z0-9-\]\{0,61\}\[a-z0-9\]\)\?\(\\\.\[a-z0-9\]\(\[a-z0-9-\]\{0,61\}\[a-z0-9\]\)\?\)\+\$/);
    expect(i.indexOf('dominio_valido')).toBeLessThan(i.indexOf('unidad_puerta_fijada() {'));
  });

  it('el grupo santo-puerta tiene miembros exactos santo y santo-puerta; micuenta nunca', () => {
    const uso = lineas.filter((l) => /usermod/.test(l) && /GRUPO_PUERTA/.test(l));
    expect(uso.map((l) => l.trim())).toEqual(['usermod -a -G "$GRUPO_PUERTA" "$u"']);
    expect(i).toContain('for u in "$USUARIO" "$USUARIO_PUERTA"; do');
    expect(i).toContain('comprobar_grupo "$GRUPO_PUERTA" "$USUARIO_PUERTA" "$USUARIO" "$USUARIO_PUERTA"');
    // comprobar_grupo generalizado: el de siempre sigue con micuenta y santo
    expect(i).toContain('comprobar_grupo "$GRUPO_USO" "" "$USUARIO_IA" "$USUARIO"');
    for (const l of lineas) {
      if (/^\s*#/.test(l)) continue;
      if (/GRUPO_PUERTA/.test(l) && /usermod|useradd|gpasswd/.test(l)) expect(l).not.toContain('USUARIO_IA');
    }
  });

  it('la unidad del agente recibe santo-puerta al instalar (sed sobre el texto fijo) y la del relevo RELEVO_PUERTA', () => {
    expect(i).toContain("sed 's/^SupplementaryGroups=santo-uso$/SupplementaryGroups=santo-uso santo-puerta/'");
    expect(i).toContain('RELEVO_PUERTA=https://$PUERTA_DOMINIO');
    expect(i).toContain('RELEVO_PUERTA=https://');
    // sin --puerta la unidad sale tal cual el heredoc
    expect(i).toMatch(/unidad_fijada\(\) \{\n {2}if \[ -n "\$PUERTA_DOMINIO" \]; then/);
  });

  it('Chromium: copia como micuenta, suma comprobada contra la de preparar.sh, root 755, solo regulares y carpetas', () => {
    expect(i).toContain('chromium-1243');
    expect(i).toContain('/opt/santo/chromium');
    expect(i).toContain('chromium.sha256');
    expect(i).toContain('runuser -u "$DUENO" -- tar -C "$ORIGEN_CHROMIUM" -cf -');
    expect(i).toContain('suma_chromium');
    expect(i).toContain('! -type f ! -type d');
  });

  it('comprobaciones: salud por 127.0.0.1:3060 con Host salud.<dominio> y micuenta no abre el socket', () => {
    expect(i).toContain('-H "Host: salud.$PUERTA_DOMINIO" http://127.0.0.1:3060/__puerta/salud');
    expect(i).toContain('runuser -u "$USUARIO_IA" --');
    expect(i).toContain('/run/santo/puerta.sock');
    expect(i).toMatch(/EACCES/);
  });

  it('no escribe en /etc/apache2 ni llama a certbot, httpd o apachectl (Apache lo hace Neri con root)', () => {
    for (const x of ['/etc/apache2', 'certbot', 'httpd', 'apachectl', 'whmapi', 'uapi', 'acme']) {
      expect(i).not.toContain(x);
    }
    for (const n of ['instalar.sh', 'preparar.sh', 'desinstalar.sh']) {
      for (const x of ['/etc/apache2', 'certbot', 'apachectl']) expect(leer(n)).not.toContain(x);
    }
  });

  it('la puerta se reinicia solo si hubo cambios y nunca se toca pm2', () => {
    expect(i).toContain('if [ "$CAMBIOS" -eq 1 ] || [ "$CAMBIO_UNIDAD_PUERTA" -eq 1 ]');
    expect(i).not.toMatch(/\bpm2\b/);
  });
});

describe('la puerta: preparar.sh y desinstalar.sh', () => {
  it('preparar.sh construye puerta/ y su calce, falla si falta dist-calce/HASH y deja la suma de Chromium', () => {
    const p = leer('preparar.sh');
    expect(p).toContain('(cd "$RAIZ/puerta" && rm -rf dist dist-calce && npm run --silent construir)');
    expect(p).toContain('(cd "$RAIZ/puerta" && node calce/construir.mjs)');
    const calce = p.indexOf('node calce/construir.mjs');
    const hash = p.indexOf('[ -f "$RAIZ/puerta/dist-calce/HASH" ] ||', calce);
    expect(hash).toBeGreaterThan(calce);
    expect(p.slice(hash, p.indexOf('\n', hash))).toContain('falla');
    expect(p).toContain('for p in nucleo local relevo pwa puerta; do');
    expect(p).toContain('chromium.sha256');
    expect(p).toContain('npm ci --omit=dev --no-audit --no-fund');
    expect(p).toContain('$STAGING/puerta/node_modules/@santo-y-sena/nucleo');
  });

  it('desinstalar.sh quita la puerta en orden inverso y no borra el estado sin preguntar', () => {
    const d = leer('desinstalar.sh');
    expect(d).toContain('UNIDAD_PUERTA=santo-puerta.service');
    const unidad = d.indexOf('disable --now "$UNIDAD_PUERTA"');
    const agente = d.indexOf('disable --now "$UNIDAD"');
    const relevo = d.indexOf('disable --now "$UNIDAD_RELEVO"');
    expect(unidad).toBeGreaterThan(0);
    expect(unidad).toBeLessThan(agente);
    expect(unidad).toBeLessThan(relevo);
    // el estado (secreto de los subdominios) solo se borra si se confirma
    const estado = d.indexOf('pregunta "¿Borrar $HOGAR_PUERTA?"');
    expect(estado).toBeGreaterThan(0);
    expect(d.slice(estado - 600, estado)).toContain('secreto');
    const borrado = d.indexOf('rm -rf "$HOGAR_PUERTA"');
    expect(borrado).toBeGreaterThan(estado);
    expect(d.indexOf('rm -rf "$HOGAR_PUERTA"', borrado + 1)).toBe(-1);
    expect(d).toContain('userdel "$USUARIO_PUERTA"');
    expect(d).toContain('groupdel "$GRUPO_PUERTA"');
    expect(d).toContain('rm -rf -- "$CHROMIUM_DESTINO"');
  });
});

describe('la puerta: plantilla de Apache y guia', () => {
  it('la plantilla es un host virtual con comodin, proxy a 3060 con websocket y X-Forwarded-For para ipDe', () => {
    const a = leerPuerta('apache-puerta.conf.plantilla');
    expect(a).toContain('ServerName __DOMINIO__');
    expect(a).toContain('ServerAlias *.__DOMINIO__');
    expect(a).toContain('ProxyPreserveHost On');
    expect(a).toMatch(/^\s*ProxyPass \/ http:\/\/127\.0\.0\.1:3060\/ upgrade=websocket$/m);
    expect(a).toMatch(/^\s*RequestHeader unset X-Forwarded-For$/m);
    expect(a).toMatch(/^\s*RequestHeader set X-Forwarded-For "%\{REMOTE_ADDR\}s"$/m);
    expect(a).not.toMatch(/^\s*ProxyPassReverse/m);
    expect(a).not.toMatch(/ProxyPassReverseCookie/);
    expect(a).toMatch(/^\s*ProxyPass \/ http/m);
    expect(a).toContain('SSLCertificateFile');
    // el .htaccess no sirve ([P] prohibido en este Apache): es un include, no un .htaccess
    expect(a).toContain('include');
  });

  it('el LEEME de la puerta: OK de Neri, otras cuentas en vivo, dominio sin decidir, DNS comodin, DNS-01, RELEVO_PUERTA, NAT', () => {
    const l = leerPuerta('LEEME.md');
    for (const x of [
      'OK de Neri',
      'otras cuentas cPanel',
      'puertasantoysena.com',
      'comodín',
      'DNS-01',
      'RELEVO_PUERTA',
      '--propias',
      'PUERTA_PROPIAS',
      'NAT',
      'AllowPerDirProxy',
      '/__puerta/salud',
    ]) {
      expect(l).toContain(x);
    }
  });

  it('el LEEME de instalar menciona --puerta y apunta a la guia de la puerta', () => {
    const l = leer('LEEME.md');
    expect(l).toContain('--puerta');
    expect(l).toContain('puerta/instalar/LEEME.md');
  });
});
