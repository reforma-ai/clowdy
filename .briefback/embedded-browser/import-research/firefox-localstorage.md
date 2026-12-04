# Firefox localStorage: a synthetic round trip

Snapshot: 2026-12-04. **Feasible for a carefully limited first implementation:** read closed Firefox 161.0.1 profiles' unpartitioned, first-party HTTP(S) localStorage with schema 5.0, then stage an exact-origin merge into the dedicated Electron browser session. A synthetic macOS round trip passed. This does not establish reliable production import of arbitrary Firefox versions, running profiles, containers, partitioned storage or real sign-ins.

## Firefox's schema and scope

The [Firefox 161.0.1 source](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/localstorage/ActorsParent.cpp) creates `<profile>/storage/default/<encoded origin>/ls/data.sqlite`. `PRAGMA user_version` is `(major << 4) + minor`; 5.0 is 80. `database.origin` stores the serialized origin and optional origin-attribute suffix. `data` contains `key`, `utf16_length`, `conversion_type`, `compression_type`, `last_access_time` and `value`. This is a per-origin private implementation, not a stable public interchange contract.

[LSValue](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/localstorage/LSValue.h) and its [conversion code](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/localstorage/LSValue.cpp) define conversion type 1 as UTF-8 and type 0 as raw UTF-16 bytes, and compression type 0 as uncompressed and 1 as Snappy. The raw form matters for legal JavaScript strings containing unpaired UTF-16 surrogates. Validate the logical UTF-16 length and bound the decompressed size before allocation; reject unknown types or malformed values instead of silently changing them. Use entry arrays or a null-prototype map, not a normal object that treats keys such as `__proto__` specially.

The source includes a 4.0-to-5.0 migration that reads earlier names such as `utf16Length` and `compressed`. A reader for only version 80 must explicitly report other schema versions as unsupported; it must not silently assume an empty store. Firefox can also have older `webappsstore.sqlite` and `ls-archive.sqlite` migration data; their completeness and overlap with per-origin data were not tested. Firefox's [security documentation](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/docs/content-security/index.md) describes origin attributes including first-party domain, container ID, private-browsing ID and partition key. Do not strip a suffix and replay it as unpartitioned data; skip and count all nonempty attributes until a destination mapping is verified. Exclude privileged, opaque, extension and non-HTTP(S) origins.

Read the database's `origin`, not a guess based on directory name; validate the exact normalized scheme, hostname and port. Resolve only explicitly selected, discovered source profile paths, protect against symlinks and traversal, and handle percent encoding correctly if constructing SQLite URIs. Opening the test database via an unescaped URI failed because a partitioned directory name contained percent escapes; a proper `file:` URI encoded them successfully.

Firefox normally uses a rollback journal for this database, with WAL also possible for encrypted databases, according to the source comments. Even a database snapshot of a *running* Firefox can miss unflushed state in its memory. The successful experiment quit the disposable Firefox before opening read-only databases; it did not validate live copying, hot-journal recovery, encrypted stores or source mutation. Prefer an explicit source-browser-closed check, consistent read-only snapshot and actionable failure when those conditions are not met. Never alter or delete source locks or copy databases over an active Electron profile.

## Observed experiment

A stock Firefox 161.0.1 downloaded from Mozilla's official distribution, geckodriver 0.37.1, and Electron 45.2.1/Chromium 156 ran in separate temporary macOS profiles with two loopback HTTP servers. No user profile, network account or secret was accessed. Firefox was started with third-party partitioning enabled.

- Two first-party `127.0.0.1` origins on different ports produced separate schema-80 databases. The test data covered an ASCII string, `Ж😀`, an empty string, a 4,000-code-unit repetitive Snappy-compressed value and an unpaired UTF-16 surrogate.
- A `localhost` iframe under `127.0.0.1` produced a distinct database whose origin carried a `^partitionKey=...` suffix; the same localhost site as a top-level origin had its own database, and did not read the iframe's value.
- A temporary, read-only Node SQLite probe decoded all listed first-party strings, validated their UTF-16 lengths and skipped the attributed database. It used the MIT-licensed `snappyjs` package in `/tmp` for the experiment; this was not added to Clowdy. Exit 0.
- A separate temporary Electron profile already had distinct data on the two loopback ports. An isolated-world `Page.addScriptToEvaluateOnNewDocument`, after `Page.enable`, replayed each selected origin's values before that page's own script. Each port saw its own imported value, the other port's special values remained absent, and the existing unrelated value survived. Exit 0. See the synthetic probe scripts `/tmp/clowdy-firefox-ls-fixture.py`, `/tmp/clowdy-firefox-ls-decode.cjs` and `/tmp/clowdy-firefox-electron-roundtrip.cjs`; temporary files may be removed by the OS.

## Remaining implementation risks

The probe is a proof of concept, not a drop-in implementation. Its generated script replays on every navigation; that would resurrect data after a user logs out or deletes a value. A production design must apply each origin at most once, coordinate concurrent tabs and imports, handle redirect chains and third-party frames, and remove pending scripts after a confirmed attempt. Choosing when to consume a pending import on crash, navigation failure or partial quota failure is unresolved. Staged auth-bearing values must be protected at rest and kept out of application renderer IPC, logs, agent transcripts and remote daemons.

