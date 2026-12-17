// Conexion mysql falsa para las pruebas: anota la configuracion y el SQL que recibe y entrega
// los eventos que se le den (o, por defecto, un eco del SQL, la clave y la base).
import type { ConectarSql, ConfigConexion } from '../../src/usos/mysql.js';
import type { EventoSql } from '../../src/usos/formato-mysql.js';

export type OpcionesFalsa = {
  eventos?: EventoSql[] | ((sql: string, c: ConfigConexion) => EventoSql[]);
  errorConsulta?: unknown;
  errorConectar?: unknown;
  // la consulta no termina nunca (para probar el aborto)
  colgar?: boolean;
};

export type RegistroFalsa = { configs: ConfigConexion[]; sqls: string[]; destruida: boolean; cerrada: boolean; matadas: number };

const cod = new TextEncoder();

/** Eco: una columna por dato, como un SELECT que devolviera lo que llego. */
export function eco(sql: string, c: ConfigConexion): EventoSql[] {
  return [
    { t: 'campos', columnas: [{ nombre: 'sql', numerica: false }, { nombre: 'clave', numerica: false }, { nombre: 'base', numerica: false }] },
    { t: 'fila', valores: [cod.encode(sql), cod.encode(c.clave), c.base === undefined ? null : cod.encode(c.base)] },
  ];
}

export function conexionFalsa(o: OpcionesFalsa = {}): { conectar: ConectarSql; registro: RegistroFalsa } {
  const registro: RegistroFalsa = { configs: [], sqls: [], destruida: false, cerrada: false, matadas: 0 };
  const conectar: ConectarSql = async (c) => {
    registro.configs.push({ ...c });
    if (o.errorConectar !== undefined) throw o.errorConectar;
    return {
      consultar: async (sql, alEvento) => {
        registro.sqls.push(sql);
        if (o.colgar) await new Promise(() => {});
        const evs = typeof o.eventos === 'function' ? o.eventos(sql, c) : (o.eventos ?? eco(sql, c));
        for (const e of evs) alEvento(e);
        if (o.errorConsulta !== undefined) throw o.errorConsulta;
      },
      matar: async () => {
        registro.matadas++;
      },
      destruir: () => {
        registro.destruida = true;
      },
      cerrar: async () => {
        registro.cerrada = true;
      },
    };
  };
  return { conectar, registro };
}
