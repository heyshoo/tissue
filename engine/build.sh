#!/bin/sh
# Compiles the engine: Napkin at the commit in engine/NAPKIN-COMMIT, with engine/patches and engine/wasm, to engine/napkin.wasm.
# You only need this after a change in engine/. The compiled file is in the repository.
#
#   engine/build.sh          needs Docker on x86-64 Linux, about 9 GB of memory for it, and git. It calls itself again inside.
#
# Afterwards run `node engine/page.mjs` when the page of Napkin or a patch of it changed, then `npm start`.
set -eu
cd "$(dirname "$0")"
here=$PWD

if [ "${1:-}" != inside ]; then
  [ -d upstream/.git ] || git clone https://github.com/rassul-red/napkin-canvas upstream
  git -C upstream checkout -q "$(cat NAPKIN-COMMIT)"
  docker build -t tissue-engine .
  exec docker run --rm --user "$(id -u):$(id -g)" --memory "${MEM:-9g}" --memory-swap "${MEM:-9g}" -v "$here:/work" tissue-engine \
    sh -c 'ulimit -s 1000000; sh /work/build.sh inside'
fi

src=$here/target/wasm-src
export HOME="$here/target/home"
mkdir -p "$src" "$HOME"
# A fresh copy of Napkin with our changes. The compiler's cache in .blood/ stays: it goes by content.
find "$src" -mindepth 1 -maxdepth 1 ! -name .blood ! -name target -exec rm -rf {} +
for f in upstream/*; do
  case "$f" in upstream/docs|upstream/recipes|upstream/packaging|upstream/deploy|upstream/skills|upstream/scripts|upstream/tools) ;; *) cp -a "$f" "$src/" ;; esac
done
for p in patches/*.patch; do echo "patch $p"; (cd "$src" && git apply "$here/$p"); done
cp -a wasm "$src/pkg/napkin_wasm"

cd "$src"
[ -d .blood/pkgs ] || blood pkg fetch
# Blood allows only a few wasm ld flags in the manifest, so wrap wasm-ld: linear memory at most 96 MB, and a stack of 4 MB
# instead of 1, as deeply nested pages need it (native Napkin has 8).
ldwrap="$here/target/wasm-ld-96m.sh"
cat > "$ldwrap" <<'LD'
#!/bin/sh
exec wasm-ld "$@" --max-memory=100663296 -z stack-size=4194304
LD
chmod +x "$ldwrap"
export BLOOD_WASM_LD="$ldwrap"
blood build napkin_wasm --target wasm32-unknown-unknown --emit cdylib -o "$here/target/napkin.wasm"
cd "$here"
wasm-opt -O2 --enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int \
  --enable-multivalue --enable-reference-types --enable-simd target/napkin.wasm -o napkin.wasm
echo "engine/napkin.wasm: $(wc -c < napkin.wasm) bytes"
