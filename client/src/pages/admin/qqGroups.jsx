import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminAPI } from '../../api.js';
import AdminLayout from './layout.jsx';
import { Card, Empty, ErrorBox, FormField, Loading, Modal, Pill, RecordCard, Tabs } from './ui.jsx';

const TABS_ID = 'qq-review-queues';
const PANEL_ID = 'qq-review-queue';
const TABS = [
  { value: 'pending', label: '待审核', tone: 'amber' },
  { value: 'approved', label: '已通过', tone: 'green' },
  { value: 'rejected', label: '已驳回', tone: 'red' },
  { value: 'suspected', label: '疑似下架', tone: 'amber' },
].map(tab => ({ ...tab, panelId: PANEL_ID }));
const TYPE_LABEL = { general: '通用群', local: '地方群' };
const PROVINCE_LABEL = {
  11: '北京', 12: '天津', 13: '河北', 14: '山西', 15: '内蒙古', 21: '辽宁', 22: '吉林', 23: '黑龙江',
  31: '上海', 32: '江苏', 33: '浙江', 34: '安徽', 35: '福建', 36: '江西', 37: '山东', 41: '河南',
  42: '湖北', 43: '湖南', 44: '广东', 45: '广西', 46: '海南', 50: '重庆', 51: '四川', 52: '贵州',
  53: '云南', 54: '西藏', 61: '陕西', 62: '甘肃', 63: '青海', 64: '宁夏', 65: '新疆', 71: '台湾', 81: '香港', 82: '澳门',
};
const EMPTY_QUEUE = { items: [], cursor: null, loading: true, error: '' };

const time = seconds => Number.isFinite(seconds) ? new Date(seconds * 1000).toLocaleString('zh-CN') : '—';
const province = code => code ? (Object.hasOwn(PROVINCE_LABEL, code) ? PROVINCE_LABEL[code] : code) : '—';
const unauthorized = error => error?.status === 401 || error?.status === 403;

function readError(error, fallback) {
  if (unauthorized(error)) return '当前会话无权读取 QQ 群审核，请重新登录。';
  if ([404, 410].includes(error?.status)) return '记录已不存在，请刷新列表。';
  if (error?.code === 'QQ_GROUP_TIMEOUT') return '读取超时，请重试。';
  if (error?.code === 'INVALID_RESPONSE') return '服务器返回的审核数据无效，请重试。';
  return fallback;
}

// 不直接显示传输异常里的消息，避免错误回显受保护的邀请链接。
function decisionError(error) {
  switch (error?.code) {
    case 'INVALID_REASON': return { message: '请填写有效的理由（最多 500 字，驳回或核验时必填）。', field: true };
    case 'qq_group_ban_unconfirmed': return { message: '服务端未能确认 QQ 已明确封禁该群，未下架。可稍后重试，或选择保留。' };
    case 'qq_group_provider_blocked': return { message: 'QQ 已明确停止该邀请，不能批准发布。' };
    case 'qq_group_duplicate': return { message: '该 QQ 群已收录或已处理，不能重复发帖。' };
    case 'qq_group_submitter_unavailable': return { message: '投稿人已不可用，不能以其身份发帖。' };
    case 'qq_group_idempotency_conflict': return { message: '此操作编号已被其他请求使用，请重新读取记录。', refresh: true };
    case 'qq_group_version_conflict':
    case 'revision_conflict': return { message: '记录版本已变化。请刷新列表、核对最新资料后再决定。', refresh: true };
  }
  if (unauthorized(error)) return { message: '当前会话无权处理该记录，请重新登录。', refresh: true };
  if (error?.status === 409 || [404, 410].includes(error?.status)) {
    return { message: '服务器拒绝了当前记录上的操作。请刷新列表并核对最新状态。', refresh: true };
  }
  if (error?.status === 429) return { message: '操作过于频繁，请稍后重试。' };
  if (error?.code === 'INVALID_INPUT') return { message: '无法提交操作，请刷新列表后重试。', refresh: true };
  return { message: '未能确认操作结果。请按原决定和理由重试，或刷新列表核对状态。' };
}

