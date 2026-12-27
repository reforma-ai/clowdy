/** Fixed installation programs, chosen on the daemon. No request data enters a command. */
export function browserInstallScript(distro: 'ubuntu' | 'debian', apt: string, sudo?: string): string {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const run = `${sudo ? `${quote(sudo)} -- ` : ''}${quote(apt)}`;
    if (distro === 'debian') {
        return `set -eu\n${run} update\n${run} install -y --no-install-recommends chromium-headless-shell chromium-sandbox`;
    }
    // The privileged shell creates and consumes every trust input in its private directory.
    // The isolated lookup never merges Google with administrator-configured source entries.
    const script = `set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
HOME=/root
export PATH LC_ALL HOME
unset APT_CONFIG CURL_HOME GNUPGHOME GPG_AGENT_INFO
umask 077
apt-get update
if apt-cache policy google-chrome-stable | grep -Eq 'Candidate: [0-9]'; then
    exec apt-get install -y --no-install-recommends google-chrome-stable
fi
apt-get install -y --no-install-recommends ca-certificates curl gnupg
work=$(mktemp -d /tmp/clowdy-browser-install.XXXXXXXX)
trap 'rm -rf "$work"' EXIT HUP INT TERM
mkdir -m 700 "$work/gnupg" "$work/lists" "$work/cache"
curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 30 --max-time 120 https://dl.google.com/linux/linux_signing_key.pub -o "$work/google.asc"
gpg --batch --homedir "$work/gnupg" --import "$work/google.asc"
gpg --batch --homedir "$work/gnupg" --export EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796 > "$work/google.gpg"
test -s "$work/google.gpg"
printf '%s\\n' "deb [signed-by=$work/google.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > "$work/sources.list"
isolated_apt() {
    apt-get -o "Dir::Etc::sourcelist=$work/sources.list" -o Dir::Etc::sourceparts=- -o "Dir::State::lists=$work/lists" -o "Dir::Cache=$work/cache" -o APT::Sandbox::User=root "$@"
}
isolated_apt update
cd "$work"
isolated_apt download google-chrome-stable
# Dependencies come from the existing authenticated distribution sources
apt-get install -y --no-install-recommends "$work"/google-chrome-stable_*.deb`;
    return sudo ? `exec ${quote(sudo)} -- /bin/sh -c ${quote(script)}` : script;
}
