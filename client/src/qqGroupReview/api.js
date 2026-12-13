const ROOT = '/api/admin/qq-groups';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECIMAL_ID = /^[1-9][0-9]*$/;
const STATUSES = ['pending', 'approved', 'rejected'];

const fail = (message, code = 'INVALID_RESPONSE') => Object.assign(new Error(message), { code });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && UUID.test(value);
const isPostId = value => typeof value === 'string' && DECIMAL_ID.test(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isVersion = value => isCount(value) && value > 0;
const nullableText = value => value === null || typeof value === 'string';

function targetId(id) {
  if (!isId(id)) throw fail('审核记录编号无效。', 'INVALID_INPUT');
  return id.toLowerCase();
}

function targetVersion(version) {
  if (!isVersion(version) || version === Number.MAX_SAFE_INTEGER) throw fail('记录版本无效，请重新读取。', 'INVALID_INPUT');
  return version;
}

function decisionReason(value, required) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (typeof value !== 'string' || value.includes('\0') || reason.length > 500 || (required && !reason)) {
    throw fail(required ? '请填写有效的理由（1–500 字）。' : '请填写有效的理由（最多 500 字）。', 'INVALID_REASON');
  }
  return reason || null;
}

function groupFields(row, allowRedacted = false) {
  if (!record(row) || !isId(row.id) || (!['general', 'local'].includes(row.type) && !(allowRedacted && row.type === null))
    || !['name', 'group_number', 'province', 'description'].every(key => nullableText(row[key]))
    || !(row.member_count === null || isCount(row.member_count))) throw fail('QQ 群资料响应无效。');
  const { name, group_number, type, province, member_count, description } = row;
  return { id: row.id.toLowerCase(), name, group_number, type, province, member_count, description };
}

function reviewFields(row, detail = false) {
  const group = groupFields(row, row?.status !== 'pending');
  const { status, version, submitter_id, submitter_name, submitted_at, reason, post_id } = row;
  if (!STATUSES.includes(status) || !isVersion(version) || !isVersion(submitter_id) || !nullableText(submitter_name)
    || !isCount(submitted_at) || !nullableText(reason) || !(status === 'approved' ? isPostId(post_id) : post_id === null)
    || (detail && !nullableText(row.share_url))) throw fail('QQ 群投稿响应无效。');
  return { ...group, status, version, submitter_id, submitter_name, submitted_at, reason, post_id,
    ...(detail ? { share_url: row.share_url } : {}) };
}

function suspicionFields(row) {
  const group = groupFields(row);
  const { version, link_revision, suspected_at } = row;
  if (!isVersion(version) || !isVersion(link_revision) || !isCount(suspected_at)) throw fail('疑似下架记录响应无效。');
  return { ...group, version, link_revision, suspected_at };
}

