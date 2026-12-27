<?php
header('Content-Type: application/json');
header('Cache-Control: no-store');
function failRequest($code) {
    http_response_code($code);
    exit;
}
if (($_SERVER['HTTP_X_DATY'] ?? '') !== 'game' || $_SERVER['REQUEST_METHOD'] !== 'POST') failRequest(403);
$request = json_decode(file_get_contents('php://input', false, null, 0, 65537), true);
$id = $request['id'] ?? '';
if (!is_string($id) || !preg_match('/^[a-f0-9]{32}$/D', $id)) failRequest(400);

function storageFailure($stage) {
    $detail = error_get_last()['message'] ?? 'operation failed';
    error_log("Daty multiplayer ($stage): $detail");
    http_response_code(503);
    echo json_encode(['storageError' => $stage]);
    exit;
}

// Use a single location for all requests, even if a lock or write fails.
$dir = getenv('DATY_STATE_DIR');
if (!$dir) {
    $dir = dirname(__DIR__);
    $path = $dir . '/multiplayer.json';
    if (!@is_writable(@file_exists($path) ? $path : $dir)) {
        $dir = sys_get_temp_dir() . '/daty-' . substr(hash('sha256', __DIR__), 0, 24);
        if (!@is_dir($dir) && !@mkdir($dir, 0700) && !@is_dir($dir)) storageFailure('directory');
        if (is_link($dir) || (DIRECTORY_SEPARATOR === '/' &&
            ((fileperms($dir) & 0077) || !is_writable($dir)))) storageFailure('directory');
    }
}
$file = @fopen($dir . '/multiplayer.json', 'c+');
if (!$file) storageFailure('open');
if (!@flock($file, LOCK_EX)) storageFailure('lock');
$contents = @stream_get_contents($file);
if ($contents === false) storageFailure('read');
$room = json_decode($contents, true);
if (!is_array($room['players'] ?? null)) $room = ['players' => []];
$players = &$room['players'];
$now = time();
foreach ($players as $key => $p) {
    if ($p['seen'] < $now - 60) unset($players[$key]);
}
$reset = !empty($request['reset']);
if ($reset) {
    // A spectator must not be able to interrupt two active players.
    if (count($players) >= 2 && !isset($players[$id])) failRequest(409);
    $players = [];
} elseif (!empty($request['leave'])) {
    unset($players[$id]);
} else {
    if (!isset($players[$id])) {
        // Polls from an old tab must not recreate a cleared session.
        if (empty($request['join'])) failRequest(410);
        if (count($players) >= 2) failRequest(409);
        $players[$id] = ['seen' => $now];
        if (count($players) === 2) {
            $deck = json_decode(file_get_contents(__DIR__ . '/cards.json'), true);
            shuffle($deck);
            $room['match'] = bin2hex(random_bytes(12));
            $room['deck'] = $deck;
            $room['board'] = [
                'datystol' => json_decode(file_get_contents(__DIR__ . '/bounds.json'), true),
                'activegracz' => 0, 'skuchy' => [0, 0], 'endgame' => false,
                'activedata' => array_pop($room['deck']), 'version' => 0
            ];
            $room['signals'] = [[], []];
        }
    }
    $players[$id]['seen'] = $now;
}
if (count($players) < 2) {
    unset($room['match'], $room['deck'], $room['board'], $room['signals']);
}
$result = ['count' => count($players), 'reset' => $reset];
if (count($players) === 2 && isset($players[$id])) {
    $side = array_search($id, array_keys($players), true);
    $board = &$room['board'];
    $same = ($request['match'] ?? null) === $room['match'];
    if ($same && !empty($request['signals'])) {
        if (!is_array($request['signals'])) failRequest(400);
        $queue = array_merge($room['signals'][1-$side], $request['signals']);
        if (strlen(json_encode($queue)) > 128000) failRequest(413);
        $room['signals'][1-$side] = $queue;
    }
    $i = $request['index'] ?? null;
    $version = $request['version'] ?? -1;
    if ($same && $version === $board['version'] && !$board['endgame'] &&
        $side === $board['activegracz'] && is_int($i) && $i >= 0 && $i < count($board['datystol']) - 1) {
        $table = &$board['datystol'];
        $card = $board['activedata'];
        if ($table[$i]['rok'] < $card['rok'] && $card['rok'] < $table[$i+1]['rok']) {
            array_splice($table, $i+1, 0, [$card]);
            $board['activegracz'] = 1-$side;
            $board['activedata'] = array_pop($room['deck']);
            $board['endgame'] = !$board['activedata'];
        } else {
            $board['endgame'] = ++$board['skuchy'][$side] > 5;
        }
        $board['version']++;
    }
    $result += ['side' => $side, 'match' => $room['match'], 'signals' => $room['signals'][$side]];
    $room['signals'][$side] = [];
    if (!$same || $version !== $board['version']) {
        $result['board'] = $board;
        unset($result['board']['activedata']['rok']);
    }
}
$encoded = json_encode($room, JSON_THROW_ON_ERROR);
if (!@rewind($file) || @fwrite($file, $encoded) !== strlen($encoded) ||
    !@ftruncate($file, strlen($encoded)) || !@fflush($file)) storageFailure('write');
fclose($file);
echo json_encode($result);
