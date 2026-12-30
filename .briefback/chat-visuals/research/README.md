# Chat visuals research

Feature task: CLO-1201

- The reported timeline is assembled from OpenDIL rows in an assistant message. Each time is measured independently in a proportional font, so the following labels drift. The markers start at the row's top edge instead of centering on the first line.
- The chart in the screenshot is a Mermaid flowchart. Markdown uses the shared Mermaid renderer, which currently selects Mermaid's stock light or dark theme. Mermaid 12.4.1 supports a host-selected hand-drawn look and custom base theme variables. The app rejects diagram-supplied renderer configuration and embeds the output as an image.
- The calculator uses an OpenDIL range control in an isolated frame. Clowdy supplies colors and a few CSS rules, while the library still determines the stock track and thumb geometry.
- Use the real Markdown and widget frame in Electron to measure the heading rhythm, check timeline columns, and exercise the slider and style preference at wide and narrow widths.
