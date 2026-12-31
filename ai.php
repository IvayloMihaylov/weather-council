<?php
/*
 * Weather app - Gemini link for a home NAS (PHP 7.4 or newer, tested on 8.2).
 *
 * The app can ask Google's Gemini to write the forecast briefing. The key for that
 * must not sit in a web page, so this page holds it and makes the call.
 *
 * What it does:   takes a Gemini API key from the app, checks it with Google, and on
 *                 request sends the forecast numbers (and the place name, nothing else)
 *                 to Gemini and returns a short briefing.
 * What it keeps:  the key, the list of models that key can use and the last briefing,
 *                 in one file next to this one (ai-store-xxxxxxxx.php). That file cannot
 *                 be read through the web server: it starts with a line that stops PHP
 *                 at once. No endpoint ever returns the key. "Remove key" deletes the file.
 * Who can use it: devices on the home network only.
 * Where it calls: generativelanguage.googleapis.com only.
 *
 * Calls:  ai.php?a=status
 *         ai.php?a=key      (POST, body {"key": "..."})
 *         ai.php?a=model    (POST, body {"model": "gemini-..."})
 *         ai.php?a=brief    (POST, body {"place": "...", "data": {...}, "fresh": false})
 *         ai.php?a=forget   (POST)
 */

error_reporting(0);
ini_set('display_errors', '0');
set_time_limit(120);

$GEMINI = rtrim(getenv('GEMINI_BASE_URL') ? getenv('GEMINI_BASE_URL') : 'https://generativelanguage.googleapis.com', '/');
define('GEMINI', $GEMINI);
define('TIMEOUT', 45);
define('CACHE_SECONDS', 2700);    // one briefing serves every refresh for 45 minutes
define('FRESH_MIN_GAP', 60);      // "write it again": at most once a minute
define('DAILY_CAP', 80);          // briefings written per day, to stay inside a free quota
define('KEY_ATTEMPTS', 6);        // per 10 minutes
define('MAX_BODY', 24576);
define('SKIP_MODELS', '/embedding|tts|image|imagen|veo|live|audio|banana|aqa|robotics|computer-use|omni|learnlm|gemma/i');
define('SYSTEM',
    'You write the forecast briefing for a personal weather display. The user message is JSON holding the place, '
    . 'the time now, current conditions, the hourly forecast, the daily outlook, and what several weather models say '
    . 'for the coming days. Use only that data; never invent numbers. Write for someone deciding what to wear and when '
    . 'to go out. British English, 24-hour times, degrees C, km/h and mm. Say plainly when the models disagree and what '
    . 'that means for the day. No greetings, no emojis, nothing about exercise or training. '
    . 'Reply with JSON only, in this shape: {"headline": "at most 6 words", "summary": "2 short sentences, at most '
    . '30 words", "watch": "one thing to watch out for in at most 7 words, or an empty string", '
    . '"confidence": "high, medium or low, from how well the models agree"}');

class Upstream extends Exception
{
    public $status;
    public $reason;
    public function __construct($status, $reason = '')
    {
        parent::__construct('gemini status ' . $status);
        $this->status = $status;
        $this->reason = $reason;
    }
}

function send($status, $obj)
{
    http_response_code($status);
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    header('X-Content-Type-Options: nosniff');
    echo json_encode($obj);
    exit;
}

// ---------------------------------------------------------------- home network only

function is_home_address($ip, $serverIp)
{
    $ip = preg_replace('/^::ffff:(?=\d+\.)/i', '', trim($ip));
    if (!filter_var($ip, FILTER_VALIDATE_IP)) {
        return false;
    }
    // Private, loopback and link-local addresses are always "home".
    if (!filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE)) {
        return true;
    }
    // IPv6 devices at home share the first half of the NAS's own address.
    $a = @inet_pton($ip);
    $b = @inet_pton($serverIp);
    return $a && $b && strlen($a) === 16 && strlen($b) === 16 && substr($a, 0, 8) === substr($b, 0, 8);
}

