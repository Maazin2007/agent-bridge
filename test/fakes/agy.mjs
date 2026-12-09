#!/usr/bin/env node
// Fake agy for tests. Mimics the real CLI's quirks: JSON with raw newlines in strings, -p=<prompt>.
import fs from 'node:fs';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('Fetching available models...\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)');
  process.exit(0);
}
const prompt = (args.find((a) => a.startsWith('-p=')) || '').slice(3);
if (prompt === '/usage') {
  console.log('Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-16T06:20:28Z\nGemini Models\tFive Hour Limit Remaining\t15%\t2026-12-09T11:20:28Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t');
  process.exit(0);
}
const ci = args.indexOf('--conversation');
const id = ci >= 0 ? args[ci + 1] : crypto.randomUUID();
const reply = (status, response) => {
  // raw newline inside the string on purpose, like the real agy
  process.stdout.write(`{"conversation_id":"${id}","status":"${status}","response":"${response}\n","usage":{"input_tokens":1000,"output_tokens":50,"cache_read_tokens":400}}`);
};

if (prompt.includes('QUOTA_PLEASE')) { reply('ERROR', 'RESOURCE_EXHAUSTED: quota exceeded for Gemini models'); process.exit(0); }
if (prompt.includes('READ-ONLY CODE REVIEW')) { reply('SUCCESS', '- [HIGH] math.mjs:1 — wrong operator — add(2,3) returns 6 — use +\\n- [LOW] math.mjs:1 — no docs — n/a — add a comment'); process.exit(0); }
if (prompt.includes('PROJECT BRIEF that other coding agents')) { reply('SUCCESS', '# Brief\\n' + 'Run tests with node test.mjs. '.repeat(10)); process.exit(0); }
if (prompt.startsWith('READ-ONLY')) { reply('SUCCESS', `answer from ${args[args.indexOf('--model') + 1]}`); process.exit(0); }
if (prompt.includes('BREAK_GIT')) { fs.rmSync('.git'); reply('SUCCESS', 'broke the worktree'); process.exit(0); }
if (prompt.includes('APPEND_PLEASE')) { fs.appendFileSync('math.mjs', '// worker\n'); reply('SUCCESS', 'appended'); process.exit(0); }
if (prompt.includes('LATIN1_PLEASE')) { fs.appendFileSync('latin1.txt', Buffer.from('d\xe8s\n', 'latin1')); reply('SUCCESS', 'appended'); process.exit(0); }
if (prompt.includes('FOLLOW-UP')) {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a + b;\n');
  reply('SUCCESS', 'fixed the operator');
} else {
  fs.writeFileSync('math.mjs', 'export const add = (a, b) => a * b;\n'); // first attempt is wrong on purpose
  reply('SUCCESS', 'changed add');
}
