import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import { transform } from 'esbuild';

const source = readFileSync(new URL('../src/pages/Rankings.jsx', import.meta.url), 'utf8');
const pending = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

async function createRankingsHarness() {
  const text = source
    .replace(/^import .*;\n/gm, '')
    .replace('export default function Rankings()', 'function Rankings()');
  const compiled = await transform(text, { loader: 'jsx', jsxFactory: 'h', jsxFragment: 'Fragment', format: 'cjs' });
  let cursor = 0;
  const values = [], refs = [], effects = [], calls = [];
  let rankingResponse = { rankings: [{ id: 1, brand: 'fixture', model: 'diaper', avg_score: 8.1 }], base_scores: { adult: 6.1, baby: 6.2 }, total: 1, hasMore: false };
  const runtime = {
    useState(initial) {
      const index = cursor++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next; }];
    },
    useRef(initial) {
      const index = cursor++;
      return refs[index] ||= { current: initial };
    },
    useEffect(fn, dependencies) { cursor++; effects.push({ fn, dependencies }); },
    useCallback(fn) { cursor++; return fn; },
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: 'fragment',
    Link: 'link', PageLayout: 'page-layout', LoadingSkeleton: 'loading', BaseScoreRef: 'base-score',
    rankingsAPI: { get: async (...args) => { calls.push(args); return rankingResponse; } },
    useToast: () => ({ error() {} }), useAuth: () => ({ user: null }), useNavigate: () => () => {},
    setInterval: () => { throw new Error('Rankings must not self-poll for base scores'); },
    clearInterval: () => { throw new Error('Rankings must not install polling timers'); },
  };
  const sandbox = createContext({ ...runtime, module: { exports: {} }, exports: {}, require: () => { throw new Error('排行榜测试沙箱不解析模块'); } });
  new Script(`${compiled.code};Rankings`, { filename: 'Rankings.jsx' }).runInContext(sandbox);
  const component = sandbox.Rankings;
  const render = () => { cursor = 0; effects.length = 0; return component(); };
  const find = (tree, predicate) => {
    if (Array.isArray(tree)) { for (const child of tree) { const found = find(child, predicate); if (found) return found; } return null; }
    if (!tree || typeof tree !== 'object') return null;
    if (predicate(tree)) return tree;
    return find(tree.children || [], predicate);
  };
  const textOf = tree => Array.isArray(tree) ? tree.map(textOf).join('') : !tree || typeof tree !== 'object' ? String(tree ?? '') : textOf(tree.children || []);
  return { calls, effects, render, find, textOf, pending, setResponse: response => { rankingResponse = response; } };
}

test('排行榜基准分随真实列表响应更新，不发limit=1轮询请求', async () => {
  assert.doesNotMatch(source, /setInterval\s*\(/, 'the rankings page must not install periodic polling');
  const harness = await createRankingsHarness();
  let tree = harness.render();
  for (const effect of [...harness.effects]) effect.fn();
  await harness.pending();
  assert.equal(harness.calls.length, 1, 'mount loads the ranking list once');
  assert.deepEqual(harness.calls[0], ['hot', undefined, 10, 0, 20]);
  tree = harness.render();
  let score = harness.find(tree, node => node.type === 'base-score');
  assert.equal(score.props.adultScore, 6.1, 'initial list response supplies the initial base score');

  harness.setResponse({ rankings: [{ id: 2, brand: 'fixture', model: 'new-list', avg_score: 8.4 }], base_scores: { adult: 6.4, baby: 6.5 }, total: 1, hasMore: false });
  const absorbency = harness.find(tree, node => node.type === 'button' && harness.textOf(node) === '最强吸收');
  assert.ok(absorbency, 'the real tab control is rendered');
  absorbency.props.onClick();
  tree = harness.render();
  for (const effect of [...harness.effects]) effect.fn();
  await harness.pending();
  assert.equal(harness.calls.length, 2, 'changing the visible tab fetches one new list');
  assert.deepEqual(harness.calls[1], ['absorbency', undefined, 10, 0, 20]);
  tree = harness.render();
  score = harness.find(tree, node => node.type === 'base-score');
  assert.equal(score.props.adultScore, 6.4, 'the next real list response updates the displayed base score');
  assert.ok(harness.calls.every(args => args[4] !== 1), 'no hidden base-score request uses pageSize=1');
});
