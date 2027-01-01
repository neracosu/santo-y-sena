// Los bytes que firma el dueno de un buzon, segun lo publicado en protocolo/vectores-relevo.json.
import { describe, expect, it } from 'vitest';
import guardados from '../../protocolo/vectores-relevo.json';
import { bytesFirmados } from '../src/auth.js';

describe('vectores del relevo: bytes firmados', () => {
  it.each(guardados.firmados)('$nombre', ({ metodo, ruta, ts, cuerpo, bytes_hex }) => {
    const bytes = bytesFirmados(metodo, ruta, ts, new TextEncoder().encode(cuerpo));
    expect(Buffer.from(bytes).toString('hex')).toBe(bytes_hex);
  });
});