function visitor_is_home()
{
    $server = isset($_SERVER['SERVER_ADDR']) ? $_SERVER['SERVER_ADDR'] : '';
    $chain = array(isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '127.0.0.1');
    if (!empty($_SERVER['HTTP_X_FORWARDED_FOR'])) {
        $chain = array_merge($chain, explode(',', $_SERVER['HTTP_X_FORWARDED_FOR']));
    }
    foreach ($chain as $ip) {
        if (!is_home_address($ip, $server)) {
            return false;
        }
    }
    return true;
}

// ---------------------------------------------------------------- the store file

function store_file()
{
    return __DIR__ . '/ai-store-' . substr(md5(__DIR__), 0, 8) . '.php';
}

function store_blank()
{
    return array('key' => null, 'model' => null, 'models' => array(), 'brief' => null, 'attempts' => array(), 'rejected' => false,
        'last_fresh' => 0, 'day' => '', 'count' => 0);
}

function store_read()
{
    $file = store_file();
    $raw = is_readable($file) ? @file_get_contents($file) : false;
    if ($raw === false || ($cut = strpos($raw, "\n")) === false) {
        return store_blank();
    }
    $data = json_decode(substr($raw, $cut + 1), true);
    return is_array($data) ? array_merge(store_blank(), $data) : store_blank();
}

function store_write($v)
{
    $file = store_file();
    $tmp = $file . '.' . mt_rand() . '.tmp.php';   // .php so a half-written copy is never served as text
    if (@file_put_contents($tmp, "<?php exit; ?>\n" . json_encode($v)) === false) {
        return false;
    }
    @chmod($tmp, 0600);
    if (@rename($tmp, $file)) {
        return true;
    }
    @unlink($tmp);
    return false;
}

function store_lock()
{
    $h = @fopen(__DIR__ . '/ai-lock-' . substr(md5(__DIR__), 0, 8) . '.php', 'c');
    if ($h) {
        @flock($h, LOCK_EX);
    }
    return $h;
}

// ---------------------------------------------------------------- talking to Gemini

function clean_key($raw)
{
    // Accept the key however it was pasted: with a header name in front, quotes, stray spaces.
    if (!is_string($raw)) {
        return null;
    }
    $k = trim($raw);
    $k = preg_replace('/^(x-goog-api-key|gemini_api_key|google_api_key|key)\s*[:=]\s*/i', '', $k);
    $k = trim(trim(trim($k), "\"'`[]<>"));
    $k = preg_replace('/\s+/', '', $k);
    if (strlen($k) < 20 || strlen($k) > 300 || !preg_match('/^[\x21-\x7e]+$/', $k)) {
        return null;
    }
    return $k;
}

function gemini($method, $path, $key, $body = null)
{
    if (!function_exists('curl_init')) {
        throw new Upstream(0);
    }
    $send = array('x-goog-api-key: ' . $key, 'Accept: application/json', 'User-Agent: weather-relay/2.0');
    if ($body !== null) {
        $send[] = 'Content-Type: application/json';
    }
    $status = 0;
    $out = false;
    // The NAS's own certificate list first; the bundled list if that one is missing or out of date.
    foreach (array('', __DIR__ . '/cacert.pem') as $ca) {
        if ($ca !== '' && !is_readable($ca)) {
            continue;
        }
        $c = curl_init(GEMINI . $path);
        curl_setopt($c, CURLOPT_RETURNTRANSFER, true);
        curl_setopt($c, CURLOPT_FOLLOWLOCATION, false);
        curl_setopt($c, CURLOPT_CONNECTTIMEOUT, 10);
        curl_setopt($c, CURLOPT_TIMEOUT, TIMEOUT);
        curl_setopt($c, CURLOPT_HTTPHEADER, $send);
        curl_setopt($c, CURLOPT_SSL_VERIFYPEER, true);
        curl_setopt($c, CURLOPT_SSL_VERIFYHOST, 2);
        if ($method === 'POST') {
            curl_setopt($c, CURLOPT_POST, true);
            curl_setopt($c, CURLOPT_POSTFIELDS, json_encode($body));
        }
        if ($ca !== '') {
            curl_setopt($c, CURLOPT_CAINFO, $ca);
        }
        $out = curl_exec($c);
        $status = (int) curl_getinfo($c, CURLINFO_HTTP_CODE);
        unset($c);
        if ($status > 0) {
            break;
        }
    }
    if ($status === 0 || $out === false) {
        throw new Upstream(0);          // network trouble; no detail kept
    }
    $j = json_decode(substr($out, 0, 4000000), true);
    if ($status >= 400) {
        $err = (is_array($j) && isset($j['error']) && is_array($j['error'])) ? $j['error'] : array();
        $reason = (isset($err['status']) ? (string) $err['status'] : '') . ' ' . (isset($err['message']) ? substr((string) $err['message'], 0, 160) : '');
        throw new Upstream($status, $reason);
    }
    if (!is_array($j)) {
        throw new Upstream(0);
    }
    return $j;
}

