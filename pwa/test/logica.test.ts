import { describe, expect, it } from 'vitest';
import { b64u, deB64u, sha256 } from '@santo-y-sena/nucleo/primitivas';
import { codificarSolicitud, type Solicitud } from '@santo-y-sena/nucleo/aprobacion-local';
import { bytesFirmados } from '../../relevo/src/auth.js';
import { minutos,
  AVISO_ORIGEN,
  armarControl,
  armarEmparejar,
  armarRespuestaAprobar,
  armarRespuestaRechazar,
  buzonDelAgente,
  bytesControl,
  bytesFirmaRelevo,
  cabeceraFirma,
  infoRelevo,
  leerEnlace,
  clasificarPegado,
  clasificarTexto,
  leerEstado,
  leerMensajeEntrante,
  textoQuien,
  venceEn,
  textoSolicitud,
  vigencia,
} from '../src/logica.js';

const llenar = (n: number, v: number) => new Uint8Array(n).fill(v);
const idS = llenar(16, 1);
const pkA = llenar(32, 2);
const sec = llenar(32, 3);
const frag = `p=${b64u(idS)}.${b64u(pkA)}.${b64u(sec)}`;

describe('leerEnlace', () => {
  it('lee el enlace completo y solo el fragmento', () => {
    for (const e of [`https://app.santoysena.app/app/#${frag}`, `#${frag}`]) {
      const r = leerEnlace(e);
      expect(r.idSesion).toEqual(idS);
      expect(r.pkAgente).toEqual(pkA);
      expect(r.secreto).toEqual(sec);
    }
  });

  it('rechaza toda desviacion con «Enlace inválido»', () => {
    const [a, b, c] = frag.slice(2).split('.') as [string, string, string];
    const malos = [
      frag, // sin #
      `#${frag}#`,
      `##${frag}`,
      `#q=${a}.${b}.${c}`,
      `#P=${a}.${b}.${c}`,
      `#p=${a}.${b}`,
      `#p=${a}.${b}.${c}.`,
      `#p=${a}.${b}.${c}.x`,
      `#p=${a}A.${b}.${c}`,
      `#p=${a.slice(1)}.${b}.${c}`,
      `#p=${a}.${b.slice(1)}.${c}`,
      `#p=${a}.${b}.${c}A`,
      `#p=${a.slice(0, 21)}R.${b}.${c}`, // bits sobrantes: no canonico
      `#p=${a.slice(0, 21)}=.${b}.${c}`,
      `#p=${a.slice(0, 21)}+.${b}.${c}`,
      `#p=${a}.${b}.${c} `,
      `# p=${a}.${b}.${c}`,
      '',
      '#',
      '#p=',
    ];
    for (const m of malos) expect(() => leerEnlace(m), m).toThrow('Enlace inválido');
  });
});

const sol = (tipo: Solicitud['tipo'], detalle: object, quien = 'mcp@vps1'): Solicitud => ({
  id: llenar(16, 9),
  tipo,
  detalle: JSON.stringify(detalle),
  quien,
  pkEfimera: tipo === 'desbloquear' ? llenar(32, 7) : new Uint8Array(0),
  creada: 1_800_000_000_000,
  vence: 1_800_000_300_000,
});

