# First try with the real GitHub

The module was written and tested against a fake GitHub. This is the list for the first try with the real one: what to fill in, then what to do. `<server>` is the public address of Cloud.

## 1. The App, in the order of its settings

Open the settings of `clowdy-app` as an owner of its account.

**General**

1. **Callback URL**: add `https://<server>/connect/github/callback`. Keep those that are there.
2. **Expire user authorization tokens**: leave as it is. The token of a person is revoked right after use.
3. **Request user authorization (OAuth) during installation**: off. With it on, the Setup URL cannot be used.
4. **Setup URL**: `https://<server>/connect/github`. **Redirect on update** stays off.
5. **Webhook**: make a secret first, for example with `openssl rand -hex 32`. Do step 2 below before you switch **Active** on, so the server already knows the secret. The address is `https://<server>/v1/integrations/github/events`, the content type `application/json`, SSL verification on.
6. **Client secrets**: generate one and copy it. GitHub shows it once.
7. Note the **App ID**, the **Client ID** and the name in the public link, `clowdy-app`.

**Permissions & events**

| Permission | Access |
| --- | --- |
| Repository: Contents, Pull requests | Read and write, there already |
| Repository: Issues, Checks, Actions | Read or more, there already |
| Repository: Metadata | Read, always there |
| Organization: **Members** | **Read, new** |

Subscribe to **Pull request**, **Issue comment**, **Pull request review**, **Pull request review comment** and **Check suite**. Save.

**Accept the new permission.** An owner of each account with the App gets a request by mail and under Settings → GitHub Apps → clowdy-app → Review request. Until it is accepted, Git works as before and connecting does not.

## 2. The server

Put the client secret and the webhook secret into two files that only the account of the backend can read (`chmod 600`). Then add to `backend.env`:

```
CLOWDY_BACKEND_GITHUB_APP_ID=6104719
CLOWDY_BACKEND_GITHUB_PRIVATE_KEY=/path/app.pem
CLOWDY_BACKEND_GITHUB_APP_SLUG=clowdy-app
CLOWDY_BACKEND_GITHUB_APP_CLIENT_ID=<client ID>
CLOWDY_BACKEND_GITHUB_APP_CLIENT_SECRET_FILE=/path/client-secret
CLOWDY_BACKEND_GITHUB_APP_WEBHOOK_SECRET_FILE=/path/webhook-secret
```

The first two are there already where Git goes through the App. The public address (`CLOWDY_BACKEND_PUBLIC_URL`), browser accounts and the web pages are needed too. Restart the backend, switch the webhook on, and look at **Advanced → Recent Deliveries**: the `ping` has to be answered with 200. A 401 means that the two secrets differ.

## 3. What to try

Use a repository that may be written to, with a folder in a Space of a team Organization and a shared device that is online.

| # | Do | Expect |
| --- | --- | --- |
| 1 | Settings → Organization → Connected services → Connect GitHub | GitHub asks once, then the page shows the accounts you own. Choose one. The app shows it, and **Check** is green |
| 2 | The same as somebody who is a member and no owner | The account is not offered |
| 3 | Folder → Edit → GitHub access for automations: allow push and pull requests | The access is on |
| 4 | Automations → New automation → Review a PR. Choose the device, create, switch on | No warning is left |
| 5 | Open a pull request from a branch of the repository | One run on the commit of the pull request, and one comment by the App |
| 6 | Push one more commit to it | No new run |
| 7 | Comment `@clowdy-app fix this` | The same chat goes on, pushes to the branch of the pull request and replies |
| 8 | Write a review with two comments on lines, both with the tag | One run. Both comments are in its chat |
| 9 | Write the tag inside code or in a quoted line | Nothing |
| 10 | Open a pull request from a fork with an account outside the team, and let that account tag | Nothing for both |
| 11 | Tag that pull request yourself | A run on the base branch. Its page says that the fork is read and not checked out |
| 12 | Let Fix a bug open a pull request, then tag it | The words arrive in the chat of Fix a bug. Review a PR starts nothing from the tag |
| 13 | Make its checks fail | The chat wakes once for the commit and repairs it |
| 14 | Switch the device off, tag again, switch it on within an hour | The message arrives when the device is back |
| 15 | Disconnect GitHub, then tag | Nothing starts |

When a step does nothing, look at **Recent Deliveries** first. No delivery means that the event is not subscribed or the permission is not accepted. A delivery with 200 that starts nothing was not meant for an automation, or the person is not on the team.

## 4. What only this try can tell

- Whether the membership can be read as soon as **Members** is accepted
- In what order the events of one review with several comments come (step 8)
- Whether `check_suite` names the pull request, and how many come with several CI services (step 13)
- How soon `refs/pull/<n>/head` has the commit that the event names (step 5)
- How an organization behind SAML looks on the page of accounts

Write what differs into [github-module.md](github-module.md).
