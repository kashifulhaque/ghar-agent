// Vendor entry: Shiki with the JavaScript regex engine and a fixed set of grammars.
// Built into web/public/vendor/shiki.js by web/vendor/build.ts.
import { createHighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export function create() {
  return createHighlighterCore({
    engine: createJavaScriptRegexEngine(),
    themes: [import("@shikijs/themes/github-light"), import("@shikijs/themes/github-dark")],
    langs: [
      import("@shikijs/langs/bash"),
      import("@shikijs/langs/shell"),
      import("@shikijs/langs/ts"),
      import("@shikijs/langs/tsx"),
      import("@shikijs/langs/js"),
      import("@shikijs/langs/json"),
      import("@shikijs/langs/python"),
      import("@shikijs/langs/diff"),
      import("@shikijs/langs/yaml"),
      import("@shikijs/langs/toml"),
      import("@shikijs/langs/go"),
      import("@shikijs/langs/rust"),
    ],
  });
}
