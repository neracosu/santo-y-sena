import { openSync, writeSync, closeSync, fchmodSync, existsSync, readFileSync } from 'node:fs';

export type FilaRegistro = {
  hora: string;
  alias: string;
  uso: string;
  destino: string;
  codigo: number | null;
  origen: string;
  // aprobada, rechazada, vencida y pausa: solicitudes al telefono (11.7)
  resultado: 'ok' | 'rechazado' | 'aprobada' | 'rechazada' | 'vencida' | 'pausa';
};

// Agrega una linea JSON al registro. Nunca recibe valores secretos: solo metadatos del uso.
export function anotar(ruta: string, r: FilaRegistro): void {
  const fila: FilaRegistro = {
    hora: r.hora,
    alias: r.alias,
    uso: r.uso,
    destino: r.destino,
    codigo: r.codigo,
    origen: r.origen,
    resultado: r.resultado,
  };
  const fd = openSync(ruta, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify(fila) + '\n');
  } finally {
    closeSync(fd);
  }
}

// Devuelve las ultimas n filas; ignora lineas rotas.
export function leerRegistro(ruta: string, ultimos: number): FilaRegistro[] {
  if (!existsSync(ruta) || ultimos <= 0) return [];
  const filas: FilaRegistro[] = [];
  for (const l of readFileSync(ruta, 'utf8').split('\n')) {
    if (!l) continue;
    try {
      filas.push(JSON.parse(l) as FilaRegistro);
    } catch {
      // linea rota: se ignora
    }
  }
  return filas.slice(-ultimos);
}
