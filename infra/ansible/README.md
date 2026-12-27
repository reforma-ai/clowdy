# Provision or move Clowdy Cloud

These playbooks use a dedicated Debian 13 host on x64 or arm64, an SSH account with sudo, Python 3 on the host, and Ansible on the controller. PostgreSQL 17 runs as a system service on loopback. The Clowdy backend runs as the `clowdy` user and Caddy serves the public HTTPS origin.

## Prepare the destination

Copy `inventory.example.yml` outside the repository and set the new host's SSH address separately from `clowdy_public_host`. Keep that hostname at `cloud.clowdy.app` when moving the existing Cloud. Obtain the Linux server archive from the **same release as the source** and the SHA-256 from its trusted build. If the CI artifact was not retained, identify the deployed revision from the matching workflow run and rebuild from that checkout. Use the installed version and the destination architecture.

```sh
bun apps/daemon/scripts/server-bundle.ts /path/to/output 531.144 linux-x64
```

The archive is local to the Ansible controller.

Keep the deployment variables in a private file outside the checkout, or encrypt the file with Ansible Vault. Supply these values in that file:

```yaml
clowdy_release_version: "531.144"
clowdy_release_archive: "/path/to/clowdy-server-531.144-linux-x64.tar.gz"
clowdy_release_sha256: "<64 lowercase hex digits from the trusted build>"
clowdy_postgres_password: "<at least 24 letters, digits, underscores or hyphens>"
clowdy_backend_extra_env:
  CLOWDY_BACKEND_AUTH_MODE: closed
```

Replace the example release with the source release. Use a new database password on the destination and keep it for subsequent runs. Copy the source's auth mode and any required SMTP, Google, GitHub or GitHub App settings into `clowdy_backend_extra_env`. Install the corresponding secret files separately, at the absolute paths in those settings, as mode 0600 files readable by `clowdy`. Use values without literal quotes, backslashes or newlines in the environment mapping.

From this directory:

```sh
ansible-galaxy collection install -r requirements.yml
ansible-playbook -i /path/to/inventory.yml provision.yml -e @/path/to/private-vars.yml
```

The first run leaves the backend and proxy stopped. Reapplying the playbook with the same inputs preserves the installed release and data. GitHub Actions continues to handle version upgrades through `clowdy-server upgrade`. After an upgrade, use the new release in the deployment variables before reapplying Ansible. On an already activated host, pass `-e clowdy_activate=true` when reapplying the configuration.

## Host protection

`tasks/protect.yml` runs before the proxy goes public. It turns off SSH passwords, so connect with a key. It closes every incoming port except SSH, 80 and 443, turns on automatic security updates, and installs [CrowdSec](https://docs.crowdsec.net) with its nftables component. CrowdSec bans an address for 4 hours, and 4 hours longer each next time, for:

- one request to a decoy
- more than 2000 requests at once, or more than 100 a second for long
- guessing SSH logins

The decoys are in `templates/Caddyfile.j2`: `/.env`, `/.git/config`, `/wp-login.php` and similar paths that only scanners ask for. They answer with invented data that leads nowhere. Requests a browser makes for a page elsewhere get a 404 and no ban, so that page cannot get its visitors banned. Never put a working route on these paths, and do not open them from your own address.

A ban closes every port, SSH included. Put the addresses you manage the host from in the private variables, and they are never banned:

```yaml
clowdy_trusted_ips: ["198.51.100.7"]
```

Commands on the host:

```sh
sudo cscli decisions list               # who is banned and why
sudo cscli decisions delete --ip 1.2.3.4 # unban
sudo cscli allowlists inspect clowdy-trusted
```

CrowdSec stays local: it sends nothing out and does not use the shared blocklist, which also lists VPN exits and cloud ranges and could cut off real users and the GitHub runners that deploy over SSH. The proxy log leaves out queries, cookies and credentials.

These rules stop scanners and floods from single addresses. A distributed attack that fills the network link has to be filtered before the host, by the hosting provider or a proxy service.

## Rehearse the restore

Use a fresh destination for each rehearsal and final restore. Pause source writes while taking a PostgreSQL custom-format dump (`pg_dump -Fc`) and copying the files from the same point in time. For the final backup, keep the source backend stopped. Copy these items to a root-owned, mode 0700 directory on the destination over an authenticated channel:

| Backup item | Source |
| --- | --- |
| `backend.dump` | Custom-format PostgreSQL dump of the Clowdy database |
| `local-credentials.json` | Backend data directory, normally `~/.local/share/clowdy/backend/` |
| `task-attachments/` | Backend data directory. Include an empty directory if there are no attachments |

Keep a protected copy of this backup outside both hosts. Copy the settings and secret files from the source separately. Run the restore against the destination:

```sh
ansible-playbook -i /path/to/inventory.yml restore.yml -e clowdy_backup_dir=/root/clowdy-backup
```

The restore requires the backend to be inactive and disabled and the target database to be empty. PostgreSQL restores in a single transaction. If it fails, a marker blocks activation. Compare the error with the backup and retry the same backup on the empty target, or use a fresh destination. If a run was interrupted after the database committed, the pending marker and nonempty database call for verification of the database and files before activation. Rebuilding a disposable destination is the simplest way to retry that case.

## Activate and cut over

To test the real hostname before changing DNS, put a valid certificate chain and key for that hostname on the new host. Set `clowdy_tls_cert` and `clowdy_tls_key` to those paths and ensure Caddy can read them. Keep the key private. If both paths are omitted, Caddy obtains and renews the public certificate automatically once public DNS and incoming HTTP/HTTPS reach the host. With supplied certificate paths, renew those files and reload Caddy before the certificate expires.

```sh
ansible-playbook -i /path/to/inventory.yml provision.yml -e @/path/to/private-vars.yml -e clowdy_activate=true
curl -fsS --resolve cloud.clowdy.app:443:NEW_IP \
    -H 'Sec-Fetch-Site: same-origin' https://cloud.clowdy.app/auth/capabilities
```

Before the final cutover, verify account sign-in, an existing Organization and Space, and a task attachment download. Prevent test writes from reaching the live service during a rehearsal. When ready for the final backup, pause automatic deployments and keep the old backend stopped. After restoring and validating the destination, update DNS, confirm enrolled machines reconnect, then enable automatic deployments again. Authorize the deploy SSH key for the new `clowdy` account and update the GitHub Actions host, port if needed, and pinned host key. If the new backend has accepted writes, preserve those writes before returning traffic to the old one.

The procedure and commands for the server package are in the [Linux server guide](../../apps/daemon/server/README.md#hosted-postgresql).
