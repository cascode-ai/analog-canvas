# Resvg WebAssembly

The headless exporter uses [resvg-js v2.6.2](https://github.com/thx/resvg-js/tree/9ca058462ac529120c8cc84ddcd6fef644cc5406)
under [MPL 2.0](LICENSE). [render-viewport.patch](render-viewport.patch) adds a
viewport render to the WASM binding so one parsed tree supplies the ink bounds
and writes the fitted PNG.

Build from that revision with the patch and [Cargo.lock](Cargo.lock). Use Rust
1.88.0 with the `wasm32-unknown-unknown` target and wasm-bindgen-cli 0.2.100.

```sh
cargo_home="${CARGO_HOME:-$HOME/.cargo}"
RUSTFLAGS="--remap-path-prefix=$PWD=/src/resvg --remap-path-prefix=$cargo_home=/cargo" \
  cargo +1.88.0 build --release --locked --target wasm32-unknown-unknown
wasm-bindgen target/wasm32-unknown-unknown/release/resvg_js.wasm \
  --target web --omit-default-module-path --out-name resvg --out-dir generated
```

Use the generated `resvg_bg.wasm`, and copy `resvg.js` and `resvg.d.ts` as
`resvg.mjs` and `resvg.d.mts`. The bundled WASM SHA-256 is
`952df13914c2b4949b6521dd98aee3c852365c080e4d9c93a0a4ae15a9834aca`.
