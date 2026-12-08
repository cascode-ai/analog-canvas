#!/usr/bin/env bash
# Build the browser SG13G2 runtime (Linux with Autotools, Rust 1.100.1,
# LLVM/Clang 18 with the WebAssembly backend, Python, Node and make).
# Usage: scripts/build-sg13g2-wasm.sh WORK_DIR OUT_DIR
set -euo pipefail

NGSPICE_REVISION=ebdaf58ec76a06ffaac7e0f138360dd1cf5ee4b6
OPENVAF_REVISION=5bd7c94c68e7d2a3f5d718864b5bb40cc2e2c6ba
IHP_REVISION=5e6d592e4002946a4616f798c357f0f3c06cf3b6
EMSDK_VERSION=3.1.74
export SOURCE_DATE_EPOCH=1774793340
WORK_DIR=$(mkdir -p "${1:?Specify a work directory}" && cd "$1" && pwd)
OUT_DIR=$(mkdir -p "${2:?Specify an output directory}" && cd "$2" && pwd)
cd "$WORK_DIR"

checkout() {
  local directory=$1 url=$2 revision=$3
  if [[ ! -d "$directory/.git" ]]; then
    git init --quiet "$directory"
    git -C "$directory" remote add origin "$url"
    git -C "$directory" fetch --quiet --depth 1 origin "$revision"
    git -C "$directory" checkout --detach FETCH_HEAD
  fi
  [[ $(git -C "$directory" rev-parse HEAD) == "$revision" ]]
  git -C "$directory" diff --quiet HEAD
}
checkout ngspice https://github.com/imr/ngspice.git "$NGSPICE_REVISION"
checkout openvaf https://github.com/OpenVAF/OpenVAF-Reloaded.git "$OPENVAF_REVISION"
checkout ihp https://github.com/IHP-GmbH/IHP-Open-PDK.git "$IHP_REVISION"

if [[ ! -d emsdk/.git ]]; then
  git clone --depth 1 --branch "$EMSDK_VERSION" https://github.com/emscripten-core/emsdk.git
fi
(cd emsdk && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION")
export EMSDK_QUIET=1
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh

# Relocatable ngspice and the OSDI modules use the same WebAssembly linker ABI.
# Keep the library symbols imported by the models in MAIN_MODULE=2 builds.
exports=_main,_malloc,_realloc,_log,_exp,_pow,_exp2,_snprintf,_memcpy
(
  cd ngspice
  [[ -x configure ]] || ./autogen.sh
  mkdir -p build-osdi-wasm
  cd build-osdi-wasm
  emconfigure ../configure --host=wasm32-unknown-emscripten \
    --disable-debug --disable-openmp --with-x=no --without-readline \
    --disable-xspice --enable-osdi --enable-cider=no \
    CFLAGS="-O2 -fPIC" CXXFLAGS="-O2 -fPIC" \
    LDFLAGS="-sMAIN_MODULE=2 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=8MB -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createNgspice -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=1 -sINVOKE_RUN=0 -sENVIRONMENT=web,worker,node -sEXPORTED_RUNTIME_METHODS=callMain,FS -sEXPORTED_FUNCTIONS=$exports"
  emmake make -j"${JOBS:-$(nproc)}"
)

export LLVM_SYS_181_PREFIX=${LLVM_SYS_181_PREFIX:-/usr/lib/llvm-18}
export OPENVAF_WASM_LD="$EMSDK/upstream/bin/wasm-ld"
(
  export PATH="$LLVM_SYS_181_PREFIX/bin:$PATH"
  export CC="$LLVM_SYS_181_PREFIX/bin/clang"
  cd openvaf
  cargo +1.100.1 build --locked --release --features llvm18 --package openvaf-driver --bin openvaf-r
)

mkdir -p "$OUT_DIR/vendor/sg13g2" "$OUT_DIR/sg13g2/osdi"
vaf="$WORK_DIR/openvaf/target/release/openvaf-r"
ihp="$WORK_DIR/ihp/ihp-sg13g2"
for model in psp103/psp103 psp103/psp103_nqs r3_cmc/r3_cmc; do
  "$vaf" -D__NGSPICE__ --target wasm32-unknown-emscripten \
    "$ihp/libs.tech/verilog-a/$model.va" -o "$OUT_DIR/sg13g2/osdi/${model##*/}.osdi"
done
cp -r "$ihp/libs.tech/ngspice/models" "$OUT_DIR/sg13g2/"
cp "$ihp/libs.ref/sg13g2_stdcell/spice/sg13g2_stdcell.spice" "$OUT_DIR/sg13g2/"
cp ihp/LICENSE "$OUT_DIR/sg13g2/LICENSE"
{
  printf '%s\n' "/* oxlint-disable -- Emscripten's generated loader (scripts/build-sg13g2-wasm.sh), vendored as built. */"
  cat ngspice/build-osdi-wasm/src/ngspice
} >"$OUT_DIR/vendor/sg13g2/ngspice.mjs"
cp ngspice/build-osdi-wasm/src/ngspice.wasm "$OUT_DIR/vendor/sg13g2/ngspice.wasm"
sha256sum "$OUT_DIR"/vendor/sg13g2/ngspice.* "$OUT_DIR"/sg13g2/osdi/*.osdi