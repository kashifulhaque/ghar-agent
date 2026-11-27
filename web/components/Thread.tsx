import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Conversation } from "../../src/shared/protocol.ts";
import { fmtCost, fmtDuration } from "../lib/format.ts";

const fmtClockIso = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
import { buildBlocks, effortLabel, type Block } from "../lib/timeline.ts";
import { activeId, bots, convData, deltas, models, pending, selectConversation, thinkDeltas } from "../lib/store.ts";
import { ApprovalRecord } from "./Approval.tsx";
import { AttachmentList } from "./Attachments.tsx";
import { BotAvatar } from "./BotAvatar.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolCard, type ToolCtx } from "./ToolCard.tsx";

const WINDOW = 150;

function CopyBtn({ text, label = "Copy message" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      class="rowbtn"
      aria-label={done ? "Copied" : label}
      title={label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      <Icon name={done ? "check" : "copy"} size={15} />
      <span class="rowbtn-t mono">{done ? "Copied" : "Copy"}</span>
    </button>
  );
}

export function Thread({ conv }: { conv: Conversation }) {
  const d = convData.value[conv.id];
  const stream = deltas.value[conv.id] ?? "";
  const thinking = thinkDeltas.value[conv.id] ?? "";
  const opts = models.value[conv.account];
  const labels = useMemo(() => {
    const out: Record<string, string> = {};
    for (const o of opts ?? []) {
      out[o.value] = o.label;
      if (o.resolved) out[o.resolved] = o.label;
    }
    return out;
  }, [opts]);
  const events = d?.events;
  const blocks = useMemo(() => buildBlocks(events ?? [], labels), [events, labels]);
  const [shown, setShown] = useState(WINDOW);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const [leaveLen, setLeaveLen] = useState(0);
  const pinned = useRef(-1); // scrollTop we set ourselves; its scroll event is not the reader
  const baseSeq = useRef<number | null>(null);

  const replaying = d?.replaying ?? true;
  // Rows that arrive after the history has loaded fade in; the history itself doesn't.
  if (!replaying && baseSeq.current === null) baseSeq.current = d?.lastSeq ?? 0;

  const pin = () => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinned.current = el.scrollTop;
    setAtBottom(true);
  };

  const live = conv.state === "running" || conv.state === "waiting_approval";
  const pend = pending.value;
  const awaiting = useMemo(() => {
    const s = new Set<string>();
    for (const a of Object.values(pend)) if (a.conversationId === conv.id) s.add(a.toolUseId);
    return s;
  }, [pend, conv.id]);
  const ctx: ToolCtx = { live, awaiting };

  useLayoutEffect(() => {
    stick.current = true;
    setShown(WINDOW);
  }, [conv.id]);

  // Follow the end only while the reader is already there. Sending a message always jumps down.
  const lastUser = useRef(0);
  useLayoutEffect(() => {
    const u = [...blocks].reverse().find((b) => b.kind === "user");
    if (u && u.seq > lastUser.current) {
      if (lastUser.current > 0 || baseSeq.current !== null) stick.current = true;
      lastUser.current = u.seq;
    }
    if (stick.current) pin();
  }, [blocks, stream, thinking, conv.id, live]);

  // The panel above the input can appear and shrink the thread; stay pinned.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (stick.current) pin();
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    if (Math.abs(el.scrollTop - pinned.current) < 1) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stick.current && !near) setLeaveLen(blocks.length);
    stick.current = near;
    setAtBottom(near);
  };

  const hidden = Math.max(0, blocks.length - shown);
  const visible = hidden ? blocks.slice(hidden) : blocks;
  const empty = !replaying && blocks.length === 0 && !stream && !thinking;
  const unread = atBottom ? 0 : Math.max(0, blocks.length - leaveLen);
  const base = baseSeq.current ?? Infinity;

  return (
    <div class="thread-wrap">
      <div
        class="thread"
        ref={ref}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-busy={replaying}
        aria-label="Conversation"
      >
        <div class="col">
          {hidden > 0 && (
            <button type="button" class="link more-btn" onClick={() => setShown(shown + WINDOW)}>
              Show {Math.min(hidden, WINDOW)} earlier
            </button>
          )}
          {empty && <EmptyState />}
          {replaying && blocks.length === 0 && <p class="quiet mono">Loading the conversation.</p>}
          {visible.map((b) => (
            <BlockView key={`${b.kind}-${b.seq}`} b={b} ctx={ctx} enter={b.seq > base} />
          ))}
          {thinking && (
            <div class="row enter">
              <ThinkingBlock text={thinking} live />
            </div>
          )}
          {stream && (
            <div class="row asst streaming" aria-hidden="true">
              <Markdown text={stream} streaming />
            </div>
          )}
          {conv.state === "running" && !stream && !thinking && (
            <div class="working mono" role="status">
              <span class="dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              Working
            </div>
          )}
        </div>
      </div>
      {!atBottom && (
        <button
          type="button"
          class="jump"
          onClick={() => {
            const el = ref.current;
            if (el)
              el.scrollTo({
                top: el.scrollHeight,
                behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
              });
          }}
        >
          <Icon name="down" size={16} /> Latest
          {unread > 0 && <span class="num jump-n">{unread} new</span>}
        </button>
      )}
    </div>
  );
}

