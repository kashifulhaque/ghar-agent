import { addFiles, dragging } from "../lib/composer.ts";
import { activeBot, activeBotId, activeConv, contextOpen, lightbox, settingsOpen, sidebarOpen, toast } from "../lib/store.ts";
import { BotFormSheet, BotPage, botForm } from "./Bots.tsx";
import { ContextSheet } from "./ContextSheet.tsx";
import { ApprovalPanel } from "./Approval.tsx";
import { Header } from "./Header.tsx";
import { Composer } from "./Composer.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { Icon } from "./Icon.tsx";
import { QuotaBanner } from "./Quota.tsx";
import { Settings } from "./Settings.tsx";
import { Sheet } from "./Sheet.tsx";
import { ConversationList } from "./Sidebar.tsx";
import { Thread } from "./Thread.tsx";
import { useEffect } from "preact/hooks";
import { useMedia } from "./hooks.ts";

export function Shell() {
  const wide = useMedia("(min-width: 900px)");
  const conv = activeConv.value;
  const pageBot = !conv && activeBotId.value ? activeBot.value : null;
  const t = toast.value;

  return (
    <div class="shell">
      {wide && (
        <aside class="side">
          <ConversationList />
        </aside>
      )}
      <div
        class="main"
        onDragOver={(e) => {
          if (e.dataTransfer?.types.includes("Files")) {
            e.preventDefault();
            dragging.value = true;
          }
        }}
        onDragLeave={(e) => {
          if (!e.relatedTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) dragging.value = false;
        }}
        onDrop={(e) => {
          if (!e.dataTransfer?.files.length) return;
          e.preventDefault();
          dragging.value = false;
          void addFiles(Array.from(e.dataTransfer.files));
        }}
      >
        <Header conv={conv} />
        {conv ? (
          <>
            <QuotaBanner />
            <Thread conv={conv} key={conv.id} />
            <ApprovalPanel />
          </>
        ) : pageBot ? (
          <BotPage bot={pageBot} key={pageBot.id} />
        ) : (
          <div class="thread-wrap">
            <div class="thread">
              <div class="col">
                <EmptyState title="Pick up a thread," accent="or begin one." />
              </div>
            </div>
          </div>
        )}
        {!pageBot && <Composer conv={conv} />}
        {dragging.value && (
          <div class="dropzone" aria-hidden="true">
            <Icon name="paperclip" size={22} />
            <span>Drop files to attach</span>
          </div>
        )}
      </div>
      {!wide && sidebarOpen.value && (
        <Sheet title="Claude bot" side="left" onClose={() => (sidebarOpen.value = false)}>
          <ConversationList />
        </Sheet>
      )}
      {settingsOpen.value && <Settings />}
      {contextOpen.value && conv && <ContextSheet conv={conv} />}
      {botForm.value !== null && <BotFormSheet key={botForm.value} />}
      {lightbox.value && <Lightbox />}
      {t && (
        <div class={`toast ${t.kind}`} role={t.kind === "error" ? "alert" : "status"}>
          {t.text}
        </div>
      )}
    </div>
  );
}

function Lightbox() {
  const lb = lightbox.value!;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (lightbox.value = null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div class="lightbox" role="dialog" aria-modal="true" aria-label={lb.name} onClick={() => (lightbox.value = null)}>
      <img src={lb.src} alt={lb.name} />
      <button type="button" class="iconbtn lb-x" aria-label="Close" onClick={() => (lightbox.value = null)} autoFocus>
        <Icon name="x" size={22} />
      </button>
    </div>
  );
}
