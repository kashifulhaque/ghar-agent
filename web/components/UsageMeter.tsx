import { useEffect } from "preact/hooks";
import type { AccountState, QuotaWindow } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { fmtClock, pct, relTime } from "../lib/format.ts";
import { accounts, activeConv } from "../lib/store.ts";
import { refreshUsage, usageRefreshing } from "../lib/usage.ts";
import { Icon } from "./Icon.tsx";

type Tone = "ok" | "warn" | "bad";

/** Warning from 75% used; danger from 95% or once the window rejects requests. */
function toneOf(w?: QuotaWindow): Tone {
  if (w && (w.status === "rejected" || w.utilization >= 0.95)) return "bad";
  if (w && w.utilization >= 0.75) return "warn";
  return "ok";
}

function clamp(u: number): number {
  return Math.min(1, Math.max(0, u));
}

/** The account the header shows: the open conversation's, else the busiest five-hour window, else personal. */
function headerAccount(): AccountState | undefined {
  const conv = activeConv.value;
  if (conv) return accounts.value.find((a) => a.account === conv.account);
  const list = accounts.value;
  const withFive = list.filter((a) => a.windows.five_hour);
  if (withFive.length) {
    return withFive.reduce((top, a) => (a.windows.five_hour!.utilization > top.windows.five_hour!.utilization ? a : top));
  }
  return list.find((a) => a.account === "personal") ?? list[0];
}

function Mini({ short, w }: { short: string; w?: QuotaWindow }) {
  const tone = toneOf(w);
  return (
    <span class={`usage-line usage-${tone}`}>
      <span class="usage-l mono">{short}</span>
      <span class="usage-bar" aria-hidden="true">
        <i style={{ width: w ? `${Math.max(2, clamp(w.utilization) * 100)}%` : "0%" }} />
      </span>
      <span class="usage-v mono num">{w ? pct(w.utilization) : "n/a"}</span>
    </span>
  );
}

/** The header's Settings button, with the 5-hour and weekly usage of one account. */
export function UsageButton({ onOpen }: { onOpen: () => void }) {
  const a = headerAccount();
  const five = a?.windows.five_hour;
  const week = a?.windows.seven_day;
  const label = `Settings. 5-hour usage ${five ? pct(five.utilization) : "not available"}, weekly usage ${week ? pct(week.utilization) : "not available"}`;
  return (
    <button type="button" class="usage-btn" aria-label={label} title={a ? `${a.label} account` : undefined} onClick={onOpen}>
      <Icon name="sliders" size={18} />
      <span class="usage-meters" aria-hidden="true">
        <Mini short="5h" w={five} />
        <Mini short="7d" w={week} />
      </span>
    </button>
  );
}

function WindowRow({ name, w }: { name: string; w?: QuotaWindow }) {
  const tone = toneOf(w);
  return (
    <div class={`usage-win usage-${tone}`}>
      <div class="usage-win-head">
        <span class="usage-win-t">{name}</span>
        <span class="usage-pct mono num">{w ? pct(w.utilization) : "n/a"}</span>
      </div>
      <span class="usage-track" aria-hidden="true">
        <i style={{ width: w ? `${Math.max(2, clamp(w.utilization) * 100)}%` : "0%" }} />
      </span>
      <p class="usage-reset">{w ? (w.resetsAt ? `Resets ${fmtClock(w.resetsAt)}` : "") : "No data yet."}</p>
    </div>
  );
}

function AccountUsage({ a }: { a: AccountState }) {
  const refreshing = usageRefreshing.value;
  return (
    <div class="usage-acct">
      <p class="usage-name">
        <span>{a.label}</span>
        {a.plan && <span class="usage-plan mono">{a.plan}</span>}
      </p>
      <WindowRow name="5-hour" w={a.windows.five_hour} />
      <WindowRow name="Weekly" w={a.windows.seven_day} />
      {(refreshing || a.updatedAt) && (
        <p class="usage-note usage-age" aria-live="polite">
          {refreshing ? "Refreshing…" : `Updated ${relTime(a.updatedAt!)}`}
        </p>
      )}
    </div>
  );
}

/** The Usage section at the top of Settings. Asks the server for current usage each time the sheet opens. */
export function UsageSection() {
  useEffect(() => {
    let live = true;
    // Show what the server has now, then ask it to read the current usage (the server throttles).
    api<AccountState[]>("GET", "/api/accounts")
      .then((list) => {
        if (live) accounts.value = list;
      })
      .catch(() => {
        /* keep the last known values */
      })
      .finally(() => void refreshUsage(0));
    return () => {
      live = false;
    };
  }, []);

  const list = accounts.value;
  return (
    <section class="set">
      <p class="eyebrow">Usage</p>
      {list.length === 0 && <p class="set-s">Usage appears after the first turn on an account.</p>}
      {list.map((a) => (
        <AccountUsage key={a.account} a={a} />
      ))}
    </section>
  );
}
