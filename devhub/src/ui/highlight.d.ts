/** The viewer's vendored highlight.js (`internal/viewer/assets/highlight/`), which `build.mjs` finds by this name. */
declare module "highlight.js" {
  const hljs: {
    getLanguage(name: string): unknown;
    highlight(code: string, options: { language: string; ignoreIllegals: boolean }): { readonly value: string };
  };
  export default hljs;
}