/* True when Google is saying the key itself is not accepted. */
function key_problem($e)
{
    return $e->status === 401 || $e->status === 403 || ($e->status === 400 && strpos($e->reason, 'API key') !== false);
}

function list_models($key)
{
    $out = array();
    $token = '';
    for ($page = 0; $page < 4; $page++) {
        $j = gemini('GET', '/v1beta/models?pageSize=200' . ($token !== '' ? '&pageToken=' . rawurlencode($token) : ''), $key);
        $models = (isset($j['models']) && is_array($j['models'])) ? $j['models'] : array();
        foreach ($models as $m) {
            if (!is_array($m)) {
                continue;
            }
            $name = str_replace('models/', '', isset($m['name']) ? (string) $m['name'] : '');
            $methods = (isset($m['supportedGenerationMethods']) && is_array($m['supportedGenerationMethods'])) ? $m['supportedGenerationMethods'] : array();
            if (!in_array('generateContent', $methods, true) || strpos($name, 'gemini') !== 0 || preg_match(SKIP_MODELS, $name)) {
                continue;
            }
            $label = (isset($m['displayName']) && is_string($m['displayName']) && $m['displayName'] !== '') ? $m['displayName'] : $name;
            $out[] = array('id' => $name, 'name' => substr($label, 0, 60));
        }
        $token = (isset($j['nextPageToken']) && is_string($j['nextPageToken'])) ? $j['nextPageToken'] : '';
        if ($token === '') {
            break;
        }
    }
    return array_slice($out, 0, 60);
}

function model_version($id)
{
    return preg_match('/gemini-(\d+(?:\.\d+)?)/', $id, $m) ? (float) $m[1] : 0.0;
}

function default_model($models, $skip = null)
{
    $ids = array();
    foreach ($models as $m) {
        if ($m['id'] !== $skip) {
            $ids[] = $m['id'];
        }
    }
    if (in_array('gemini-flash-latest', $ids, true)) {
        return 'gemini-flash-latest';
    }
    $plain = array();
    $flash = array();
    foreach ($ids as $i) {
        if (strpos($i, 'flash') === false) {
            continue;
        }
        $flash[] = $i;
        if (!preg_match('/lite|preview|exp|latest|\d{3,}$/', $i)) {
            $plain[] = $i;
        }
    }
    $pool = $plain ? $plain : ($flash ? $flash : $ids);
    if (!$pool) {
        return null;
    }
    $best = $pool[0];
    foreach ($pool as $i) {                       // newest version; the first listed wins a tie
        if (model_version($i) > model_version($best)) {
            $best = $i;
        }
    }
    return $best;
}

function tidy($v, $n)
{
    return is_string($v) ? substr(trim(preg_replace('/\s+/', ' ', $v)), 0, $n) : '';
}

/* Gemini is asked for JSON; accept it bare, fenced, or with words around it. Fall back to plain text. */
function parse_brief($text)
{
    $t = trim((string) $text);
    $t = trim(preg_replace('/^```[a-zA-Z]*\s*|\s*```$/', '', $t));
    $obj = json_decode($t, true);
    if (!is_array($obj)) {
        $a = strpos($t, '{');
        $b = strrpos($t, '}');
        if ($a !== false && $b !== false && $a < $b) {
            $obj = json_decode(substr($t, $a, $b - $a + 1), true);
        }
    }
    if (is_array($obj) && isset($obj[0]) && is_array($obj[0])) {
        $obj = $obj[0];
    }
    if (is_array($obj) && tidy(isset($obj['summary']) ? $obj['summary'] : null, 700) !== '') {
        $conf = strtolower(tidy(isset($obj['confidence']) ? $obj['confidence'] : null, 12));
        return array(
            'headline' => tidy(isset($obj['headline']) ? $obj['headline'] : null, 90),
            'summary' => tidy($obj['summary'], 700),
            'watch' => tidy(isset($obj['watch']) ? $obj['watch'] : null, 180),
            'confidence' => in_array($conf, array('high', 'medium', 'low'), true) ? $conf : '',
        );
    }
    $plain = tidy($t, 700);
    if ($plain !== '' && $plain[0] !== '{') {
        return array('headline' => '', 'summary' => $plain, 'watch' => '', 'confidence' => '');
    }
    return null;
}

