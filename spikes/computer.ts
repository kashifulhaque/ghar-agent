// Live check of the computer: power on, screen actions, shell, save, resume, and the
// service suspend and restore. Uses no Claude quota. Stops the units in
// COMPUTER_SUSPEND_UNITS while it runs and starts them again at the end.
// Run on bazzite, in the repo folder, while the bot's own computer is off:
//   bun spikes/computer.ts [screenshot-dir]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { ComputerManager } from "../src/computer/manager.ts";
import { computerHandlers } from "../src/computer/tools.ts";

const outDir = process.argv[2] ?? "/tmp/computer-spike";
mkdirSync(outDir, { recursive: true });
const cfg = loadConfig({ ...process.env, COMPUTER_ENABLED: "1" });
const manager = new ComputerManager({ cfg: cfg.computer });
const broker = { request: async () => ({ behavior: "allow" as const, updatedInput: {} }) };
const raw = computerHandlers({ manager, broker: broker as never, conversationId: "spike", suspendUnits: cfg.computer.suspendUnits });

// The SDK fills absent optional arguments; the spike passes only what each action needs.
const h = { ...raw, computer: (a: Record<string, unknown>) => raw.computer(a as never) };

let failures = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
  if (!ok) failures++;
};
type R = Awaited<ReturnType<typeof raw.computer>>;
const textOf = (r: R) => r.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
let shot = 0;
const saveImages = (r: R, label: string) => {
  for (const c of r.content) {
    if (c.type === "image") writeFileSync(join(outDir, `${String(++shot).padStart(2, "0")}-${label}.png`), Buffer.from(c.data, "base64"));
  }
  return r.content.some((c) => c.type === "image");
};
const unitActive = async (u: string) =>
  (await Bun.spawn(["systemctl", "--user", "is-active", u], { stdout: "pipe" }).exited) === 0;
const timed = async <T>(label: string, f: () => Promise<T>) => {
  const t = Date.now();
  const r = await f();
  console.log(`  ${label}: ${((Date.now() - t) / 1000).toFixed(1)} s`);
  return r;
};

await manager.start();
const before = Object.fromEntries(await Promise.all(cfg.computer.suspendUnits.map(async (u) => [u, await unitActive(u)])));
console.log("units before:", before);
check(manager.state().enabled, "feature enabled (disk found)");

try {
  let r: R = await timed("power on", () => h.power({ on: true }));
  check(!r.isError && manager.state().power === "on", `power on: ${textOf(r)}`);
  for (const u of cfg.computer.suspendUnits) check(!(await unitActive(u)), `${u} stopped while on`);

  r = await h.computer({ action: "screenshot" });
  check(saveImages(r, "desktop"), "screenshot returns an image");

  r = await h.computer({ action: "left_click", coordinate: [12, 784] });
  check(!r.isError && saveImages(r, "menu"), "left_click returns a screenshot");
  r = await h.computer({ action: "key", text: "Escape" });
  check(!r.isError, "key Escape");

  r = await h.shell({ command: "whoami; echo $DISPLAY; xdotool getdisplaygeometry" });
  check(!r.isError && /agent/.test(textOf(r)) && /1280 800/.test(textOf(r)), `shell: ${textOf(r).replace(/\n+/g, " | ")}`);

  r = await h.shell({ command: "setsid -f xterm -geometry 80x20+300+200 >/dev/null 2>&1 || setsid -f qterminal >/dev/null 2>&1; sleep 3; echo started" });
  check(!r.isError, "launched a terminal window");
  r = await h.computer({ action: "type", text: "echo hello from the agent" });
  check(!r.isError, "type ASCII");
  r = await h.computer({ action: "key", text: "Return" });
  check(!r.isError && saveImages(r, "typed"), "key Return");

  r = await h.shell({ command: "setsid -f chromium --no-first-run about:blank >/dev/null 2>&1; sleep 6; pgrep -c chromium" });
  check(!r.isError, `launched chromium: ${textOf(r).replace(/\n+/g, " | ")}`);

  r = await timed("power off (save)", () => h.power({ on: false }));
  check(!r.isError && manager.state().power === "off", `power off: ${textOf(r)}`);
  check(manager.state().hasSavedState, "saved state recorded");
  for (const u of cfg.computer.suspendUnits) check((await unitActive(u)) === before[u], `${u} back to ${before[u] ? "active" : "inactive"}`);

  r = await timed("power on (resume)", () => h.power({ on: true }));
  check(!r.isError && manager.state().power === "on", `resume: ${textOf(r)}`);
  r = await h.shell({ command: "pgrep -c chromium || echo 0" });
  check(!r.isError && Number(textOf(r).match(/stdout:\n(\d+)/)?.[1] ?? 0) > 0, "chromium survived save and resume");
  r = await h.computer({ action: "screenshot" });
  saveImages(r, "resumed");
} catch (err) {
  console.error(err);
  failures++;
} finally {
  if (manager.state().power !== "off") {
    const r = await timed("final power off", () => h.power({ on: false }));
    check(!r.isError, `final power off: ${textOf(r)}`);
  }
  for (const u of cfg.computer.suspendUnits) check((await unitActive(u)) === before[u], `${u} restored at the end`);
  await manager.shutdown();
}

console.log(`screenshots in ${outDir}`);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
