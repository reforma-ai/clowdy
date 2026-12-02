# Pi coding agent

## Integration routes

Pi is a model-independent, extensible coding-agent harness. Its own documentation describes interactive, print/JSON and JSONL RPC modes plus a TypeScript SDK. `pi --mode rpc` is Pi's protocol, not the ACP protocol used by Clowdy's v1 layer; the docs examined did not establish native ACP support. Pi delegates model access to separately configured providers, API keys or subscription logins. Upstream describes macOS, Linux and Windows installers and Node.js 22.19+.

One community option, [svkozak/pi-acp](https://github.com/svkozak/pi-acp), wraps the installed `pi --mode rpc` and exposes ACP over stdio. Its README calls it an MVP oriented toward Zed; claims include text and tool streaming, file diffs, usage, session load and terminal authentication. It stores a session map separate from Pi's session files. The README says ACP-provided MCP servers are accepted but not passed through and filesystem/terminal delegation is not supported. It lists pi 0.81+ while newer Pi and adapters may change the contract; test a pinned pair rather than assuming compatibility. The source repository's package manifest reported `0.0.35` and SDK `^0.26.0` when accessed, not proof that this specific pair works with the current Pi release.

Other projects take different approaches, including [@openma/pi-acp](https://github.com/openma-ai/pi-acp), which claims an in-process SDK integration and broader session/MCP support, and [@spacering/pi-acp](https://github.com/xintaofei/pi-acp), which wraps the installed Pi CLI. They are community projects, not Pi's native ACP implementation; evaluate their version requirements, supply chain, license, behavior, maintenance and failure modes before selection. Direct Pi RPC or SDK integration gives more control but requires another protocol layer and maintenance in Clowdy.

## Clowdy implications

Custom ACP processes already fit the registry shape in principle; this does not prove that any Pi adapter works. Clowdy normally exposes its task tools through a shell CLI (`catalog.ts`), so missing ACP-provided MCP forwarding is not automatically fatal for tasks, but shell access, prompts and child threads all need live verification. If a session is configured for MCP task access, the documented omission is material.

Pi's upstream README says subagents and plan mode are absent from its defaults and may be added through extensions. Do not assume Pi extension-created workers can be recognized as Clowdy child runs. Permission behavior varies by runtime and extensions: Clowdy's generic Ask setting only controls actual ACP permission requests; verify that the selected adapter emits enforceable requests before offering it as protective. Test model selection, multi-turn persistence, tool calls, cancellation, malformed messages and process cleanup with the selected version.

## Sources (accessed 2026-12-02)

- [Pi: coding agent README](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/README.md)
- [Pi: RPC protocol and lifecycle](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
- [svkozak/pi-acp README and limitations](https://github.com/svkozak/pi-acp)
- [svkozak/pi-acp package manifest](https://raw.githubusercontent.com/svkozak/pi-acp/main/package.json)
- [openma/pi-acp](https://github.com/openma-ai/pi-acp)

## Not checked

No Pi or ACP adapter on login PATH. No versions installed, no authenticated or dummy-model session, and no adapter source audit or Clowdy integration test. No claim of compatibility, permissions, or adapter ranking is established by documentation alone.
