// Pantallas de los enlaces (quien envia, en la app; quien recibe, en /i/<id>) sobre el DOM de mentira, y el texto del aviso push.
import { describe, expect, it, vi } from 'vitest';
import { etiquetaAviso, textoAviso } from '../src/aviso.js';
import type { EnlaceVisto } from '../src/enlaces.js';
import * as E from '../src/pantallas-enlaces.js';
import { pantallaReceptor } from '../src/pantallas-recibir.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

function conDom(f: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    vi.stubGlobal('document', documentoFalso);
    try {
      await f();
    } finally {
      vi.unstubAllGlobals();
    }
  };
}
const ena = (e: unknown) => e as Elemento;
const AHORA = 1_800_000_000_000;
const enlace = (x: Partial<EnlaceVisto> = {}): EnlaceVisto => ({
  id: 'AAAAAAAAAAAAAAAAAAAAAA', nota: 'para Santiago', creada: AHORA / 1000 - 60, vence: AHORA / 1000 + 3600, estado: 'abierta', texto: 'Nadie lo ha abierto',
  fallos: 0, viva: true, respaldos: 0, porRespaldo: false, ...x,
});
const pendiente = (lista: boolean, filtrada = false): EnlaceVisto =>
  enlace({ estado: filtrada ? 'filtrada' : 'pendiente', texto: 'Alguien lo abrió: falta tu aprobación', solicitud: { navegador: 'Chrome en Android', desde: AHORA - 5000, lista, filtrada } });

describe('aviso push de los enlaces', () => {
  it('{"t":"enlace"} dice «Alguien abrió tu enlace» y no pisa a los otros avisos', () => {
    expect(textoAviso('{"t":"enlace"}')).toBe('Alguien abrió tu enlace');
    expect(etiquetaAviso('{"t":"enlace"}')).toBe('santo-enlace');
    expect(textoAviso('{"t":"hay-algo"}')).toBe('Hay algo que aprobar');
    expect(etiquetaAviso('{"t":"hay-algo"}')).toBe('santo-aprobar');
  });
});

describe('E: la entrada en la portada', () => {
  it('siempre ofrece «Enviar una clave»; con enlaces, tambien verlos y el aviso de que alguien abrio uno', conDom(async () => {
    const idas: string[] = [];
    const o = { alEnviar: () => void idas.push('enviar'), alVer: () => void idas.push('ver') };
    const vacia = ena(E.seccionEnviar({ enlaces: [], ...o }));
    expect(botonCon(vacia, 'Enviar una clave')).toBeDefined();
    expect(botonCon(vacia, 'Mis enlaces (0)')).toBeUndefined();
    expect(vacia.textContent).not.toContain('Alguien abrió tu enlace');
    await botonCon(vacia, 'Enviar una clave')!.click();

    const con = ena(E.seccionEnviar({ enlaces: [enlace(), pendiente(true)], ...o }));
    expect(con.textContent).toContain('Alguien abrió tu enlace');
    await botonCon(con, 'Mis enlaces (2)')!.click();
    expect(idas).toEqual(['enviar', 'ver']);
  }));
});

