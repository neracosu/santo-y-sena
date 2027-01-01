// La hoja de confirmacion (conHoja) sobre el DOM de mentira.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repintadoLibre, repintadoPropio } from '../src/durante-subida.js';
import { cajaError, conHoja, hojaAbierta, olvidarHojas, trasLaHoja } from '../src/dom.js';
import { botonCon, buscar, conClase, documentoFalso, Elemento, todos } from './dom-falso.js';

beforeEach(() => {
  vi.stubGlobal('document', documentoFalso);
  olvidarHojas();
});
afterEach(() => void vi.unstubAllGlobals());

const O = { abrir: 'Cerrar la bóveda', clase: 'btn btn-r', titulo: '¿Cerrar la bóveda?', texto: 'Habrá que abrirla de nuevo.', si: 'Sí, cerrar', no: 'No, dejarla abierta' };
const armar = (accion: () => Promise<void> | void, errores?: HTMLElement): Elemento =>
  conHoja({ ...O, accion }, errores) as unknown as Elemento;
const hoja = (r: Elemento) => buscar(r, (x) => x.attrs.role === 'alertdialog');
const botones = (r: Elemento) => todos(r).filter((x) => x.tag === 'button');
const abrir = async (r: Elemento) => botonCon(r, O.abrir)!.click();

describe('conHoja', () => {
  it('abre la hoja y no ejecuta nada al primer toque', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    expect(r.attrs.class).toBe('con-hoja');
    expect(botonCon(r, O.abrir)!.attrs.class).toBe(O.clase);
    expect(hoja(r)).toBeUndefined();
    await abrir(r);
    expect(accion).not.toHaveBeenCalled();
    expect(hoja(r)!.textContent).toContain(O.titulo);
    expect(hoja(r)!.textContent).toContain(O.texto);
  });

  it('al abrirse, la hoja se lleva a la vista', async () => {
    const llevadas: Array<[string, unknown]> = [];
    const proto = Elemento.prototype as unknown as { scrollIntoView?: (o: unknown) => void };
    proto.scrollIntoView = function (this: Elemento, o: unknown) {
      llevadas.push([this.attrs.class ?? '', o]);
    };
    try {
      const r = armar(vi.fn());
      expect(llevadas).toEqual([]);
      await abrir(r);
      expect(llevadas).toEqual([['hoja', { block: 'nearest' }]]);
    } finally {
      delete proto.scrollIntoView;
    }
  });

  it('el primer boton de la hoja es el No', async () => {
    const r = armar(vi.fn());
    await abrir(r);
    const [no, si] = botones(hoja(r)!);
    expect([no!.textContent, no!.attrs.class]).toEqual([O.no, 'btn btn-b']);
    expect([si!.textContent, si!.attrs.class]).toEqual([O.si, 'btn btn-r']);
  });

  it('un doble toque rapido en el boton que abre no ejecuta la accion', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    const opener = botonCon(r, O.abrir)!;
    await opener.click();
    await botones(r)[0]!.click(); // el segundo toque cae donde estaba el boton
    expect(accion).not.toHaveBeenCalled();
  });

  it('No restaura el boton inicial', async () => {
    const accion = vi.fn();
    const r = armar(accion);
    await abrir(r);
    await botonCon(r, O.no)!.click();
    expect(hoja(r)).toBeUndefined();
    expect(botones(r).map((b) => b.textContent)).toEqual([O.abrir]);
    expect(botonCon(r, O.abrir)!.disabled).toBe(false);
    expect(accion).not.toHaveBeenCalled();
  });

  it('Si ejecuta la accion una sola vez, y el No no cierra mientras corre', async () => {
    let terminar = (): void => undefined;
    const accion = vi.fn(() => new Promise<void>((ok) => void (terminar = ok)));
    const r = armar(accion);
    await abrir(r);
    const si = botonCon(r, O.si)!;
    const no = botonCon(r, O.no)!;
    const primero = si.click();
    await si.click();
    await no.click();
    expect(hoja(r)).toBeDefined();
    terminar();
    await primero;
    expect(accion).toHaveBeenCalledTimes(1);
    expect(hoja(r)).toBeUndefined();
    expect(botonCon(r, O.abrir)).toBeDefined();
  });

  it('si la accion falla, el error queda en la hoja y sigue abierta', async () => {
    const accion = vi.fn(async () => {
      throw new Error('Sin conexión');
    });
    const fuera = cajaError() as unknown as Elemento;
    const r = armar(accion, fuera as unknown as HTMLElement);
    await abrir(r);
    await botonCon(r, O.si)!.click();
    const caja = conClase(hoja(r)!, 'alerta');
    expect([caja.hidden, caja.textContent]).toEqual([false, 'Sin conexión']);
    expect(fuera.textContent).toBe('');
    expect(botonCon(r, O.no)!.disabled).toBe(false);
    await botonCon(r, O.si)!.click();
    expect(accion).toHaveBeenCalledTimes(2);
  });

  it('al abrir limpia el error de fuera', async () => {
    const fuera = cajaError() as unknown as Elemento;
    fuera.textContent = 'algo viejo';
    fuera.hidden = false;
    await abrir(armar(vi.fn(), fuera as unknown as HTMLElement));
    expect([fuera.hidden, fuera.textContent]).toEqual([true, '']);
  });
});

