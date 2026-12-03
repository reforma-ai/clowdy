# bun-less driver for the throwaway daemon: python3 -I chat-trial.py <agent> [ENV=VAL ...]
import json, sys, time, urllib.request, uuid
d = json.load(open('/tmp/clowdy-provider-trial/data/daemon.json'))
base = f"http://127.0.0.1:{d['port']}"
hdr = {'Authorization': f"Bearer {d['token']}", 'content-type': 'application/json'}
def call(body):
    body = {**body, 'requestId': uuid.uuid4().hex}
    r = urllib.request.Request(base + '/v1/commands', data=json.dumps(body).encode(), headers=hdr, method='POST')
    return json.load(urllib.request.urlopen(r, timeout=120))
def get(path):
    r = urllib.request.Request(base + path, headers=hdr)
    return json.load(urllib.request.urlopen(r, timeout=60))
agent = sys.argv[1]
env = dict(a.split('=', 1) for a in sys.argv[2:])
if env:
    print('agent.update', call({'type': 'agent.update', 'id': agent, 'env': env}).get('ok'))
proj = call({'type': 'project.add', 'name': f'trial-{agent}', 'folders': ['/tmp/clowdy-provider-trial/empty']})
pid = proj['data'].get('projectId') or proj['data'].get('id') or proj['data'].get('project', {}).get('id')
print('project', proj['ok'], pid, proj.get('error'))
chat = call({'type': 'chat.create', 'projectId': pid, 'engine': agent})
print('chat', chat['ok'], json.dumps(chat.get('data'))[:200], chat.get('error'))
cid = chat['data'].get('chatId') or chat['data'].get('id') or chat['data'].get('chat', {}).get('id')
sent = call({'type': 'chat.send', 'chatId': cid, 'text': 'Say hello'})
print('send', sent['ok'], json.dumps(sent.get('data'))[:200], sent.get('error'))
for _ in range(40):
    time.sleep(2)
    items = get(f'/v1/chats/{cid}/items')
    rows = items if isinstance(items, list) else items.get('items', [])
    kinds = [(i.get('kind') or i.get('type')) for i in rows]
    err = [i for i in rows if 'error' in json.dumps(i).lower()[:300] or i.get('kind') == 'error']
    if err or any(k in ('message', 'assistant') for k in kinds[-2:]):
        break
print(json.dumps(rows, indent=1)[:2500])