describe('E: crear', () => {
  it('manda el secreto, la nota y la vigencia (72 h por omision) y vacia el campo del secreto', conDom(async () => {
    const enviados: unknown[] = [];
    const p = ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), alVolver: () => undefined }));
    const secreto = conClase(p, 'campo-secreto');
    const nota = conClase(p, 'campo-nota');
    const vigencia = conClase(p, 'campo-vigencia');
    expect(vigencia.value).toBe('72h');
    expect(todos(vigencia).filter((x) => x.tag === 'option').map((x) => [x.attrs.value, x.textContent])).toEqual([['24h', '24 horas'], ['72h', '3 días'], ['7d', '7 días']]);
    expect(p.textContent).toContain('Si borras los datos de este navegador pierdes tus enlaces pendientes.');
    secreto.value = 'clave-123';
    nota.value = 'para Santiago';
    vigencia.value = '7d';
    await botonCon(p, 'Crear el enlace')!.click();
    expect(enviados).toEqual([{ secreto: 'clave-123', nota: 'para Santiago', vigencia: '7d', respaldos: [] }]);
    expect(secreto.value).toBe('');
    // el secreto nunca queda en un atributo
    expect(JSON.stringify(todos(p).map((x) => x.attrs))).not.toContain('clave-123');
  }));

  it('si crear falla, el motivo se muestra y lo escrito no se pierde', conDom(async () => {
    const p = ena(E.pantallaCrearEnlace({ alCrear: async () => { throw new Error('El secreto no puede estar vacío.'); }, alVolver: () => undefined }));
    conClase(p, 'campo-secreto').value = 'x';
    await botonCon(p, 'Crear el enlace')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alert')!.textContent).toBe('El secreto no puede estar vacío.');
    expect(conClase(p, 'campo-secreto').value).toBe('x');
  }));
});

describe('E: enlace creado', () => {
  it('muestra el enlace con Compartir (si el navegador sabe) y Copiar, y el texto fijo', conDom(async () => {
    const usados: string[] = [];
    const url = 'https://app.example/i/AAAAAAAAAAAAAAAAAAAAAA#k.h';
    const p = ena(E.pantallaEnlaceCreado({
      enlace: url, vence: AHORA / 1000 + 3600,
      alCompartir: async (x) => void usados.push(`compartir ${x}`), alCopiar: async (x) => void usados.push(`copiar ${x}`), alListo: () => void usados.push('listo'),
    }));
    expect(conClase(p, 'enlace-creado').textContent).toBe(url);
    expect(p.textContent).toContain('Mándale el enlace. Cuando lo abra te va a aparecer aquí: llámalo y escribe el código que te dicte.');
    await botonCon(p, 'Compartir')!.click();
    await botonCon(p, 'Copiar')!.click();
    expect(botonCon(p, 'Copiado')).toBeDefined();
    await botonCon(p, 'Ir a mis enlaces')!.click();
    expect(usados).toEqual([`compartir ${url}`, `copiar ${url}`, 'listo']);
    const sin = ena(E.pantallaEnlaceCreado({ enlace: url, vence: 0, alCompartir: null, alCopiar: async () => undefined, alListo: () => undefined }));
    expect(botonCon(sin, 'Compartir')).toBeUndefined();
  }));
});

describe('E: la lista', () => {
  it('cada enlace con su estado en palabras; los vivos se cancelan, los terminados se quitan', conDom(async () => {
    const hechos: string[] = [];
    const lista = [
      pendiente(true),
      enlace({ id: 'BBBBBBBBBBBBBBBBBBBBBB', nota: '', fallos: 2 }),
      enlace({ id: 'CCCCCCCCCCCCCCCCCCCCCC', estado: 'usada', texto: 'Abierto y borrado del servidor', viva: false }),
    ];
    const p = ena(E.pantallaEnlaces({
      enlaces: lista, avisos: true,
      alAbrir: (id) => void hechos.push(`abrir ${id}`), alCancelar: async (id) => void hechos.push(`cancelar ${id}`), alQuitar: async (id) => void hechos.push(`quitar ${id}`),
      alCrear: () => void hechos.push('crear'), alAvisos: async () => void hechos.push('avisos'), alVolver: () => void hechos.push('volver'),
    }));
    const filas = todos(p).filter((x) => (x.attrs.class ?? '').split(' ').includes('enlace'));
    expect(filas).toHaveLength(3);
    expect(filas[0]!.textContent).toContain('para Santiago');
    expect(filas[0]!.textContent).toContain('Alguien lo abrió: falta tu aprobación');
    expect(filas[1]!.textContent).toContain('Sin nota');
    expect(filas[1]!.textContent).toContain('Nadie lo ha abierto');
    expect(filas[1]!.textContent).toContain('2 de 5 intentos fallidos');
    expect(filas[2]!.textContent).toContain('Abierto y borrado del servidor');
    await botonCon(filas[0]!, 'Revisar y aprobar')!.click();
    expect(botonCon(filas[1]!, 'Revisar y aprobar')).toBeUndefined();
    await botonCon(filas[1]!, 'Cancelar')!.click();
    expect(botonCon(filas[2]!, 'Cancelar')).toBeUndefined();
    await botonCon(filas[2]!, 'Quitar de la lista')!.click();
    await botonCon(p, 'Enviar otra clave')!.click();
    await botonCon(p, 'Activar avisos')!.click();
    expect(hechos).toEqual(['abrir AAAAAAAAAAAAAAAAAAAAAA', 'cancelar BBBBBBBBBBBBBBBBBBBBBB', 'quitar CCCCCCCCCCCCCCCCCCCCCC', 'crear', 'avisos']);
    const vacia = ena(E.pantallaEnlaces({
      enlaces: [], avisos: false, alAbrir: () => undefined, alCancelar: async () => undefined, alQuitar: async () => undefined, alCrear: () => undefined,
      alAvisos: async () => undefined, alVolver: () => undefined,
    }));
    expect(vacia.textContent).toContain('Todavía no has enviado ninguna clave.');
    expect(botonCon(vacia, 'Activar avisos')).toBeUndefined();
  }));
});

