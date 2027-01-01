// Pantallas de equipos y de aprobadores de respaldo, sobre el DOM de mentira (innerHTML lanza).
import { describe, expect, it, vi } from 'vitest';
import type { EnlaceVisto } from '../src/enlaces.js';
import { NOMBRE_ILEGIBLE, TEXTO_AUDITORIA_CABEZA, TEXTO_MISMO_NOMBRE, type AltaVista, type EquipoVisto, type FilaAuditoria, type MiembroVisto } from '../src/equipos.js';
import * as E from '../src/pantallas-enlaces.js';
import * as Q from '../src/pantallas-equipos.js';
import { pantallaReceptor } from '../src/pantallas-recibir.js';
import type { SolicitudRespaldo } from '../src/respaldos.js';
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
const IK = (c: string) => c.repeat(43);
const ana: MiembroVisto = { ik: IK('A'), nombre: 'Ana', rol: 'admin', yo: true, huella: 'AAAA 0001', repetido: false };
const beto: MiembroVisto = { ik: IK('B'), nombre: 'Beto', rol: 'miembro', yo: false, huella: 'BBBB 0002', repetido: false };
const caro: MiembroVisto = { ik: IK('C'), nombre: 'Carolina <b>Pérez</b>', rol: 'admin', yo: false, huella: 'CCCC 0003', repetido: false };
const equipo = (x: Partial<EquipoVisto> = {}): EquipoVisto => ({
  id: 'E'.repeat(22), fase: 'miembro', nombre: 'Ana', serie: 3, rol: 'admin', miembros: [ana, beto, caro],
  plan: { plan: 'base', miembros: 6, diasAuditoria: 11, respaldosPorEnlace: 2, hasta: null, siguienteDesde: null }, altas: 0, salidas: 0, ...x,
});
const enlace = (x: Partial<EnlaceVisto> = {}): EnlaceVisto => ({
  id: 'AAAAAAAAAAAAAAAAAAAAAA', nota: '', creada: AHORA / 1000 - 60, vence: AHORA / 1000 + 3600, estado: 'pendiente', texto: 'Ya lo abrieron: falta que lo apruebes',
  fallos: 0, viva: true, respaldos: 0, porRespaldo: false, solicitud: { navegador: 'Chrome en Android', desde: AHORA - 5000, lista: true, filtrada: false }, ...x,
});
const solicitud = (x: Partial<SolicitudRespaldo> = {}): SolicitudRespaldo => ({
  id: 'AAAAAAAAAAAAAAAAAAAAAA', de: 'Ana', huella: 'AAAA 0001', estado: 'por-atender', texto: 'Alguien lo abrió: puedes atenderlo', vence: AHORA / 1000 + 3600,
  fallos: 0, porEntregar: false, e: null, ...x,
});
const nada = async (): Promise<void> => undefined;
const accionesEquipo = {
  alInvitar: nada, alAprobarAlta: nada, alDescartarAlta: nada, alQuitar: nada, alCambiarRol: nada, alAplicarSalidas: nada, alPase: nada, alSalir: nada,
  alOlvidar: nada, alRepetirAlta: nada, alActualizar: nada, alAuditoria: () => undefined, alVolver: () => undefined,
};
const sinEstilos = (p: Elemento): void => {
  for (const e of todos(p)) expect(e.attrs.style).toBeUndefined();
};

describe('portada: la seccion del equipo', () => {
  it('sin equipo ofrece crear o unirse; con equipo, entrar; avisa de altas pendientes y de enlaces por atender', conDom(async () => {
    const idas: string[] = [];
    const o = { alAbrir: () => void idas.push('equipo'), alRespaldos: () => void idas.push('respaldos') };
    const sin = ena(Q.seccionEquipo({ equipo: null, respaldos: [], ...o }));
    expect(todos(sin).filter((x) => x.tag === 'h2').map((x) => x.textContent)).toEqual(['Compañeros de respaldo']);
    await botonCon(sin, 'Crear un equipo o unirme a uno')!.click();
    expect(botonCon(sin, 'Mi equipo')).toBeUndefined();

    const con = ena(Q.seccionEquipo({ equipo: equipo({ altas: 2 }), respaldos: [solicitud(), solicitud({ estado: 'sin-abrir' })], ...o }));
    expect(con.textContent).toContain('Hay 2 personas esperando para entrar al equipo.');
    expect(con.textContent).toContain('Abrieron un enlace del que eres respaldo.');
    await botonCon(con, 'Mi equipo (3)')!.click();
    await botonCon(con, 'Enlaces de mis compañeros (2)')!.click();
    expect(idas).toEqual(['equipo', 'equipo', 'respaldos']);

    const tranquilo = ena(Q.seccionEquipo({ equipo: equipo({ rol: 'miembro' }), respaldos: [solicitud({ estado: 'sin-abrir' })], ...o }));
    expect(tranquilo.textContent).not.toContain('esperando para entrar');
    expect(tranquilo.textContent).not.toContain('Abrieron un enlace');
    const pendiente = ena(Q.seccionEquipo({ equipo: equipo({ fase: 'pendiente', miembros: [], rol: null }), respaldos: [], ...o }));
    expect(botonCon(pendiente, 'Mi equipo')).toBeDefined();
    expect(pendiente.textContent).toContain('Tu solicitud para entrar espera a un administrador.');
    sinEstilos(con);
  }));
});

