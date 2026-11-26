// Dictation with the Web Speech API, plus a level meter from the microphone.

interface Rec {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: RecResultEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
interface RecResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

type RecCtor = new () => Rec;

function ctor(): RecCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const voiceSupported = (): boolean => ctor() !== null;

export interface VoiceHandlers {
  onInterim(text: string): void;
  onFinal(text: string): void;
  onLevel(rms: number): void;
  onEnd(): void;
  onError(message: string): void;
}

export function startVoice(h: VoiceHandlers): { stop(): void } {
  const C = ctor()!;
  const rec = new C();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || "en-US";

  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let raf = 0;
  let ended = false;

  const cleanup = () => {
    cancelAnimationFrame(raf);
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close().catch(() => {});
    stream = null;
    ctx = null;
  };

  // The meter is best effort; some browsers won't share the microphone with recognition.
  if (navigator.mediaDevices?.getUserMedia) {
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((s) => {
        if (ended) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        ctx = new AC();
        const an = ctx.createAnalyser();
        an.fftSize = 512;
        ctx.createMediaStreamSource(s).connect(an);
        const buf = new Uint8Array(an.fftSize);
        const tick = () => {
          an.getByteTimeDomainData(buf);
          let sum = 0;
          for (const v of buf) sum += ((v - 128) / 128) ** 2;
          h.onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 4));
          raf = requestAnimationFrame(tick);
        };
        tick();
      })
      .catch(() => {});
  }

  rec.onresult = (e) => {
    let interim = "";
    let final = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i]!;
      const t = r[0]?.transcript ?? "";
      if (r.isFinal) final += t;
      else interim += t;
    }
    if (final) h.onFinal(final.trim());
    h.onInterim(interim);
  };
  rec.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted") return;
    h.onError(
      e.error === "not-allowed" || e.error === "service-not-allowed"
        ? "Microphone access is blocked for this page."
        : `Dictation stopped (${e.error}).`,
    );
  };
  rec.onend = () => {
    ended = true;
    cleanup();
    h.onEnd();
  };
  try {
    rec.start();
  } catch {
    ended = true;
    cleanup();
    h.onError("Couldn't start dictation.");
    h.onEnd();
  }
  return {
    stop() {
      ended = true;
      try {
        rec.stop();
      } catch {
        /* not started */
      }
      cleanup();
    },
  };
}
