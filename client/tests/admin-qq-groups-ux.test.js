import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { buildSync, transformSync } from 'esbuild';
import { registerAdminDialog } from '../src/pages/admin/dialog.js';
import { createQQGroupReviewAPI } from '../src/qqGroupReview/api.js';
import { createAdminUXRouter } from './admin-ux-fixture-router.js';

const ROOT = '/api/admin/qq-groups';
const POST_ID = '9007199254740993';
const INVITE = 'https://qm.qq.com/q/syntheticFixture';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const deferred = () => {
  let resolve;
  const promise = new Promise(callback => { resolve = callback; });
  return { promise, resolve };
};
const require = createRequire(import.meta.url);
const runModule = (code, bindings = {}) => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(id => Object.hasOwn(bindings, id) ? bindings[id] : require(id), module, module.exports);
  return module.exports;
};
const compile = name => {
  const file = fileURLToPath(new URL(`../src/pages/admin/${name}.jsx`, import.meta.url));
  return transformSync(readFileSync(file, 'utf8'), { loader: 'jsx', jsx: 'automatic', format: 'cjs', sourcefile: file }).code;
};
const pageCode = compile('qqGroups');
const uiCode = compile('ui');
const apiCode = buildSync({
  absWorkingDir: fileURLToPath(new URL('../', import.meta.url)), entryPoints: ['src/api.js'],
  bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', define: { 'import.meta.env': '{}' },
}).outputFiles[0].text;

function transport(t, override) {
  const router = createAdminUXRouter({ role: 'admin', now: () => 1800000000 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.ok(path.startsWith(`${ROOT}/`), '只允许访问隔离应用 fixture');
    const body = options.body === undefined ? undefined : JSON.parse(options.body);
    const call = { path, options, body, key: options.headers['Idempotency-Key'] };
    calls.push(call);
    const respond = async () => {
      const result = await router.respond(path, { method: options.method, body, headers: options.headers });
      return Response.json(result.data, { status: result.status });
    };
    return override ? override(call, respond) : respond();
  });
  return { router, calls, writes: () => calls.filter(call => call.options.method === 'POST'), adminAPI: runModule(apiCode).adminAPI };
}