describe('E: aprobar', () => {
  const acciones = (hechos: string[]) => ({
    alAprobar: async (c: string) => void hechos.push(`aprobar ${c}`), alRechazar: async () => void hechos.push('rechazar'),
    alDescartar: async () => void hechos.push('descartar'), alCancelar: async () => void hechos.push('cancelar'), alVolver: () => void hechos.push('volver'),
  });

  it('navegador segun el servidor, la advertencia de la llamada, el campo del codigo, Aprobar y Rechazar', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones(hechos) }));
    expect(p.textContent).toContain('Navegador (según el servidor)');
    expect(p.textContent).toContain('Chrome en Android');
    expect(p.textContent).toContain('El código prueba qué aparato abrió el enlace. Pídelo por llamada, no por el mismo chat donde mandaste el enlace.');
    expect(p.textContent).not.toContain('Puede que el enlace se haya filtrado');
    const campo = conClase(p, 'campo-codigo');
    expect(campo.attrs.inputmode).toBe('numeric');
    campo.value = '0042';
    await botonCon(p, 'Aprobar')!.click();
    await botonCon(p, 'Rechazar')!.click();
    expect(hechos).toEqual(['aprobar 0042', 'rechazar']);
    expect(botonCon(p, 'Descartar esta solicitud')).toBeUndefined();
  }));

  it('sin la revelacion todavia no hay campo ni Aprobar, pero si Rechazar', conDom(() => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(false), ...acciones([]) }));
    expect(buscar(p, (x) => (x.attrs.class ?? '').includes('campo-codigo'))).toBeUndefined();
    expect(botonCon(p, 'Aprobar')).toBeUndefined();
    expect(botonCon(p, 'Rechazar')).toBeDefined();
    expect(p.textContent).toContain('Esperando al navegador de la otra persona…');
  }));

  it('posiblemente filtrada: el aviso con «Descartar esta solicitud» y «Cancelar el enlace»', conDom(async () => {
    const hechos: string[] = [];
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true, true), ...acciones(hechos) }));
    expect(p.textContent).toContain('Alguien más intentó abrir este enlace mientras esperabas. Puede que el enlace se haya filtrado.');
    await botonCon(p, 'Descartar esta solicitud')!.click();
    await botonCon(p, 'Cancelar el enlace')!.click();
    expect(hechos).toEqual(['descartar', 'cancelar']);
  }));

  it('un fallo al aprobar se lee debajo y el campo se vacia', conDom(async () => {
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente(true), ...acciones([]), alAprobar: async () => { throw new Error('El código no coincide. Quedan 4 intentos.'); } }));
    conClase(p, 'campo-codigo').value = '1111';
    await botonCon(p, 'Aprobar')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alert')!.textContent).toBe('El código no coincide. Quedan 4 intentos.');
    expect(conClase(p, 'campo-codigo').value).toBe('');
  }));
});

