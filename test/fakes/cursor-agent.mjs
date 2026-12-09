#!/usr/bin/env node
// Fake cursor-agent for tests: stream-json output, positional prompt, --resume <id>.
import fs from 'node:fs';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('Available models\n\nauto - Auto (default)\nclaude-fable-5-2-high - Claude Fable 5.2 1M (NO ZDR)\nclaude-fable-5-2-high-fast - Claude Fable 5.2 1M Fast (NO ZDR)\nclaude-fable-5-2-xhigh - Claude Fable 5.2 1M Extra High (NO ZDR)\ngrok-4.7-medium - Grok 4.7 Medium\ngemini-4-neon-high - Gemini 4 Neon High\nclaude-opus-5-5-high - Claude Opus 5.5 1M High');
  process.exit(0);
}
const prompt = args.at(-1);
const ri = args.indexOf('--resume');
const sid = ri >= 0 ? args[ri + 1] : crypto.randomUUID();
const emit = (o) => console.log(JSON.stringify({ ...o, session_id: sid }));
emit({ type: 'system', subtype: 'init', model: 'fake' });
if (prompt.includes('SLOW_PLEASE')) {
  for (const w of ['I', ' should', ' read']) emit({ type: 'thinking', subtype: 'delta', text: w });
  emit({ type: 'tool_call', subtype: 'started', tool_call: { readToolCall: { args: { path: `${process.cwd()}/math.mjs` } } } });
  emit({ type: 'thinking', subtype: 'delta', text: ' hmm' });
  if (!prompt.startsWith('READ-ONLY')) fs.writeFileSync('partial.txt', 'half done\n');
  await new Promise((r) => setTimeout(r, 30000)); // long enough to be cancelled
}
if (!prompt.startsWith('READ-ONLY')) fs.writeFileSync('math.mjs', 'export const add = (a, b) => a + b;\n');
const text = prompt.includes('READ-ONLY CODE REVIEW')
  ? (process.env.FAKE_CURSOR_REVIEW || '1. **[HIGH]** math.mjs:2 — wrong operator — add(2,3) is 6 — use +\n2. [LOW] other.mjs:10 — unused var — n/a — remove it')
  : prompt.startsWith('READ-ONLY') ? 'looks fine' : 'finished the work';
emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
emit({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { inputTokens: 2000, outputTokens: 80, cacheReadTokens: 100 } });
