// Pure text helpers: review findings, structured end-of-job reports, cross-reviewer consensus.

// "- [HIGH] ...", "1. **[MED]** ...", "2) [LOW] ..." at the start of a line.
export const FINDING_RE = /^\s*(?:[-*]|\d+[.)])?\s*(?:\*\*)?\[(HIGH|MED|LOW)\](?:\*\*)?/i;
const LOC_RE = /([\w@./-]+\.[a-z]{1,6}):(\d+)/i;

// Findings with their follow-up lines, numbered 1..n in order. Stops at '---' or a "Summary" line.
export function parseFindings(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = line.match(FINDING_RE);
    if (m) {
      cur = { n: out.length + 1, severity: m[1].toUpperCase(), text: line.trim() };
      out.push(cur);
    } else if (cur && /^\s*(---+|#{1,3}\s|summary\b)/i.test(line)) cur = null;
    else if (cur && line.trim()) cur.text += `\n${line.trimEnd()}`;
  }
  for (const f of out) {
    const loc = f.text.match(LOC_RE);
    if (loc) { f.file = loc[1]; f.line = Number(loc[2]); }
  }
  return out;
}

// Same finding from two reviewers = same file name and lines within 5 of each other.
export function matchFindings(a, b) {
  const base = (f) => f.file?.split('/').pop();
  const usedB = new Set();
  const agreed = [];
  for (const fa of a) {
    const fb = b.find((x) => !usedB.has(x) && fa.file && base(x) === base(fa) && Math.abs(x.line - fa.line) <= 5);
    if (fb) { usedB.add(fb); agreed.push([fa, fb]); }
  }
  const inAgreed = new Set(agreed.map(([fa]) => fa));
  return { agreed, onlyA: a.filter((f) => !inAgreed.has(f)), onlyB: b.filter((f) => !usedB.has(f)) };
}

export const REPORT_INSTRUCTIONS = `Finish with a short plain-text summary, then a final fenced block in exactly this shape (valid JSON):
\`\`\`json
{"items":[{"id":"1","done":true,"files":["path/to/file"],"note":"one line"}],"tests":"what you ran and the result","concerns":["anything risky or uncertain"]}
\`\`\`
Use the task's item numbers as ids if it has numbered items; otherwise one item per change. Write file references as plain path:line text, never as markdown links or file:// URLs.`;

// Pulls the last ```json block out of a worker's reply. Returns { report, text } (text without the block).
export function extractReport(text) {
  const s = String(text);
  const re = /```json\s*\n([\s\S]*?)\n?```/g;
  let m, last = null;
  while ((m = re.exec(s))) last = m;
  if (!last) return { report: null, text: s };
  try {
    const report = JSON.parse(last[1]);
    return { report, text: (s.slice(0, last.index) + s.slice(last.index + last[0].length)).trim() };
  } catch { return { report: null, text: s }; }
}
