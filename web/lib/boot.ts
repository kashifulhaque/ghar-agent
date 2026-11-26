// Runs first in app.tsx. Keeps the page free of inline scripts (CSP: script-src 'self').

// Bun's HTML bundler can't resolve root-relative hrefs, and these files live at
// fixed URLs in web/public/, so add their links here.
for (const [rel, href, type] of [
  ["manifest", "/manifest.webmanifest", ""],
  ["icon", "/icons/icon.svg", "image/svg+xml"],
  ["apple-touch-icon", "/icons/apple-touch-icon.png", ""],
] as const) {
  const el = document.createElement("link");
  el.rel = rel;
  el.href = href;
  if (type) el.type = type;
  document.head.appendChild(el);
}

// Apply the saved theme as early as the module graph allows.
try {
  const t = localStorage.getItem("cb.theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {
  /* storage blocked */
}
