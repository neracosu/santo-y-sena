<?php
/*
 * Santo y Seña: librería para que un programa PHP pida una clave a la caja por su alias.
 *
 *     require '/opt/santo/librerias/php/Secreto.php';
 *     use SantoYSena\Secreto;
 *
 *     $pdo = new PDO($dsn, $usuario, Secreto::get('tienda-db'));
 *
 * En tu código y en tu repositorio queda solo el alias; el valor lo entrega el agente de Santo y Seña por su
 * socket local y vive en la memoria de este proceso. La credencial se crea en la terminal con
 * «santo agregar programa <alias>».
 *
 * Lo que NO protege: cualquier programa que corra con tu mismo usuario puede pedir la misma clave.
 * Ver /opt/santo/librerias/LEEME.md.
 *
 * Un solo archivo, sin dependencias, PHP 8.0 o superior. Licencia: AGPL-3.0-only.
 */

declare(strict_types=1);

namespace SantoYSena;

/**
 * Lo unico que lanza Secreto. $clave dice que paso: alias-invalido, sin-agente, tiempo, protocolo, no-existe,
 * pausada, demasiadas o no-disponible. El mensaje esta en español y nunca lleva el valor de una credencial.
 */
final class ErrorSecreto extends \RuntimeException
{
    public string $clave;

    public function __construct(string $clave, string $mensaje)
    {
        parent::__construct($mensaje);
        $this->clave = $clave;
    }
}

final class Secreto
{
    private const SOCKET = '/run/santo/agente.sock';
    private const ALIAS = '/\A[a-z0-9][a-z0-9_-]{0,63}\z/';
    private const ESPERA_S = 3.0;
    // el agente guarda valores de hasta 512 KiB; en base64 y con su envoltura caben de sobra en 1 MiB
    private const TOPE_RESPUESTA = 1048576;
    private const CLAVES_DEL_AGENTE = ['no-existe', 'pausada', 'demasiadas', 'no-disponible'];
    private const NO_SE_ENTIENDE = 'El agente de Santo y Seña dio una respuesta que no se entiende.';

    /** @var array<string, string> lo ya pedido en este proceso */
    private static array $memoria = [];

    private function __construct()
    {
    }

    /**
     * El valor de la credencial de programa $alias. Lo pide al agente la primera vez y despues lo sirve de la
     * memoria de este proceso.
     *
     * @throws ErrorSecreto si no se puede obtener
     */
    public static function get(string $alias): string
    {
        if (isset(self::$memoria[$alias])) {
            return self::$memoria[$alias];
        }
        if (preg_match(self::ALIAS, $alias) !== 1) {
            // el alias no se repite en el mensaje: si alguien paso la clave por error, no queda en un registro
            throw new ErrorSecreto('alias-invalido', 'El alias no es válido: minúsculas, números, guion y guion bajo, hasta 64 caracteres.');
        }
        $respuesta = self::pedir($alias);
        if (($respuesta['ok'] ?? null) === true && is_string($respuesta['valor'] ?? null)) {
            $claro = base64_decode($respuesta['valor'], true);
            if ($claro !== false) {
                return self::$memoria[$alias] = $claro;
            }
        }
        // a las funciones que arman el error solo les llega la clave: la respuesta (que puede traer un valor)
        // nunca es argumento de nada, asi que no aparece en la traza de la excepcion
        $clave = ($respuesta['ok'] ?? null) === false && is_string($respuesta['error'] ?? null) ? $respuesta['error'] : '';
        if (!in_array($clave, self::CLAVES_DEL_AGENTE, true)) {
            $clave = '';
        }
        unset($respuesta);
        throw self::errorDe($clave, $alias);
    }

    /** Como get(), pero devuelve null en vez de lanzar. */
    public static function intentar(string $alias): ?string
    {
        try {
            return self::get($alias);
        } catch (ErrorSecreto $e) {
            return null;
        }
    }

    /** Borra lo guardado en la memoria de este proceso: el siguiente get() vuelve a pedir al agente. */
    public static function olvidar(): void
    {
        self::$memoria = [];
    }