function Field({ label, children }) {
  return <div style={{ display: 'grid', gridTemplateColumns: '5.5rem minmax(0, 1fr)', gap: 8, paddingBlock: 8, borderBottom: '1px solid var(--ac-border)' }}>
    <dt style={{ color: 'var(--ac-text-secondary)' }}>{label}</dt>
    <dd style={{ margin: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{children ?? '—'}</dd>
  </div>;
}

function InviteField({ url, disabled }) {
  const [feedback, setFeedback] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setFeedback('已复制。');
    } catch {
      setFeedback('无法访问剪贴板，请手动选择复制。');
    }
  };
  return <Field label="群分享链接">
    <code>{url}</code>
    <div className="ac-action-group" style={{ marginTop: 6 }}>
      <button type="button" className="ac-btn" disabled={disabled} onClick={copy}>复制链接</button>
      {feedback && <span role="status">{feedback}</span>}
    </div>
    <div className="ac-field-hint">链接仅供后台审核。批准前服务端会重新验证；请勿转发或填写到审核理由中。</div>
  </Field>;
}

function Queue({ api, tab }) {
  const suspected = tab === 'suspected';
  const [queue, setQueue] = useState(EMPTY_QUEUE);
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [notice, setNotice] = useState(null);
  const listRead = useRef(null);
  const detailRead = useRef(null);
  const write = useRef(null);

  const load = useCallback(async (cursor = null) => {
    listRead.current?.abort();
    const controller = new AbortController();
    listRead.current = controller;
    setQueue(previous => cursor ? { ...previous, loading: true, error: '' } : EMPTY_QUEUE);
    try {
      const options = { signal: controller.signal };
      const page = await (suspected ? api.suspected(cursor, options) : api.listReviews(tab, cursor, options));
      if (controller.signal.aborted) return;
      setQueue(previous => ({
        items: cursor ? [...new Map([...previous.items, ...page.items].map(row => [row.id, row])).values()] : page.items,
        cursor: page.next_cursor, loading: false, error: '',
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      setQueue(previous => ({ ...(unauthorized(error) ? EMPTY_QUEUE : previous), loading: false, error: readError(error, '无法加载 QQ 群审核列表。') }));
    }
  }, [api, suspected, tab]);

  useEffect(() => {
    load();
    return () => {
      listRead.current?.abort();
      detailRead.current?.abort();
      write.current?.abort();
    };
  }, [load]);

  const open = async id => {
    if (write.current) return;
    detailRead.current?.abort();
    setReason('');
    setWriteError(null);
    setConfirmRemove(false);
    setNotice(null);
    if (suspected) {
      const row = queue.items.find(item => item.id === id);
      if (row) setSelected({ id, row });
      return;
    }
    const controller = new AbortController();
    detailRead.current = controller;
    setSelected({ id, loading: true });
    try {
      const row = await api.review(id, { signal: controller.signal });
      if (!controller.signal.aborted) setSelected({ id, row });
    } catch (error) {
      if (!controller.signal.aborted) setSelected({ id, error: readError(error, '无法读取审核详情。') });
    }
  };

  const close = () => {
    if (write.current) return;
    detailRead.current?.abort();
    setSelected(null);
    if (writeError?.refresh) load();
  };

  const row = selected?.row;
  const canDecide = row && (suspected || row.status === 'pending') && !writeError?.refresh;
  const decide = async decision => {
    if (!canDecide || write.current || (decision === 'remove' && !confirmRemove)) return;
    const controller = new AbortController();
    write.current = controller;
    setBusy(true);
    setWriteError(null);
    try {
      const options = { signal: controller.signal };
      const receipt = suspected
        ? await api.decideRemoval(row.id, decision, reason, row.version, row.link_revision, options)
        : await api.decide(row.id, decision, reason, row.version, options);
      if (controller.signal.aborted) return;
      setNotice(suspected
        ? { message: receipt.state === 'removed' ? '已确认封禁并下架群聊。' : '已保留群聊，仅清除疑似下架标记。' }
        : { message: receipt.review.status === 'approved' ? '已通过审核并以投稿人身份发布帖子。' : '已驳回投稿。', postId: receipt.post_id });
      setSelected(null);
      load();
    } catch (error) {
      if (controller.signal.aborted) return;
      setWriteError(decisionError(error));
      setConfirmRemove(false);
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const prepareRemoval = () => {
    if (!canDecide || write.current) return;
    if (!reason.trim()) {
      setWriteError({ message: '请填写核验理由。', field: true });
      return;
    }
    setWriteError(null);
    setConfirmRemove(true);
  };

  const status = TABS.find(entry => entry.value === (suspected ? 'suspected' : row?.status));
  const listStatus = TABS.find(entry => entry.value === tab);
  return <section id={PANEL_ID} role="tabpanel" aria-labelledby={`${TABS_ID}-${tab}`} style={{ display: 'grid', gap: 12, marginTop: 14 }}>
    {notice && <p className="ac-save-state" role="status" style={{ color: 'var(--ac-success)', background: 'var(--ac-success-soft)' }}>
      <span>{notice.message} {notice.postId && <Link to={`/forum/${notice.postId}`}>查看帖子 {notice.postId}</Link>}</span>
    </p>}
    <div className="ac-action-group">
      <button type="button" className="ac-btn" disabled={queue.loading || busy} onClick={() => load()}>刷新列表</button>
    </div>
    <ErrorBox msg={queue.error} onRetry={() => load(queue.cursor)} />
    {!queue.loading && !queue.items.length && !queue.error && <Empty icon="fa-users" text={suspected ? '当前没有待核实的疑似下架群聊。' : '当前没有记录。'} />}
    <div className="ac-record-list" aria-busy={queue.loading}>
      {queue.items.map(item => <RecordCard key={item.id}
        title={item.name || '（无群名称）'}
        subtitle={item.type === null ? '群资料已清除' : `${TYPE_LABEL[item.type]}${item.province ? ` · ${province(item.province)}` : ''}`}
        meta={<Pill tone={listStatus.tone}>{suspected ? '待人工核实' : listStatus.label}</Pill>}
        actions={<button type="button" className="ac-btn" onClick={() => open(item.id)}>{suspected ? '核实群聊' : '查看详情'}</button>}>
        <dl>
          <dt>群号</dt><dd>{item.group_number ?? '—'}</dd>
          <dt>人数</dt><dd>{item.member_count == null ? '未知' : `${item.member_count} 人`}</dd>
          {!suspected && <><dt>投稿人</dt><dd>{item.submitter_name || item.submitter_id}</dd></>}
          <dt>{suspected ? '发现时间' : '提交时间'}</dt><dd>{time(suspected ? item.suspected_at : item.submitted_at)}</dd>
        </dl>
      </RecordCard>)}
    </div>
    {queue.loading && <Loading text="正在加载 QQ 群审核…" />}
    {queue.cursor && <div><button type="button" className="ac-btn" disabled={queue.loading} onClick={() => load(queue.cursor)}>加载更多</button></div>}
    <Modal open={!!selected} onClose={close} title={suspected ? '核实疑似下架的 QQ 群' : 'QQ 群投稿详情'} width={640} footer={<>
      <button type="button" className="ac-btn" disabled={busy} onClick={close}>{writeError?.refresh ? '关闭并刷新列表' : '关闭'}</button>
      {canDecide && (suspected ? <>
        {!confirmRemove && <button type="button" className="ac-btn" disabled={busy} onClick={() => decide('keep')}>保留群聊</button>}
        <button type="button" className={`ac-btn${confirmRemove ? '' : ' danger'}`} disabled={busy}
          aria-expanded={confirmRemove} aria-controls={confirmRemove ? 'qq-removal-confirmation' : undefined}
          onClick={confirmRemove ? () => setConfirmRemove(false) : prepareRemoval}>{confirmRemove ? '返回核验' : '核验并下架…'}</button>
      </> : <>
        <button type="button" className="ac-btn" disabled={busy} onClick={() => decide('reject')}>驳回</button>
        <button type="button" className="ac-btn primary" disabled={busy} onClick={() => decide('approve')}>通过并发帖</button>
      </>)}
    </>}>
      <ErrorBox msg={selected?.error} onRetry={selected?.error ? () => open(selected.id) : undefined} />
      {!writeError?.field && <ErrorBox msg={writeError?.message} />}
      {selected?.loading && <Loading text="正在读取审核详情…" />}
      {row && <>
        {confirmRemove && <div id="qq-removal-confirmation" style={{ marginBottom: 16 }}>
          <p className="ac-save-state is-dirty" role="status">
            确认对群 {row.group_number ?? row.name ?? row.id} 启动核验？如果服务端确认 QQ 已封禁该群，将立即下架该群。
          </p>
          <button type="button" className="ac-btn danger solid" disabled={busy} onClick={() => decide('remove')}>确认核验并下架</button>
        </div>}
        <dl style={{ marginTop: 0 }}>
          <Field label="群名称">{row.name || '（无群名称）'}</Field>
          <Field label="群号">{row.group_number}</Field>
          <Field label="类型">{row.type === null ? '群资料已清除' : TYPE_LABEL[row.type]}</Field>
          <Field label="省份">{province(row.province)}</Field>
          <Field label="人数">{row.member_count == null ? 'QQ 未提供' : `${row.member_count} 人`}</Field>
          <Field label="简介">{row.description || '—'}</Field>
          <Field label="状态"><Pill tone={status.tone}>{status.label}</Pill></Field>
          {suspected ? <Field label="发现时间">{time(row.suspected_at)}</Field> : <>
            <Field label="投稿人">{row.submitter_name ? `${row.submitter_name}（ID ${row.submitter_id}）` : row.submitter_id}</Field>
            <Field label="提交时间">{time(row.submitted_at)}</Field>
            {row.share_url && !writeError?.refresh && <InviteField key={row.id} url={row.share_url} disabled={busy} />}
            {row.reason && <Field label="审核理由">{row.reason}</Field>}
            {row.post_id && <Field label="已发帖子"><Link to={`/forum/${row.post_id}`}>查看帖子 {row.post_id}</Link></Field>}
          </>}
        </dl>
        {suspected && <p className="ac-save-state">
          保留只清除疑似标记，不会下架群聊。服务器仅在重新核验 QQ 并确认同一群已被明确封禁时才下架；普通错误、登录页或网络失败均不算封禁。
        </p>}
        {canDecide && <FormField label={suspected ? '核验理由' : '审核理由'} required={suspected}
          hint={suspected ? '请记录核验依据，不要粘贴邀请链接。' : '驳回时必填；通过时可留空。请勿填写邀请链接。'}
          error={writeError?.field ? writeError.message : undefined}>
          <textarea className="ac-textarea" maxLength={500} rows={3} value={reason} disabled={busy || confirmRemove}
            onChange={event => { setReason(event.target.value); if (writeError?.field) setWriteError(null); }} />
        </FormField>}
      </>}
      {busy && <Loading text={confirmRemove ? '服务端正在核验封禁状态…' : '正在提交决定…'} />}
    </Modal>
  </section>;
}

function ReviewConsole() {
  const [api] = useState(() => adminAPI.qqGroupReview);
  const [tab, setTab] = useState('pending');
  return <>
    <Tabs id={TABS_ID} label="QQ 群审核队列" items={TABS} value={tab} onChange={setTab} />
    <Queue key={tab} api={api} tab={tab} />
  </>;
}

export default function AdminQQGroups() {
  return <AdminLayout active="qq-groups"><Card title="QQ群收录审核" icon="fa-users"
    description="核对用户提交的 QQ 群分享，批准后以投稿人身份发帖。疑似下架需由服务端重新核验 QQ。">
    <ReviewConsole />
  </Card></AdminLayout>;
}
