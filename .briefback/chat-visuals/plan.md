# Refine chat diagrams and widget layout

Feature task: CLO-1201
Research: [Chat visuals](research/README.md)
Design reference: [DESIGN.md](../../DESIGN.md)

The user chose a style preference and asked for the classic mode to use Clowdy colors. Keep Classic as the initial choice. Apply the preference to chat Mermaid diagrams and preserve the Docs renderer and the restrictions on message-supplied configuration. Keep proportional numerals. The corrected timeline example uses fixed columns and centered markers.

## Stage 1: Align widgets and range controls

Task: CLO-1203
Working chat: current feature chat on clowdy/dev
Dependencies: none

- [x] Measure heading gaps in the real Markdown renderer and correct any mismatch in visual block spacing.
- [x] Verify a reusable timeline example with aligned labels and marker centers, and update the widget authoring recipe.
- [x] Style OpenDIL ranges with Clowdy tokens and check pointer and keyboard use.

## Stage 2: Add the Mermaid style preference and palette

Task: CLO-1202
Working chat: current feature chat on clowdy/dev
Dependencies: none

- [x] Expose Classic and Hand-drawn in Appearance and persist the choice through normal account preferences.
- [x] Draw chat Mermaid diagrams using Clowdy colors in both themes and looks. Check rendering, source visibility and a live style switch in Electron.
- [x] Run focused settings checks and review the integrated change.

## Verification

- Electron rendered the original timeline and the corrected example through chat Markdown and the isolated widget frame. All three time labels started at x=16 px, all three event labels at x=68 px, and the markers were within 1 px of the first-line center. The visual block and prose headings use the same 8 px box gap. On the light Retina screenshot, the last heading glyph and the Mermaid frame were 13 px apart.
- Real Chromium pointer input moved the range from 6 to 10, and the Right Arrow moved it to 11. The track is 4 px high and the thumb is 14 px wide.
- Electron rendered both Mermaid looks in light and dark. The Appearance control rerendered an existing diagram, persisted the choice, and still showed the original source. The desktop fixture checked widths of 380, 500, and 860 px. The review findings were fixed by scoping the preference to the chat stream, using an SVG-safe font stack, and hiding connectors behind opaque edge labels.
- The focused app test run passed 83 tests. App and components typechecks passed.

## Visual follow-up

- [x] Align timeline markers and text with the chat list inset on CLO-1203. Capture chat Markdown separately from Appearance so the screenshot shows the real gap above the heading.
- [x] Use the theme foreground for Mermaid node outlines on CLO-1202. Verify both modes against the light and dark backgrounds.

Electron rendered a real Markdown list above the timeline at 520 and 720 px. The heading gap is 12 px above and 8 px below. Time labels start at 20 px next to the native list at 20.55 px, with timeline marker centers at 10 px. The classic light diagram uses the near-black foreground stroke and the hand-drawn dark diagram uses the near-white foreground stroke.

## Stronger hand-drawn look

- [x] Strengthen the irregularity across shapes and connections, leaving the labels readable and Classic unchanged. Compare both looks and themes in Electron. Tracked in CLO-1202.

The first revision displaced SVG pixels, which made thin strokes look torn. The follow-up bends the vector outlines and connections by small amounts, using solid fills and preserving labels and arrow markers. Coincident strokes follow the same curve so they read as one line.

Electron comparisons covered flowcharts and sequence diagrams in both themes. A 400 px fixture checked fitting, source view, colored shapes and the window shape's dividers.
