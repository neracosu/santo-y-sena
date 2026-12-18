// Tipos compartidos de la puerta.
import type { SistemaGuardado } from '@santo-y-sena/nucleo/puerta';

export interface Sistema {
  id: string; // [a-z0-9-]{1,32}
  nombre: string; // visible: «cPanel de pruebas»
  inicio: string; // URL real de la pagina de entrada
  alias: string; // nombre en la fuente de claves
  permitidos?: string[]; // dominios registrables extra ademas del de `inicio`
  permitirInternos?: boolean; // deja conectar a IP internas y usar http (solo pruebas o sistema interno)
  huellaCert?: string; // SHA-256 hex del certificado, para autofirmados; sin esto se valida normal
  guardado?: SistemaGuardado; // el registro del agente (13.1), si vino de el: reglas, plantilla, receta y entrada
}

export interface Clave {
  usuario: string;
  clave: string;
  totp?: string; // semilla base32
}

/** Para quien se pide la clave: con la autoridad del agente, la clave es de una persona en un sistema. */
export interface ContextoClave {
  persona: string;
  idSistema: string;
}

export interface FuenteDeClaves {
  obtener(alias: string, contexto?: ContextoClave): Promise<Clave>;
}
