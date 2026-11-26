import type { Account, AccountState } from "../../src/shared/protocol.ts";
import { fmtClock, pct } from "../lib/format.ts";
import { accounts, activeAccount, activeConv, switchAccount } from "../lib/store.ts";

/** Latest reset time for the window that blocks the account. */
export function resetOf(a: AccountState): number | undefined {
  const rejected = Object.values(a.windows).filter((w) => w.status === "rejected" && w.resetsAt);
  if (rejected.length) return Math.max(...rejected.map((w) => w.resetsAt!));
  return a.resetsAt;
}

function otherOf(a: Account): Account {
  return a === "personal" ? "work" : "personal";
}

export function QuotaBanner() {
  const conv = activeConv.value;
  const acct = activeAccount.value;
  if (!conv || !acct) return null;
  const other = accounts.value.find((a) => a.account === otherOf(conv.account));
  const busy = conv.state === "running" || conv.state === "waiting_approval";
  const reset = resetOf(acct);
  const expiry = acct.credentialExpiresAt ? Date.parse(acct.credentialExpiresAt) : NaN;
  const daysLeft = Number.isFinite(expiry) ? (expiry - Date.now()) / 86_400_000 : Infinity;

  const banners = [];

  if (acct.status === "rejected") {
    const otherBlocked = other?.status === "rejected";
    banners.push(
      <div class="banner bad" role="alert" key="q">
        <div>
          <p class="banner-t">
            {acct.label} quota reached.{reset ? ` Resets at ${fmtClock(reset)}.` : ""}
          </p>
          <p class="banner-s">
            {otherBlocked
              ? `The ${other?.label.toLowerCase()} account is also at its limit.`
              : busy
                ? "Stop the current turn to switch accounts."
                : "Your conversation carries over."}
          </p>
        </div>
        {other && (
          <button
            type="button"
            class="btn primary"
            disabled={busy || otherBlocked}
            onClick={() => switchAccount(other.account)}
          >
            Continue on {other.label.toLowerCase()} account
          </button>
        )}
      </div>,
    );
  } else if (acct.status === "allowed_warning") {
    const w = Object.entries(acct.windows).find(([, v]) => v.status === "allowed_warning")?.[1];
    banners.push(
      <div class="banner warn" role="status" key="q">
        <div>
          <p class="banner-t">
            {acct.label} quota is running low
            {w ? `: ${pct(w.utilization)} of the window used` : ""}.
          </p>
          <p class="banner-s">{reset ? `Resets at ${fmtClock(reset)}.` : "Resets later today."}</p>
        </div>
      </div>,
    );
  }

  if (daysLeft < 3) {
    banners.push(
      <div class="banner warn" role="status" key="x">
        <div>
          <p class="banner-t">
            {acct.label} login {daysLeft <= 0 ? "has expired" : `expires in ${Math.max(1, Math.ceil(daysLeft))} day${daysLeft > 1 ? "s" : ""}`}.
          </p>
          <p class="banner-s">
            Over SSH, run <code>claude{acct.account === "personal" ? "-personal" : ""}</code>, then <code>/login</code>.
          </p>
        </div>
      </div>,
    );
  }

  return banners.length ? <div class="banners">{banners}</div> : null;
}
