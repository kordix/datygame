<?php
header('Content-Type: application/json');
header('Cache-Control: no-store');
if ($_SERVER['REQUEST_METHOD'] !== 'POST' ||
    ($_SERVER['HTTP_X_CHAT'] ?? '') !== 'webrtc') {
    http_response_code(403);
    exit;
}
$body = json_decode(file_get_contents('php://input', false, null, 0, 65537), true);
$id = $body['id'] ?? '';
$messages = $body['messages'] ?? [];
if (!is_string($id) || !preg_match('/^[a-f0-9]{32}$/D', $id) ||
    !is_array($messages) || strlen(json_encode($messages)) > 64000) {
    http_response_code(400);
    exit;
}

// Keep SDP and ICE outside the public directory. Serialize simultaneous polls.
$path = dirname(__DIR__) . '/signal.json';
$file = fopen($path, 'c+');
if (!$file || !flock($file, LOCK_EX)) {
    http_response_code(503);
    exit;
}
$users = json_decode(stream_get_contents($file), true) ?: [];
$now = time();
foreach ($users as $key => $user) {
    if ($user['seen'] < $now - 20) unset($users[$key]);
}
if (!empty($body['leave'])) {
    unset($users[$id]);
} elseif (isset($users[$id]) || count($users) < 2) {
    $users[$id] ??= ['queue' => [], 'peer' => null];
    $users[$id]['seen'] = $now;
}
$ids = array_keys($users);
foreach ($ids as $key) {
    $other = $ids[0] === $key ? ($ids[1] ?? null) : $ids[0];
    if ($users[$key]['peer'] !== $other) {
        $users[$key]['peer'] = $other;
        $users[$key]['queue'] = [];
    }
}
$peer = $users[$id]['peer'] ?? null;
if ($peer && ($body['peer'] ?? null) === $peer && $messages) {
    $queue = array_merge($users[$peer]['queue'], $messages);
    if (strlen(json_encode($queue)) <= 128000) $users[$peer]['queue'] = $queue;
}
$result = ['peer' => $peer, 'messages' => $users[$id]['queue'] ?? []];
if (isset($users[$id])) $users[$id]['queue'] = [];
rewind($file);
ftruncate($file, 0);
if (!fwrite($file, json_encode($users))) http_response_code(503);
fclose($file);
echo json_encode($result);
