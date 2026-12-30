# Share an MCP server with your Organization

Organization administrators can share an HTTP endpoint or a command that runs
on the device executing the chat. Open **Settings → Organizations**, select the
Organization, and choose **Add MCP server** under **MCP servers**. Choose all
Spaces in the Organization or a specific Space, then save the server. Use
**Access** on its row to choose which members can use it.

From **Settings → Agents → MCPs**, you can also select a shared Space and
use the sharing switch when adding or editing a server. Organization-wide
servers appear under **Inherited from [Organization]** in that Space.

Members can switch off **Use on this account** for themselves. If a server asks
for OAuth, sign in from **Settings → Agents → MCPs** on the device that will
run the chat. Each member uses their own OAuth authorization. A static
authorization header or command environment value saved by an administrator
is part of the shared server configuration.

Start a supported agent session in an eligible Space to use the shared tools.
For configuration precedence and runtime details, see the
[MCP domain map](../.briefback/docs/map/mcp.md).
