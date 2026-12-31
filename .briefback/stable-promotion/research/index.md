# Stable release promotion research

CLO-1238 separates preview builds from a reviewed Stable release. The current GitHub workflows publish desktop shell, OTA, and mobile separately from main, and use next for scheduled preview builds and the hosted backend. The desktop compatibility check in `apps/desktop/scripts/publish-ota.ts` compares the shipped shell inputs with the published shell tag. A shell release already includes a signed bootstrap and Linux packages. Mobile web assets are packaged in either native app, with independent Android and TestFlight publication.

Existing download feeds and release tags are the interface used by installed clients. The promotion workflow will call the same builders and keep their signing boundaries. Android manifests already include a monotonically increasing build code. A Stable TestFlight receipt supplies the corresponding publication record for iOS. See the plan for the pinned Git revision and the workflow permissions.

Evidence from GitHub: the v0.1.18 shell carried bundle 6437, so OTA skipped the separate publication. Stable Android was enabled and both Nightly mobile switches and the Stable TestFlight switch were off when inspected.
