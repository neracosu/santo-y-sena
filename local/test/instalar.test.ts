import { describe, it, expect } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ejecutarAltas } from '../../relevo/src/altas.js';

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
      'Environment=RELEVO_DATOS=/var/lib/santo-relevo/buzones.json RELEVO_VAPID=/var/lib/santo-relevo/vapid.json RELEVO_PWA=/opt/santo/pwa/dist RELEVO_PROXY=/var/lib/santo-relevo/proxy.secreto',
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

  it('el .htaccess de la pagina publica: redireccion de hoy, enlaces viejos de /app al subdominio y NINGUN proxy', () => {
    const h = leerRelevo('htaccess-santoysena.app');
    const reglas = h.split('\n').filter((l) => /^(Rewrite|<IfModule|Proxy)/.test(l));
    expect(reglas).toEqual([
      'RewriteEngine On',
      'RewriteCond %{HTTPS} !=on [OR]',
      'RewriteCond %{HTTP_HOST} !^santoysena\\.app$ [NC]',
      'RewriteRule ^ https://santoysena.app%{REQUEST_URI} [R=301,L]',
      'RewriteRule ^app(/.*)?$ https://app.santoysena.app/app/ [R=301,L]',
    ]);
    // la carpeta web de la cuenta no publica el relevo ni la app: nada de [P] ni de 127.0.0.1
    expect(h).not.toContain('[P');
    expect(h).not.toContain('127.0.0.1');
  });

  it('el include de Apache de la app: todo el origen va al relevo, con el secreto y la IP que Apache vio', () => {
    const a = leerRelevo('apache-app-ssl.conf.plantilla');
    const directivas = a.split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(directivas).toEqual([
      'ProxyRequests Off',
      'RequestHeader set X-Santo-Proxy "SECRETO_DEL_PROXY"',
      'RequestHeader unset X-Forwarded-For',
      'RequestHeader set X-Forwarded-For "expr=%{REMOTE_ADDR}"',
      'ProxyPass / http://127.0.0.1:3050/',
      'ProxyTimeout 40',
    ]);
    // sin excepciones: ninguna ruta del origen https sale de la carpeta web
    expect(a).not.toMatch(/^ProxyPass .* !/m);
    const std = leerRelevo('apache-app-std.conf').split('\n').filter((l) => l !== '' && !l.startsWith('#'));
    expect(std).toEqual([
      'RewriteEngine On',
      'RewriteCond %{REQUEST_URI} !^/\\.well-known/(acme-challenge|pki-validation|cpanel-dcv)/',
      'RewriteRule ^ https://app.santoysena.app%{REQUEST_URI} [R=301,L]',
    ]);
    const l = leerRelevo('LEEME-apache.md');
    for (const x of ['rebuildhttpdconf', 'apachectl configtest', 'restartsrv_httpd --graceful', 'chmod 600', 'proxy.secreto', 'emparejarse de nuevo']) expect(l).toContain(x);
  });

  it('instalar.sh genera el secreto del proxy como santo-relevo, sin pisarlo ni mostrarlo, y no toca Apache', () => {
    const i = leer('instalar.sh');
    expect(i).toContain('PROXY_SECRETO=$HOGAR_RELEVO/proxy.secreto');
    const k = i.indexOf('paso "Secreto del proxy');
    const b = i.slice(k, i.indexOf('CAMBIO_UNIDAD_RELEVO=0', k));
    expect(b).toContain('[ ! -L "$PROXY_SECRETO" ]');
    expect(b).toContain('runuser -u "$USUARIO_RELEVO" -- /usr/bin/node');
    expect(b).toContain('randomBytes(32).toString("base64url")');
    expect(b).toContain('flag: "wx", mode: 0o600');
    expect(b).not.toMatch(/cat\s+"?\$PROXY_SECRETO/);
  });

  it('root no hace chown ni chmod sobre el VAPID y el agente solo se reinicia si hubo cambios', () => {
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

  it('la pagina de quien recibe un enlace (recibir.html y recibir.js) es parte de lo que se prepara y se instala', () => {
    const p = leer('preparar.sh');
    expect(p).toContain('for f in index.html app.js sw.js recibir.html recibir.js; do');
    const i = leer('instalar.sh');
    // en la carpeta de preparacion y en la copia que queda instalada
    expect(i).toContain('-f:pwa/dist/sw.js -f:pwa/dist/recibir.html -f:pwa/dist/recibir.js; do');
    expect(i).toContain('pwa/dist/sw.js pwa/dist/recibir.html pwa/dist/recibir.js; do');
  });

  it('la orden del operador (archivos.mjs) se prepara y se instala con el relevo, y sus rutas por omision caen en la carpeta de estado', () => {
    // la carpeta bin va entera a la preparacion, y la copia instalada se niega si falta la orden o lo que carga
    expect(leer('preparar.sh')).toContain('cp -R "$RAIZ/relevo/bin" "$STAGING/relevo/bin"');
    const i = leer('instalar.sh');
    expect(i).toContain('-f:relevo/dist/operador.js -f:relevo/bin/relevo.mjs -f:relevo/bin/archivos.mjs ');
    expect(i).toContain('relevo/bin/relevo.mjs relevo/bin/archivos.mjs relevo/dist/servidor.js relevo/dist/operador.js ');
    // altas.mjs y dist/altas.js son parte de lo que se exige en la preparacion y en la copia, y lo que el relevo importa del nucleo
    expect(i).toContain('-f:relevo/bin/archivos.mjs -f:relevo/bin/altas.mjs -f:relevo/dist/altas.js ');
    expect(i).toContain('relevo/dist/operador.js relevo/bin/altas.mjs relevo/dist/altas.js ');
    expect(i).toContain(' -f:nucleo/dist/buzon.js ');
    expect(i).toContain(' nucleo/dist/buzon.js nucleo/package.json ');
    for (const f of ['nucleo/dist/buzon.js', 'relevo/dist/altas.js']) expect(leer('preparar.sh')).toContain(`[ -f "$RAIZ/${f}" ] || falla`);
    // la unidad no declara estas rutas: el lanzador y la orden ya usan las mismas, dentro de StateDirectory
    const bin = (n: string) => readFileSync(new URL(`../../relevo/bin/${n}`, import.meta.url), 'utf8');
    expect(leerRelevo('santo-relevo.service')).not.toMatch(/RELEVO_(ENLACES|ARCHIVOS|TOPES_ARCHIVOS)/);
    expect(bin('relevo.mjs')).toContain("process.env.RELEVO_ARCHIVOS || '/var/lib/santo-relevo/archivos'");
    for (const n of ['relevo.mjs', 'archivos.mjs']) expect(bin(n)).toContain("process.env.RELEVO_ENLACES || '/var/lib/santo-relevo/enlaces.json'");
    expect(bin('archivos.mjs')).toContain("from '../dist/operador.js'");
    // el LEEME dice como correrla: con el usuario del servicio
    expect(leer('LEEME.md')).toContain('sudo -u santo-relevo /usr/bin/node /opt/santo/relevo/bin/archivos.mjs denuncias');
  });

  it('las librerias (fase 4) se preparan y quedan en /opt/santo/librerias, de root y solo lectura, sin reiniciar el agente', () => {
    const p = leer('preparar.sh');
    // estan en el repo antes de construir nada, se copian archivo por archivo y la de Node carga desde la preparacion
    expect(p).toContain('for f in LEEME.md php/Secreto.php node/secreto.mjs node/secreto.d.mts; do');
    expect(p).toContain('[ -f "$RAIZ/librerias/$f" ] || falla "falta $RAIZ/librerias/$f');
    expect(p).toContain('mkdir -p "$STAGING/librerias/php" "$STAGING/librerias/node"');
    expect(p).toContain('cp "$RAIZ/librerias/$f" "$STAGING/librerias/$f"');
    expect(p).toContain('"$STAGING/librerias/node/secreto.mjs" ||');
    expect(p).toContain('#   <carpeta>/librerias/{LEEME.md,php/Secreto.php,node/secreto.mjs,node/secreto.d.mts}');
    // los pasos de preparar siguen siendo ocho
    expect(p.match(/^echo "== \d\/8 /gm)?.length).toBe(8);
    const i = leer('instalar.sh');
    // en la carpeta de preparacion y en la copia que queda instalada
    expect(i).toContain('-f:local/bin/santo.mjs -f:librerias/LEEME.md -f:librerias/php/Secreto.php -f:librerias/node/secreto.mjs -f:librerias/node/secreto.d.mts -d:relevo/node_modules');
    expect(i).toContain('nucleo/package.json librerias/LEEME.md librerias/php/Secreto.php librerias/node/secreto.mjs librerias/node/secreto.d.mts \\');
    // el paso de la copia lo dice; no hay un paso nuevo
    expect(i).toContain('(lleva nucleo, local, relevo, pwa/dist y librerias)"');
    // se normalizan con todo lo demas: de root, carpetas 755 y archivos 644 (nadie mas las escribe)
    expect(i).toContain('chown -R -h root:root "$NUEVO"');
    expect(i).toContain('find "$NUEVO" -type f -exec chmod 644 {} +');
    // nada ejecutable ni enlaces dentro de librerias
    expect(i).toContain('raro="$(find "$NUEVO/librerias" ! -type f ! -type d -print -quit)"');
    // cambiar solo las librerias no reinicia el agente (ni bloquea la boveda); el relevo y la app, si: van juntos
    const agente = i.slice(i.indexOf('CAMBIOS_AGENTE=1'), i.indexOf('if [ "$CAMBIOS" -eq 0 ]; then'));
    expect(agente).toContain('"$NUEVO/nucleo" "$DESTINO/nucleo"');
    expect(agente).toContain('"$NUEVO/local" "$DESTINO/local"');
    expect(agente).toContain('"$NUEVO/relevo" "$DESTINO/relevo"');
    expect(agente).toContain('"$NUEVO/pwa" "$DESTINO/pwa"');
    expect(agente).not.toContain('librerias');
    // desinstalar borra /opt/santo entero: las librerias se van con el
    expect(leer('desinstalar.sh')).toContain('/opt/santo');
  });

  it('las librerias que se instalan son las del repo: un archivo PHP y un modulo ESM, sin nada mas en su carpeta', () => {
    const raiz = new URL('../../librerias/', import.meta.url);
    const lista = (d: string) => readdirSync(new URL(d, raiz)).sort();
    expect(lista('.')).toEqual(['LEEME.md', 'node', 'php']);
    expect(lista('php/')).toEqual(['Secreto.php']);
    expect(lista('node/')).toEqual(['secreto.d.mts', 'secreto.mjs']);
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
// lineas de shell (sin comentarios ni texto entre comillas) que cambian algo en el sistema
function sinComandosQueCambian(texto: string): string[] {
  const cambia = /(^|[\s;&|({])(paso|useradd|groupadd|usermod|userdel|groupdel|systemctl|mkdir|rm|install|chown|chmod|mv|cp|ln|tar|runuser|rsync|sed -i)(\s|$)/;
  return texto
    .split('\n')
    .filter((l) => !l.trim().startsWith('#'))
    .filter((l) => cambia.test(l.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''")))
    .map((l) => l.trim());
}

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
      // el sandbox de Chromium: chroot (solo en @mount y @privileged) y seccomp (solo en @known), por nombre
      'SystemCallFilter=chroot seccomp',
      'SystemCallErrorNumber=EPERM',
      'SystemCallArchitectures=native',
    ]) {
      expect(lineas).toContain(o);
    }
    // ningun grupo entero de mas: solo esas dos llamadas
    expect(lineas.filter((l) => l.startsWith('SystemCallFilter='))).toEqual([
      'SystemCallFilter=@system-service pkey_alloc pkey_free pkey_mprotect',
      'SystemCallFilter=chroot seccomp',
    ]);
    expect(u).toMatch(/chroot[^\n]*@mount/);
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
    // la guarda de actualizacion (puerta ya instalada y sin --puerta) nombra la unidad y el grupo a proposito
    let enGuarda = false;
    for (const l of fuera) {
      if (l.includes('# GUARDA-PUERTA-INICIO')) { enGuarda = true; continue; }
      if (l.includes('# GUARDA-PUERTA-FIN')) { enGuarda = false; continue; }
      if (enGuarda) continue;
      if (/^\s*#/.test(l) || /^[A-Z_]+=/.test(l) || l.startsWith('trap ')) continue;
      expect(l).not.toMatch(/USUARIO_PUERTA|GRUPO_PUERTA|UNIDAD_PUERTA|unidad_puerta_fijada|CHROMIUM_DESTINO|HOGAR_PUERTA/);
    }
    // los pasos de siempre no cambiaron de cantidad ni de texto en lo que no es de la puerta
    // (12 desde que el agente se da de alta en el relevo)
    expect(fuera.filter((l) => /^paso "/.test(l)).length).toBe(12);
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

  it('D5: la salud tiene que decir chromium verdadero; si no, se detiene la puerta y sale con error al journal', () => {
    const k = i.indexOf('paso "Comprobar la puerta: /__puerta/salud');
    expect(k).toBeGreaterThan(0);
    const b = i.slice(k, i.indexOf('# micuenta (la IA) no debe poder conectar', k));
    expect(b).toContain('"chromium":true');
    // la puerta comprueba Chromium antes de escuchar (hasta 30 s): la espera alcanza
    expect(b).toContain('seq 1 90');
    const mal = b.slice(b.indexOf('else'));
    expect(mal).toContain('systemctl disable --now "$UNIDAD_PUERTA"');
    expect(mal).toMatch(/falla "[^"]*journalctl -u \$UNIDAD_PUERTA/);
    expect(mal).not.toContain('PUERTA_BIEN=0');
  });

  it('D3: el agente de verdad esta en el grupo (Groups del proceso, no id -nG que siempre pasa)', () => {
    const k = i.indexOf('paso "Comprobar que el agente quedó en el grupo $GRUPO_PUERTA');
    const b = i.slice(k, i.indexOf('for _ in $(seq 1 20)', k));
    expect(b).not.toContain('id -nG');
    expect(b).toContain('systemctl show -p MainPID --value "$UNIDAD"');
    expect(b).toContain('/proc/$PID_AGENTE/status');
    expect(b).toContain('^Groups:');
    expect(b).toContain('getent group "$GRUPO_PUERTA"');
    expect(b).toContain('falla ');
  });

  it('D3: socket mal, socket que no existe o codigo desconocido: se detiene la puerta que corria y se sale con error', () => {
    // dueno, grupo o modo equivocados (o no existe todavia)
    const c = i.indexOf('"$USUARIO:$GRUPO_PUERTA 660" ]');
    const malo = i.slice(c, i.indexOf('\n  else\n', c));
    expect(malo.indexOf('systemctl disable --now "$UNIDAD_PUERTA"')).toBeGreaterThan(-1);
    expect(malo.indexOf('systemctl disable --now "$UNIDAD_PUERTA"')).toBeLessThan(malo.indexOf('falla "'));
    // la rama *) de la prueba de micuenta
    const k = i.indexOf('\n      *)', i.indexOf('\n      0)\n'));
    const otra = i.slice(k, i.indexOf('\n    esac', k));
    expect(otra).toContain('systemctl disable --now "$UNIDAD_PUERTA"');
    expect(otra).toContain('falla ');
    expect(otra).not.toContain('PUERTA_BIEN=0');
    // el socket que desaparecio antes de la prueba
    const n = i.indexOf('No existe $SOCKET_PUERTA');
    const linea = i.slice(i.lastIndexOf('\n    ', n - 60), i.indexOf('\n', n));
    expect(i.slice(n - 200, n)).toContain('systemctl disable --now "$UNIDAD_PUERTA"');
    expect(linea).toContain('falla ');
    expect(i.slice(n - 200, n + 300)).not.toContain('PUERTA_BIEN=0');
  });

  it('comprobaciones: salud por 127.0.0.1:3060 con Host salud.<dominio> y micuenta no abre el socket', () => {
    expect(i).toContain('-H "Host: salud.$PUERTA_DOMINIO" http://127.0.0.1:3060/__puerta/salud');
    expect(i).toContain('runuser -u "$USUARIO_IA" --');
    expect(i).toContain('/run/santo/puerta.sock');
    expect(i).toMatch(/EACCES/);
  });

  it('no escribe en /etc/apache2 ni llama a certbot, httpd o apachectl (Apache se hace a mano, con root)', () => {
    for (const x of ['/etc/apache2', 'certbot', 'httpd', 'apachectl', 'whmapi', 'uapi', 'acme']) {
      expect(i).not.toContain(x);
    }
    for (const n of ['instalar.sh', 'preparar.sh', 'desinstalar.sh']) {
      for (const x of ['/etc/apache2', 'certbot', 'apachectl']) expect(leer(n)).not.toContain(x);
    }
  });

  it('A: con la puerta ya instalada y sin --puerta, falla ANTES de cambiar nada y dice como actualizar', () => {
    const ini = i.indexOf('# GUARDA-PUERTA-INICIO');
    const fin = i.indexOf('# GUARDA-PUERTA-FIN');
    expect(ini).toBeGreaterThan(0);
    expect(fin).toBeGreaterThan(ini);
    const g = i.slice(ini, fin);
    expect(g).toContain('[ -z "$PUERTA_DOMINIO" ]');
    expect(g).toContain('$RUTA_UNIDAD_PUERTA');
    expect(g).toContain('getent group "$GRUPO_PUERTA"');
    expect(g).toMatch(/falla "[^"]*--puerta <dominio>[^"]*--propias[^"]*desinstalar\.sh/);
    // antes de cualquier paso, unidad, usuario, copia o servicio: desde el INICIO del archivo hasta la guarda no hay
    // ningun comando que cambie algo (los comentarios y el texto entre comillas no cuentan)
    expect(sinComandosQueCambian(i.slice(0, fin))).toEqual([]);
    // y la busqueda sirve: un comando de esos antes de la guarda se ve
    expect(sinComandosQueCambian(`set -e\nsystemctl stop x\n${i.slice(0, fin)}`)).toEqual(['systemctl stop x']);
    const primero = Math.min(...['paso "', 'useradd', 'groupadd', 'usermod', 'systemctl ', 'mkdir -m', 'rm -rf -- "$NUEVO"', 'install -'].map((x) => {
      const k = i.indexOf(x);
      return k < 0 ? Infinity : k;
    }));
    expect(primero).toBeGreaterThan(fin);
  });

  it('A: desinstalar.sh borra la unidad del agente antes de borrar el grupo santo-puerta (el agente nunca queda sin su grupo)', () => {
    const d = leer('desinstalar.sh');
    const unidadAgente = d.indexOf('rm -f "$RUTA_UNIDAD"\n');
    const grupo = d.indexOf('groupdel "$GRUPO_PUERTA"');
    expect(unidadAgente).toBeGreaterThan(0);
    expect(grupo).toBeGreaterThan(unidadAgente);
    expect(d.indexOf('disable --now "$UNIDAD"')).toBeLessThan(grupo);
  });

  it('A: los LEEME dicen que actualizar con la puerta instalada exige repetir --puerta', () => {
    for (const l of [leer('LEEME.md'), leerPuerta('LEEME.md')]) {
      expect(l).toMatch(/--puerta <dominio>/);
      expect(l).toMatch(/actualizar[^\n]*\n?[^\n]*--puerta/i);
      expect(l).toContain('se niega');
    }
  });

  it('D2: desinstalar.sh quita TODO Santo y Seña (no solo la puerta), y el grupo sin unidad tiene sus dos salidas', () => {
    const g = i.slice(i.indexOf('# GUARDA-PUERTA-INICIO'), i.indexOf('# GUARDA-PUERTA-FIN'));
    expect(g).toContain('desinstalar.sh quita TODO Santo y Seña');
    expect(g).not.toContain('Para quitar la puerta se usa desinstalar.sh');
    // grupo sin unidad: repetir con --puerta, o borrar el usuario y el grupo santo-puerta
    expect(g).toContain('[ ! -e "$RUTA_UNIDAD_PUERTA" ]');
    expect(g).toMatch(/falla "[^"]*existe el grupo \$GRUPO_PUERTA pero no \$UNIDAD_PUERTA[^"]*--puerta <dominio>[^"]*userdel \$USUARIO_PUERTA[^"]*groupdel \$GRUPO_PUERTA/);
    for (const l of [leer('LEEME.md'), leerPuerta('LEEME.md')]) {
      expect(l).toContain('quita todo Santo y Seña');
      expect(l).not.toMatch(/La puerta (se quita )?solo se quita con `desinstalar\.sh`|La puerta se quita solo con `desinstalar\.sh`/);
      expect(l).toContain('userdel santo-puerta');
      expect(l).toContain('groupdel santo-puerta');
    }
  });

  it('B: si el socket no queda santo:santo-puerta 660, para ahi (antes de Chromium y de arrancar la puerta)', () => {
    const c = i.indexOf('"$USUARIO:$GRUPO_PUERTA 660" ]');
    expect(c).toBeGreaterThan(0);
    const bloque = i.slice(c, i.indexOf('\n  fi\n', c));
    expect(bloque).toContain('falla ');
    expect(bloque).not.toContain('PUERTA_BIEN=0');
    expect(c).toBeLessThan(i.indexOf('Chromium: copiar'));
    expect(c).toBeLessThan(i.indexOf('enable --now "$UNIDAD_PUERTA"'));
  });

  it('B: si micuenta PUEDE abrir el socket, detiene y deshabilita santo-puerta.service y sale con error', () => {
    const k = i.indexOf('\n      0)\n') + 1;
    expect(k).toBeGreaterThan(0);
    const rama = i.slice(k, i.indexOf('\n      *)', k));
    expect(rama).toContain('systemctl disable --now "$UNIDAD_PUERTA"');
    expect(rama).toMatch(/falla |exit 1/);
    expect(rama).not.toContain('PUERTA_BIEN=0');
  });

  it('E: el staging no puede traer su propia carpeta chromium y el camino "ya esta" comprueba el binario ejecutable', () => {
    expect(i).toContain('EXCLUIR=(--exclude=./.santo-staging --exclude=./chromium)');
    const yaEsta = i.indexOf('if [ -d "$CHROMIUM_DESTINO" ]');
    expect(yaEsta).toBeGreaterThan(0);
    const cond = i.slice(yaEsta, i.indexOf('; then', yaEsta));
    expect(cond).toContain('-x "$CHROMIUM_DESTINO/chrome-linux64/chrome"');
    expect(cond.indexOf('-x "$CHROMIUM_DESTINO')).toBeLessThan(cond.indexOf('suma_chromium'));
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
  it('la plantilla es el contenido del include de cPanel (sin VirtualHost): proxy a 3060 con websocket y X-Forwarded-For para ipDe', () => {
    const a = leerPuerta('apache-puerta.conf.plantilla');
    // los includes por dominio de cPanel van DENTRO del VirtualHost que cPanel genera: nada de bloque propio,
    // ni ServerName/ServerAlias ni certificado (los pone cPanel)
    expect(a).not.toMatch(/^\s*<\/?VirtualHost/m);
    expect(a).not.toMatch(/^\s*(ServerName|ServerAlias|SSLEngine|SSLCertificate\w*|ErrorLog|CustomLog)\b/m);
    expect(a).toContain('/etc/apache2/conf.d/userdata/ssl/2_4/');
    expect(a).toMatch(/^\s*ProxyPreserveHost On$/m);
    expect(a).toMatch(/^\s*ProxyPass \/ http:\/\/127\.0\.0\.1:3060\/ upgrade=websocket$/m);
    expect(a).toMatch(/^\s*RequestHeader unset X-Forwarded-For$/m);
    // "expr=" funciona igual en el host con TLS (el %{...}s de mod_ssl no esta probado ahi)
    expect(a).toMatch(/^\s*RequestHeader set X-Forwarded-For "expr=%\{REMOTE_ADDR\}"$/m);
    expect(a).not.toContain('%{REMOTE_ADDR}s');
    expect(a).toMatch(/ULTIMA/);
    expect(a).not.toMatch(/^\s*ProxyPassReverse/m);
    expect(a).not.toMatch(/ProxyPassReverseCookie/);
    // el .htaccess no sirve ([P] prohibido en este Apache): es un include, no un .htaccess
    expect(a).toContain('include');
  });

  it('la guia de Apache explica las dos rutas (std y ssl), el VirtualHost propio del comodin y la recarga con OK de quien administra', () => {
    const l = leerPuerta('LEEME.md');
    for (const x of [
      '/etc/apache2/conf.d/userdata/std/2_4/<usuario>/<dominio>/',
      '/etc/apache2/conf.d/userdata/ssl/2_4/<usuario>/<dominio>/',
      'cPanel',
      'rebuildhttpdconf',
      'apachectl configtest',
    ]) {
      expect(l).toContain(x);
    }
    // D1: el comodin tiene su propio VirtualHost en cPanel: el include va tambien en su carpeta, con el nombre real
    expect(l).not.toContain('ServerAlias *.<dominio>');
    for (const x of [
      '/etc/apache2/conf.d/userdata/ssl/2_4/<usuario>/_wildcard_.<dominio>/',
      '/etc/apache2/conf.d/userdata/std/2_4/<usuario>/_wildcard_.<dominio>/',
      'ls /var/cpanel/userdata/<usuario>/',
      'apachectl -S',
      'salud.<dominio>',
      'httpd -M',
      'headers_module',
      'proxy_module',
      'proxy_http_module',
      'upgrade=websocket',
      'Force HTTPS Redirect',
      'OK de quien administra el servidor',
    ]) {
      expect(l).toContain(x);
    }
    // D5: lo del sandbox se dice sin probar
    expect(l).toContain('no se ha probado en ningún servidor');
    expect(l).toContain('"chromium":true');
    // ya no dice que el host virtual de la plantilla se incluya dentro del host virtual de la cuenta
    expect(l).not.toContain('como `include` del host virtual de la cuenta');
    expect(l).not.toContain('Copiar `apache-puerta.conf.plantilla`, reemplazar `__DOMINIO__`');
  });

  it('el LEEME de la puerta: OK de quien administra, otras cuentas en vivo, dominio propio, DNS comodin, DNS-01, RELEVO_PUERTA, NAT', () => {
    const l = leerPuerta('LEEME.md');
    for (const x of [
      'OK de quien administra el servidor',
      'otras cuentas cPanel',
      'El dominio de la puerta lo eliges tú',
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

describe('instalar.sh: el usuario normal del servidor no va escrito en el script', () => {
  const ruta = fileURLToPath(new URL('../instalar/instalar.sh', import.meta.url));
  const correr = (usuario?: string) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    if (usuario !== undefined) env.SANTO_USUARIO_IA = usuario;
    return spawnSync('/bin/bash', [ruta, '--si', '/no/existe'], { env, encoding: 'utf8' });
  };

  it('no trae ninguna cuenta fija: la toma de SANTO_USUARIO_IA', () => {
    const i = leer('instalar.sh');
    expect(i).toContain('USUARIO_IA="${SANTO_USUARIO_IA:-}"');
    expect(i).not.toMatch(/^USUARIO_IA=[a-z]/m);
  });

  it.each([undefined, '', 'root', 'santo', 'santo-relevo', 'santo-puerta', 'a b', 'a;id', '../x', 'Mayus'])(
    'se niega antes de hacer nada si SANTO_USUARIO_IA es %j',
    (u) => {
      const r = correr(u);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('SANTO_USUARIO_IA=<usuario>');
      expect(r.stdout).toBe('');
    },
  );

  it('con un nombre valido pasa esa comprobacion (y se detiene en la siguiente, sin tocar nada)', () => {
    const r = correr('micuenta');
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).not.toContain('SANTO_USUARIO_IA=<usuario>');
  });
});

// ---------- el relevo antes que el agente, el codigo de alta y la vuelta atras ----------
// Los trozos del script que no piden root se corren de verdad en una carpeta temporal, con runuser, systemctl y curl de
// mentira. El script entero no se ejecuta nunca.
describe('instalar.sh: el relevo primero, despues el agente', () => {
  const i = leer('instalar.sh');
  const pos = (t: string, desde = 0) => {
    const k = i.indexOf(t, desde);
    expect(k, t).toBeGreaterThan(-1);
    return k;
  };
  const trozo = (desde: string, hasta: string) => i.slice(pos(desde), pos(hasta, pos(desde)));
  const reinicioAgente = pos('systemctl restart "$UNIDAD"\n');
  const crearCodigo = pos('altas.mjs" crear --horas 1 --solo-codigo');

  const DOBLES = `
falla() { echo "FALLA: $*" >&2; exit 1; }
paso() { echo "PASO $1"; }
sleep() { :; }
systemctl() {
  echo "systemctl $*"
  case "$1 \${!#}" in
    "is-active santo-relevo.service") [ "$RELEVO_ACTIVO" -eq 1 ] ;;
    "is-active santo-agente.service") [ "$AGENTE_ACTIVO" -eq 1 ] ;;
    restart* | enable*--now* | "enable "*) case "$*" in restart* | *--now*) echo "$1 \${!#}" >> "$LLAMADAS" ;; esac ;;
  esac
}
ss() { :; }
curl() {
  echo "curl \${!###*/}" >> "$LLAMADAS"
  case "\${!#}" in
    */api/salud) [ "$SALUD_OK" -eq 1 ] ;;
    */api/relevo) printf '%s' "$VERSION_RELEVO" ;;
  esac
}
# runuser -u <usuario> -- <orden...>
runuser() {
  echo "runuser $2" >> "$REGISTRO"
  shift 3
  case "$1 $2" in
    *altas.mjs)
      case "$3" in
        crear) echo codigo >> "$LLAMADAS"; printf '%s\n' "$CODIGO" ;;
        lista) printf '%s' "$LISTA" ;;
        *) echo "$3 $4" >> "$LLAMADAS" ;;
      esac ;;
    /usr/bin/node*) shift; "$NODO" "$@" ;;
    *) "$@" ;;
  esac
}
`;
  function correr(cuerpo: string, env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'ins-'));
    const r = (n: string) => join(dir, n);
    const base = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', NODO: process.execPath, REGISTRO: r('registro'), LLAMADAS: r('llamadas'), DESTINO: r('santo'), NUEVO: r('santo.nuevo'),
      ANTERIOR: r('santo.anterior'), PENDIENTE: r('santo.reiniciar-agente'), HOGAR: dir, HOGAR_RELEVO: dir, ALTA: r('alta.codigo'),
      USUARIO: 'santo', USUARIO_RELEVO: 'santo-relevo', UNIDAD: 'santo-agente.service', UNIDAD_RELEVO: 'santo-relevo.service',
      URL_RELEVO: 'http://127.0.0.1:0', VAPID: 'vapid', RELEVO_ACTIVO: '1', AGENTE_ACTIVO: '1', APARTADOS_ANTES: '', SALUD_OK: '1', VERSION_RELEVO: '{"v":2,"pk":"x"}', CODIGO: 'A'.repeat(22), LISTA: '',
    };
    return {
      r,
      ya: () => spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${DOBLES}\n${trozo('esperar_relevo() {', 'APARTADOS_ANTES="$(apartados)"')}\n${cuerpo}`], {
        env: { ...base, ...env }, encoding: 'utf8',
      }),
    };
  }

  it('el relevo se instala, arranca y comprueba antes de tocar el servicio del agente', () => {
    for (const t of ['systemctl restart "$UNIDAD_RELEVO"', 'systemctl enable --now "$UNIDAD_RELEVO"', '$URL_RELEVO/api/salud', 'paso "Comprobar que el relevo responde']) {
      expect(pos(t)).toBeLessThan(reinicioAgente);
    }
    for (const t of ['install -o root -g root -m 644 "$TMP_UNIDAD" "$RUTA_UNIDAD"', 'systemctl enable --now "$UNIDAD"\n']) {
      expect(pos(t)).toBeGreaterThan(pos('if [ "$RELEVO_BIEN" -ne 1 ]; then'));
    }
  });

  it('si el relevo no responde, o es el de antes, el agente no se reinicia y el mensaje dice que hacer', () => {
    const k = pos('if [ "$RELEVO_BIEN" -ne 1 ]; then');
    expect(k).toBeGreaterThan(pos('RELEVO_BIEN=1'));
    expect(k).toBeLessThan(crearCodigo);
    expect(i.slice(k, pos('\nfi\n', k))).toMatch(/falla "[^"]*«Volver a la versión anterior»/);
    const comprobar = trozo('paso "Comprobar que el relevo responde', 'echo "Falta, con root: el include de Apache');
    expect(correr(comprobar).ya().status).toBe(0);
    const malos: Array<Record<string, string>> = [{ SALUD_OK: '0' }, { VERSION_RELEVO: '' }, { VERSION_RELEVO: '{"error":"No encontrado."}' }];
    for (const env of malos) {
      const s = correr(comprobar, env).ya();
      expect(s.status).toBe(1);
      expect(s.stderr).toContain('el agente no se reinició');
    }
  });

  const copia = trozo('CAMBIOS=1\n', '\necho\nif [ -f "$LANZADOR" ]');
  const poner = (dir: string, v: Record<string, string>) => {
    for (const p of ['nucleo', 'local', 'relevo', 'pwa', 'librerias']) {
      mkdirSync(join(dir, p), { recursive: true });
      writeFileSync(join(dir, p, 'x'), v[p] ?? 'igual');
    }
  };
  const FIN = '\necho "AGENTE=$CAMBIOS_AGENTE"';

  it('el relevo se reinicia justo despues de cambiar /opt/santo, sin preguntas, y la version anterior se conserva', () => {
    expect(copia).not.toMatch(/^\s*(paso|read) /m);
    for (const p of ['nucleo', 'local', 'relevo', 'pwa']) {
      const c = correr(copia + FIN);
      poner(c.r('santo'), {});
      poner(c.r('santo.nuevo'), { [p]: 'nuevo' });
      const s = c.ya();
      expect(s.stderr).toBe('');
      expect(s.stdout).toContain('systemctl restart santo-relevo.service');
      expect(s.stdout).toContain('AGENTE=1');
      expect(readFileSync(join(c.r('santo'), p, 'x'), 'utf8')).toBe('nuevo');
      expect(readFileSync(join(c.r('santo.anterior'), p, 'x'), 'utf8')).toBe('igual');
      // queda pendiente hasta reiniciar el agente
      expect(existsSync(c.r('santo.reiniciar-agente'))).toBe(true);
    }
    expect(copia.slice(copia.indexOf('mv -T -- "$NUEVO" "$DESTINO"'))).not.toContain('rm -rf -- "$ANTERIOR"');
  });

  it('sin cambios, o solo en las librerias, no se reinicia nada', () => {
    const iguales: Array<Record<string, string>> = [{}, { librerias: 'nuevo' }];
    for (const v of iguales) {
      const c = correr(copia + FIN);
      poner(c.r('santo'), {});
      poner(c.r('santo.nuevo'), v);
      const s = c.ya();
      expect(s.status).toBe(0);
      expect(s.stdout).not.toContain('restart');
      expect(s.stdout).toContain('AGENTE=0');
      expect(existsSync(c.r('santo.reiniciar-agente'))).toBe(false);
    }
  });

  it('el reinicio pendiente se recuerda si la instalacion se corta: la corrida siguiente reinicia los dos aunque no haya diferencias', () => {
    expect(copia.indexOf('"$APARTADOS_ANTES" > "$PENDIENTE"')).toBeLessThan(copia.indexOf('mv -T -- "$DESTINO" "$ANTERIOR"'));
    const c = correr(copia + FIN);
    poner(c.r('santo'), {});
    poner(c.r('santo.nuevo'), {});
    writeFileSync(c.r('santo.reiniciar-agente'), '');
    const s = c.ya();
    expect(s.stdout).toContain('Sin cambios');
    expect(s.stdout).toContain('systemctl restart santo-relevo.service');
    expect(s.stdout).toContain('AGENTE=1');
    // se borra solo despues de reiniciar el agente
    expect(i.split('rm -f -- "$PENDIENTE"').length).toBe(2);
    expect(pos('rm -f -- "$PENDIENTE"')).toBeGreaterThan(reinicioAgente);
    expect(pos('rm -f -- "$PENDIENTE"')).toBeGreaterThan(pos('systemctl enable --now "$UNIDAD"\n'));
  });

  const crear = trozo('if [ "$CREAR_ALTA" -eq 1 ]; then', '\npaso "Instalar $RUTA_UNIDAD (');

  it('el codigo de alta pasa por una tuberia, como santo-relevo y como santo, sin mostrarse ni ir por argumentos', () => {
    expect(crear).toMatch(/runuser -u "\$USUARIO_RELEVO" -- \/usr\/bin\/node "\$DESTINO\/relevo\/bin\/altas\.mjs" crear --horas 1 --solo-codigo[^|\n]*\|\n\s*runuser -u "\$USUARIO" -- \/usr\/bin\/node/);
    // ninguna variable lo guarda
    expect(crear).not.toMatch(/=\s*"?\$\(/);
    expect(crear).toContain('/^[A-Za-z0-9_-]{22}$/');
    expect(crear).toContain('flag: "wx", mode: 0o600');
    const CODIGO = 'abcdefghij_-KLMNOPQR12';
    const c = correr(`umask 000\n${crear}`, { CODIGO, CREAR_ALTA: '1' });
    // uno de antes se reemplaza: no conserva su modo ni se sigue un enlace
    writeFileSync(c.r('otro'), 'ajeno');
    symlinkSync(c.r('otro'), c.r('alta.codigo'));
    const s = c.ya();
    expect(s.status).toBe(0);
    expect(s.stdout + s.stderr).not.toContain(CODIGO);
    expect(readFileSync(c.r('alta.codigo'), 'utf8')).toBe(`${CODIGO}\n`);
    expect(statSync(c.r('alta.codigo')).mode & 0o777).toBe(0o600);
    expect(readFileSync(c.r('otro'), 'utf8')).toBe('ajeno');
    expect(readFileSync(c.r('registro'), 'utf8').trim().split('\n').sort()).toEqual(['runuser santo', 'runuser santo-relevo']);
  });

  it('si lo que sale no es un codigo, no queda escrito y se para antes de reiniciar el agente', () => {
    for (const CODIGO of ['', 'corto', `${'A'.repeat(22)} y mas`]) {
      const c = correr(crear, { CODIGO, CREAR_ALTA: '1' });
      const s = c.ya();
      expect(s.status).toBe(1);
      expect(s.stderr).toContain('FALLA: no se pudo crear el código de alta');
      expect(existsSync(c.r('alta.codigo'))).toBe(false);
    }
  });

  it('el codigo se crea solo si el agente se va a arrancar o reiniciar, y despues del relevo', () => {
    expect(crearCodigo).toBeGreaterThan(pos('if [ "$RELEVO_BIEN" -ne 1 ]; then'));
    expect(crearCodigo).toBeLessThan(reinicioAgente);
    expect(trozo('CREAR_ALTA=0', 'paso "Dar de alta')).toContain(
      'if [ "$CAMBIOS_AGENTE" -eq 1 ] || [ "$CAMBIO_UNIDAD" -eq 1 ] || ! systemctl is-active --quiet "$UNIDAD"; then CREAR_ALTA=1; fi',
    );
    const c = correr(crear, { CREAR_ALTA: '0' });
    expect(c.ya().status).toBe(0);
    expect(existsSync(c.r('alta.codigo'))).toBe(false);
  });

  // los pasos 3, 8, 9, 10 y 11, de corrido; solo cuenta lo que los dobles anotaron
  const paso8 = trozo('if systemctl is-active --quiet "$UNIDAD_RELEVO"; then\n  systemctl enable', 'systemctl --no-pager --lines=5 status "$UNIDAD_RELEVO"');
  const paso9 = trozo('paso "Comprobar que el relevo responde', 'echo "Falta, con root: el include de Apache');
  const alta = trozo('if ! agente_admitido; then', '\npaso "Instalar $RUTA_UNIDAD (');
  const paso11 = trozo('if systemctl is-active --quiet "$UNIDAD"; then\n', 'systemctl --no-pager --lines=5 status "$UNIDAD" ');
  const seguidos = (o: { v?: Record<string, string>; env?: Record<string, string>; unidadRelevo?: number; unidad?: number; probado?: boolean } = {}) => {
    const c = correr([copia, `CAMBIO_UNIDAD_RELEVO=${o.unidadRelevo ?? 0}`, paso8, paso9, `CAMBIO_UNIDAD=${o.unidad ?? 0}`, alta, paso11].join('\n'), o.env);
    poner(c.r('santo'), {});
    poner(c.r('santo.nuevo'), o.v ?? {});
    writeFileSync(c.r('dispositivo.json'), JSON.stringify({ buzon: 'yo' }));
    writeFileSync(c.r('agentes.json'), JSON.stringify({ agentes: { yo: { probado: o.probado ?? true } } }));
    const s = c.ya();
    expect(s.stderr).toBe('');
    expect(s.status).toBe(0);
    const llamadas = readFileSync(c.r('llamadas'), 'utf8').trim().split('\n');
    return { llamadas, pendiente: existsSync(c.r('santo.reiniciar-agente')), codigo: existsSync(c.r('alta.codigo')) };
  };
  const PRUEBA = ['curl salud', 'curl vapid', 'curl relevo'];
  const RELEVO = 'restart santo-relevo.service';
  const AGENTE = 'restart santo-agente.service';

  it('al actualizar: relevo, esperar la migracion, comprobar, codigo y agente, en ese orden', () => {
    // el agente ya constaba como probado: se reinicia porque cambio el programa
    for (const p of ['nucleo', 'local', 'relevo', 'pwa']) {
      expect(seguidos({ v: { [p]: 'nuevo' } })).toEqual({ llamadas: [RELEVO, 'curl salud', ...PRUEBA, 'codigo', AGENTE], pendiente: false, codigo: true });
    }
  });

  it('entre el reinicio del paso 3 y el del paso 8 se espera a que el relevo conteste', () => {
    expect(seguidos({ v: { relevo: 'nuevo' }, unidadRelevo: 1 }).llamadas).toEqual([RELEVO, 'curl salud', RELEVO, ...PRUEBA, 'codigo', AGENTE]);
  });

  it('sin cambios: ni reinicios ni codigo', () => {
    expect(seguidos()).toEqual({ llamadas: PRUEBA, pendiente: false, codigo: false });
  });

  it('el codigo se crea, y el agente arranca, si cambio su unidad, si estaba detenido o si el relevo no lo conoce', () => {
    expect(seguidos({ unidad: 1 }).llamadas).toEqual([...PRUEBA, 'codigo', AGENTE]);
    expect(seguidos({ probado: false }).llamadas).toEqual([...PRUEBA, 'codigo', AGENTE]);
    expect(seguidos({ env: { AGENTE_ACTIVO: '0' } }).llamadas).toEqual([...PRUEBA, 'codigo', 'enable santo-agente.service']);
  });

  it('si el relevo no estaba activo en el paso 3, lo reinicia el 8', () => {
    const correr8 = (cambios: number, reiniciado: number) => {
      const c = correr(`CAMBIO_UNIDAD_RELEVO=0; CAMBIOS_AGENTE=${cambios}; RELEVO_REINICIADO=${reiniciado}\n${paso8}`);
      expect(c.ya().status).toBe(0);
      return existsSync(c.r('llamadas')) ? readFileSync(c.r('llamadas'), 'utf8').trim() : '';
    };
    expect(correr8(1, 0)).toBe(RELEVO);
    expect(correr8(1, 1)).toBe('');
    expect(correr8(0, 0)).toBe('');
    expect(seguidos({ v: { relevo: 'nuevo' }, env: { RELEVO_ACTIVO: '0' } }).llamadas[0]).toBe('enable santo-relevo.service');
  });

  it('si el relevo aparto datos dañados y arranco vacio, lo dice, reinicia el agente y termina con error', () => {
    const revisar = trozo('APARTADOS="$(LC_ALL=C comm', 'echo "Falta, con root: el include de Apache') + '\necho "AGENTE=$CAMBIOS_AGENTE"';
    const con = (nombres: string[], antes = '') => {
      const c = correr(`CAMBIOS_AGENTE=0\n${revisar}`, { APARTADOS_ANTES: antes });
      for (const n of nombres) writeFileSync(c.r(n), 'x');
      return c.ya();
    };
    const s = con(['buzones.json.malo-1', 'buzones.json.malo-2'], 'buzones.json.malo-1');
    expect(s.stdout).toContain('AGENTE=1');
    expect(s.stderr).toContain('buzones.json.malo-2');
    expect(s.stderr).not.toContain('malo-1');
    expect(con(['agentes.json.malo-3']).stderr).toContain('códigos de alta que no se habían usado');
    for (const r of [con([]), con(['buzones.json.malo-1'], 'buzones.json.malo-1'), con(['enlaces.json.malo-1'])]) {
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('AGENTE=0');
    }
    const final = trozo('if [[ "$APARTADOS" == *buzones.json.malo-* ]]; then\n    echo', '  if [ "$PUERTA_BIEN" -ne 1 ]; then');
    expect(final).toContain('cierres y abras la app en cada teléfono');
    expect(correr(final, { APARTADOS: 'buzones.json.malo-2' }).ya().status).toBe(1);
    expect(correr(final, { APARTADOS: 'agentes.json.malo-3' }).ya().status).toBe(0);
    expect(pos('APARTADOS_ANTES="$(apartados)"')).toBeLessThan(pos('systemctl restart "$UNIDAD_RELEVO"'));
  });

  it('avisa que la boveda va a quedar bloqueada antes de cambiar nada, y al cancelar despues dice que quedo a medias', () => {
    const k = pos('paso "Copiar $STAGING a $DESTINO');
    expect(i.slice(k, i.indexOf('\n', k))).toContain('TU BÓVEDA QUEDA BLOQUEADA');
    const preguntar = trozo('N=0\n', '# 0 si el relevo contesta') + '\nSI=0\npaso "x" <<< "n"';
    expect(correr(preguntar).ya().stdout).not.toContain('a medias');
    const c = correr(preguntar);
    writeFileSync(c.r('santo.reiniciar-agente'), '');
    const s = c.ya();
    expect(s.status).toBe(1);
    expect(s.stdout).toContain('La instalación quedó a medias');
  });

  it('un secreto del relevo con otro dueño o modo detiene todo antes de tocar nada', () => {
    const revisar = trozo('for f in "$VAPID" "$PROXY_SECRETO"; do', '\n# la carpeta de preparacion:');
    expect(pos('for f in "$VAPID" "$PROXY_SECRETO"; do')).toBeLessThan(pos('\n# ---------- pasos'));
    const con = (modo: number | null) => {
      const dir = mkdtempSync(join(tmpdir(), 'sec-'));
      const VAPID = join(dir, 'v');
      if (modo !== null) {
        writeFileSync(VAPID, 'x');
        chmodSync(VAPID, modo);
      }
      return correr(revisar, { VAPID, PROXY_SECRETO: join(dir, 'p'), USUARIO_RELEVO: userInfo().username }).ya();
    };
    expect(con(null).status).toBe(0);
    expect(con(0o600).status).toBe(0);
    expect(con(0o644).stderr).toContain('No se cambió nada');
  });

  it('volver a correr el instalador arregla un agente que el relevo no conoce, aunque no haya cambios', () => {
    expect(pos('if ! agente_admitido; then CAMBIOS_AGENTE=1; fi')).toBeLessThan(crearCodigo);
    const admitido = (agentes: unknown, dispositivo: unknown = { buzon: 'yo', ed25519: 'PRIVADA' }) => {
      const c = correr('if agente_admitido; then echo SI; else echo NO; fi');
      if (dispositivo !== undefined) writeFileSync(c.r('dispositivo.json'), JSON.stringify(dispositivo));
      if (agentes !== undefined) writeFileSync(c.r('agentes.json'), JSON.stringify(agentes));
      const s = c.ya();
      expect(s.stdout + s.stderr).not.toContain('PRIVADA');
      return s.stdout.trim();
    };
    expect(admitido({ agentes: { yo: { probado: true } } })).toBe('SI');
    expect(admitido({ agentes: { yo: { probado: false } } })).toBe('NO');
    expect(admitido({ agentes: { otro: { probado: true } } })).toBe('NO');
    expect(admitido(undefined)).toBe('NO');
    expect(admitido({ agentes: { yo: { probado: true } } }, null)).toBe('NO');
  });

  it('se comprueba que el agente quedo admitido: hasta 20 s, y si no, avisa y termina con error', () => {
    const espera = trozo('ALTA_BIEN=1', '\n# ---------- la puerta, parte 2');
    expect(espera).toMatch(/seq 1 40\)[\s\S]*sleep 0\.5/);
    const fin = '\necho "BIEN=$ALTA_BIEN"';
    const falta = correr(espera + fin, { CREAR_ALTA: '1' });
    expect(espera.indexOf('if [ "$ALTA_BIEN" -eq 1 ]')).toBeGreaterThan(0);
    writeFileSync(falta.r('alta.codigo'), 'x');
    expect(falta.ya().stdout).toContain('BIEN=0');
    const final = trozo('if [ "$ALTA_BIEN" -ne 1 ]; then', 'if [ "$LISTA_BIEN" -ne 1 ]; then');
    expect(final).toContain('exit 1');
    expect(final).toContain('vuelve a correr este instalador');
  });

  const esperaAlta = trozo('ALTA_BIEN=1', '\n# ---------- la puerta, parte 2') + '\necho "ALTA=$ALTA_BIEN LISTA=$LISTA_BIEN"';
  const conLista = (telefonos: unknown, respaldoTs: number, env: Record<string, string> = {}) => {
    const c = correr(esperaAlta, { CREAR_ALTA: '1', ...env });
    writeFileSync(c.r('dispositivo.json'), JSON.stringify({ buzon: 'yo', ed25519: 'PRIVADA' }));
    if (telefonos !== undefined) writeFileSync(c.r('telefonos.json'), JSON.stringify(telefonos));
    writeFileSync(c.r('agentes.json'), JSON.stringify({ agentes: { yo: { probado: true, respaldoTs } } }));
    const s = c.ya();
    expect(s.status).toBe(0);
    expect(s.stdout + s.stderr).not.toContain('PRIVADA');
    return { ...s, llamadas: existsSync(c.r('llamadas')) ? readFileSync(c.r('llamadas'), 'utf8') : '' };
  };

  it('con telefonos, no da el alta por buena hasta que el relevo tiene la lista; sin telefonos no la espera', () => {
    expect(conLista([{ id: 'a' }], 5).stdout).toContain('ALTA=1 LISTA=1');
    expect(conLista([], 0).stdout).toContain('ALTA=1 LISTA=1');
    expect(conLista(undefined, 0).stdout).toContain('ALTA=1 LISTA=1');
    // tambien en la corrida que no crea codigo: si no, repetir el instalador taparia el fallo
    for (const CREAR_ALTA of ['0', '1']) {
      const s = conLista([{ id: 'a' }], 0, { CREAR_ALTA });
      expect(s.stdout).toContain('ALTA=1 LISTA=0');
      expect(s.stderr).toContain('no recibió la lista de teléfonos');
    }
    const final = trozo('if [ "$LISTA_BIEN" -ne 1 ]; then\n    echo\n', '  if [[ "$APARTADOS" == *buzones.json.malo-* ]]; then\n    echo');
    expect(correr(final, { LISTA_BIEN: '0' }).ya()).toMatchObject({ status: 1, stdout: expect.stringContaining('vuelve a correr este instalador') });
    expect(correr(final, { LISTA_BIEN: '1' }).ya()).toMatchObject({ status: 0, stdout: '' });
  }, 30_000);

  it('anula el codigo que creo si el agente entro sin gastarlo, y ninguno mas', () => {
    // la lista sale de la orden de verdad: si cambia su formato, esto falla
    const dir = mkdtempSync(join(tmpdir(), 'altas-'));
    const orden = (...argv: string[]) => {
      const dicho: string[] = [];
      expect(ejecutarAltas(argv, { dir, ahora: () => Date.now(), decir: (s) => dicho.push(s), error: (s) => dicho.push(s) })).toBe(0);
      return dicho;
    };
    const nota = /^NOTA_ALTA="(.*)"$/m.exec(i)![1]!;
    for (const n of [nota, 'otro servidor', nota]) orden('crear', '--nota', n);
    const { codigos } = JSON.parse(readFileSync(join(dir, 'altas.json'), 'utf8')) as { codigos: Array<{ huella: string }> };
    // el ultimo ya lo gasto el agente
    writeFileSync(join(dir, 'agentes.json'), JSON.stringify({ version: 1, agentes: {}, gastadas: { [codigos[2]!.huella]: Date.now() + 1e6 } }));
    const LISTA = `${orden('lista').join('\n')}\n`;
    expect(LISTA).toContain('ya se usó');
    expect(conLista([], 0, { LISTA }).llamadas).toBe(`anular ${codigos[0]!.huella.slice(0, 8)}\n`);
    expect(conLista([], 0).llamadas).toBe('');
    // sin alta nueva, o sin admitir todavia, no se toca ninguno
    expect(conLista([], 0, { LISTA, CREAR_ALTA: '0' }).llamadas).toBe('');
    const falta = correr(esperaAlta, { CREAR_ALTA: '1', LISTA });
    writeFileSync(falta.r('alta.codigo'), 'x');
    expect(falta.ya().stdout).toContain('ALTA=0 LISTA=1');
    expect(existsSync(falta.r('llamadas'))).toBe(false);
  });

  it('lo que el relevo aparto en una corrida que se corto se avisa en la siguiente', () => {
    const antes = trozo('APARTADOS_ANTES="$(apartados)"', '\n# ---------- pasos');
    const revisar = trozo('APARTADOS="$(LC_ALL=C comm', 'echo "Falta, con root: el include de Apache');
    const c = correr(`${antes}\n${copia}`);
    poner(c.r('santo'), {});
    poner(c.r('santo.nuevo'), { relevo: 'nuevo' });
    writeFileSync(c.r('buzones.json.malo-1'), 'x');
    expect(c.ya().stderr).toBe('');
    expect(readFileSync(c.r('santo.reiniciar-agente'), 'utf8')).toBe('buzones.json.malo-1\n');
    // se corta ahi; mientras tanto el relevo nuevo aparto otro
    writeFileSync(c.r('buzones.json.malo-2'), 'x');
    const otra = spawnSync('/bin/bash', ['-c', `set -euo pipefail\n${trozo('apartados() {', '\n# 0 si el relevo ya tiene a este agente')}\n${antes}\nCAMBIOS_AGENTE=0\n${revisar}`], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOGAR_RELEVO: c.r('.'), PENDIENTE: c.r('santo.reiniciar-agente') }, encoding: 'utf8',
    });
    expect(otra.stderr).toContain('buzones.json.malo-2');
    expect(otra.stderr).not.toContain('malo-1');
    expect(otra.stderr).toContain('cierra y abre la app en cada teléfono');
  });

  it('ningun texto del instalador nombra a una persona ni a un servidor concreto', () => {
    for (const t of [i, leer('santo-agente.service'), leerRelevo('santo-relevo.service'), leerPuerta('santo-puerta.service')]) {
      expect(t).not.toMatch(/\bNeri\b|existe en este servidor/);
    }
  });

  it('desinstalar.sh borra tambien /opt/santo.reiniciar-agente y /opt/santo.anterior', () => {
    expect(leer('desinstalar.sh')).toContain('rm -f -- /opt/santo.reiniciar-agente');
    expect(leer('desinstalar.sh')).toContain('rm -rf -- "$DESTINO.nuevo" "$DESTINO.anterior"');
  });
});

describe('la guia: actualizar, codigos de alta y vuelta atras', () => {
  const l = leer('LEEME.md');
  const seccion = (t: string) => {
    const k = l.indexOf(`\n## ${t}\n`);
    expect(k, t).toBeGreaterThan(0);
    return l.slice(k, l.indexOf('\n## ', k + 4));
  };

  it('la lista de pasos tiene los del instalador, el relevo antes que el agente', () => {
    const pasos = [...l.slice(l.indexOf('   Los pasos:'), l.indexOf('**Qué se reinicia al actualizar.**')).matchAll(/^ {3}(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(pasos).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(l).not.toContain('paso 8');
  });

  // los bloques de la guia se corren tal como se pegan, sin set -e, con sus carpetas cambiadas por unas temporales
  const bloques = (t: string) => [...seccion(t).matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
  function servidor() {
    const dir = mkdtempSync(join(tmpdir(), 'vuelta-'));
    const r = (n: string) => join(dir, n);
    for (const d of ['opt/santo', 'root/santo-antes/opt-santo', 'root/santo-antes/santo-relevo', 'var/lib/santo-relevo', 'var/lib/santo']) mkdirSync(r(d), { recursive: true });
    const escribir = (n: string, t: string) => writeFileSync(r(n), t);
    escribir('opt/santo/v', 'programa nuevo');
    escribir('opt/santo.reiniciar-agente', '');
    escribir('root/santo-antes/opt-santo/v', 'programa viejo');
    escribir('root/santo-antes/santo-relevo/buzones.json', 'datos del respaldo');
    escribir('var/lib/santo-relevo/buzones.json', 'datos nuevos');
    const pegar = (texto: string, SALUD_OK = '1') => {
      const dobles = `
runuser() { shift 3; "$@"; }
systemctl() { echo "$*" >> '${r('servicios')}'; }
curl() { echo "salud" >> '${r('servicios')}'; [ "$SALUD_OK" = 1 ] && printf '{"ok":true}'; }
sleep() { :; }
install() { local a=(); while [ "$#" -gt 0 ]; do case "$1" in -o | -g) shift ;; *) a+=("$1") ;; esac; shift; done; command install "\${a[@]}"; }
`;
      return spawnSync('/bin/bash', ['-c', dobles + texto.replace(/(?<![\w.])\/(opt|root|var\/lib)\//g, `${dir}/$1/`)], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', SALUD_OK }, encoding: 'utf8',
      });
    };
    const ver = (n: string) => (existsSync(r(n)) ? readFileSync(r(n), 'utf8') : null);
    const estado = () => ({ programa: ver('opt/santo/v'), datos: ver('var/lib/santo-relevo/buzones.json') });
    return { r, escribir, pegar, ver, estado };
  }
  const [parar, respaldo, restaurar, arrancar] = bloques('Volver a la versión anterior');
  const NUEVO = { programa: 'programa nuevo', datos: 'datos nuevos' };

  it('la vuelta atras restaura el programa y la copia mas antigua, y deja el agente para el final', () => {
    const t = servidor();
    t.escribir('var/lib/santo-relevo/buzones.json.v1-20270102T030405Z', 'datos viejos');
    t.escribir('var/lib/santo-relevo/buzones.json.v1-20270105T030405Z', 'sin alias');
    const s = t.pegar(`${parar}${restaurar}`);
    expect(s.stderr).toBe('');
    expect(s.stdout).toContain('RELEVO BIEN');
    expect(t.estado()).toEqual({ programa: 'programa viejo', datos: 'datos viejos' });
    expect(t.ver('opt/santo.v2/v')).toBe('programa nuevo');
    expect(t.ver('var/lib/santo-relevo/buzones.json.v2')).toBe('datos nuevos');
    expect(existsSync(t.r('opt/santo.reiniciar-agente'))).toBe(false);
    expect(t.ver('servicios')).toBe('stop santo-agente santo-relevo\nstart santo-relevo\nsalud\n');
    expect(arrancar).toBe('systemctl start santo-agente\n');
  });

  it('sin copia v1 no cambia nada y lo dice; con la del respaldo, sigue', () => {
    const t = servidor();
    const s = t.pegar(`${parar}${restaurar}`);
    expect(s.stdout).toContain('Copia: NO HAY');
    expect(s.stdout).toContain('SE DETUVO');
    expect(t.estado()).toEqual(NUEVO);
    expect(t.ver('servicios')).toBe('stop santo-agente santo-relevo\n');
    expect(t.pegar(`${respaldo}${parar}${restaurar}`).stdout).toContain('RELEVO BIEN');
    expect(t.estado()).toEqual({ programa: 'programa viejo', datos: 'datos del respaldo' });
  });

  it('la vuelta atras se detiene en la primera orden que falla', () => {
    const copia = 'var/lib/santo-relevo/buzones.json.v1-20270102T030405Z';
    // otra terminal (sin la variable), restos de otra vuelta atras, o sin la copia del programa
    const casos: Array<[string, (t: ReturnType<typeof servidor>) => void]> = [
      [restaurar!, () => {}],
      [`${parar}${restaurar}`, (t) => mkdirSync(t.r('opt/santo.v2'))],
      [`${parar}${restaurar}`, (t) => rmSync(t.r('root/santo-antes'), { recursive: true })],
      [`${parar}\nrunuser() { return 1; }\n${restaurar}`, () => {}],
    ];
    for (const [texto, preparar] of casos) {
      const t = servidor();
      t.escribir(copia, 'datos viejos');
      preparar(t);
      expect(t.pegar(texto).stdout).toContain('SE DETUVO');
      expect(t.estado()).toEqual(NUEVO);
      expect(t.ver('servicios') ?? '').not.toContain('start');
    }
    const t = servidor();
    t.escribir(copia, 'datos viejos');
    const s = t.pegar(`${parar}${restaurar}`, '0');
    expect(s.stdout).toContain('SE DETUVO');
    expect(s.stdout).not.toContain('RELEVO BIEN');
  });

  it('si una copia falla a medias, repetir el paso 2 termina bien; tambien si no hay buzones.json', () => {
    const t = servidor();
    t.escribir('var/lib/santo-relevo/buzones.json.v1-20270102T030405Z', 'datos viejos');
    // la copia del programa se corta, como con el disco lleno
    const corte = 'cp() { mkdir -p -- "${!#}"; echo medio > "${!#}/medio"; return 1; }\n';
    expect(t.pegar(`${parar}${corte}${restaurar}`).stdout).toContain('SE DETUVO');
    expect(t.estado()).toEqual(NUEVO);
    expect(existsSync(t.r('opt/santo.vuelta/medio'))).toBe(true);
    rmSync(t.r('var/lib/santo-relevo/buzones.json'));
    const s = t.pegar(`${parar}${restaurar}`);
    expect(s.stderr).toBe('');
    expect(s.stdout).toContain('RELEVO BIEN');
    expect(t.estado()).toEqual({ programa: 'programa viejo', datos: 'datos viejos' });
    expect(existsSync(t.r('opt/santo/medio'))).toBe(false);
  });

  it('antes de actualizar: la copia aparta las v1 de otra vez y no se mete dentro de una que ya existe', () => {
    const hacer = bloques('Antes de actualizar')[0]!;
    const t = servidor();
    t.escribir('var/lib/santo-relevo/buzones.json.v1-20260101T000000Z', 'de otra vez');
    expect(t.pegar(hacer).stdout).toContain('NO SE HIZO LA COPIA');
    expect(existsSync(t.r('root/santo-antes/opt-santo/santo'))).toBe(false);
    rmSync(t.r('root/santo-antes'), { recursive: true });
    expect(t.pegar(hacer).stdout).toBe('Copia lista\n');
    expect(t.ver('root/santo-antes/opt-santo/v')).toBe('programa nuevo');
    expect(t.ver('root/santo-antes/buzones.json.v1-20260101T000000Z')).toBe('de otra vez');
    expect(readdirSync(t.r('var/lib/santo-relevo'))).toEqual(['buzones.json']);
  });

  it('dice como crear, ver y anular un codigo, y que hacer con alta-cerrada', () => {
    const s = seccion('Códigos de alta');
    for (const o of ['crear', 'lista', 'anular <id>']) expect(s).toContain(`runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs ${o}`);
    expect(seccion('Si algo falla')).toContain('alta-cerrada');
    expect(seccion('Si algo falla')).toContain('"v":2');
  });

  it('los bloques se pueden pegar enteros: nada que se trague la linea siguiente ni un <id> junto a otra orden', () => {
    for (const [, b] of l.matchAll(/```bash\n([\s\S]*?)```/g)) {
      const lineas = b!.trim().split('\n').map((x) => x.trim());
      const k = lineas.findIndex((x) => x.startsWith('less '));
      if (k >= 0) expect(k, b).toBe(lineas.length - 1);
      if (/altas\.mjs (anular|quitar-agente) <id>/.test(b!)) expect(lineas.filter((x) => x !== 'cd /'), b).toHaveLength(1);
    }
  });

  it('exige un solo servidor antes de actualizar y dice como quitar los demas, con las ordenes de verdad', () => {
    const s = seccion('Antes de actualizar');
    for (const t of ['«Servidores: 1»', '«Servidores: 0»', 'Sale más de uno']) expect(s).toContain(t);
    for (const o of ['agentes', 'quitar-agente <id>']) expect(s).toContain(`runuser -u santo-relevo -- /usr/bin/node /opt/santo/relevo/bin/altas.mjs ${o}\n`);
    expect(l).not.toContain('PENDIENTE');
    // el paso que la guia nombra existe con ese nombre
    expect(leer('instalar.sh')).toContain('paso "Dar de alta al agente en el relevo');
  });

  it('la orden para contar servidores cuenta bien y no cambia nada', () => {
    const contar = /-- \/usr\/bin\/node -e '\n([\s\S]*?)\n' \/var\/lib\/santo-relevo/.exec(seccion('Antes de actualizar'))![1]!;
    const dir = mkdtempSync(join(tmpdir(), 'guia-'));
    const texto = JSON.stringify({ version: 1, buzones: { mio: { tipo: 'ed25519' }, ajeno: { tipo: 'ed25519' }, tel: { tipo: 'p256' } } });
    writeFileSync(join(dir, 'buzones.json'), texto);
    const r = spawnSync(process.execPath, ['-e', contar, dir], { encoding: 'utf8' });
    expect(r.stdout).toBe('Servidores: 2\n  mio\n  ajeno\nTeléfonos: 1\n');
    expect(readdirSync(dir)).toEqual(['buzones.json']);
    expect(readFileSync(join(dir, 'buzones.json'), 'utf8')).toBe(texto);
  });

  it('dice que hacer con lo que queda: la app abierta, los archivos apartados y los restos en /opt', () => {
    expect(seccion('Después de instalar')).toContain('cierra la app del todo y vuelve a abrirla');
    for (const t of ['/opt/santo.anterior', '/opt/santo.reiniciar-agente']) expect(seccion('Después de instalar')).toContain(t);
    for (const t of ['buzones.json.malo-', 'agentes.json.malo-']) expect(seccion('Si algo falla')).toContain(t);
  });
});