function write_brief($v, $data)
{
    $json = json_encode($data);
    $body = array(
        'systemInstruction' => array('parts' => array(array('text' => SYSTEM))),
        'contents' => array(array('role' => 'user', 'parts' => array(array('text' => $json)))),
        'generationConfig' => array('responseMimeType' => 'application/json', 'temperature' => 0.4),
    );
    $path = '/v1beta/models/' . rawurlencode($v['model']) . ':generateContent';
    try {
        $j = gemini('POST', $path, $v['key'], $body);
    } catch (Upstream $e) {
        if ($e->status === 400 && !key_problem($e)) {      // a model that does not take these settings: ask plainly
            $j = gemini('POST', $path, $v['key'], array('contents' => array(array('role' => 'user', 'parts' => array(array('text' => SYSTEM . "\n\n" . $json))))));
        } else {
            throw $e;
        }
    }
    $parts = (isset($j['candidates'][0]['content']['parts']) && is_array($j['candidates'][0]['content']['parts'])) ? $j['candidates'][0]['content']['parts'] : array();
    $text = '';
    foreach ($parts as $p) {
        if (is_array($p) && isset($p['text']) && is_string($p['text']) && empty($p['thought'])) {
            $text .= $p['text'];
        }
    }
    $brief = parse_brief($text);
    if (!$brief) {
        throw new Upstream(0);
    }
    return $brief;
}

function status_of($v)
{
    if (!$v['key']) {
        return array('ok' => true, 'connected' => false, 'rejected' => (bool) $v['rejected']);
    }
    return array('ok' => true, 'connected' => true, 'model' => $v['model'], 'models' => $v['models']);
}

// ---------------------------------------------------------------- requests

if (!visitor_is_home()) {
    send(403, array('ok' => false, 'error' => 'not_home'));
}

$action = isset($_GET['a']) ? (string) $_GET['a'] : '';
$method = isset($_SERVER['REQUEST_METHOD']) ? $_SERVER['REQUEST_METHOD'] : 'GET';

if ($action === 'status' && $method === 'GET') {
    send(200, status_of(store_read()));
}

if ($method !== 'POST' || !in_array($action, array('key', 'model', 'brief', 'forget'), true)) {
    send(404, array('ok' => false, 'error' => 'not_found'));
}

// Only this app's own page may use the key: other websites cannot add this header.
if (!isset($_SERVER['HTTP_X_WEATHER_COACH'])) {
    send(403, array('ok' => false, 'error' => 'not_the_app'));
}
$raw = file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
if ($raw !== false && strlen($raw) > MAX_BODY) {
    send(413, array('ok' => false, 'error' => 'too_large'));
}
$body = ($raw === false || $raw === '') ? array() : json_decode($raw, true);
if (!is_array($body)) {
    send(400, array('ok' => false, 'error' => 'bad_request'));
}
$lock = store_lock();
$now = time();

if ($action === 'forget') {
    @unlink(store_file());
    send(200, array('ok' => true, 'connected' => false));
}