describe('textos de las solicitudes', () => {
  it('los tipos de la puerta con un detalle que no es el suyo dicen que no se entienden (y no se aprueban)', () => {
    for (const t of ['persona', 'sistema', 'jornada', 'ruta-web'] as const) {
      expect(textoSolicitud(sol(t, { nombre: 'x' }))).toEqual({ titulo: 'Solicitud que este teléfono no entiende', lineas: [], entendida: false });
    }
  });

  it('textoSolicitud: politica, tope y uso', () => {
    const antes = { tope: 10 };
    const despues = { horario: { dias: [1, 2, 3, 4, 5], desde: '08:00', hasta: '18:00' }, tope: 30 };
    expect(textoSolicitud(sol('politica', { alias: 'prod-db', antes, despues }))).toEqual({
      titulo: 'Cambiar cuándo se pide permiso para «prod-db»',
      lineas: [
        ['Queda', 'lunes a viernes, de 08:00 a 18:00, hora del servidor · hasta 30 usos por hora'],
        ['Antes', 'hasta 10 usos por hora'],
      ],
      entendida: true,
    });
    expect(textoSolicitud(sol('politica', { alias: 'a', antes: {}, despues: { tope: 0 } }))).toEqual({ titulo: 'Solicitud que este teléfono no entiende', lineas: [], entendida: false });
    expect(textoSolicitud(sol('politica', { alias: 'a', antes: {} })).entendida).toBe(false);
    expect(textoSolicitud(sol('tope', { alias: 'prod-db', tipo: 'mysql', destino: 'u@localhost', tope: 30, usos: 30 }))).toEqual({
      titulo: '«prod-db» pasó de su tope (mysql · u@localhost)',
      lineas: [
        ['Tope', '30 usos por hora'],
        ['Lleva', '30 en la última hora'],
        ['Al aprobar', 'se permiten otros 30'],
      ],
      entendida: true,
    });
    expect(textoSolicitud(sol('tope', { alias: 'a', tipo: 'mysql', destino: 'd', tope: 30 })).entendida).toBe(false);
    expect(textoSolicitud(sol('uso', { alias: 'prod-db', tipo: 'mysql', destino: 'u@localhost' }))).toEqual({
      titulo: 'Usar «prod-db» (mysql · u@localhost)',
      lineas: [['Vale para', 'solo este uso']],
      entendida: true,
    });
    for (const m of [{ tope: 1001, usos: 1 }, { tope: 0, usos: 0 }, { tope: -3, usos: 1 }, { tope: 2.5, usos: 1 }, { tope: 5, usos: -1 }, { tope: 5, usos: 1.5 }, { tope: 5000000, usos: 1 }]) {
      expect(textoSolicitud(sol('tope', { alias: 'a', tipo: 't', destino: 'd', ...m })).entendida).toBe(false);
    }
    expect(textoSolicitud(sol('tope', { alias: 'a', tipo: 't', destino: 'd', tope: 1000, usos: 0 })).entendida).toBe(true);
    expect(textoSolicitud(sol('uso', { alias: 'a', tipo: 'mysql' })).entendida).toBe(false);
    // caracteres de control en el alias: salen neutralizados
    const t = textoSolicitud(sol('uso', { alias: 'a\u202Eb', tipo: 'mysql', destino: 'd' }));
    expect(t.titulo).not.toContain('\u202E');
    expect(t.titulo).toContain('\uFFFD');
    expect(textoSolicitud(sol('tope', { alias: 'a\u202Eb', tipo: 't', destino: 'd', tope: 1, usos: 1 })).titulo).toContain('\uFFFD');
    expect(textoSolicitud(sol('politica', { alias: 'a\u202Eb', antes: {}, despues: { tope: 1 } })).titulo).toContain('\uFFFD');
  });

  it('cada tipo tiene su frase', () => {
    expect(textoSolicitud(sol('desbloquear', {})).titulo).toBe('Abrir la bóveda');
    expect(textoSolicitud(sol('desbloquear', { alias: 'prod-db' })).titulo).toBe('Abrir la bóveda y permitir usar «prod-db»');
    expect(textoSolicitud(sol('permiso', { alias: 'prod-db', tipo: 'mysql', destino: 'micuenta_x@localhost' })).titulo).toBe(
      'Usar «prod-db» (mysql · micuenta_x@localhost)',
    );
    expect(textoSolicitud(sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'micuenta_x@localhost' })).titulo).toBe('Guardar «x»');
    expect(textoSolicitud(sol('agregar', { alias: 'x', tipo: 'mysql', destino: 'micuenta_x@localhost' })).nota).toBeUndefined();
    // Ruling 50: reemplazar una credencial web sin uso se dice antes de la huella
    expect(textoSolicitud(sol('agregar', { alias: 'web-x', tipo: 'web', destino: 'https://x.test/', reemplaza: true })).nota).toBe(
      'Ya había una clave con ese nombre que ningún sistema usa: al aprobar, se reemplaza por esta.',
    );
    expect(textoSolicitud(sol('sistema', { accion: 'quitar', id: 'tienda', nombre: 'Tienda' })).nota).toContain('Su clave guardada también se borra si ningún otro sistema la usa.');
    expect(
      textoSolicitud(sol('generar', { admin: 'cpanel', usuario: 'micuenta_y', base: 'micuenta_z', permisos: 'SELECT' })).titulo,
    ).toBe('Crear el usuario MySQL «micuenta_y» con SELECT en «micuenta_z»');
    expect(
      textoSolicitud(
        sol('generar', { admin: 'cpanel', usuario: 'micuenta_y', base: 'micuenta_z', permisos: 'SELECT, INSERT, UPDATE, DELETE' }),
      ).titulo,
    ).toBe('Crear el usuario MySQL «micuenta_y» con SELECT, INSERT, UPDATE, DELETE en «micuenta_z»');
  });

  it('un detalle con campos raros no rompe la frase', () => {
    expect(textoSolicitud(sol('permiso', { alias: 5 })).titulo).toBe('Usar «(sin dato)» ((sin dato) · (sin dato))');
  });

  it('neutraliza marcas de direccion y caracteres de control en lo que muestra', () => {
    // un alias con U+202E (RLO) daria vuelta el resto del texto en pantalla
    const t = textoSolicitud(sol('permiso', { alias: 'prod\u202Etxt.exe', tipo: 'mysql\u0007', destino: 'a\u2066b\u0085c\u0000d' }));
    expect(t.titulo).toBe('Usar «prod\uFFFDtxt.exe» (mysql\uFFFD · a\uFFFDb\uFFFDc\uFFFDd)');
    const g = textoSolicitud(sol('generar', { admin: 'cp\u2069', usuario: 'u\u202A', base: 'b\u001B[31m', permisos: 'SELECT' }));
    expect(g.titulo).toBe('Crear el usuario MySQL «u\uFFFD» con SELECT en «b\uFFFD[31m»');
    expect(g.lineas).toEqual([['Con la clave de cPanel', 'cp\uFFFD']]);
    expect(textoSolicitud(sol('desbloquear', { alias: 'x\u202Dy' })).titulo).toBe('Abrir la bóveda y permitir usar «x\uFFFDy»');
    expect(textoSolicitud(sol('agregar', { alias: 'x', tipo: 'ssh', destino: 'd\u202Bz\u007F' })).lineas).toEqual([
      ['Tipo', 'ssh'],
      ['Destino', 'd\uFFFDz\uFFFD'],
    ]);
    expect(textoQuien('mcp@vps\u202E1')).toBe('Dice ser la IA (vps\uFFFD1)');
    expect(textoQuien('otro\u2067')).toBe('Dice ser «otro\uFFFD»');
    // invisibles de ancho cero, BOM y separadores de linea y parrafo
    expect(textoSolicitud(sol('desbloquear', { alias: 'a\u200Bb\u200Cc\u200Dd\uFEFFe\u2028f\u2029g' })).titulo).toBe(
      'Abrir la bóveda y permitir usar «a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf\uFFFDg»',
    );
    // lo normal no cambia
    expect(textoSolicitud(sol('permiso', { alias: 'ñandú-1', tipo: 'http', destino: 'https://x.test/v1' })).titulo).toBe(
      'Usar «ñandú-1» (http · https://x.test/v1)',
    );
  });

  it('quien lo pide', () => {
    // lo declara quien pide: no se muestra como un hecho
    expect(textoQuien('mcp@vps1')).toBe('Dice ser la IA (vps1)');
    expect(textoQuien('cli@vps1')).toBe('Dice ser tu servidor (vps1)');
    expect(textoQuien('cli@oficina')).toBe('Dice ser tu servidor (oficina)');
    expect(textoQuien('mcp@oficina')).toBe('Dice ser la IA (oficina)');
    expect(textoQuien('panel@Tel de Neri')).toBe('Dice ser tu teléfono, desde «Mi negocio» (Tel de Neri)');
    expect(textoQuien('puerta@vps\u202E1')).toBe('Dice ser la entrada de tu negocio (vps\uFFFD1)');
    expect(textoQuien('otro')).toBe('Dice ser «otro»');
    expect(AVISO_ORIGEN).toBe('Esto lo dice quien pide: el teléfono no puede comprobarlo.');
  });

  it('una solicitud vencida no se deja aprobar', () => {
    const s = sol('permiso', { alias: 'a', tipo: 'mysql', destino: 'd' });
    expect(vigencia(s, s.vence)).toEqual({ viva: true, restanteMs: 0 });
    expect(vigencia(s, s.creada + 1000)).toEqual({ viva: true, restanteMs: 299_000 });
    expect(vigencia(s, s.vence + 1)).toEqual({ viva: false });
  });

  it('uso y ruta-web vencen al minuto, como en el servidor; las demas, cuando dicen', () => {
    for (const t of ['uso', 'ruta-web'] as const) {
      const s = sol(t, {});
      expect(venceEn(s)).toBe(s.creada + 60_000);
      expect(vigencia(s, s.creada + 60_000)).toEqual({ viva: true, restanteMs: 0 });
      expect(vigencia(s, s.creada + 60_001)).toEqual({ viva: false });
    }
    for (const t of ['desbloquear', 'permiso', 'tope', 'agregar', 'generar', 'politica', 'persona', 'sistema', 'jornada'] as const) {
      const s = sol(t, {});
      expect(venceEn(s)).toBe(s.vence);
    }
  });
});

