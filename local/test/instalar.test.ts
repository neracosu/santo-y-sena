import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// instalar.sh lleva la unidad fija en un heredoc; santo-agente.service es la copia de referencia
describe('unidad de systemd', () => {
  it('el heredoc de instalar.sh es identico byte a byte a santo-agente.service', () => {
    const script = readFileSync(new URL('../instalar/instalar.sh', import.meta.url), 'utf8');
    const referencia = readFileSync(new URL('../instalar/santo-agente.service', import.meta.url), 'utf8');
    const apertura = "<< 'UNIDAD'\n";
    expect(script.split(apertura).length).toBe(2);
    const desde = script.indexOf(apertura) + apertura.length;
    const hasta = script.indexOf('\nUNIDAD\n', desde);
    expect(hasta).toBeGreaterThan(desde);
    expect(script.slice(desde, hasta + 1)).toBe(referencia);
  });
});