// 运行真实 JSX、事件处理器与共享 UI，不启动 HTTP 服务或浏览器。只替换 React 调度及 DOM/路由边界。
function mount(adminAPI) {
  const frames = new Map();
  let active, tree, effects = [], dirty = false, lateWrites = 0;
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]));
  const hook = init => {
    const index = active.cursor++;
    return active.slots[index] ??= init(index);
  };
  const hooks = {
    ...React,
    useState(initial) {
      const frame = active;
      const slot = hook(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [slot.value, next => {
        if (frame.disposed) { lateWrites++; return; }
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (!Object.is(slot.value, value)) { slot.value = value; dirty = true; }
      }];
    },
    useRef(initial) { return hook(() => ({ current: initial })); },
    useId() { return hook(index => `fixture-${active.path}-${index}`); },
    useCallback(fn, deps) {
      const slot = hook(() => ({}));
      if (changed(slot.deps, deps)) Object.assign(slot, { deps, fn });
      return slot.fn;
    },
    useEffect(setup, deps) {
      const slot = hook(() => ({}));
      if (changed(slot.deps, deps)) {
        slot.deps = deps;
        effects.push(() => { slot.cleanup?.(); slot.cleanup = setup(); });
      }
    },
  };
  const ui = runModule(uiCode, { react: hooks, '../../components/NBWImage.jsx': () => null, './dialog.js': { registerAdminDialog } });
  const { default: Page } = runModule(pageCode, {
    react: hooks, 'react-router-dom': { Link: ({ to, ...props }) => React.createElement('a', { ...props, href: to }) },
    '../../api.js': { adminAPI }, './layout.jsx': ({ children }) => children, './ui.jsx': ui,
  });
  const visit = (node, path, seen) => {
    if (Array.isArray(node)) return node.map((child, index) => visit(child, `${path}/${child?.key ?? index}`, seen));
    if (!React.isValidElement(node)) return node;
    if (node.type === React.Fragment) return visit(node.props.children, path, seen);
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name}:${node.key ?? ''}`;
      if (!frames.has(key)) frames.set(key, { cursor: 0, slots: [], path: key });
      const old = active;
      active = frames.get(key);
      seen.add(key);
      active.cursor = 0;
      const child = node.type(node.props);
      active = old;
      return visit(child, `${key}/view`, seen);
    }
    return { type: node.type, props: { ...node.props, children: visit(node.props.children, `${path}/children`, seen) } };
  };
  const dispose = frame => { frame.disposed = true; frame.slots.forEach(slot => slot?.cleanup?.()); };
  function render() {
    let count = 0;
    do {
      assert.ok(count++ < 20, 'unexpected render loop');
      dirty = false;
      const seen = new Set();
      tree = visit(React.createElement(Page), 'root', seen);
      for (const [key, frame] of frames) if (!seen.has(key)) { dispose(frame); frames.delete(key); }
      const pending = effects; effects = []; pending.forEach(effect => effect());
    } while (dirty);
  }
  const walk = (predicate, node) => {
    if (Array.isArray(node)) return node.flatMap(child => walk(predicate, child));
    if (!node?.props) return [];
    return [...(predicate(node) ? [node] : []), ...walk(predicate, node.props.children)];
  };
  const nodes = (predicate, node = tree) => walk(predicate, node);
  const contents = node => {
    if (Array.isArray(node)) return node.map(contents).join('');
    if (node?.props) return contents(node.props.children);
    return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
  };
  const text = (node = tree) => contents(node);
  const button = (label, index = 0) => nodes(node => node.type === 'button' && text(node) === label)[index];
  render();
  return {
    nodes, text, button, lateWrites: () => lateWrites,
    modal: () => nodes(node => node.props.role === 'dialog')[0],
    async flush() { for (let index = 0; index < 50; index++) { await Promise.resolve(); if (dirty) render(); } },
    click(label, index) {
      const element = button(label, index);
      assert.ok(element && !element.props.disabled, `找不到可用操作：${label}`);
      const result = element.props.onClick(); render();
      return result?.then(() => this.flush());
    },
    reason(value) { nodes(node => node.type === 'textarea')[0].props.onChange({ target: { value } }); render(); },
    dispose() { frames.forEach(dispose); frames.clear(); },
  };
}

const inlineAlert = host => {
  const modal = host.modal();
  assert.ok(modal, '失败必须保留在弹窗内');
  const alerts = host.nodes(node => node.props.role === 'alert', modal);
  assert.ok(alerts.length);
  return alerts.map(host.text).join(' ');
};

test('真实 apiFetch 对接 QQ 审核：状态、私有详情、审批回执及无损帖子 ID', async t => {
  const { adminAPI, calls, writes, router } = transport(t);
  const api = adminAPI.qqGroupReview;
  const [row] = (await api.listReviews('pending')).items;
  assert.ok(!Object.hasOwn(row, 'share_url'));
  assert.equal((await api.review(row.id)).share_url, INVITE);
  assert.deepEqual((await api.listReviews('rejected')).items, []);
  await assert.rejects(api.decide(row.id, 'reject', ' \n ', row.version), { code: 'INVALID_REASON' });
  assert.equal(writes().length, 0);
  const approval = await api.decide(row.id, 'approve', '   ', row.version);
  assert.equal(approval.review.status, 'approved');
  assert.equal(approval.post_id, POST_ID);
  assert.match(approval.group_id, UUID);
  assert.ok(!Object.hasOwn(approval.review, 'share_url'));
  assert.deepEqual(await api.decide(row.id, 'approve', '', row.version), approval);
  assert.equal(writes()[0].key, writes()[1].key);
  assert.deepEqual(writes()[0].body, { decision: 'approve', reason: null, version: 1 });
  assert.deepEqual((await api.listReviews('pending')).items, []);
  assert.equal((await api.listReviews('approved')).items[0].post_id, POST_ID);
  assert.ok(!JSON.stringify(router.status().requests).includes(INVITE));
  assert.ok(calls.every(({ options }) => options.credentials === 'include' && options.cache === 'no-store' && options.redirect === 'error'));
  router.setup({ reset: true });
  const rejected = await api.decide(row.id, 'reject', ' 核验不通过 ', row.version);
  assert.deepEqual([rejected.review.status, rejected.review.reason, rejected.group_id, rejected.post_id], ['rejected', '核验不通过', null, null]);
});

const REVIEW_ID = '00000000-0000-4000-8000-000000000201';
const GROUP_ID = '00000000-0000-4000-8000-000000000204';

function decisionReceipt(decision, reason) {
  const approved = decision === 'approve';
  const association = { group_id: approved ? GROUP_ID : null, post_id: approved ? POST_ID : null };
  return { ...association, review: {
    id: REVIEW_ID, status: approved ? 'approved' : 'rejected', version: 2,
    submitter_id: 2, submitter_name: '合成投稿人', submitted_at: 1800000000,
    type: 'local', name: '合成群聊', group_number: '123456789', province: '44', member_count: 128,
    description: '仅本地合成数据', avatar_url: 'https://p.qlogo.cn/gh/123456789/123456789/0', reason, ...association,
  } };
}

const patchReview = (receipt, fields) => ({ ...receipt, review: { ...receipt.review, ...fields } });
const retiredFields = ['type', 'name', 'group_number', 'province', 'member_count', 'description', 'avatar_url', 'reason'];
const retiredReceipt = receipt => patchReview(receipt, {
  ...Object.fromEntries(retiredFields.map(field => [field, null])), version: receipt.review.version + 1,
});

test('审核回执采用服务端保存的理由，允许删除邀请信息后为空', async () => {
  for (const [decision, reason, saved] of [
    ['approve', `核验通过 ${INVITE} syntheticFixture`, '核验通过'],
    ['reject', `资料不符 ${INVITE}`, '资料不符'],
    ['reject', INVITE, null],
  ]) {
    const api = createQQGroupReviewAPI(async (path, options) => {
      assert.equal(path, `${ROOT}/reviews/${REVIEW_ID}/decision`);
      assert.deepEqual(JSON.parse(options.body), { decision, reason, version: 1 });
      return decisionReceipt(decision, saved);
    });
    const receipt = await api.decide(REVIEW_ID, decision, reason, 1);
    assert.equal(receipt.review.reason, saved);
  }
});

test('审批及驳回的同键重试接受退役后的脱敏回执并保留关联', async () => {
  for (const decision of ['approve', 'reject']) {
    const reason = '合成审核理由';
    const initial = decisionReceipt(decision, reason);
    const keys = [];
    const api = createQQGroupReviewAPI(async (_path, { headers }) => {
      keys.push(headers['Idempotency-Key']);
      return keys.length === 1 ? initial : retiredReceipt(initial);
    });
    const first = await api.decide(REVIEW_ID, decision, reason, 1);
    const replay = await api.decide(REVIEW_ID, decision, reason, 1);
    assert.match(keys[0], UUID);
    assert.deepEqual(keys, [keys[0], keys[0]]);
    const { group_id, post_id } = first;
    const { id, status, submitter_id, submitter_name, submitted_at } = first.review;
    assert.deepEqual(replay, { group_id, post_id, review: {
      id, status, submitter_id, submitter_name, submitted_at, version: 3, post_id,
      type: null, name: null, group_number: null, province: null, member_count: null, description: null, reason: null,
    } });
  }
});

test('审核回执仍拒绝错配关联、非法理由和不完整的退役脱敏', async () => {
  const initial = decisionReceipt('approve', '合成审核理由');
  const retired = retiredReceipt(initial);
  for (const [label, receipt] of [
    ['错配记录', patchReview(retired, { id: GROUP_ID })],
    ['错配状态', retiredReceipt(decisionReceipt('reject', null))],
    ['错配帖子', { ...retired, post_id: '42' }],
    ['非字符串帖子编号', patchReview({ ...retired, post_id: 42 }, { post_id: 42 })],
    ['错配群关联', patchReview(retired, { group_id: REVIEW_ID })],
    ['缺少群关联', patchReview(retired, { group_id: undefined })],
    ['旧版本', patchReview(initial, { version: 1 })],
    ['超出退役版本', patchReview(retired, { version: 4 })],
    ['未脱敏的高版本', patchReview(initial, { version: 3 })],
    ...retiredFields.map(field => [`退役仍有 ${field}`, patchReview(retired, { [field]: initial.review[field] })]),
    ['退役仍有邀请链接', patchReview(retired, { share_url: INVITE })],
    ['非法保存理由', patchReview(initial, { reason: 'x'.repeat(501) })],
  ]) {
    const api = createQQGroupReviewAPI(async () => receipt);
    await assert.rejects(api.decide(REVIEW_ID, 'approve', '合成审核理由', 1), { code: 'INVALID_RESPONSE' }, label);
  }
});

test('分页编码、响应校验、取消与精确重试的 UUID', async () => {
  const id = '00000000-0000-4000-8000-000000000201';
  const calls = [];
  let data;
  let version = 0;
  const api = createQQGroupReviewAPI(async (path, options) => { calls.push({ path, options }); return data; },
    { createId: () => `00000000-0000-4000-8000-00000000000${++version}` });
  data = { items: [], next_cursor: '+/next' };
  assert.deepEqual(await api.listReviews('approved'), data);
  data = { items: [], next_cursor: null };
  await api.listReviews('approved', '+/next');
  assert.equal(calls.at(-1).path, `${ROOT}/reviews?status=approved&cursor=%2B%2Fnext`);
  data = { items: [], next_cursor: {} };
  await assert.rejects(api.suspected(), { code: 'INVALID_RESPONSE' });
  data = { id, state: 'available', version: 2, link_revision: 5 };
  await api.decideRemoval(id, 'keep', ' 复核 ', 1, 4);
  await assert.rejects(api.decideRemoval(id, 'remove', '复核', 1, 4), { code: 'INVALID_RESPONSE' });
  await assert.rejects(api.decideRemoval(id, 'keep', '复核', 1, 8), { code: 'INVALID_RESPONSE' });
  await assert.rejects(api.decideRemoval(id, 'keep', '复核', 2, 4), { code: 'INVALID_RESPONSE' });
  await api.decideRemoval(id, 'keep', '不同理由', 1, 4);
  await api.decideRemoval(id, 'keep', '复核', 1, 4);
  const keys = calls.filter(call => call.options.method === 'POST').map(call => call.options.headers['Idempotency-Key']);
  assert.ok(keys.every(key => UUID.test(key)));
  assert.equal(new Set(keys).size, 5);
  assert.equal(keys[0], keys.at(-1));
  const before = calls.length;
  const signal = AbortSignal.abort();
  await assert.rejects(api.review(id, { signal }), { name: 'AbortError' });
  await assert.rejects(api.decideRemoval(id, 'keep', '理由', 1, undefined), { code: 'INVALID_INPUT' });
  assert.equal(calls.length, before);
});

test('挂载 QQ 审核模块：畸形成功响应留在弹窗，按原操作重试后才显示帖子', async t => {
  let broken = true, scrubbed = false;
  const fx = transport(t, async (call, respond) => {
    const result = await respond();
    if (scrubbed && call.options.method === 'GET') {
      const data = await result.json();
      const redact = ({ share_url, ...row }) => ({ ...row, version: row.version + 1, type: null, name: null, group_number: null, member_count: null, description: null, reason: null });
      return Response.json(call.path.includes('?status=') ? { ...data, items: data.items.map(redact) } : { ...redact(data), share_url: null });
    }
    if (call.options.method !== 'POST' || !broken) return result;
    broken = false;
    // 模拟服务端已写入、回执缺失；必须以同一 UUID 重试，不可直接宣告成功。
    return new Response(null, { status: 204 });
  });
  const host = mount(fx.adminAPI); t.after(() => host.dispose());
  await host.flush();
  assert.match(host.text(), /合成群聊/);
  assert.ok(!host.text().includes(INVITE));
  await host.click('查看详情'); host.reason('合成审核');
  assert.ok(host.text(host.modal()).includes(INVITE));
  await host.click('通过并发帖');
  assert.match(inlineAlert(host), /未能确认操作结果/);
  assert.doesNotMatch(host.text(), /已通过审核并以投稿人身份/);
  assert.equal(host.nodes(node => node.type === 'a').length, 0);
  await host.click('通过并发帖'); await host.flush();
  assert.equal(fx.writes()[0].key, fx.writes()[1].key);
  assert.equal(host.modal(), undefined);
  assert.match(host.text(), /已通过审核并以投稿人身份发布帖子/);
  assert.equal(host.nodes(node => node.type === 'a')[0].props.href, `/forum/${POST_ID}`);
  host.click('已通过'); await host.flush();
  await host.click('查看详情');
  assert.equal(host.button('通过并发帖'), undefined);
  assert.match(host.text(host.modal()), /合成审核/);

  host.click('关闭'); scrubbed = true;
  await host.click('刷新列表');
  assert.match(host.text(), /群资料已清除/);
  await host.click('查看详情');
  assert.match(host.text(host.modal()), /群资料已清除/);
  assert.ok(!host.text(host.modal()).includes(INVITE));
  assert.equal(host.nodes(node => node.type === 'a', host.modal())[0].props.href, `/forum/${POST_ID}`);
});

test('疑似下架使用独立路由，需二次确认且服务端拒绝时不下架；保留仅清除标记', async t => {
  const fx = transport(t);
  const host = mount(fx.adminAPI); t.after(() => host.dispose());
  host.click('疑似下架'); await host.flush();
  assert.match(host.text(), /广东/);
  assert.match(host.text(), /合成待核实群/);
  host.click('核实群聊', 1);
  assert.ok(!host.text(host.modal()).includes(INVITE));
  host.click('核验并下架…');
  assert.match(inlineAlert(host), /请填写核验理由/);
  host.reason('仅供合成核验');
  host.click('核验并下架…');
  assert.equal(fx.writes().length, 0);
  host.click('返回核验');
  assert.equal(host.button('确认核验并下架'), undefined);
  host.click('核验并下架…');
  await host.click('确认核验并下架');
  assert.match(inlineAlert(host), /未能确认 QQ 已明确封禁/);
  assert.ok(!host.text().includes('已确认封禁并下架群聊'));
  const first = fx.writes()[0];
  assert.match(first.path, new RegExp(`^${ROOT}/suspected-removals/[^/]+/decision$`));
  assert.deepEqual(first.body, { decision: 'remove', reason: '仅供合成核验', version: 3, link_revision: 5 });
  await host.click('保留群聊'); await host.flush();
  assert.notEqual(fx.writes()[1].key, first.key);
  assert.equal(host.modal(), undefined);
  assert.match(host.text(), /已保留群聊，仅清除疑似下架标记/);
  assert.doesNotMatch(host.text(), /合成待核实群/);
  host.click('核实群聊'); host.reason('再次人工核验');
  host.click('核验并下架…'); await host.click('确认核验并下架'); await host.flush();
  assert.match(host.text(), /已确认封禁并下架群聊/);
  assert.match(host.text(), /当前没有待核实/);
});

test('版本冲突在弹窗中禁用旧决定，关闭后重读；关闭或切页取消过时读取', async t => {
  const delayedList = deferred(), delayedDetail = deferred();
  let oldList, oldDetail;
  const fx = transport(t, (call, respond) => {
    if (call.path === `${ROOT}/reviews?status=pending` && !oldList) { oldList = call; return delayedList.promise; }
    if (call.options.method === 'GET' && call.path.startsWith(`${ROOT}/reviews/`) && !oldDetail) { oldDetail = call; return delayedDetail.promise; }
    return respond();
  });
  const host = mount(fx.adminAPI); t.after(() => host.dispose());
  host.click('疑似下架'); await host.flush();
  assert.ok(oldList.options.signal.aborted);
  delayedList.resolve(Response.json({ error: INVITE }, { status: 403 })); await host.flush();
  assert.match(host.text(), /合成待核实群/);
  assert.ok(!host.text().includes(INVITE));
  host.click('待审核'); await host.flush();
  const pending = host.click('查看详情');
  host.click('关闭');
  assert.ok(oldDetail.options.signal.aborted);
  delayedDetail.resolve(Response.json({ error: INVITE }, { status: 403 })); await pending; await host.flush();
  assert.equal(host.modal(), undefined);
  assert.ok(!host.text().includes(INVITE));
  assert.equal(host.lateWrites(), 0);

  await host.click('查看详情'); host.reason('过期决定');
  const id = oldDetail.path.split('/').at(-1);
  await fx.adminAPI.qqGroupReview.decide(id, 'approve', '另一个管理员', 1);
  await host.click('驳回');
  assert.match(inlineAlert(host), /记录版本已变化/);
  assert.equal(host.button('通过并发帖'), undefined);
  assert.equal(host.button('驳回'), undefined);
  assert.ok(!host.text(host.modal()).includes(INVITE));
  host.click('关闭并刷新列表'); await host.flush();
  assert.equal(host.modal(), undefined);
  assert.match(host.text(), /当前没有记录/);
});
