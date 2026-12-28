import { expect, test } from 'bun:test';

import { watchedRuns } from '../src/runs/ciWatch';

test.each([
    ['gh run watch 123', [{ id: 123 }]],
    ['gh run watch --interval 30 123 --exit-status 2>&1 | tail -5', [{ id: 123 }]],
    ['cd app && GH_PAGER= gh run watch 123 -R acme/app', [{ id: 123, repo: 'acme/app' }]],
    ['gh run watch "123" --repo=ghe.acme.dev/acme/app', [{ id: 123, repo: 'ghe.acme.dev/acme/app' }]],
    ['timeout 600 gh run watch 123; gh run watch \\\n  124', [{ id: 123 }, { id: 124 }]],
    ['if true; then gh run watch 123; fi', [{ id: 123 }]],
    ["bash -lc 'gh run watch 123'", [{ id: 123 }]],
    ['/bin/zsh -lc "gh run watch 123 --exit-status"', [{ id: 123 }]],
    ['bash -lc gh run watch 123', [{ id: 123 }]],
    ['gh run watch', [{}]],
    ['gh run watch "$RUN" --exit-status', [{}]],
    ['gh run watch $(gh run list --limit 1 --json databaseId)', [{}]],
    ['gh run watch "$(gh run list --limit 1 --jq ".[0].databaseId")"', [{}]],
    ['gh run watch $(gh run list -L1) -R acme/app', [{ repo: 'acme/app' }]],
    ['gh run watch $(gh run list -L1 --jq "$(cat q)") -R acme/app', [{ repo: 'acme/app' }]],
    ['gh -R acme/app run watch 123', [{ id: 123, repo: 'acme/app' }]],
    ['gh run watch 123 -R "$REPO"', [{ id: 123 }]],
    ['gh run watch -R "$REPO"', []],
    ['log=$(gh run watch 123 2>&1)', [{ id: 123 }]],
    ['gh run watch > 5', [{}]],
    ['if gh run watch 123; then echo ok; fi', [{ id: 123 }]],
    ['bash -c "gh run watch 123" 2>&1', [{ id: 123 }]],
    ["cd x && bash -c 'gh run watch 123' && echo hi", [{ id: 123 }]],
    ['gh run list --json databaseId | xargs -n 1 gh run watch', [{}]],
    ['timeout -k 5 600 gh run watch 123', [{ id: 123 }]],
    ['env GH_PAGER= gh run watch 123', [{ id: 123 }]],
    ['git push && sleep 20 && gh run watch $(gh run list -L1)', [{ startedWithin: 30_000 }]],
    ['sleep 20; gh run watch $(gh run list -L1)', [{ startedWithin: 120_000 }]],
    ['# then gh run watch 123', []],
    ['gh run watch --help', []],
    ['gh run view 123', []],
    ['rg "gh run watch 123" docs', []],
    ['git commit -m "docs: no gh run watch 123"', []],
    ["cat > a.md <<'EOT'\ngh run watch 123\nEOT\nls", []],
    ['# gh run watch 123', []],
])('%s', (command, runs) => {
    expect(watchedRuns(command)).toEqual(runs);
});
