set -e
W=$(mktemp -d /tmp/clowdy-perf/sub.XXXX); export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
G=/opt/homebrew/bin/git; cd $W; $G init -q lib; cd lib; for i in 1 2 3; do echo $i > f$i; done; $G add .; $G commit -qm a; cd ..
$G init -q app; cd app; $G -c protocol.file.allow=always submodule --quiet add $W/lib lib; $G commit -qm b
sleep 1.2; touch lib/f1 lib/f2; I=$W/app/.git/modules/lib/index
h() { shasum $I | cut -c1-12; stat -f '%m' $I; }
echo "before:"; h
cat > $W/t.ts <<X
const { countChanges } = await import(process.argv[2] + '/apps/daemon/src/git/state.ts');
console.log('changes', await countChanges('$W/app'));
X
CLOWDY_DATA_DIR=$W/data PATH=/opt/homebrew/bin:$PATH bun $W/t.ts $1; echo "after:"; h
rm -rf $W