describe('equipo nuevo: crear o unirse', () => {
  it('crear manda el nombre; unirse manda la invitacion y el nombre, y vacia la invitacion', conDom(async () => {
    const hechos: unknown[] = [];
    const p = ena(Q.pantallaEquipoNuevo({
      alCrear: async (nombre) => void hechos.push(['crear', nombre]),
      alUnirse: async (inv, nombre) => void hechos.push(['unirse', inv, nombre]),
      alVolver: () => undefined,
    }));
    conClase(p, 'campo-nombre').value = 'Ana';
    await botonCon(p, 'Crear un equipo')!.click();
    conClase(p, 'campo-invitacion').value = 'sys-equipo.1.x.y.z';
    await botonCon(p, 'Unirme con la invitación')!.click();
    expect(hechos).toEqual([['crear', 'Ana'], ['unirse', 'sys-equipo.1.x.y.z', 'Ana']]);
    expect(conClase(p, 'campo-invitacion').value).toBe('');
    expect(p.textContent).toContain('El servidor no ve los nombres');
    sinEstilos(p);
  }));

  it('un fallo al crear se muestra en la pantalla', conDom(async () => {
    const p = ena(Q.pantallaEquipoNuevo({ alCrear: async () => { throw new Error('Escribe tu nombre.'); }, alUnirse: nada, alVolver: () => undefined }));
    await botonCon(p, 'Crear un equipo')!.click();
    expect(conClase(p, 'alerta').textContent).toBe('Escribe tu nombre.');
  }));
});

