import "./lib/boot.ts";
import { render } from "preact";
import { Enroll, SignIn } from "./components/Auth.tsx";
import { Shell } from "./components/Shell.tsx";
import { boot, view } from "./lib/store.ts";

function App() {
  switch (view.value) {
    case "signin":
      return <SignIn />;
    case "enroll":
      return <Enroll />;
    case "app":
      return <Shell />;
    default:
      return (
        <main class="gate">
          <p class="eyebrow gate-col">Claude bot · Opening</p>
        </main>
      );
  }
}

// iOS ignores interactive-widget, so follow the visual viewport by hand: size
// the app to what is visible and shift it with the keyboard.
function trackViewport() {
  const vv = window.visualViewport;
  const root = document.documentElement;
  if (!vv) return;
  let raf = 0;
  const apply = () => {
    raf = 0;
    root.style.setProperty("--vvh", `${vv.height}px`);
    root.style.setProperty("--vvt", `${vv.offsetTop}px`);
    root.classList.toggle("kb", window.innerHeight - vv.height > 120);
  };
  const on = () => {
    if (!raf) raf = requestAnimationFrame(apply);
  };
  vv.addEventListener("resize", on);
  vv.addEventListener("scroll", on);
  apply();
}

trackViewport();
render(<App />, document.getElementById("app")!);
void boot();
