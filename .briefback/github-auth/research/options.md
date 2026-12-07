# GitHub authorization options

## Comparison

| Option | Repository scope | Actor | Hosting | Trade-off |
|---|---|---|---|---|
| GitHub App, user token | User AND app permissions AND installed repositories | User via Clowdy App | No private key/service for device flow | Best fit for an interactive, local-first product |
| GitHub App, installation token | Installed repositories; one token may be narrowed further to individual repositories and permissions | `clowdy[bot]` | Trusted signer or self-hosted App key | Best for unattended operations and short-lived per-repository bot credentials |
| Fine-grained PAT | One resource owner, chosen repositories and explicit permissions | User | None | Manual creation, expiry/rotation, functional restrictions |
| OAuth app or ordinary gh login | Broad OAuth scopes, including all repositories accessible under `repo` unless restricted at organization level | User | None possible | Does not satisfy repository-specific consent |
| Deploy key | One repository; read-only or write | SSH key | None | Useful for Git only, no PR API, non-expiring |
| Dedicated machine user | Repositories that account can access | Separate GitHub account | None | Manual account administration and access management; broader token within that account |

## 1. GitHub App acting on the user’s behalf

Register a public-installable GitHub App with only required permissions. The user installs it via the GitHub repository picker (`Only select repositories`) for their own account or an organization, then authorizes Clowdy as a user. Organization admin policy may require someone else to approve installation. Use `GET /user/installations` and the repository list for an installation to show available repositories. Re-authorize, extend or revoke access through GitHub. The authorization alone is not installation; both must be in place to access selected private repositories. Public data can remain publicly readable and should not be presented as an additional private repository grant.

GitHub's documented device flow requires the public client ID only. The user authorizes in the browser; the app receives a user access token and rotating refresh token. The access token expires after eight hours and the refresh token after six months by default. Refresh does not require a client secret for device-flow tokens. GitHub recommends PKCE with its authorization-code flow where usable and limits device flow to suitable headless/native/CLI cases. For Clowdy this makes device flow a plausible option without a hosted service, including a headless remote daemon; desktop PKCE is also worth evaluating. No private key is needed for this mode. User token activity is attributed to the user with the app indicated. GitHub also accepts user tokens for HTTP Git (Contents permission). A user token can cover multiple repositories that the installation/user grants overlap on; there is no per-operation cryptographic narrowing comparable to installation tokens, so the application should not pretend otherwise.

## 2. GitHub App installation (bot)

Separate identity, short-lived installation credentials: GitHub permits issuance for selected repository IDs and reduced permissions, expiring after one hour. The app can continue acting when the installing user leaves an organization, which is useful for unattended jobs but is not equivalent to that user's current access. A shared public Clowdy App private key would be able to authenticate every installation and cannot ship in an Electron app or its daemon download. A production token issuer would hold the private key outside clients, prove that the caller can use the requested installation/repository, and issue only short-lived least-privilege credentials. A service that issues tokens without verifying that caller/repository binding would undo the security benefit. A bring-your-own private GitHub App owned by the user's organization is another option for self-hosted installations; key custody, rotation and installation authorization then remain the self-hoster's responsibility. Avoid placing private keys on untrusted agent machines.

## 3. Fine-grained access token and other alternatives

Fine-grained PATs can limit the resource owner, repositories, and operations, and work without Clowdy registering an app or hosting anything. GitHub CLI itself accepts such a token through an explicitly supplied environment, so the CLI could be an implementation detail of a tightly scoped built-in operation. Do not use a global token or mutate the user's shared gh configuration. A manual fine-grained PAT cannot currently cover multiple owners in one token, has outside-collaborator and public-repository contribution gaps, and does not support Checks API; organization policy may require approval. This is therefore a fallback rather than equal feature parity.

An OAuth app uses comparatively broad scopes. Creating a custom OAuth client alone does not solve the user's objection. Ordinary gh is not intrinsically insecure; its ambient account-wide grants are what need changing. A separate, restricted machine account may be useful to teams that already have one, but is more management overhead than a GitHub App. Deploy keys are single-repository and appropriate to an SSH-only use case; they cannot read PR metadata or create PRs via GitHub and do not automatically expire. None gives the desired complete browser-install experience by itself.

## Initial permission candidates

- Metadata read, Contents read for clone/fetch; Contents write for publishing existing branches and push.
- Pull requests read/write for PR display/history/create. Checks read and Commit statuses read for CI summary. Test the actual GraphQL query; GraphQL fields may require other permissions or not be available under a given token type.
- Workflows write only if users need to push changes to `.github/workflows`. Do not offer bypass of branch protection or organization rules.
- Issues, secrets, organization administration, account permissions and repository Administration write are not blanket prerequisites for ordinary source control. Issue-related actions and settings would need justified additional permissions if ever supported.
- Publishing an unhosted repository is a distinct capability. Current documentation lists Administration write or Repository creation write for create endpoints. Validate either with a selected-repository App; a new repository does not already belong to the selected set. Prefer a browser create/install continuation or separate explicit grant over automatically requesting broad Administration access. Verify token type and applicable policy in real GitHub test accounts.

## Ranked product directions

1. **Local-first:** GitHub App user tokens, the user's repository picker in GitHub, current daemon connecting to selected repositories, preserving Git for actual tree and remote operations. No Clowdy cloud credential service necessary. Offer existing credentials as separately chosen compatibility mode; no silent fallback on an unapproved repository. Keep built-in authorization secret from agent context. A narrowed GitHub App credential is a meaningful improvement even if arbitrary shell agents remain independently privileged.
2. If the product requires a named bot and unattended jobs (including access independent of an individual user), evaluate trusted short-lived installation-token issuance plus a bring-your-own-app mode for self-hosters. More operational/security upkeep, but stronger per-operation repository narrowing.
3. Fine-grained PAT fallback for users who cannot install Clowdy's GitHub App or do not want its connection. Document incomplete feature support and clearly distinguish the existing native Git/gh credential mode.

These are recommendations, not confirmed decisions. Open issues: whether bot authorship matters, whether a shared service is acceptable, whether credential handling must cover arbitrary agent commands, remote keyring availability, API permissions and test matrix, and what to do about repository creation and Git SSH remotes. No actual app or tokens were created.

## Official sources (read 2026-12-07)

- [GitHub Apps compared with OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/differences-between-github-apps-and-oauth-apps)
- [GitHub App user access token generation, including native device flow](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
- [Refreshing user tokens and device-flow secret exemption](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens)
- [User attribution and effective permissions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user)
- [Installation access token issuance](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- [App best practices, native clients and private key custody](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app)
- [App permission choices, including HTTPS Git and workflow files](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)
- [REST endpoint permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)
- [Repository creation API](https://docs.github.com/en/rest/repos/repos)
- [Installation repository discovery](https://docs.github.com/en/rest/apps/installations)
- [Fine-grained PAT limitations](https://docs.github.com/en/enterprise-cloud@latest/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- [Deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)
- [GitHub CLI auth login](https://cli.github.com/manual/gh_auth_login)
