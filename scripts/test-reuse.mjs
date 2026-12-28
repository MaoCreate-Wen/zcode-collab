// scripts/test-reuse.mjs — 会话亲和复用决策纯函数单测（不调用模型）
// 用法: node scripts/test-reuse.mjs
import { decideSessionReuse } from '../gateway/worker.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name} ${detail || ''}`); }
}

const CWD = 'C:/tmp/reuse-unit';
const WIN = 1000000;
const base = {
  cwd: CWD, agent: null, mode: 'yolo', freshSession: false, raw: false, resume: null, isChild: false,
  window: WIN, maxAgeMs: 21600000, maxTimes: 8, maxContextPct: 70, reuseEnabled: true,
};
const NOW = 1_800_000_000_000;
const mkTask = (over) => ({
  id: 't1', sessionId: 'sess_a', cwd: CWD, agent: null, mode: 'yolo', status: 'succeeded',
  finishedAt: NOW - 1000, projection: { contextUsed: 100000, contextWindow: 200000 }, ...over,
});
const decide = (tasks, over = {}) => decideSessionReuse(
  Object.fromEntries(tasks.map((t) => [t.id, t])), { ...base, now: NOW, ...over },
);

console.log('1) 首次任务 → fresh');
{
  const r = decide([]);
  check('no tasks => fresh', r.reuseDecision === 'fresh' && r.autoResume === null, JSON.stringify(r));
}

console.log('2) 同类任务续用同一会话');
{
  const r = decide([mkTask({})]);
  check('reuse sess_a', r.reuseDecision === 'reuse' && r.autoResume === 'sess_a', JSON.stringify(r));
  check('contextPct 用 1M 窗口 = 10', r.autoResumeReason.contextPct === 10, JSON.stringify(r.autoResumeReason));
  check('fromTaskId=t1', r.autoResumeReason.fromTaskId === 't1');
}

console.log('3) fresh(requested) / fresh(raw) / fresh(child)');
{
  check('requested', decide([mkTask({})], { freshSession: true }).reuseDecision === 'fresh(requested)');
  check('raw', decide([mkTask({})], { raw: true }).reuseDecision === 'fresh(raw)');
  check('child', decide([mkTask({})], { isChild: true }).reuseDecision === 'fresh(child)');
  check('disabled', decide([mkTask({})], { reuseEnabled: false }).reuseDecision === 'fresh(disabled)');
  check('explicit resume bypass', decide([mkTask({})], { resume: 'sess_x' }).reuseDecision === 'fresh');
}

console.log('4) fresh(context)：占用 ≥ 70% 真实窗口（700k/1M）');
{
  const r = decide([mkTask({ projection: { contextUsed: 700000, contextWindow: 200000 } })]);
  check('fresh(context)', r.reuseDecision === 'fresh(context)' && r.autoResume === null, JSON.stringify(r));
  const r2 = decide([mkTask({ projection: { contextUsed: 699000, contextWindow: 200000 } })]);
  check('699k still reuse', r2.reuseDecision === 'reuse', JSON.stringify(r2));
  // 旧的 200k 记录不再误导：contextUsed=150000 按旧窗口是 75%，按真实 1M 是 15%
  const r3 = decide([mkTask({ projection: { contextUsed: 150000, contextWindow: 200000 } })]);
  check('150k/1M = 15% reuse', r3.reuseDecision === 'reuse' && r3.autoResumeReason.contextPct === 15, JSON.stringify(r3));
}

console.log('5) fresh(stale)：空闲 ≥ 6h');
{
  const r = decide([mkTask({ finishedAt: NOW - 21600001 })]);
  check('fresh(stale)', r.reuseDecision === 'fresh(stale)', JSON.stringify(r));
}

console.log('6) fresh(count)：复用次数 > 8');
{
  const many = Array.from({ length: 9 }, (_, i) => mkTask({
    id: `t${i + 1}`, finishedAt: NOW - (9 - i) * 1000,
  }));
  const r = decide(many);
  check('fresh(count)', r.reuseDecision === 'fresh(count)', JSON.stringify(r));
  const eight = many.slice(0, 8);
  const r2 = decide(eight);
  check('8 tasks still reuse', r2.reuseDecision === 'reuse' && r2.autoResumeReason.tasksInSession === 8, JSON.stringify(r2));
}

console.log('7) fresh(last-failed)：同会话多次且上次失败');
{
  const r = decide([
    mkTask({ id: 't1', status: 'succeeded', finishedAt: NOW - 2000 }),
    mkTask({ id: 't2', status: 'failed', finishedAt: NOW - 1000 }),
  ]);
  check('fresh(last-failed)', r.reuseDecision === 'fresh(last-failed)', JSON.stringify(r));
}

console.log('8) 过滤：不同 cwd / agent / mode / 未结束任务不参与聚合');
{
  check('other cwd', decide([mkTask({ cwd: 'C:/other' })]).reuseDecision === 'fresh');
  check('other agent', decide([mkTask({ agent: 'Explore' })]).reuseDecision === 'fresh');
  check('other mode', decide([mkTask({ mode: 'plan' })]).reuseDecision === 'fresh');
  check('running skipped', decide([mkTask({ status: 'running' })]).reuseDecision === 'fresh');
}

console.log('9) 多会话选最近完成的一个');
{
  const r = decide([
    mkTask({ id: 't1', sessionId: 'sess_old', finishedAt: NOW - 900000 }),
    mkTask({ id: 't2', sessionId: 'sess_new', finishedAt: NOW - 1000 }),
  ]);
  check('pick sess_new', r.autoResume === 'sess_new' && r.autoResumeReason.fromTaskId === 't2', JSON.stringify(r));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