describe('mensajes al agente: JSON exacto (spec 11.4, 11.6, 11.8)', () => {
  const id = llenar(16, 9);
  const asercion = { credId: llenar(3, 1), authenticatorData: llenar(37, 2), clientDataJSON: llenar(5, 3), firma: llenar(70, 4) };

  it('aprobar sin ktel', () => {
    expect(armarRespuestaAprobar({ id, asercion })).toBe(
      `{"t":"respuesta","id":"${b64u(id)}","decision":"aprobar","asercion":{"credId":"${b64u(asercion.credId)}","authenticatorData":"${b64u(asercion.authenticatorData)}","clientDataJSON":"${b64u(asercion.clientDataJSON)}","firma":"${b64u(asercion.firma)}"}}`,
    );
  });

  it('aprobar con ktel', () => {
    const ktel = { enc: llenar(32, 5), ct: llenar(48, 6) };
    expect(armarRespuestaAprobar({ id, asercion, ktel })).toBe(
      `{"t":"respuesta","id":"${b64u(id)}","decision":"aprobar","asercion":{"credId":"${b64u(asercion.credId)}","authenticatorData":"${b64u(asercion.authenticatorData)}","clientDataJSON":"${b64u(asercion.clientDataJSON)}","firma":"${b64u(asercion.firma)}"},"ktel":{"enc":"${b64u(ktel.enc)}","ct":"${b64u(ktel.ct)}"}}`,
    );
  });

  it('rechazar', () => {
    const f = llenar(64, 8);
    expect(armarRespuestaRechazar({ id, firmaLectura: f })).toBe(
      `{"t":"respuesta","id":"${b64u(id)}","decision":"rechazar","firmaLectura":"${b64u(f)}"}`,
    );
    expect(() => armarRespuestaRechazar({ id, firmaLectura: llenar(63, 8) })).toThrow();
  });

  it('emparejar', () => {
    const p = {
      idSesion: idS,
      spki: llenar(91, 1),
      credId: llenar(20, 2),
      pkLecturaX25519: llenar(32, 3),
      pkLecturaP256: llenar(65, 4),
      pkEntregaX25519: llenar(32, 5),
      buzonTel: 'buzonTel1',
      mac: llenar(32, 6),
    };
    expect(armarEmparejar(p)).toBe(
      `{"t":"emparejar","sesion":"${b64u(idS)}","spki":"${b64u(p.spki)}","credId":"${b64u(p.credId)}","pkLecturaX25519":"${b64u(p.pkLecturaX25519)}","pkLecturaP256":"${b64u(p.pkLecturaP256)}","pkEntregaX25519":"${b64u(p.pkEntregaX25519)}","buzonTel":"buzonTel1","mac":"${b64u(p.mac)}"}`,
    );
  });

  it('bloquear y revocar: bytes firmados y JSON', () => {
    const ts = 1_800_000_000_123;
    const et = new TextEncoder().encode('SyS v1 relevo');
    const tsB = Uint8Array.of(0, 0, 0x01, 0xa3, 0x18, 0x5c, 0x50, 0x7b);
    expect(new DataView(tsB.buffer).getBigUint64(0)).toBe(BigInt(ts));
    expect(bytesControl('bloquear', '', ts)).toEqual(
      Uint8Array.from([...et, ...tsB, 0, 8, ...new TextEncoder().encode('bloquear'), 0, 0]),
    );
    expect(bytesControl('revocar', 'prod-db', ts)).toEqual(
      Uint8Array.from([...et, ...tsB, 0, 7, ...new TextEncoder().encode('revocar'), 0, 7, ...new TextEncoder().encode('prod-db')]),
    );
    const f = llenar(64, 1);
    expect(armarControl('bloquear', '', ts, f)).toBe(`{"t":"bloquear","ts":${ts},"firmaLectura":"${b64u(f)}"}`);
    expect(armarControl('revocar', 'prod-db', ts, f)).toBe(`{"t":"revocar","alias":"prod-db","ts":${ts},"firmaLectura":"${b64u(f)}"}`);
  });
});

