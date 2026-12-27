import getpass
import json
import pathlib
import socket
import subprocess
import sys
import tempfile
import time

def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]

def wait_ready(predicate, process, logs):
    for _ in range(100):
        if process.poll() is not None:
            raise RuntimeError(''.join(p.read_text() for p in logs))
        if predicate(): return
        time.sleep(.04)
    raise RuntimeError('SSH fixture did not become ready: ' + ''.join(p.read_text() for p in logs))

def tcp_open(number):
    try:
        with socket.create_connection(('127.0.0.1', number), .1): return True
    except OSError:
        return False

daemon_port, site_port = map(int, sys.argv[1:3])
with tempfile.TemporaryDirectory(dir='/tmp', prefix='c1034-ssh-') as temp:
    root = pathlib.Path(temp)
    for key in ('host', 'client'):
        subprocess.run(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(root / key)], check=True)
    ssh_port = port()
    forward_port = port()
    while forward_port == ssh_port:
        forward_port = port()
    user = getpass.getuser()
    (root / 'sshd.conf').write_text(f"""ListenAddress 127.0.0.1
Port {ssh_port}
HostKey {root}/host
PidFile {root}/sshd.pid
AuthorizedKeysFile {root}/client.pub
AllowUsers {user}
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
AllowTcpForwarding local
PermitOpen 127.0.0.1:{daemon_port} 127.0.0.1:{site_port}
PermitTTY no
ForceCommand /usr/bin/false
""")
    (root / 'known_hosts').write_text(f'[127.0.0.1]:{ssh_port} ' + (root / 'host.pub').read_text())
    socks = root / 'socks'
    server_log = root / 'server.log'
    client_log = root / 'client.log'
    with server_log.open('w') as server_output, client_log.open('w') as client_output:
        server = subprocess.Popen(['/usr/sbin/sshd', '-D', '-e', '-f', str(root / 'sshd.conf')], stderr=server_output)
        client = None
        try:
            wait_ready(lambda: tcp_open(ssh_port), server, [server_log])
            client = subprocess.Popen([
                '/usr/bin/ssh', '-F', '/dev/null', '-N', '-p', str(ssh_port), '-i', str(root / 'client'),
                '-o', 'StrictHostKeyChecking=yes', '-o', f'UserKnownHostsFile={root}/known_hosts',
                '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
                '-o', 'ExitOnForwardFailure=yes',
                '-L', f'127.0.0.1:{forward_port}:127.0.0.1:{daemon_port}', '-D', str(socks), f'{user}@127.0.0.1',
            ], stderr=client_output)
            wait_ready(lambda: tcp_open(forward_port) and socks.exists(), client, [client_log, server_log])
            print(json.dumps({'url': f'http://127.0.0.1:{forward_port}', 'socks': str(socks)}), flush=True)
            sys.stdin.readline()
        finally:
            for process in (client, server):
                if process is not None and process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)
