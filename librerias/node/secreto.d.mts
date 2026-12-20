// Tipos de secreto.mjs (para quien use TypeScript).

/** Que paso cuando no se pudo obtener una credencial. */
export type ClaveErrorSecreto =
  | 'alias-invalido'
  | 'sin-agente'
  | 'sin-permiso'
  | 'tiempo'
  | 'protocolo'
  | 'no-existe'
  | 'pausada'
  | 'no-disponible';

/** Lo unico que lanzan secreto() e intentar(). El mensaje esta en español y nunca lleva el valor de una credencial. */
export class ErrorSecreto extends Error {
  constructor(clave: ClaveErrorSecreto, mensaje: string);
  readonly clave: ClaveErrorSecreto;
}

/** El valor de la credencial de programa `alias`; lo pide al agente una vez por proceso. Rechaza con ErrorSecreto. */
export function secreto(alias: string): Promise<string>;

/** Como secreto(), pero resuelve con null en vez de rechazar. */
export function intentar(alias: string): Promise<string | null>;

/** Borra lo guardado en la memoria de este proceso. */
export function olvidar(): void;