describe('R: la pagina', () => {
  const o = { alReintentar: () => undefined, alCopiar: async () => undefined };

  it('los textos de cada paso', conDom(() => {
    expect(ena(pantallaReceptor({ t: 'invalido' }, o)).textContent).toContain('Este enlace no es válido o está incompleto');
    expect(ena(pantallaReceptor({ t: 'no-disponible' }, o)).textContent).toContain('Este enlace ya no está disponible');
    expect(ena(pantallaReceptor({ t: 'rechazado' }, o)).textContent).toContain('La aprobación no fue concedida');
    const ajeno = ena(pantallaReceptor({ t: 'ajeno' }, o));
    expect(ajeno.textContent).toContain('Este enlace no se puede abrir');
    expect(buscar(ajeno, (x) => (x.attrs.class ?? '') === 'codigo')).toBeUndefined();
    for (const t of ['invalido', 'no-disponible', 'ajeno', 'cargando', 'esperando'] as const) {
      expect(botonCon(ena(pantallaReceptor({ t }, o)), 'Intentar de nuevo'), t).toBeUndefined();
    }
  }));

  it('el codigo, grande, con a quien dictarselo y por donde no', conDom(() => {
    const p = ena(pantallaReceptor({ t: 'codigo', codigo: '0042' }, o));
    expect(conClase(p, 'codigo').textContent).toBe('0042');
    expect(p.textContent).toContain('Llama a quien te lo envió y díctale este código');
    expect(p.textContent).toContain('No lo escribas en el mismo chat donde recibiste el enlace.');
  }));

  it('rechazado y ocupado dejan intentar de nuevo', conDom(async () => {
    let n = 0;
    for (const paso of [{ t: 'rechazado' }, { t: 'ocupado' }, { t: 'fallo', motivo: 'limite' }] as const) {
      await botonCon(ena(pantallaReceptor(paso, { ...o, alReintentar: () => void n++ })), 'Intentar de nuevo')!.click();
    }
    expect(n).toBe(3);
    expect(botonCon(ena(pantallaReceptor({ t: 'fallo', motivo: 'aprobacion' }, o)), 'Intentar de nuevo')).toBeUndefined();
  }));

  it('el secreto: oculto al llegar, Mostrar/Ocultar, Copiar, y el aviso de que ya se borro', conDom(async () => {
    const copiados: string[] = [];
    const secreto = 'clave\ncon dos líneas';
    const p = ena(pantallaReceptor({ t: 'abierto', secreto, borrado: true, porRespaldo: false }, { ...o, alCopiar: async (x) => void copiados.push(x) }));
    expect(p.textContent).not.toContain(secreto);
    expect(p.textContent).toContain('Ya se borró del servidor. Si cierras esta página no podrás volver a verlo.');
    await botonCon(p, 'Mostrar')!.click();
    expect(conClase(p, 'secreto').textContent).toBe(secreto);
    await botonCon(p, 'Ocultar')!.click();
    expect(p.textContent).not.toContain(secreto);
    await botonCon(p, 'Copiar')!.click();
    expect(copiados).toEqual([secreto]);
    expect(JSON.stringify(todos(p).map((x) => x.attrs))).not.toContain('dos líneas');
    const sin = ena(pantallaReceptor({ t: 'abierto', secreto, borrado: false, porRespaldo: false }, o));
    expect(sin.textContent).not.toContain('Ya se borró del servidor.');
    expect(sin.textContent).toContain('Si cierras esta página no podrás volver a verlo.');
  }));
});
