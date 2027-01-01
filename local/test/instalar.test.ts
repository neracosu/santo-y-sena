import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    // cambiar solo las librerias no reinicia el agente (ni bloquea la boveda)
    const agente = i.slice(i.indexOf('CAMBIOS_AGENTE=1'), i.indexOf('if [ "$CAMBIOS" -eq 0 ]; then'));
    expect(agente).toContain('"$NUEVO/nucleo" "$DESTINO/nucleo"');
    expect(agente).toContain('"$NUEVO/local" "$DESTINO/local"');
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
    // (11 desde que el relevo tiene su secreto del proxy)
    expect(fuera.filter((l) => /^paso "/.test(l)).length).toBe(11);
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