    /**
     * Una conexion, un pedido, una linea de respuesta. Devuelve el objeto JSON de la respuesta.
     *
     * @return array<mixed>
     */
    private static function pedir(string $alias): array
    {
        $ruta = getenv('SANTO_SOCKET');
        if (!is_string($ruta) || $ruta === '') {
            $ruta = self::SOCKET;
        }
        $limite = microtime(true) + self::ESPERA_S;
        $codigo = 0;
        $texto = '';
        $s = @stream_socket_client('unix://' . $ruta, $codigo, $texto, self::ESPERA_S);
        if ($s === false) {
            throw new ErrorSecreto(
                'sin-agente',
                'No se pudo conectar con el agente de Santo y Seña en ' . $ruta
                    . '. ¿Está corriendo el servicio santo-agente y este usuario está en el grupo santo-uso?'
            );
        }
        try {
            $pedido = json_encode(['op' => 'entregar', 'alias' => $alias]) . "\n";
            self::esperar($s, $limite);
            if (@fwrite($s, $pedido) !== strlen($pedido)) {
                throw self::protocolo();
            }
            $linea = '';
            for (;;) {
                $fin = strpos($linea, "\n");
                if ($fin !== false) {
                    $linea = substr($linea, 0, $fin);
                    break;
                }
                if (strlen($linea) > self::TOPE_RESPUESTA) {
                    throw self::protocolo();
                }
                self::esperar($s, $limite);
                $trozo = @fread($s, 65536);
                if ($trozo === false || $trozo === '') {
                    if (stream_get_meta_data($s)['timed_out']) {
                        throw self::tiempo();
                    }
                    if ($trozo === false || feof($s)) {
                        // el agente cerro sin terminar la linea
                        throw self::protocolo();
                    }
                    continue;
                }
                $linea .= $trozo;
            }
        } finally {
            @fclose($s);
        }
        $j = json_decode($linea, true);
        if (!is_array($j) || !array_key_exists('ok', $j)) {
            throw self::protocolo();
        }
        return $j;
    }

    /**
     * Fija en el socket lo que queda del plazo; si ya paso, lanza.
     *
     * @param resource $s
     */
    private static function esperar($s, float $limite): void
    {
        $queda = $limite - microtime(true);
        if ($queda <= 0) {
            throw self::tiempo();
        }
        $segundos = (int) floor($queda);
        stream_set_timeout($s, $segundos, (int) (($queda - $segundos) * 1000000));
    }

    /**
     * El error que corresponde a la clave que dio el agente. Los textos son de la libreria: nada de lo recibido
     * se copia al mensaje, y una clave desconocida se vuelve «protocolo».
     */
    private static function errorDe(string $clave, string $alias): ErrorSecreto
    {
        switch ($clave) {
            case 'no-existe':
                return new ErrorSecreto($clave, 'No hay ninguna credencial de programa con el alias «' . $alias
                    . '». Agrégala en tu terminal con: santo agregar programa ' . $alias);
            case 'pausada':
                return new ErrorSecreto($clave, 'La credencial «' . $alias . '» está pausada. Reanúdala en tu terminal con: santo reanudar ' . $alias);
            case 'demasiadas':
                return new ErrorSecreto($clave, 'Demasiadas peticiones de «' . $alias . '» en un minuto; pide el valor una sola vez por proceso.');
            case 'no-disponible':
                return new ErrorSecreto($clave, 'La caja de programas del agente de Santo y Seña no se pudo abrir; revisa el servicio santo-agente.');
            default:
                return new ErrorSecreto('protocolo', self::NO_SE_ENTIENDE);
        }
    }

    private static function protocolo(): ErrorSecreto
    {
        return new ErrorSecreto('protocolo', self::NO_SE_ENTIENDE);
    }

    private static function tiempo(): ErrorSecreto
    {
        return new ErrorSecreto('tiempo', 'El agente de Santo y Seña no respondió en 3 s.');
    }
}
