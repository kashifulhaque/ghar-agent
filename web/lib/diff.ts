// A plain line diff (longest common subsequence). Enough for edit previews.

export type DiffLine = { t: " " | "+" | "-"; s: string; o?: number; n?: number };

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText === "" ? [] : oldText.split("\n");
  const b = newText === "" ? [] : newText.split("\n");
  // Trim the shared head and tail so the table stays small.
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const out: DiffLine[] = [];
  for (let i = 0; i < head; i++) out.push({ t: " ", s: a[i]!, o: i, n: i });

  if (am.length * bm.length > 2_000_000) {
    am.forEach((s, k) => out.push({ t: "-", s, o: head + k }));
    bm.forEach((s, k) => out.push({ t: "+", s, n: head + k }));
  } else {
    const n = am.length;
    const m = bm.length;
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] =
          am[i] === bm[j]
            ? lcs[(i + 1) * w + j + 1]! + 1
            : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        out.push({ t: " ", s: am[i]!, o: head + i, n: head + j });
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
        out.push({ t: "-", s: am[i]!, o: head + i });
        i++;
      } else {
        out.push({ t: "+", s: bm[j]!, n: head + j });
        j++;
      }
    }
    while (i < n) {
      out.push({ t: "-", s: am[i]!, o: head + i });
      i++;
    }
    while (j < m) {
      out.push({ t: "+", s: bm[j]!, n: head + j });
      j++;
    }
  }
  for (let k = a.length - tail; k < a.length; k++) out.push({ t: " ", s: a[k]!, o: k, n: b.length - (a.length - k) });
  return out;
}

/** Collapse long unchanged runs to keep three lines of context. */
export function withContext(lines: DiffLine[], ctx = 3): (DiffLine | { skip: number })[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.t !== " ") for (let k = Math.max(0, i - ctx); k <= Math.min(lines.length - 1, i + ctx); k++) keep[k] = true;
  });
  const out: (DiffLine | { skip: number })[] = [];
  let skipped = 0;
  lines.forEach((l, i) => {
    if (keep[i] || lines.every((x) => x.t === " ")) {
      if (skipped) out.push({ skip: skipped });
      skipped = 0;
      out.push(l);
    } else skipped++;
  });
  if (skipped) out.push({ skip: skipped });
  return out;
}