if ($action === 'key') {
    $key = clean_key(isset($body['key']) ? $body['key'] : null);
    if (!$key) {
        send(400, array('ok' => false, 'error' => 'bad_format'));
    }
    $v = store_read();
    $attempts = array();
    foreach ((array) $v['attempts'] as $t) {
        if ($now - $t < 600) {
            $attempts[] = $t;
        }
    }
    if (count($attempts) >= KEY_ATTEMPTS) {
        send(429, array('ok' => false, 'error' => 'too_many_tries'));
    }
    $attempts[] = $now;
    $v['attempts'] = $attempts;
    try {
        $models = list_models($key);
    } catch (Upstream $e) {
        store_write($v);
        if (key_problem($e)) {
            send(401, array('ok' => false, 'error' => 'key_rejected'));
        }
        send(424, array('ok' => false, 'error' => 'ai_unreachable'));
    }
    $model = default_model($models);
    if (!$model) {
        store_write($v);
        send(424, array('ok' => false, 'error' => 'no_models'));
    }
    $v = array_merge(store_blank(), array('key' => $key, 'models' => $models, 'model' => $model, 'attempts' => $attempts));
    if (!store_write($v)) {
        send(200, array('ok' => false, 'error' => 'cannot_save'));
    }
    send(200, status_of($v));
}

$v = store_read();
if (!$v['key']) {
    send(200, array('ok' => true, 'connected' => false, 'rejected' => (bool) $v['rejected']));
}

if ($action === 'model') {
    $want = isset($body['model']) ? $body['model'] : null;
    $known = false;
    foreach ($v['models'] as $m) {
        if ($m['id'] === $want) {
            $known = true;
        }
    }
    if (!$known) {
        send(400, array('ok' => false, 'error' => 'bad_model'));
    }
    $v['model'] = $want;
    $v['brief'] = null;
    store_write($v);
    send(200, status_of($v));
}

// brief
$place = isset($body['place']) ? $body['place'] : null;
$data = isset($body['data']) ? $body['data'] : null;
if (!is_string($place) || strlen($place) < 1 || strlen($place) > 120 || !is_array($data) || !$data) {
    send(400, array('ok' => false, 'error' => 'bad_request'));
}
$fresh = isset($body['fresh']) && $body['fresh'] === true && $now - $v['last_fresh'] >= FRESH_MIN_GAP;
$hit = (is_array($v['brief']) && isset($v['brief']['place'], $v['brief']['ts'], $v['brief']['brief']) && $v['brief']['place'] === $place) ? $v['brief'] : null;
$base = array('ok' => true, 'connected' => true, 'model' => $v['model']);
if ($hit && !$fresh && $now - $hit['ts'] < CACHE_SECONDS) {
    send(200, array_merge($base, array('brief' => $hit['brief'], 'at' => (int) $hit['ts'], 'model' => $hit['model'], 'cached' => true)));
}
$day = gmdate('Y-m-d', $now);
if ($v['day'] !== $day) {
    $v['day'] = $day;
    $v['count'] = 0;
}
$old = array('brief' => $hit ? $hit['brief'] : null, 'at' => $hit ? (int) $hit['ts'] : null);
if ($v['count'] >= DAILY_CAP) {
    send(200, array_merge($base, $old, array('error' => 'daily_cap')));
}
if ($fresh) {
    $v['last_fresh'] = $now;
}
$v['count']++;
try {
    try {
        $brief = write_brief($v, $data);
    } catch (Upstream $e) {
        if ($e->status !== 404) {
            throw $e;
        }
        $models = list_models($v['key']);          // the chosen model has been retired: pick again, once
        $model = default_model($models, $v['model']);
        if (!$model) {
            throw new Upstream(0);
        }
        $v['models'] = $models;
        $v['model'] = $model;
        $brief = write_brief($v, $data);
    }
} catch (Upstream $e) {
    $err = $e->status === 429 ? 'quota' : 'ai_unreachable';
    if (key_problem($e)) {
        try {                                      // is it the key, or just this model?
            list_models($v['key']);
            $err = 'model_refused';
        } catch (Upstream $e2) {
            if (key_problem($e2)) {                // key deleted, expired or blocked
                store_write(array_merge(store_blank(), array('rejected' => true, 'attempts' => $v['attempts'])));
                send(200, array('ok' => true, 'connected' => false, 'rejected' => true));
            }
        }
    }
    store_write($v);
    send(200, array_merge($base, $old, array('model' => $v['model'], 'error' => $err)));
}
$v['brief'] = array('place' => $place, 'ts' => $now, 'brief' => $brief, 'model' => $v['model']);
store_write($v);
send(200, array('ok' => true, 'connected' => true, 'model' => $v['model'], 'brief' => $brief, 'at' => (int) $now, 'cached' => false));
