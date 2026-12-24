declare module "*.css";
declare module "*.txt" { const content: string; export default content; }
declare module "*.wasm" { const url: string; export default url; }