describe('relevo', () => {
  it('los bytes que se firman son los del relevo', () => {
    const cuerpo = new TextEncoder().encode('{"a":1}');
    expect(bytesFirmaRelevo('PUT', '/api/buzon/x/push', 1_800_000_000_000, cuerpo)).toEqual(
      bytesFirmados('PUT', '/api/buzon/x/push', 1_800_000_000_000, cuerpo),
    );
    expect(bytesFirmaRelevo('GET', '/api/buzon/x/mensajes', 5, new Uint8Array(0))).toEqual(
      bytesFirmados('GET', '/api/buzon/x/mensajes', 5, new Uint8Array(0)),
    );
  });

  it('cabecera x-santo-firma', () => {
    expect(cabeceraFirma(1_800_000_000_000, llenar(64, 0))).toBe(`1800000000000.${'A'.repeat(86)}`);
  });

  it('info de HPKE por tipo', () => {
    const t = (s: string) => new TextEncoder().encode(s);
    expect(infoRelevo('solicitud')).toEqual(t('SyS v1 relevosolicitud'));
    expect(infoRelevo('ktel', idS)).toEqual(Uint8Array.from([...t('SyS v1 relevoktel'), ...idS]));
  });

  it('el buzon del agente sale de pkAgente', () => {
    expect(buzonDelAgente(pkA)).toBe(b64u(pkA));
  });
});

