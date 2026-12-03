# Driver for the throwaway daemon: python3 -I d.py <verb> [args]
#   agents                         -> the agent cards (id, status, signIn, models count, permissions)
#   cmd '<json>'                   -> POST /v1/commands with the body, prints the answer
#   items <chatId> [after]         -> the chat's stream items, trimmed
#   wait <chatId> [seconds]        -> poll items until the run is no longer running / waiting; prints new items
import json, sys, time, urllib.request, uuid

d = json.load(open('/tmp/clowdy-real-trial/data/daemon.json'))
base = f"http://127.0.0.1:{d['port']}"
hdr = {'Authorization': f"Bearer {d['token']}", 'content-type': 'application/json'}


def call(body, timeout=120):
    body = {**body, 'requestId': uuid.uuid4().hex}
    r = urllib.request.Request(base + '/v1/commands', data=json.dumps(body).encode(), headers=hdr, method='POST')
    try:
        return json.load(urllib.request.urlopen(r, timeout=timeout))
    except urllib.error.HTTPError as e:
        return {'http': e.code, 'body': e.read().decode()[:1000]}


def get(path, timeout=60):
    r = urllib.request.Request(base + path, headers=hdr)
    return json.load(urllib.request.urlopen(r, timeout=timeout))


def trim(item, n=700):
    s = json.dumps(item, ensure_ascii=False)
    return s if len(s) <= n else s[:n] + '…'


verb = sys.argv[1]
if verb == 'agents':
    data = get('/v1/agents')
    rows = data if isinstance(data, list) else data.get('agents', data)
    want = sys.argv[2:]
    for a in rows:
        if want and a['id'] not in want:
            continue
        print(json.dumps(a, ensure_ascii=False, indent=1)[:6000])
elif verb == 'cmd':
    print(json.dumps(call(json.loads(sys.argv[2])), ensure_ascii=False)[:4000])
elif verb == 'items':
    after = sys.argv[3] if len(sys.argv) > 3 else '0'
    rows = get(f'/v1/chats/{sys.argv[2]}/items?after={after}')
    rows = rows if isinstance(rows, list) else rows.get('items', rows)
    for i in rows:
        print(trim(i))
elif verb == 'wait':
    chat = sys.argv[2]
    secs = int(sys.argv[3]) if len(sys.argv) > 3 else 90
    after = sys.argv[4] if len(sys.argv) > 4 else '0'
    t0 = time.time()
    seen = 0
    last = []
    while time.time() - t0 < secs:
        rows = get(f'/v1/chats/{chat}/items?after={after}')
        rows = rows if isinstance(rows, list) else rows.get('items', rows)
        last = rows
        if rows:
            tail = rows[-1]
        time.sleep(2)
        snap = get('/v1/snapshot')
        runs = [r for r in snap.get('runs', []) if r.get('chatId') == chat or r.get('id') == chat]
        statuses = [r.get('status') for r in runs]
        if statuses and all(s not in ('running', 'queued', 'starting') for s in statuses):
            break
    for i in last:
        print(trim(i))
    print('STATUS', statuses if 'statuses' in dir() else None, 'after', round(time.time() - t0), 's')
if verb == 'snap':
    s = get(f'/v1/projects/{sys.argv[2]}/snapshot')
    for c in s.get('chats', []):
        print('CHAT', json.dumps({k: c.get(k) for k in ('id', 'title', 'engine', 'model', 'effort', 'titled')}))
    for r_ in s.get('runs', []):
        print('RUN', json.dumps({k: r_.get(k) for k in r_ if k in ('id', 'status', 'engine', 'model', 'effort', 'context', 'contextTokens', 'contextWindow', 'usage', 'error', 'summary', 'sessionTitle')})[:700])
