# Linux device auto-updates research

**Task:** `CLO-878`

The desktop SSH updater compares the installed server with its own bundle version and sends an authenticated package through SSH. Cloud pairing by itself performs no installation work. The release workflow uploads architecture-specific packages and a signed versioned server manifest before advancing the signed OTA manifest. The server control script already checks active runs, backs up data, switches releases, restarts services, verifies health, and rolls back an unhealthy release.

- `apps/desktop/src/main/remote/updateProbe.ts` and `install.ts` — current SSH updater.
- `apps/desktop/src/main/serverManifest.ts` and `bundleManifest.ts` — release verification.
- `apps/desktop/scripts/publish-ota.ts` — asset publication order and public release key input.
- `apps/daemon/server/clowdy-server.sh` — package installation, user-systemd and managed background services.
- `apps/daemon/server/unit.ts` and `ctl.ts` — generated service configuration and bundled control helper.
- [Device settings routing](device-settings.md) — authentication, routing, and UI entry points.

The existing release assets and source were inspected. Live devices and the cloud deployment were outside the investigation.