describe('mensajes que llegan al telefono', () => {
  const e = b64u(llenar(32, 1));
  const c = b64u(llenar(40, 2));
  it('acepta las formas de 11.8', () => {
    expect(leerMensajeEntrante({ t: 'solicitud', enc: e, ct: c })).toEqual({ t: 'solicitud', enc: deB64u(e), ct: deB64u(c) });
    expect(leerMensajeEntrante({ t: 'estado', enc: e, ct: c })).toEqual({ t: 'estado', enc: deB64u(e), ct: deB64u(c) });
    expect(leerMensajeEntrante({ t: 'ktel', sesion: b64u(idS), idTel: 'abcdefghijk', enc: e, ct: c })).toEqual({
      t: 'ktel',
      sesion: idS,
      idTel: 'abcdefghijk',
      enc: deB64u(e),
      ct: deB64u(c),
    });
    expect(leerMensajeEntrante({ t: 'generada', id: b64u(idS), enc: e, ct: c })).toEqual({
      t: 'generada',
      id: idS,
      enc: deB64u(e),
      ct: deB64u(c),
    });
    expect(leerMensajeEntrante({ t: 'resuelta', id: b64u(idS) })).toEqual({ t: 'resuelta', id: idS });
  });

  it('descarta lo que no tiene forma', () => {
    for (const m of [
      null,
      'texto',
      {},
      { t: 'solicitud', enc: e },
      { t: 'solicitud', enc: e, ct: 'no b64u!' },
      { t: 'solicitud', enc: b64u(llenar(31, 1)), ct: c },
      { t: 'resuelta', id: b64u(llenar(15, 1)) },
      { t: 'ktel', sesion: b64u(llenar(15, 1)), idTel: 'abcdefghijk', enc: e, ct: c },
      { t: 'ktel', sesion: b64u(idS), idTel: 'a b', enc: e, ct: c },
      { t: 'bloquear', enc: e, ct: c },
      { t: 'otro', enc: e, ct: c },
    ]) {
      expect(leerMensajeEntrante(m)).toBeNull();
    }
  });

  it('estado: texto plano exacto de 11.8', () => {
    expect(leerEstado('{"t":"estado","desbloqueada":true,"permisos":[{"alias":"a","vence":"2026-12-17T08:00:00.000Z"},{"alias":"b","vence":null}]}')).toEqual({
      desbloqueada: true,
      permisos: [
        { alias: 'a', vence: '2026-12-17T08:00:00.000Z' },
        { alias: 'b', vence: null },
      ],
    });
    expect(leerEstado('{"t":"solicitud","desbloqueada":true,"permisos":[]}')).toBeNull();
    expect(leerEstado('{"t":"estado","desbloqueada":"si","permisos":[]}')).toBeNull();
    expect(leerEstado('{"t":"estado","desbloqueada":false,"permisos":[{"alias":1,"vence":null}]}')).toBeNull();
    expect(leerEstado('no json')).toBeNull();
  });
});