Merge behavior needs a clear conflict policy: the probe preserved existing keys and inserted missing ones, but a source value might then disagree with an existing cookie or other target-site state. `localStorage` access may fail by policy or quota; data writes can fire events in active tabs. Restrict to the chosen exact origin and top-level first-party context; re-check the final URL, not only the requested URL. `Page.addScriptToEvaluateOnNewDocument` is an experimental CDP mechanism and attaching a debugger can conflict with other DevTools users; fallback and cleanup need explicit handling.

Before claiming support, test real packaged macOS and Windows apps with disposable Firefox profiles and accounts; locked source and consistent snapshots; known and unknown schema versions, malformed/oversized compressed data and unpaired strings; container, private and partitioned origins; `http`/`https`/ports and redirects; malicious keys, iframe and concurrent tab behavior; quota/cancellation/crash/restart; an already-signed-in target; repeated import and logout. A successful storage replay does not prove a service accepts the session or that IndexedDB, service workers, cookies or device-bound credentials were transferred.

## Extraction pseudocode and bounds

The synthetic extractor followed this shape; it read only the generated profile and handled schema 80. The prototype **did not bound decompression before allocating** and did not test malformed inputs; the bounds below are requirements for an implementation, not observed passes.

```text
for each selected-profile storage/default/<entry>/ls/data.sqlite:
    open a consistent read-only snapshot without mutating the source
    require PRAGMA user_version == 80 and the expected data/database columns
    origin = SELECT origin FROM database  # require exactly one valid record
    if origin contains an origin-attribute suffix or is not an exact HTTP(S) origin:
        count as unsupported; continue
    for (key, utf16_length, conversion_type, compression_type, value) in SELECT ... FROM data:
        enforce bounded key, compressed bytes, utf16_length and per-origin total
        if compression_type == 1:
            parse Snappy's declared uncompressed-length varint before allocation
            reject a length above the configured cap or incompatible with utf16_length
            bounded-decompress and reject malformed or length-mismatched data
        else require compression_type == 0
        if conversion_type == 1: decode strict UTF-8
        else if conversion_type == 0: decode raw UTF-16 preserving lone surrogates
        else reject the row
        verify resulting JavaScript string length == utf16_length
        collect (origin, key, value) without mapping attributed origins to first-party
```

[Snappy's format](https://github.com/google/snappy/blob/main/format_description.txt) begins with the uncompressed length encoded as a varint of at most five bytes. A real parser must also bound compressed input and total origin/import sizes, verify the decoder does not write past its declared output, preserve raw UTF-16 semantics, and fail safely for unknown schema, malformed values, conflicting origin metadata or inconsistent snapshots. Which numerical limits fit Clowdy's product is a decision for implementation and verification.

The separate [inert import probe](inert-import.md) avoids retaining replay scripts, but a tested concurrent-writer race prevents it from guaranteeing non-overwrite in an active browser session without a verified coordination mechanism.

## Directory validation and an observed collision

Firefox 161's [`SanitizationUtils.cpp`](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/quota/SanitizationUtils.cpp) computes the directory by replacing each of `CONTROL_CHARACTERS` and `/ : * ? " < > | \\` in the serialized ASCII origin with `+`; [`QuotaManager`](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/quota/ActorsParent.cpp) uses that sanitized origin, and [`OriginParser`](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_161_0_1_RELEASE/dom/quota/OriginParser.cpp) treats `+` as a separator, with special handling for bracketed IPv6. It is unsafe to reverse the filename by splitting on `+`. Read `database.origin`, reject origin attributes, validate a canonical HTTP(S) origin without credentials, and compare its **forward-sanitized** form with the directory name. Punycode normalization and default-port omission are part of canonical URL identity. This comparison is necessary but, as the next observation shows, not sufficient for source-data attribution.

Synthetic Firefox 161 through a local HTTP proxy produced:

| Input | Stored origin | Directory |
| --- | --- | --- |
| `http://[::1]:80/` | `http://[::1]` | `http+++[++1]` |
| `http://[::1]:54321/` | `http://[::1]:54321` | `http+++[++1]+54321` |
| `http://bücher.example:54321/` | `http://xn--bcher-kva.example:54321` | `http+++xn--bcher-kva.example+54321` |

The same fixture visited both `http://test:8080` and `http://test+8080`, which forward-sanitize to the **same** `http+++test+8080` directory. In both visitation orders Firefox produced one database. Its `database.origin` named the first origin, but the stored synthetic value had been written by the second origin. Thus even a canonical origin plus matching directory does not prove the source value belongs to that origin. This is an observed on-disk fixture result, not a claim about live Firefox same-origin behavior. Conservatively skip source origins with non-default ports and literal `+` in the hostname unless an independent, verified way to rule out collisions is found; further test IPv6, filesystem normalization, trailing dots and Windows semantics. Do not silently treat skipped data as imported.

A new disposable Firefox 161 fixture is at `/var/folders/9k/1_f49z7n6yg06v63t12ttvpc0000gn/T/clowdy-firefox-origin-fixture-lej665wq/profile`. Its eligible `http://safe.example` has synthetic `marker`, `short`, `unicode`, `large`, `empty` and `unpaired` values as recorded in `/tmp/clowdy-firefox-default-origin-fixture.py`; it also contains a collision case that must be skipped. The profile was generated through a local proxy and contains no user data. It may be removed by the OS.
