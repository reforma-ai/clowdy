# Client installation research

CLO-430 asks how provider settings can install and update clients in the execution environment. The registry currently discovers an executable and its installed version; it does not check for an available release or maintain installation jobs. Provider declarations already supply optional behavior, so installation metadata and actions belong there rather than in a second list of provider IDs.

See [architecture and sources](architecture.md) for the code path, current vendor methods, and the BB and Orca comparison. The sources were consulted on 2026-12-02. No installer, daemon, sign-in, or actual remote environment was run. Exact installation ownership, Windows shims, version pins, concurrent runs, and provider-specific release channels require further verification before an automatic update can be offered safely.