describe('ida y vuelta con la solicitud canonica de nucleo', () => {
  it('el challenge es el de nucleo', async () => {
    const { retoDeCanonica } = await import('@santo-y-sena/nucleo/aprobacion-local');
    const c = codificarSolicitud(sol('permiso', { alias: 'a', tipo: 'mysql', destino: 'd' }));
    expect(retoDeCanonica(c)).toEqual(sha256(new TextEncoder().encode('SyS v1 aprobar-local'), c));
  });
});

describe('texto del aviso push (sw)', () => {
  it('una solicitud dice «Hay algo que aprobar»; una clave nueva, su propio texto', async () => {
    const { textoAviso } = await import('../src/aviso.js');
    expect(textoAviso('{"t":"hay-algo"}')).toBe('Hay algo que aprobar');
    expect(textoAviso('{"t":"generada"}')).toBe('Llegó una clave nueva');
    // cualquier otra cosa (o nada) se toma como solicitud
    for (const x of [null, '', 'roto', '{"t":"otro"}', '[]', 'null']) expect(textoAviso(x)).toBe('Hay algo que aprobar');
  });
});

describe('minutos', () => {
  it('redondea hacia arriba y no baja de «menos de 1 minuto»', () => {
    expect(minutos(1)).toBe('menos de 1 minuto');
    expect(minutos(60_000)).toBe('menos de 1 minuto');
    expect(minutos(60_001)).toBe('2 minutos');
  });
});

