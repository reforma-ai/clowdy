# Visual review

Use this guide when doing a visual UI check (typically via a `design` or `qa` role sub-agent or thread) for meaningful layout, styling, or interaction changes. Skip launching the app or browser for trivial copy or one-value edits unless needed or requested.

1. **Read project design rules first:** Check `DESIGN.md`, `AGENTS.md`, or local UI skills in the repository to align with design tokens, spacing, typography, and component primitives.
2. **Inspect live states, not just the happy path:**
   - Empty state, loading/pending state, error state, populated state, and long/wrapped text.
   - Narrow and wide container widths, alignment, overflow, and dark/light theme contrast where applicable.
   - Keyboard focus ring, tab order, hover/pressed feedback, and interactive popovers/dialogs.
3. **Verify real output:** Capture screenshots or inspect DOM/computed layout of the actual running view. Report any remaining unverified states or visual defects clearly.
