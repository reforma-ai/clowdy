# Device workspace parity audit

This audit compares the everyday workspace on this device and on a device reached through Cloud or SSH. It follows up on [CLO-757's workspace parity work](../../enrolled-machine-parity/plan.md) and the Docker 1 draft report.

The app already uses the native daemon API and the same workspace components. Remote requests can still diverge at two boundaries: the app assembles the device project and draft key separately, and the remote proxy classifies requests before the daemon sees them. The draft regression exists at both boundaries. Cloud also adds relay availability, timeouts, and independently deployed peers. Desktop features that operate on the local OS have different requirements from workspace features.

- [Workspace routing and draft lifecycle](workspace.md) traces the confirmed regression, the UI state that can hide recovery actions, and the app boundary to consolidate.
- [Transport contract and verification](transport.md) maps the connection paths and describes a shared contract and executable parity checks.

The highest payoff is to run one draft lifecycle scenario through the real local and remote paths, then fix the route family and draft binding together. Extend the same checks to Git, files, terminal and reconnect as the contract is consolidated. The audit did not reproduce the particular journal state in the supplied screenshot or exercise the installed Docker 1 device.