function BlockView({ b, ctx, enter }: { b: Block; ctx: ToolCtx; enter: boolean }) {
  const e = enter ? " enter" : "";
  switch (b.kind) {
    case "user":
      return (
        <div class={`row user${e}`}>
          <div class="bubble">
            {b.ev.attachments && b.ev.attachments.length > 0 && <AttachmentList items={b.ev.attachments} />}
            {b.ev.text && <Markdown text={b.ev.text} />}
          </div>
        </div>
      );
    case "text":
      return (
        <div class={`row asst${e}`}>
          <Markdown text={b.ev.text} />
          <div class="rowtools">
            <CopyBtn text={b.ev.text} />
          </div>
        </div>
      );
    case "thinking":
      return (
        <div class={`row${e}`}>
          <ThinkingBlock text={b.ev.text} />
        </div>
      );
    case "tool":
      return (
        <div class={`row${e}`}>
          <ToolCard block={b} ctx={ctx} />
        </div>
      );
    case "approval":
      return (
        <div class={`row${e}`}>
          <ApprovalRecord approval={b.approval} resolved={b.resolved} />
        </div>
      );
    case "result": {
      const r = b.ev;
      return (
        <div class={`foot mono ${r.ok ? "" : "bad"}${e}`}>
          <span>{r.ok ? "Turn finished" : `Turn stopped${r.subtype ? ` · ${r.subtype.replace(/_/g, " ")}` : ""}`}</span>
          {b.model && <span>{b.model}</span>}
          {b.effort && <span>{effortLabel(b.effort)} effort</span>}
          <span class="num">{fmtDuration(r.durationMs)}</span>
          <span class="num">est. {fmtCost(r.costUsd)}</span>
          {r.errors && r.errors.length > 0 && <span class="foot-err">{r.errors.join(" ")}</span>}
        </div>
      );
    }
    case "notice":
      return (
        <div class={`notice ${b.ev.level}${e}`} role={b.ev.level === "error" ? "alert" : undefined}>
          <Icon name={b.ev.level === "info" ? "check" : "alert"} size={16} />
          <span>{b.ev.text}</span>
        </div>
      );
    case "divider":
      return (
        <div class={`divider mono${e}${b.keepCase ? " keep-case" : ""}`} role="separator" aria-label={b.text}>
          <span>
            {b.text}
            {b.link && (
              <>
                {" · "}
                <button type="button" class="divider-link" onClick={() => selectConversation(b.link!.conversationId, { keepBot: true })}>
                  {b.link.label}
                </button>
              </>
            )}
          </span>
        </div>
      );
    case "report": {
      const r = b.ev.report;
      const fromRun = r.conversationId !== activeId.value;
      const reportBot = bots.value.find((x) => x.id === r.botId);
      return (
        <article class={`report ${r.level}${e}`} aria-label={`Report: ${r.title}`}>
          <header class="report-head">
            <span class="report-who">
              {reportBot && <BotAvatar seed={reportBot.avatar} size={22} />}
            <span class="eyebrow">
              {r.level === "action" ? "Needs you" : r.level === "warning" ? "Warning" : r.level === "success" ? "Done" : "Report"}
              <span class="num"> · {fmtClockIso(b.at)}</span>
            </span>
            </span>
            {fromRun && (
              <button type="button" class="link report-run" onClick={() => selectConversation(r.conversationId, { keepBot: true })}>
                Open run
              </button>
            )}
          </header>
          <h3 class="report-title">{r.title}</h3>
          {r.body && <Markdown text={r.body} />}
        </article>
      );
    }
  }
}
