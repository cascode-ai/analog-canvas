/// <reference types="vite/client" />

// The editor's bundler serves an imported font file as an asset and hands
// the importer its URL.
declare module "*.ttf?url" {
  const url: string;
  export default url;
}
declare module "*.woff2?url" {
  const url: string;
  export default url;
}
declare module "*.wasm?url" {
  const url: string;
  export default url;
}