describe('una hoja abierta frena el repintado de fondo', () => {
  /** como app.ts: repintar cambia la pantalla, salvo que haya una hoja abierta */
  const montar = (accion: () => Promise<void> | void = () => undefined) => {
    const r = armar(accion);
    let pintadas = 0;
    const repintar = (): void => {
      if (trasLaHoja(repintar)) return;
      pintadas++;
    };
    return { r, repintar, pintadas: () => pintadas };
  };

  it('sin hoja se repinta en el acto', () => {
    const x = montar();
    expect(hojaAbierta()).toBe(false);
    x.repintar();
    expect(x.pintadas()).toBe(1);
  });

  it('con la hoja abierta no se repinta; al tocar No se repinta lo pendiente, una sola vez', async () => {
    const x = montar();
    await abrir(x.r);
    expect(hojaAbierta()).toBe(true);
    x.repintar();
    x.repintar();
    expect(x.pintadas()).toBe(0);
    expect(hoja(x.r)).toBeDefined();
    await botonCon(x.r, O.no)!.click();
    expect(hojaAbierta()).toBe(false);
    expect(x.pintadas()).toBe(1);
  });

  it('lo pendiente corre cuando la accion del Si termina bien, no si falla', async () => {
    let fallar = true;
    const x = montar(() => {
      if (fallar) throw new Error('Sin conexión');
    });
    await abrir(x.r);
    x.repintar();
    await botonCon(x.r, O.si)!.click();
    expect([hojaAbierta(), x.pintadas()]).toEqual([true, 0]);
    fallar = false;
    await botonCon(x.r, O.si)!.click();
    expect([hojaAbierta(), x.pintadas()]).toEqual([false, 1]);
  });

  it('con dos hojas espera a que se cierren las dos', async () => {
    const x = montar();
    const otra = armar(() => undefined);
    await abrir(x.r);
    await abrir(otra);
    x.repintar();
    await botonCon(x.r, O.no)!.click();
    expect([hojaAbierta(), x.pintadas()]).toEqual([true, 0]);
    await botonCon(otra, O.no)!.click();
    expect([hojaAbierta(), x.pintadas()]).toEqual([false, 1]);
  });

  it('navegar (olvidarHojas) baja la marca y descarta lo pendiente, tambien si la hoja vieja se cierra despues', async () => {
    const x = montar();
    await abrir(x.r);
    x.repintar();
    olvidarHojas();
    expect(hojaAbierta()).toBe(false);
    await botonCon(x.r, O.no)!.click();
    expect(x.pintadas()).toBe(0);
    x.repintar();
    expect(x.pintadas()).toBe(1);
  });
});

describe('repintadoLibre: el repintado que espero a una hoja tambien respeta lo escrito', () => {
  const montar = () => {
    const x = { vista: 'inicio', editado: false, pintadas: 0 };
    return { x, repintar: repintadoLibre({ vista: () => x.vista, editado: () => x.editado, pintar: () => void x.pintadas++ }) };
  };

  it('pinta si no hay nada escrito; con algo escrito, o en el formulario de enviar, no', () => {
    const { x, repintar } = montar();
    repintar();
    x.editado = true;
    repintar();
    x.editado = false;
    x.vista = 'enviar';
    repintar();
    expect(x.pintadas).toBe(1);
  });

  it('el enlace recien creado no se repinta: se perderia el aviso de que ya se mando', () => {
    const { x, repintar } = montar();
    for (const v of ['enlace-creado', 'invitacion-equipo']) {
      x.vista = v;
      repintar();
    }
    expect(x.pintadas).toBe(0);
  });

  it('quien escribio con la hoja abierta no pierde lo escrito al cerrarla', async () => {
    const { x, repintar } = montar();
    const r = armar(() => undefined);
    await abrir(r);
    repintar();
    x.editado = true;
    await botonCon(r, O.no)!.click();
    expect(x.pintadas).toBe(0);
  });

  it('sin nada escrito, lo pendiente se pinta una sola vez al cerrar la hoja', async () => {
    const { x, repintar } = montar();
    const r = armar(() => undefined);
    await abrir(r);
    repintar();
    repintar();
    expect(x.pintadas).toBe(0);
    await botonCon(r, O.no)!.click();
    expect(x.pintadas).toBe(1);
  });
});

describe('repintadoPropio: lo que la persona confirmo se ve aunque haya algo escrito', () => {
  /** como `pintar` de app.ts: con una hoja a la vista deja encargado el repintado y no toca la pantalla */
  const montar = () => {
    const x = { pintadas: 0 };
    const repintar = repintadoPropio(async (alEsperar) => {
      if (trasLaHoja(alEsperar)) return;
      x.pintadas++;
    });
    return { x, repintar };
  };

  it('pedido con la hoja abierta, pinta al cerrarse, sin mirar lo escrito', async () => {
    const { x, repintar } = montar();
    const r: Elemento = armar(() => repintar());
    await abrir(r);
    await botonCon(r, O.si)!.click();
    expect([hojaAbierta(), x.pintadas]).toEqual([false, 1]);
  });

  it('si mientras tanto se abre otra hoja, espera a esa y sigue sin mirar lo escrito', async () => {
    const { x, repintar } = montar();
    const otra = armar(() => undefined);
    await abrir(otra);
    await repintar();
    expect(x.pintadas).toBe(0);
    await botonCon(otra, O.no)!.click();
    expect(x.pintadas).toBe(1);
  });
});