/** apiFetch 返回已解析的 JSON（或 null），HTTP 错误已带上 status / code。 */
export function createQQGroupReviewAPI(request, { createId = () => crypto.randomUUID(), timeoutMs = 30000 } = {}) {
  // 此实例仅存活于当前管理工作区。完全相同的重试复用 UUID；不会缓存服务端回执。
  const keys = new Map();

  async function invoke(path, { body, signal } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutMs);
    try {
      controller.signal.throwIfAborted();
      const headers = { Accept: 'application/json' };
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      if (encoded !== undefined) {
        const signature = `${path}\n${encoded}`;
        if (!keys.has(signature)) {
          const key = createId();
          if (!isId(key)) throw fail('无法创建操作编号。', 'INVALID_INPUT');
          keys.set(signature, key);
        }
        headers['Content-Type'] = 'application/json';
        headers['Idempotency-Key'] = keys.get(signature);
      }
      const result = await request(`${ROOT}${path}`, {
        method: encoded === undefined ? 'GET' : 'POST', headers, body: encoded, signal: controller.signal,
        cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      });
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (signal?.aborted) controller.signal.throwIfAborted();
      if (timedOut) throw fail('请求超时。', 'QQ_GROUP_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  async function list(path, params, cursor, parse, signal) {
    if (cursor != null) params.set('cursor', cursor);
    const query = params.toString();
    const page = await invoke(`${path}${query ? `?${query}` : ''}`, { signal });
    if (!record(page) || !Array.isArray(page.items) || !(page.next_cursor === null
      || (typeof page.next_cursor === 'string' && page.next_cursor.length > 0 && page.next_cursor.length <= 512 && page.next_cursor !== cursor))) {
      throw fail('审核列表响应无效。');
    }
    const items = page.items.map(parse);
    if (new Set(items.map(item => item.id)).size !== items.length) throw fail('审核列表包含重复记录。');
    return { items, next_cursor: page.next_cursor };
  }

  return {
    async listReviews(status, cursor, { signal } = {}) {
      if (!STATUSES.includes(status)) throw fail('审核状态无效。', 'INVALID_INPUT');
      return list('/reviews', new URLSearchParams({ status }), cursor, row => {
        const review = reviewFields(row);
        if (review.status !== status) throw fail('审核列表状态不匹配。');
        return review;
      }, signal);
    },
    async review(id, { signal } = {}) {
      id = targetId(id);
      const review = reviewFields(await invoke(`/reviews/${id}`, { signal }), true);
      if (review.id !== id) throw fail('审核记录编号不匹配。');
      return review;
    },
    async decide(id, decision, reason, version, { signal } = {}) {
      id = targetId(id);
      if (!['approve', 'reject'].includes(decision)) throw fail('审核操作无效。', 'INVALID_INPUT');
      const body = { decision, reason: decisionReason(reason, decision === 'reject'), version: targetVersion(version) };
      const receipt = await invoke(`/reviews/${id}/decision`, { body, signal });
      if (!record(receipt)) throw fail('未收到有效的审核回执。');
      const review = reviewFields(receipt.review);
      const approved = decision === 'approve';
      const nextVersion = version + 1;
      // 退役会再增加一个版本；重试返回当前的脱敏记录，而非原回执。
      const validVersion = review.version === nextVersion ? review.type !== null : review.version === nextVersion + 1
        && ['type', 'name', 'group_number', 'province', 'member_count', 'description', 'avatar_url', 'reason']
          .every(key => receipt.review[key] === null);
      // 服务端可能清除邀请信息，理由以实际保存的文本为准。
      const savedReason = review.reason;
      const validReason = savedReason === null || (body.reason !== null && savedReason.length > 0 && savedReason.length <= 500
        && savedReason === savedReason.trim() && !savedReason.includes('\0'));
      if (review.id !== id || !validVersion || review.status !== (approved ? 'approved' : 'rejected')
        || !validReason || !(approved ? isId(receipt.group_id) : receipt.group_id === null)
        || receipt.post_id !== review.post_id || receipt.review.group_id !== receipt.group_id
        || Object.hasOwn(receipt.review, 'share_url')) {
        throw fail('未收到有效的审核回执。');
      }
      return { review, group_id: receipt.group_id, post_id: receipt.post_id };
    },
    suspected: (cursor, { signal } = {}) => list('/suspected-removals', new URLSearchParams(), cursor, suspicionFields, signal),
    async decideRemoval(id, decision, reason, version, linkRevision, { signal } = {}) {
      id = targetId(id);
      if (!['keep', 'remove'].includes(decision)) throw fail('核验操作无效。', 'INVALID_INPUT');
      const body = { decision, reason: decisionReason(reason, true), version: targetVersion(version), link_revision: targetVersion(linkRevision) };
      const receipt = await invoke(`/suspected-removals/${id}/decision`, { body, signal });
      if (!record(receipt) || receipt.id !== id || receipt.state !== (decision === 'remove' ? 'removed' : 'available')
        || receipt.version !== version + 1 || receipt.link_revision !== linkRevision + 1) throw fail('未收到有效的疑似下架核验回执。');
      const { state, version: nextVersion, link_revision } = receipt;
      return { id, state, version: nextVersion, link_revision };
    },
  };
}