describe('Mi equipo', () => {
  it('el administrador ve a los miembros con su rol, el plan con sus topes (los del servidor) y todas las acciones', conDom(async () => {
    const hechos: unknown[] = [];
    const altas: AltaVista[] = [
      { ik: IK('D'), nombre: 'Dani', desde: AHORA - 1000, huella: 'DDDD 0004', repetido: false }, { ik: IK('X'), nombre: null, desde: AHORA, huella: 'EEEE 0005', repetido: false },
    ];
    const p = ena(Q.pantallaMiEquipo({
      equipo: equipo({ altas: 2, salidas: 1, plan: { plan: 'equipo', miembros: 12, diasAuditoria: 400, respaldosPorEnlace: 4, hasta: AHORA / 1000 + 86400, siguienteDesde: null } }), altas, problema: null,
      ...accionesEquipo,
      alInvitar: async () => void hechos.push('invitar'),
      alAprobarAlta: async (ik) => void hechos.push(['alta', ik]),
      alDescartarAlta: async (ik) => void hechos.push(['descartar', ik]),
      alQuitar: async (ik) => void hechos.push(['quitar', ik]),
      alCambiarRol: async (ik, rol) => void hechos.push(['rol', ik, rol]),
      alAplicarSalidas: async () => void hechos.push('salidas'),
      alPase: async (t) => void hechos.push(['pase', t]),
      alSalir: async () => void hechos.push('salir'),
      alAuditoria: () => void hechos.push('auditoria'),
    }));
    const filas = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('miembro'));
    expect(filas.map((f) => f.textContent)).toEqual([
      expect.stringContaining('Ana (tú)'), expect.stringContaining('Beto'), expect.stringContaining('Carolina <b>Pérez</b>'),
    ]);
    expect(filas[0]!.textContent).toContain('Administrador');
    expect(filas[1]!.textContent).toContain('Miembro');
    // junto al nombre va la huella de la llave: el nombre solo no identifica a nadie
    expect(filas.map((f) => conClase(f, 'huella').textContent)).toEqual(['Llave AAAA 0001', 'Llave BBBB 0002', 'Llave CCCC 0003']);
    expect(todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('alta')).map((f) => conClase(f, 'huella').textContent)).toEqual(['Llave DDDD 0004', 'Llave EEEE 0005']);
    expect(p.textContent).not.toContain(TEXTO_MISMO_NOMBRE);
    // a uno mismo no se le ofrece quitarse ni cambiarse el rol
    expect(botonCon(filas[0]!, 'Quitar del equipo')).toBeUndefined();
    await botonCon(filas[1]!, 'Hacer administrador')!.click();
    await botonCon(filas[1]!, 'Sí, hacerlo')!.click();
    await botonCon(filas[2]!, 'Quitar como administrador')!.click();
    await botonCon(filas[2]!, 'Sí, quitar')!.click();
    // quitar pide confirmar en la hoja
    const soloRoles = [['rol', IK('B'), 'admin'], ['rol', IK('C'), 'miembro']];
    await botonCon(filas[1]!, 'Quitar del equipo')!.click();
    expect(hechos).toEqual(soloRoles);
    expect(buscar(filas[1]!, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain('¿Quitar del equipo?');
    await botonCon(filas[1]!, 'No')!.click();
    expect(buscar(filas[1]!, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    expect(hechos).toEqual(soloRoles);
    await botonCon(filas[1]!, 'Quitar del equipo')!.click();
    await botonCon(filas[1]!, 'Sí, quitar')!.click();
    // el plan: lo que dijo el servidor
    const plan = conClase(p, 'plan').textContent;
    expect(plan).toContain('Plan: equipo');
    expect(plan).toContain('Hasta 12 miembros');
    expect(plan).toContain('4 respaldos por enlace');
    expect(plan).toContain('400 días de auditoría');
    expect(plan).toContain('Vigente hasta');
    // altas: la que no trae un nombre valido no se puede incorporar
    const pend = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('alta'));
    expect(pend.length).toBe(2);
    expect(pend[0]!.textContent).toContain('Dani');
    await botonCon(pend[0]!, 'Incorporar')!.click();
    await botonCon(pend[0]!, 'Sí, incorporar')!.click();
    expect(botonCon(pend[1]!, 'Incorporar')).toBeUndefined();
    expect(pend[1]!.textContent).toContain('No viene de una invitación de este equipo');
    await botonCon(pend[1]!, 'Descartar')!.click();
    await botonCon(pend[1]!, 'Sí, descartar')!.click();
    await botonCon(p, 'Invitar a alguien')!.click();
    await botonCon(p, 'Quitar a quienes pidieron salir (1)')!.click();
    await botonCon(p, 'Sí, quitar')!.click();
    conClase(p, 'campo-pase').value = 'PASE';
    await botonCon(p, 'Registrar el pase')!.click();
    expect(conClase(p, 'campo-pase').value).toBe('');
    await botonCon(p, 'Ver la auditoría')!.click();
    await botonCon(p, 'Salir del equipo')!.click();
    expect(hechos).not.toContain('salir');
    expect(buscar(p, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain('¿Salir del equipo?');
    await botonCon(p, 'No')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    expect(hechos).not.toContain('salir');
    await botonCon(p, 'Salir del equipo')!.click();
    await botonCon(p, 'Sí, salir')!.click();
    expect(hechos.slice(2)).toEqual([
      ['quitar', IK('B')], ['alta', IK('D')], ['descartar', IK('X')], 'invitar', 'salidas', ['pase', 'PASE'], 'auditoria', 'salir',
    ]);
    sinEstilos(p);
  }));

  it('dos personas con el mismo nombre (o un alta con el nombre de un miembro): se avisa en cada una y se muestra su llave', conDom(() => {
    const doble: MiembroVisto = { ik: IK('Z'), nombre: 'ANA', rol: 'miembro', yo: false, huella: 'ZZZZ 0009', repetido: true };
    const p = ena(Q.pantallaMiEquipo({
      equipo: equipo({ miembros: [{ ...ana, repetido: true }, beto, doble], altas: 1 }),
      altas: [{ ik: IK('D'), nombre: 'Beto', desde: AHORA, huella: 'DDDD 0004', repetido: true }], problema: null, ...accionesEquipo,
    }));
    const filas = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').some((c) => c === 'miembro' || c === 'alta'));
    expect(filas.map((f) => f.textContent.includes(TEXTO_MISMO_NOMBRE))).toEqual([true, false, true, true]);
    expect(filas[2]!.textContent).toContain('Llave ZZZZ 0009');
  }));

  it('un pase registrado que todavia no rige se anuncia con su fecha', conDom(() => {
    const p = ena(Q.pantallaMiEquipo({
      equipo: equipo({ plan: { plan: 'equipo', miembros: 12, diasAuditoria: 400, respaldosPorEnlace: 4, hasta: AHORA / 1000 + 86400, siguienteDesde: AHORA / 1000 + 86400 } }),
      altas: [], problema: null, ...accionesEquipo,
    }));
    expect(conClase(p, 'plan').textContent).toContain('Hay otro pase registrado: entra en vigor el');
  }));

  it('quien no administra ve la lista y el plan, y solo puede salir', conDom(() => {
    const p = ena(Q.pantallaMiEquipo({ equipo: equipo({ rol: 'miembro', miembros: [{ ...beto, yo: true }, { ...ana, yo: false }] }), altas: [], problema: null, ...accionesEquipo }));
    for (const t of ['Invitar a alguien', 'Quitar del equipo', 'Hacer administrador', 'Registrar el pase', 'Ver la auditoría']) expect(botonCon(p, t)).toBeUndefined();
    expect(botonCon(p, 'Salir del equipo')).toBeDefined();
    expect(conClase(p, 'plan').textContent).toContain('Plan: base');
    expect(conClase(p, 'plan').textContent).toContain('Hasta 6 miembros');
  }));

  it('si la lista del servidor no cuadra, se dice arriba y no se ofrece cambiar nada', conDom(() => {
    const p = ena(Q.pantallaMiEquipo({ equipo: equipo(), altas: [], problema: 'El servidor entregó una lista que no cuadra.', ...accionesEquipo }));
    expect(conClase(p, 'alerta').textContent).toContain('no cuadra');
    expect(p.textContent).toContain('Lo que ves abajo es lo último que este teléfono verificó');
    for (const t of ['Invitar a alguien', 'Quitar del equipo', 'Registrar el pase']) expect(botonCon(p, t)).toBeUndefined();
    expect(botonCon(p, 'Volver a comprobar')).toBeDefined();
  }));

  it('pendiente: explica que falta un administrador; fuera: lo dice y deja olvidar el equipo', conDom(async () => {
    const hechos: string[] = [];
    const o = { ...accionesEquipo, alRepetirAlta: async () => void hechos.push('repetir'), alOlvidar: async () => void hechos.push('olvidar') };
    const pend = ena(Q.pantallaMiEquipo({ equipo: equipo({ fase: 'pendiente', miembros: [], rol: null, plan: null }), altas: [], problema: null, ...o }));
    expect(pend.textContent).toContain('Falta que un administrador del equipo te incorpore');
    await botonCon(pend, 'Volver a mandar mi solicitud')!.click();
    await botonCon(pend, 'Olvidar este equipo')!.click();
    expect(hechos).toEqual(['repetir']); // olvidar abre la hoja: se pierde la solicitud
    expect(buscar(pend, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain('¿Olvidar este equipo?');
    await botonCon(pend, 'No')!.click();
    expect(buscar(pend, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    await botonCon(pend, 'Olvidar este equipo')!.click();
    await botonCon(pend, 'Sí, olvidar')!.click();
    const fuera = ena(Q.pantallaMiEquipo({ equipo: equipo({ fase: 'fuera' }), altas: [], problema: null, ...o }));
    expect(fuera.textContent).toContain('Ya no perteneces a este equipo');
    expect(botonCon(fuera, 'Invitar a alguien')).toBeUndefined();
    await botonCon(fuera, 'Olvidar este equipo')!.click();
    expect(hechos).toEqual(['repetir', 'olvidar']);
    expect(buscar(fuera, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain('¿Olvidar este equipo?');
    expect(buscar(fuera, (x) => x.attrs.role === 'alertdialog')!.textContent).toContain('Este teléfono borra lo que guarda de este equipo.');
    await botonCon(fuera, 'No')!.click();
    expect(buscar(fuera, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    await botonCon(fuera, 'Olvidar este equipo')!.click();
    await botonCon(fuera, 'Sí, olvidar')!.click();
    expect(hechos).toEqual(['repetir', 'olvidar', 'olvidar']);
  }));
});

describe('Mi equipo: lo que cambia el equipo pregunta antes', () => {
  const alta: AltaVista = { ik: IK('D'), nombre: 'Dani', desde: AHORA, huella: 'DDDD 0004', repetido: false };
  const montar = (hechos: unknown[], x: Partial<EquipoVisto> = {}) => ena(Q.pantallaMiEquipo({
    equipo: equipo({ salidas: 1, altas: 1, ...x }), altas: [alta], problema: null, ...accionesEquipo,
    alAprobarAlta: async (ik) => void hechos.push(['alta', ik]),
    alDescartarAlta: async (ik) => void hechos.push(['descartar', ik]),
    alQuitar: async (ik) => void hechos.push(['quitar', ik]),
    alCambiarRol: async (ik, rol) => void hechos.push(['rol', ik, rol]),
    alAplicarSalidas: async () => void hechos.push('salidas'),
  }));
  const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');

  async function pide(o: { abrir: string; titulo: string; texto: string; si: string; hecho: unknown; equipo?: Partial<EquipoVisto> }): Promise<void> {
    const hechos: unknown[] = [];
    const p = montar(hechos, o.equipo);
    await botonCon(p, o.abrir)!.click();
    expect(hechos).toEqual([]);
    expect(buscar(hoja(p)!, (x) => x.tag === 'h2')!.textContent).toBe(o.titulo);
    expect(hoja(p)!.textContent).toContain(o.texto);
    expect(todos(hoja(p)!).filter((x) => x.tag === 'button').map((x) => x.attrs.class)).toEqual(['btn btn-b', 'btn btn-r']);
    await botonCon(p, 'No')!.click();
    expect(hoja(p)).toBeUndefined();
    expect(hechos).toEqual([]);
    await botonCon(p, o.abrir)!.click();
    await botonCon(p, o.si)!.click();
    expect(hechos).toEqual([o.hecho]);
  }

  it('«Quitar a quienes pidieron salir»', conDom(() => pide({
    abrir: 'Quitar a quienes pidieron salir (1)', titulo: '¿Quitar a quienes pidieron salir?',
    texto: 'Dejarán de estar en el equipo y no se les podrán encargar más enlaces. Los que ya tienen encargados los pueden aprobar hasta que venzan o se anulen. Para volver tendrás que invitarlos otra vez.', si: 'Sí, quitar', hecho: 'salidas',
  })));

  it('«Quitar del equipo» no promete retirar lo ya encargado', conDom(() => pide({
    abrir: 'Quitar del equipo', titulo: '¿Quitar del equipo?',
    texto: 'Beto dejará de estar en el equipo y no se le podrán encargar más enlaces. Los que ya tiene encargados los puede aprobar hasta que venzan o se anulen.',
    si: 'Sí, quitar', hecho: ['quitar', IK('B')],
  })));

  it('«Quitar del equipo» con un nombre ilegible dice «Esta persona»', conDom(async () => {
    const p = montar([], { miembros: [ana, { ...beto, nombre: NOMBRE_ILEGIBLE }] });
    await botonCon(p, 'Quitar del equipo')!.click();
    expect(hoja(p)!.textContent).toContain('Esta persona dejará de estar en el equipo y no se le podrán encargar más enlaces.');
    expect(hoja(p)!.textContent).not.toContain(NOMBRE_ILEGIBLE);
  }));

  it('«Quitar como administrador»', conDom(() => pide({
    abrir: 'Quitar como administrador', titulo: `¿Quitar a ${caro.nombre} como administrador?`, texto: 'Deja de poder invitar y quitar personas.',
    si: 'Sí, quitar', hecho: ['rol', IK('C'), 'miembro'], equipo: { miembros: [ana, caro] },
  })));

  it('«Hacer administrador»', conDom(() => pide({
    abrir: 'Hacer administrador', titulo: '¿Hacer administrador a Beto?', texto: 'Podrá invitar y quitar personas del equipo.',
    si: 'Sí, hacerlo', hecho: ['rol', IK('B'), 'admin'],
  })));

  it('«Descartar» una solicitud de alta', conDom(() => pide({
    abrir: 'Descartar', titulo: '¿Descartar esta solicitud?', texto: 'La persona tendrá que pedir entrar otra vez.',
    si: 'Sí, descartar', hecho: ['descartar', IK('D')],
  })));

  it('«Incorporar»', conDom(() => pide({
    abrir: 'Incorporar', titulo: '¿Incorporar a Dani al equipo?', texto: 'Podrá aprobar enlaces de sus compañeros como respaldo.',
    si: 'Sí, incorporar', hecho: ['alta', IK('D')],
  })));

  it('con un nombre que no se puede leer, el título no lo nombra', conDom(async () => {
    for (const [rol, abrir, titulo] of [['miembro', 'Hacer administrador', '¿Hacer administrador?'], ['admin', 'Quitar como administrador', '¿Quitar como administrador?']] as const) {
      const p = montar([], { miembros: [ana, { ...beto, rol, nombre: NOMBRE_ILEGIBLE }] });
      await botonCon(p, abrir)!.click();
      expect(buscar(hoja(p)!, (x) => x.tag === 'h2')!.textContent).toBe(titulo);
      await botonCon(p, 'No')!.click();
    }
  }));
});

describe('auditoria', () => {
  const filas: FilaAuditoria[] = [
    { n: 2, cuando: AHORA, tipo: 'aprobar', texto: 'Aprobó un enlace', quien: 'Beto', sobre: '', enlace: 'AAAAAAAAAAAAAAAAAAAAAA' },
    { n: 1, cuando: AHORA - 1000, tipo: 'alta', texto: 'Incorporó a un miembro', quien: 'Ana', sobre: 'Beto', enlace: '' },
  ];
  it('muestra quien y cuando (nunca que), dice hasta cuando guarda el plan y deja exportar', conDom(async () => {
    let exportado = 0;
    const p = ena(Q.pantallaAuditoria({ filas, dias: 11, alExportar: () => void exportado++, alVolver: () => undefined }));
    const fs = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('registro'));
    expect(fs.length).toBe(2);
    expect(fs[0]!.textContent).toContain('Beto');
    expect(fs[0]!.textContent).toContain('Aprobó un enlace');
    expect(fs[1]!.textContent).toContain('Ana');
    expect(fs[1]!.textContent).toContain('Beto');
    expect(p.textContent).toContain('los últimos 11 días');
    expect(p.textContent).toContain('nunca qué se envió');
    // lo que queda garantizado, sin prometer de mas
    expect(p.textContent).toContain(Q.TEXTO_AUDITORIA_GARANTIA);
    expect(Q.TEXTO_AUDITORIA_GARANTIA).toContain('no puede inventar');
    expect(Q.TEXTO_AUDITORIA_GARANTIA).toContain('podría callarse');
    expect(p.textContent).not.toContain('comprobó la cadena completa');
    await botonCon(p, 'Exportar (CSV)')!.click();
    expect(exportado).toBe(1);
    const vacia = ena(Q.pantallaAuditoria({ filas: [], dias: null, alExportar: null, alVolver: () => undefined }));
    expect(vacia.textContent).toContain('Todavía no hay nada anotado');
    expect(botonCon(vacia, 'Exportar (CSV)')).toBeUndefined();
    sinEstilos(p);
  }));
});

describe('auditoria que no coincide con lo ya visto', () => {
  it('se dice con el texto exacto, no se muestra ninguna fila y aceptar el registro nuevo pide confirmar', conDom(async () => {
    let aceptado = 0;
    const p = ena(Q.pantallaAuditoria({
      filas: [], dias: 11, alExportar: null, alVolver: () => undefined,
      problema: { texto: TEXTO_AUDITORIA_CABEZA, alAceptar: async () => void aceptado++, alReintentar: nada },
    }));
    expect(conClase(p, 'alerta').textContent).toBe('El registro que da el servidor no coincide con el que ya habías visto.');
    expect(todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('registro'))).toEqual([]);
    expect(p.textContent).not.toContain('Todavía no hay nada anotado');
    await botonCon(p, 'Aceptar el registro como lo da ahora el servidor')!.click();
    expect(aceptado).toBe(0);
    const hoja = buscar(p, (x) => x.attrs.role === 'alertdialog')!;
    expect(todos(hoja).find((x) => x.tag === 'h2')!.textContent).toBe('¿Aceptar el registro como está?');
    expect(todos(hoja).find((x) => x.tag === 'p')!.textContent).toBe('Lo que habías visto antes ya no se podrá comprobar.');
    await botonCon(p, 'No')!.click();
    expect(buscar(p, (x) => x.attrs.role === 'alertdialog')).toBeUndefined();
    await botonCon(p, 'Aceptar el registro como lo da ahora el servidor')!.click();
    await botonCon(p, 'Sí, aceptar')!.click();
    expect(aceptado).toBe(1);
  }));

  it('el boton destacado es «Volver a comprobar»; aceptar es secundario y va al final', conDom(async () => {
    const hechos: string[] = [];
    let fallar = true;
    const p = ena(Q.pantallaAuditoria({
      filas: [], dias: 11, alExportar: null, alVolver: () => undefined,
      problema: {
        texto: TEXTO_AUDITORIA_CABEZA,
        alAceptar: async () => void hechos.push('aceptar'),
        alReintentar: async () => {
          if (fallar) throw new Error('Sin conexión');
          hechos.push('reintentar');
        },
      },
    }));
    const botones = todos(p).filter((e) => e.tag === 'button');
    const destacado = botones.find((e) => e.attrs.class === 'btn')!;
    expect(destacado.textContent).toBe('Volver a comprobar');
    expect(botones.filter((e) => e.attrs.class === 'btn')).toHaveLength(1);
    expect(botones.at(-1)!.textContent).toBe('Aceptar el registro como lo da ahora el servidor');
    expect(botones.at(-1)!.attrs.class).toBe('btn btn-b');
    expect(p.textContent).toContain(
      'Si sabes por qué pasó (por ejemplo, el servidor perdió datos y te lo avisaron), más abajo puedes aceptar el registro como viene. Si no lo sabes, no lo aceptes y avisa a quien administra el servidor.',
    );
    await destacado.click();
    expect(conClase(p, 'alerta').textContent).toBe(TEXTO_AUDITORIA_CABEZA);
    expect(p.textContent).toContain('Sin conexión');
    fallar = false;
    await destacado.click();
    expect(hechos).toEqual(['reintentar']);
  }));
});

describe('respaldos: al crear el enlace', () => {
  const o = { alVolver: () => undefined };
  it('sin equipo no aparece la opcion; con equipo aparece apagada y, si no se enciende, no se manda ningun respaldo', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    const sin = ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), ...o }));
    expect(sin.textContent).not.toContain('compañero');
    conClase(sin, 'campo-secreto').value = 's';
    await botonCon(sin, 'Crear enlace')!.click();
    const con = ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), respaldo: { candidatos: [beto, caro], tope: 1 }, ...o }));
    const interruptor = conClase(con, 'campo-respaldo');
    expect(interruptor.checked).toBe(false);
    expect(conClase(con, 'respaldos').hidden).toBe(true);
    conClase(con, 'campo-secreto').value = 's';
    await botonCon(con, 'Crear enlace')!.click();
    expect(enviados.map((f) => f.respaldos)).toEqual([[], []]);
    expect(con.textContent).toContain('Un compañero puede aprobar por mí');
  }));

  it('encendida: se eligen de la lista del equipo, con los limites dichos en pantalla y el tope del plan', conDom(async () => {
    const enviados: E.FormEnlace[] = [];
    const p = ena(E.pantallaCrearEnlace({ alCrear: async (f) => void enviados.push(f), respaldo: { candidatos: [beto, caro], tope: 1 }, ...o }));
    const interruptor = conClase(p, 'campo-respaldo');
    interruptor.checked = true;
    for (const f of interruptor.oyentes.change ?? []) await f();
    const zona = conClase(p, 'respaldos');
    expect(zona.hidden).toBe(false);
    expect(zona.textContent).toContain('Un compañero de respaldo es una persona más que puede aprobar este enlace');
    expect(zona.textContent).toContain('nosotros llevamos la cuenta de los intentos');
    expect(zona.textContent).toContain('Tu plan permite 1 compañero de respaldo por enlace');
    const casillas = todos(zona).filter((e) => e.tag === 'input' && e.attrs.type === 'checkbox');
    expect(casillas.map((c) => c.attrs.value)).toEqual([IK('B'), IK('C')]);
    expect(zona.textContent).toContain('Carolina <b>Pérez</b>');
    // cada companero con la huella de su llave
    expect(zona.textContent).toContain('Beto · llave BBBB 0002');
    expect(zona.textContent).toContain('llave CCCC 0003');
    expect(zona.textContent).not.toContain(TEXTO_MISMO_NOMBRE);
    const conDoble = ena(E.pantallaCrearEnlace({ alCrear: nada, respaldo: { candidatos: [{ ...beto, repetido: true }, caro], tope: 1 }, ...o }));
    expect(conClase(conDoble, 'respaldos').textContent).toContain(TEXTO_MISMO_NOMBRE);
    conClase(p, 'campo-secreto').value = 'secreto';
    // encendida y sin elegir a nadie: no se crea
    await botonCon(p, 'Crear enlace')!.click();
    expect(conClase(p, 'alerta').textContent).toContain('Elige al menos un compañero');
    // mas de los que permite el plan: no se crea
    casillas[0]!.checked = true;
    casillas[1]!.checked = true;
    await botonCon(p, 'Crear enlace')!.click();
    expect(conClase(p, 'alerta').textContent).toContain('Tu plan permite 1 compañero de respaldo por enlace');
    expect(enviados).toEqual([]);
    expect(conClase(p, 'campo-secreto').value).toBe('secreto');
    casillas[1]!.checked = false;
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados).toMatchObject([{ secreto: 'secreto', respaldos: [IK('B')] }]);
    // apagarla de nuevo no manda a nadie aunque queden marcados
    interruptor.checked = false;
    conClase(p, 'campo-secreto').value = 'otro';
    await botonCon(p, 'Crear enlace')!.click();
    expect(enviados[1]!.respaldos).toEqual([]);
  }));

  it('sin companeros en la lista se explica y no se ofrece la casilla', conDom(() => {
    const p = ena(E.pantallaCrearEnlace({ alCrear: nada, respaldo: { candidatos: [], tope: 1 }, ...o }));
    expect(buscar(p, (e) => (e.attrs.class ?? '').includes('campo-respaldo'))).toBeUndefined();
  }));

  it('la lista de quien envia dice cuantos respaldos tiene el enlace y si lo atiende o lo aprobo uno', conDom(() => {
    const p = ena(E.pantallaEnlaces({
      enlaces: [
        enlace({ estado: 'abierta', texto: 'Todavía nadie lo ha abierto', respaldos: 2, solicitud: undefined }),
        enlace({ id: 'B'.repeat(22), estado: 'respaldo', texto: 'Ya lo abrieron: lo está atendiendo un compañero', respaldos: 1, solicitud: undefined }),
      ],
      avisos: false, alAbrir: () => undefined, alDetener: nada, alCancelar: nada, alQuitar: nada, alCrear: () => undefined, alAvisos: nada, alVolver: () => undefined,
    }));
    const filas = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('enlace'));
    expect(filas[0]!.textContent).toContain('Pueden aprobarlo 2 compañeros de respaldo');
    expect(filas[1]!.textContent).toContain('Puede aprobarlo 1 compañero de respaldo');
    expect(filas[1]!.textContent).toContain('lo está atendiendo un compañero');
    // lo atiende otro: aqui no se ofrece aprobar
    expect(botonCon(filas[1]!, 'Revisar y aprobar')).toBeUndefined();
    expect(botonCon(filas[1]!, 'Anular el enlace')).toBeDefined();
  }));
});

