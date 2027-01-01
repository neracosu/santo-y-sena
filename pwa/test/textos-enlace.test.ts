import { describe, expect, it } from 'vitest';
import * as T from '../src/textos-enlace.js';

// mediodia UTC: el dia no cambia con la zona horaria de la maquina que corre las pruebas
const VENCE = Date.UTC(2026, 11, 30, 12, 0, 0) / 1000;
const fecha = new Date(VENCE * 1000);
const DIA = `${fecha.toLocaleDateString('es-VE', { weekday: 'long' })} ${fecha.getDate()}`;
const CUERPO = `Te mando algo privado por Santo y Seña.\n1. Abre este enlace (no hay que instalar nada).\n2. Te va a salir un código de 4 números.\n3. Llámame y me lo dictas. Ahí se abre.\nSirve una sola vez y vence el ${DIA}.`;
const ENLACE = 'https://app.ejemplo/i/QLxFabcdefndK3#secreto';

describe('el mensaje que acompana al enlace', () => {
  it('cuerpo por omision, con el dia en que vence', () => {
    expect(DIA).toBe('miércoles 30');
    expect(T.cuerpoDelMensaje(VENCE)).toBe(CUERPO);
  });

  it('el enlace va al final, tras una linea en blanco', () => {
    expect(T.mensajeConEnlace({ enlace: ENLACE, vence: VENCE })).toBe(`${CUERPO}\n\n${ENLACE}`);
  });

  it('con un cuerpo propio: recortado, sin repetir el enlace, y vacio deja solo el enlace', () => {
    const con = (cuerpo: string): string => T.mensajeConEnlace({ enlace: ENLACE, vence: VENCE, cuerpo });
    expect(con('  Aquí va.\n ')).toBe(`Aquí va.\n\n${ENLACE}`);
    expect(con(` Abre ${ENLACE} y me llamas `)).toBe(`Abre ${ENLACE} y me llamas`);
    expect(con('')).toBe(ENLACE);
    expect(con('  \n ')).toBe(ENLACE);
  });
});

describe('el enlace recortado', () => {
  it('dominio, principio y final; nunca el fragmento', () => {
    expect(T.enlaceRecortado(ENLACE)).toBe('app.ejemplo/i/QLxF…ndK3');
    for (const e of [ENLACE, 'https://app.ejemplo/i/corto#secreto', 'https://app.ejemplo/#secreto', 'nada#secreto']) {
      expect(T.enlaceRecortado(e)).not.toContain('secreto');
      expect(T.enlaceRecortado(e)).not.toContain('#');
    }
  });

  it('un identificador de 8 o menos se muestra entero', () => {
    expect(T.enlaceRecortado('https://app.ejemplo/i/abcd1234#s')).toBe('app.ejemplo/i/abcd1234');
    expect(T.enlaceRecortado('https://app.ejemplo/i/abcd12345#s')).toBe('app.ejemplo/i/abcd…2345');
  });

  it('lo que no es una direccion se devuelve recortado a 24 caracteres', () => {
    expect(T.enlaceRecortado('esto no es una dirección de ninguna clase')).toBe('esto no es una dirección…');
    expect(T.enlaceRecortado('corta')).toBe('corta');
    // empieza como direccion pero no lo es
    expect(T.enlaceRecortado('https://[')).toBe('https://[');
  });
});

describe('las frases que se repiten', () => {
  it('tres lineas y tres pasos', () => {
    const cuando = fecha.toLocaleString('es-VE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(T.TRES_LINEAS(VENCE)).toEqual(['Se abre una sola vez', `Vence el ${cuando}`, 'Nadie lo abre sin que tú lo apruebes']);
    expect(T.TRES_LINEAS(VENCE, 0)[2]).toBe('Nadie lo abre sin que tú lo apruebes');
    for (const n of [1, 3]) expect(T.TRES_LINEAS(VENCE, n)[2]).toBe('Nadie lo abre sin que lo apruebes tú o un compañero que elegiste');
    expect(T.TEXTO_PEDIDA_OTRA(true)).toBe('Listo. Cuando lo abra de nuevo, te avisamos.');
    expect(T.TEXTO_PEDIDA_OTRA(false)).toBe('Listo. Cuando lo abra de nuevo, lo verás en «Mis enlaces».');
    expect(T.TRES_PASOS).toEqual(['Esperas un código de 4 números', 'Llamas a quien te lo mandó y se lo dictas', 'Aparece lo que te mandó']);
  });

  it('las frases fijas', () => {
    expect(T.MENSAJE_PEDIR_OTRO).toBe('Hola. El enlace que me mandaste por Santo y Seña ya no sirve. ¿Me puedes mandar uno nuevo?');
    expect(T.FRASE_RECIBE).toBe('Llama a quien te lo mandó y díctale este código. Así sabe que eres tú quien lo va a abrir.');
    expect(T.FRASE_ENVIA).toBe('Escribe el código que te dicte por teléfono. Si no te ha llamado, no apruebes.');
  });
});