describe('clasificarTexto (el enlace de la barra o pegado)', () => {
  const p = (n: number, b: number) => b64u(new Uint8Array(n).fill(b));
  const frag = `#p=${p(16, 1)}.${p(32, 2)}.${p(32, 3)}`;

  it('acepta el enlace entero o solo el fragmento, con espacios y saltos alrededor', () => {
    for (const t of [frag, `https://ejemplo.test/app/${frag}`, `  \n https://ejemplo.test/app/${frag} \r\n `]) {
      expect(clasificarTexto(t), t).toEqual({ tipo: 'emparejar', enlace: leerEnlace(frag) });
    }
  });

  it('lo demas es invalido', () => {
    for (const t of ['', '   ', 'hola', 'https://ejemplo.test/app/', frag.slice(1), frag.slice(0, -1), `${frag}#x`, `${frag} mas`, frag.replace('.', '.\n')]) {
      expect(clasificarTexto(t), JSON.stringify(t)).toEqual({ tipo: 'invalido' });
    }
  });
});

describe('clasificarPegado (solo lo que se pega)', () => {
  const ORIGEN_APP = 'https://app.ejemplo.test';
  const p = (n: number, b: number) => b64u(new Uint8Array(n).fill(b));
  const frag = `#p=${p(16, 1)}.${p(32, 2)}.${p(32, 3)}`;

  it('acepta el fragmento suelto o el enlace completo de la propia app', () => {
    for (const t of [frag, `${ORIGEN_APP}/app/${frag}`, `  \n${ORIGEN_APP}/app/${frag} \r\n`]) {
      expect(clasificarPegado(t, ORIGEN_APP), t).toEqual({ tipo: 'emparejar', enlace: leerEnlace(frag) });
    }
  });

  it.each([
    ['otro sitio', `https://otro.ejemplo.test/app/${frag}`],
    ['un dominio que empieza igual', `${ORIGEN_APP}.otro.test/app/${frag}`],
    ['otro puerto', `${ORIGEN_APP}:8443/app/${frag}`],
    ['sin https', `http://app.ejemplo.test/app/${frag}`],
    ['el dominio puesto como usuario', `${ORIGEN_APP}@otro.test/${frag}`],
    ['un blob del mismo origen', `blob:${ORIGEN_APP}/${frag}`],
    ['texto delante', `hola${frag}`],
    ['texto delante del enlace', `Abre ${ORIGEN_APP}/app/${frag}`],
    ['espacios dentro', `${ORIGEN_APP}/app/ mira ${frag}`],
    ['incompleto', `${ORIGEN_APP}/app/${frag.slice(0, -1)}`],
    ['sin fragmento', `${ORIGEN_APP}/app/`],
    ['vacio', '  '],
  ])('no sirve: %s', (_n, t) => {
    expect(clasificarPegado(t, ORIGEN_APP)).toEqual({ tipo: 'invalido' });
  });

  it('no sirve: un enlace de otra clase, aunque sea bueno', () => {
    const entrada = `#e=${p(16, 4)}`;
    expect(clasificarTexto(entrada).tipo).toBe('entrada');
    const miembro = `#m=${p(16, 1)}.${p(32, 2)}.${p(32, 3)}.puerta.test`;
    expect(clasificarTexto(miembro).tipo).toBe('miembro');
    for (const t of [entrada, miembro, `${ORIGEN_APP}/app/${entrada}`, `${ORIGEN_APP}/app/${miembro}`]) {
      expect(clasificarPegado(t, ORIGEN_APP), t).toEqual({ tipo: 'invalido' });
    }
  });
});