describe('respaldos: quien aprueba por un companero', () => {
  it('la lista dice de quien es cada enlace y deja atender el que alguien abrio', conDom(async () => {
    const hechos: unknown[] = [];
    const p = ena(Q.pantallaRespaldos({
      solicitudes: [
        solicitud(),
        solicitud({ id: 'B'.repeat(22), de: 'Carolina <b>Pérez</b>', estado: 'mia', texto: 'Lo estás atendiendo tú', e: enlace() }),
        solicitud({ id: 'C'.repeat(22), estado: 'sin-abrir', texto: 'Nadie lo ha abierto', fallos: 2 }),
        solicitud({ id: 'D'.repeat(22), estado: 'de-otro', texto: 'Lo está atendiendo otra persona' }),
      ],
      alAtender: async (id) => void hechos.push(['atender', id]),
      alAbrir: (id) => void hechos.push(['abrir', id]),
      alVolver: () => undefined,
    }));
    const filas = todos(p).filter((e) => (e.attrs.class ?? '').split(' ').includes('custodia'));
    expect(filas.length).toBe(4);
    expect(filas[0]!.textContent).toContain('Enlace de Ana');
    expect(filas[0]!.textContent).toContain('Llave AAAA 0001');
    expect(filas[1]!.textContent).toContain('Enlace de Carolina <b>Pérez</b>');
    await botonCon(filas[0]!, 'Atender')!.click();
    await botonCon(filas[1]!, 'Revisar y aprobar')!.click();
    expect(botonCon(filas[2]!, 'Atender')).toBeUndefined();
    expect(filas[2]!.textContent).toContain('2 de 5 intentos fallidos');
    expect(botonCon(filas[3]!, 'Atender')).toBeUndefined();
    expect(hechos).toEqual([['atender', 'A'.repeat(22)], ['abrir', 'B'.repeat(22)]]);
    expect(p.textContent).toContain('Llama a la persona que lo abrió');
    const vacia = ena(Q.pantallaRespaldos({ solicitudes: [], alAtender: nada, alAbrir: () => undefined, alVolver: () => undefined }));
    expect(vacia.textContent).toContain('Ningún compañero te ha nombrado respaldo');
    sinEstilos(p);
  }));

  it('quien aprueba por otro no lee «donde mandaste el enlace»', conDom(() => {
    const o = { e: enlace(), alAprobar: nada, alRechazar: nada, alDescartar: nada, alCancelar: null, alVolver: () => undefined };
    const respaldo = ena(E.pantallaAprobarEnlace({ ...o, porQuien: 'Ana' }));
    expect(respaldo.textContent).toContain('El código prueba qué aparato abrió el enlace. Pídelo por llamada, no por chat.');
    expect(respaldo.textContent).not.toContain('donde mandaste el enlace');
    expect(ena(E.pantallaAprobarEnlace(o)).textContent).toContain(E.TEXTO_LLAMADA);
  }));

  it('la MISMA pantalla de aprobar de quien envia, diciendo por quien se aprueba y sin «Anular el enlace»', conDom(async () => {
    const hechos: unknown[] = [];
    const o = {
      alAprobar: async (c: string) => void hechos.push(['aprobar', c]), alRechazar: async () => void hechos.push('rechazar'),
      alDescartar: async () => void hechos.push('descartar'), alVolver: () => undefined,
    };
    const pendiente = enlace({ solicitud: { navegador: 'Firefox', desde: AHORA, lista: true, filtrada: true } });
    const p = ena(E.pantallaAprobarEnlace({ e: pendiente, porQuien: 'Ana', porQuienHuella: 'AAAA 0001', alCancelar: null, ...o }));
    expect(p.textContent).toContain('Vas a aprobar por Ana (llave AAAA 0001)');
    expect(p.textContent).toContain('Alguien abrió un enlace de Ana');
    expect(p.textContent).not.toContain('Alguien abrió tu enlace');
    expect(botonCon(p, 'Anular el enlace')).toBeUndefined();
    const escribir = (valor: string): void => {
      conClase(p, 'campo-codigo').value = valor;
      conClase(p, 'campo-codigo').dispatchEvent({ type: 'input' });
    };
    // el respaldo tiene la misma regla: apagado hasta los 4 digitos
    expect(botonCon(p, 'Aprobar')!.disabled).toBe(true);
    for (const malo of ['123', '12345']) {
      escribir(malo);
      expect(botonCon(p, 'Aprobar')!.disabled).toBe(true);
    }
    escribir('1 2-3 4');
    expect(botonCon(p, 'Aprobar')!.disabled).toBe(false);
    await botonCon(p, 'Aprobar')!.click();
    await botonCon(p, 'Rechazar')!.click();
    await botonCon(p, 'Descartar esta solicitud')!.click();
    expect(hechos).toEqual([['aprobar', '1234'], 'rechazar', 'descartar']);
    // tras un intento fallido: campo vacio y boton apagado otra vez
    const falla = ena(E.pantallaAprobarEnlace({ e: pendiente, porQuien: 'Ana', alCancelar: null, ...o, alAprobar: async () => { throw new Error('El código no coincide.'); } }));
    conClase(falla, 'campo-codigo').value = '1111';
    conClase(falla, 'campo-codigo').dispatchEvent({ type: 'input' });
    await botonCon(falla, 'Aprobar')!.click();
    expect(conClase(falla, 'campo-codigo').value).toBe('');
    expect(botonCon(falla, 'Aprobar')!.disabled).toBe(true);
    // la de quien envia sigue igual
    const propia = ena(E.pantallaAprobarEnlace({ e: enlace(), alCancelar: nada, ...o }));
    expect(propia.textContent).toContain('Alguien abrió tu enlace');
    expect(propia.textContent).not.toContain('Vas a aprobar por');
  }));
});

