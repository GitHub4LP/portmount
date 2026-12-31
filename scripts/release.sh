#!/bin/sh
set -eu

printf '%s\n' "$1" | grep -Ex 'v[0-9]+[.][0-9]+[.][0-9]+'

export RUSTUP_TOOLCHAIN=1.101.0
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc-posix

if ! command -v "$CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER" >/dev/null; then
    apt-get update
    apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64-posix
fi
rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --no-self-update \
    --component rustfmt,clippy --target wasm32-unknown-unknown

tools=$(mktemp -d)
trap 'rm -rf -- "$tools"' EXIT
node=v24.24.0
curl -fsSL --retry 3 "${NODE_DIST:-https://nodejs.org/dist}/$node/node-$node-linux-x64.tar.xz" -o "$tools/node.tar.xz"
echo "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  $tools/node.tar.xz" | sha256sum -c -
tar -xJf "$tools/node.tar.xz" -C "$tools" --strip-components=1

version=0.2.132
bindgen=wasm-bindgen-$version-x86_64-unknown-linux-musl
curl -fsSL --retry 3 "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$version/$bindgen.tar.gz" -o "$tools/bindgen.tar.gz"
echo "b541dbefbab6f8aa68dd86bc0f52a3877bd5ef042bc851639616536ead9bc630  $tools/bindgen.tar.gz" | sha256sum -c -
tar -xzf "$tools/bindgen.tar.gz" -C "$tools/bin" --strip-components=1 "$bindgen/wasm-bindgen"
export PATH="$tools/bin:$PATH"

npm ci --no-audit --no-fund
npm test
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo clippy -p portmount-rewriter --target wasm32-unknown-unknown --locked -- -D warnings

build_target() {
    rustup target add "$1"
    cargo build --release --locked --target "$1"
    cp "${CARGO_TARGET_DIR:-target}/$1/release/portmount${3:-}" "dist/portmount-$2${3:-}"
}

mkdir dist
build_target x86_64-unknown-linux-musl linux-amd64
build_target aarch64-unknown-linux-musl linux-arm64
build_target x86_64-pc-windows-gnu windows-amd64 .exe
(cd dist && sha256sum portmount-* > SHA256SUMS)
