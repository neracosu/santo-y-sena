<?php
// Fijo de pruebas: carga la libreria (argv[1]) y corre los pasos que siguen (get:alias, intentar:alias, olvidar,
// pdo:alias|dsn).
// Imprime un JSON con el resultado de cada paso. Solo lo usa local/test/libreria-php.test.ts.
declare(strict_types=1);

require $argv[1];

use SantoYSena\ErrorSecreto;
use SantoYSena\Secreto;

$r = [];
foreach (array_slice($argv, 2) as $paso) {
    $partes = explode(':', $paso, 2);
    $que = $partes[0];
    $alias = $partes[1] ?? '';
    try {
        if ($que === 'get') {
            $r[] = ['valor' => Secreto::get($alias)];
        } elseif ($que === 'intentar') {
            $r[] = ['valor' => Secreto::intentar($alias)];
        } elseif ($que === 'olvidar') {
            Secreto::olvidar();
            $r[] = ['ok' => true];
        } elseif ($que === 'pdo') {
            $p = explode('|', $alias, 2);
            $pdo = Secreto::pdo($p[1], 'usuario-inventado', $p[0]);
            $r[] = ['pdo' => (string) $pdo->query('SELECT 1')->fetchColumn(), 'modo' => $pdo->getAttribute(\PDO::ATTR_ERRMODE)];
        }
    } catch (\PDOException $e) {
        $r[] = [
            'errorPdo' => $e->getMessage(),
            'clase' => get_class($e),
            'previa' => $e->getPrevious() !== null,
            'codigo' => $e->getCode(),
            'texto' => (string) $e,
            'traza' => json_encode($e->getTrace()),
        ];
    } catch (ErrorSecreto $e) {
        $r[] = [
            'clave' => $e->clave,
            'mensaje' => $e->getMessage(),
            'esRuntime' => $e instanceof \RuntimeException,
            'texto' => (string) $e,
            'traza' => json_encode($e->getTrace()),
        ];
    }
}
echo json_encode($r);