describe('quien recibe', () => {
  const o = { alReintentar: () => undefined, alCopiar: nada };
  it('si lo aprobo un respaldo, lo dice; si lo aprobo quien envia, no cambia nada', conDom(() => {
    const por = ena(pantallaReceptor({ t: 'abierto', secreto: 'x', borrado: true, porRespaldo: true }, o));
    expect(conClase(por, 'por-respaldo').textContent).toBe('Aprobado por un respaldo de quien te lo envió');
    const normal = ena(pantallaReceptor({ t: 'abierto', secreto: 'x', borrado: true, porRespaldo: false }, o));
    expect(normal.textContent).not.toContain('respaldo');
  }));

  it('si lo recibido es una invitacion a un equipo, explica que hacer con ella (sin mostrarla de mas)', conDom(() => {
    const inv = ena(pantallaReceptor({ t: 'abierto', secreto: 'sys-equipo.1.aaa.bbb.ccc', borrado: true, porRespaldo: false }, o));
    expect(conClase(inv, 'es-invitacion').textContent).toContain('Es una invitación a un equipo');
    expect(conClase(inv, 'secreto-recibido').textContent).toBe('••••••••');
    const normal = ena(pantallaReceptor({ t: 'abierto', secreto: 'clave sys-equipo', borrado: true, porRespaldo: false }, o));
    expect(buscar(normal, (e) => (e.attrs.class ?? '').includes('es-invitacion'))).toBeUndefined();
  }));
});
