import NBWImage from '../../components/NBWImage.jsx';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { adminRoleLabel } from './access.js';
import { useDialogLifecycle } from './ui.jsx';
import './admin.css';

const NAV = [
  { group: '运营', items: [
    { key: 'overview', path: '/admin', label: '仪表盘', icon: 'fa-gauge-high' },
    { key: 'advertising', path: '/admin/advertising', label: '广告投放', icon: 'fa-rectangle-ad' },
    { key: 'sponsors', path: '/admin/sponsors', label: '赞助者管理', icon: 'fa-heart' },
    { key: 'push', path: '/admin/notifications', label: '推送通知', icon: 'fa-bell' },
  ] },
  { group: '成员与认证', items: [
    { key: 'users', path: '/admin/users', label: '用户管理', icon: 'fa-users' },
    { key: 'baby-verifications', path: '/admin/baby-verifications', label: '宝宝认证审核', icon: 'fa-shield-heart' },
    { key: 'badges', path: '/admin/badges', label: '徽章体系', icon: 'fa-medal' },
  ] },
  { group: '内容与治理', items: [
    { key: 'posts', path: '/admin/posts', label: '帖子管理', icon: 'fa-file-lines' },
    { key: 'comments', path: '/admin/comments', label: '评论管理', icon: 'fa-comments' },
    { key: 'novels', path: '/admin/novels', label: '小说作品', icon: 'fa-book-open' },
    { key: 'qq-groups', path: '/admin/qq-groups', label: 'QQ群收录审核', icon: 'fa-users' },
    { key: 'reports', path: '/admin/reports', label: '举报中心', icon: 'fa-flag' },
    { key: 'album-reports', path: '/admin/album-reports', label: '相册举报', icon: 'fa-images' },
    { key: 'diapers', path: '/admin/diapers', label: '纸尿裤 / 品牌', icon: 'fa-tags' },
  ] },
  { group: '系统与安全', items: [
    { key: 'security', path: '/admin/security', label: '安全中心', icon: 'fa-shield-halved' },
    { key: 'app-clients', path: '/admin/app-clients', label: 'App 管理', icon: 'fa-mobile-screen' },
    { key: 'settings', path: '/admin/settings', label: '站点设置', icon: 'fa-gear' },
    { key: 'site-access', path: '/admin/site-access', label: '站点状态', icon: 'fa-power-off' },
  ] },
];

const PAGE_META = {
  overview: { title: '仪表盘概览', description: '查看社区核心数据、运营趋势与待处理事项。' },
  users: { title: '用户管理', description: '查询用户、查看账户详情并执行账户治理操作。' },
  advertising: { title: '广告投放', description: '审核商家广告内容、控制投放状态并查看聚合统计。' },
  sponsors: { title: '赞助者管理', description: '管理赞助方案、用户权益、兑换码与库存。' },
  'baby-verifications': { title: '宝宝认证审核', description: '处理认证申请、敏感照片、证书状态、审计与服务配置。' },
  badges: { title: '徽章体系', description: '维护徽章资料，并管理徽章发放与持有者。' },
  posts: { title: '帖子管理', description: '检索、置顶和治理社区帖子内容。' },
  comments: { title: '评论管理', description: '检索帖子评论并处理违规内容。' },
  novels: { title: '小说作品', description: '审核与管理社区小说作品的发布状态。' },
  'qq-groups': { title: 'QQ群收录审核', description: '审核用户提交的 QQ 群分享，批准后以投稿人身份发布特殊帖子。' },
  reports: { title: '举报中心', description: '集中处理内容举报与交友请求举报。' },
  'album-reports': { title: '相册举报', description: '处理相册违规举报，预览照片并批量屏蔽或解除屏蔽。' },
  push: { title: '推送通知', description: '向指定平台或用户发送通知并查看投递记录。' },
  diapers: { title: '纸尿裤与品牌', description: '维护产品资料、品牌信息与展示内容。' },
  security: { title: '安全中心', description: '查看安全事件、风险分布与近期日志。' },
  'app-clients': { title: 'App 管理', description: '独立配置原生 App 更新提醒与版本废弃策略，查看认证时间线请求的账号与版本观测。' },
  settings: { title: '站点设置', description: '维护运行模式、站点配置、邮箱治理与管理员账号安全。' },
  'site-access': { title: '站点状态', description: '控制网页端与 App 端当前的开放范围，并维护 App 端展示内容。' },
};

export default function AdminLayout({ active = 'overview', children }) {
  const { user, loading } = useAuth();
  const [sideOpen, setSideOpen] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const hamburgerRef = useRef(null);
  const sideRef = useRef(null);
  const contentRef = useRef(null);
  const meta = PAGE_META[active] || { title: '管理后台', description: '' };
  const group = NAV.find(section => section.items.some(item => item.key === active))?.group || '管理控制台';
  const closeSide = () => setSideOpen(false);
  useDialogLifecycle(sideOpen && narrow, closeSide, sideRef);

  useEffect(() => {
    document.title = `${meta.title} — ABDL Space`;
    // 后台主题与 body 生命周期由 route gate 统一管理，包括拒绝和未知路由。
  }, [meta.title]);

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1023px)');
    const update = () => { setNarrow(media.matches); if (!media.matches) setSideOpen(false); };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => { contentRef.current?.scrollTo({ top: 0, behavior: 'instant' }); }, [active]);

  if (loading) {
    return (
      <div className="admin-console ac-access-state" role="status" aria-live="polite">
        <i className="fa-solid fa-spinner fa-spin" aria-hidden="true" />
        <span>正在验证管理员身份…</span>
      </div>
    );
  }

  if (!user || user.role !== 'admin') {
    return (
      <div className="admin-console ac-access-state">
        <div className="ac-access-card">
          <span className="ac-access-icon"><i className="fa-solid fa-lock" aria-hidden="true" /></span>
          <h1>仅管理员可访问</h1>
          <p>当前账户没有管理后台权限。</p>
          <a className="ac-btn primary" href="/">返回前台</a>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-console">
      <a className="ac-skip-link" href="#admin-main-content">跳到管理内容</a>
      {sideOpen && narrow && <button type="button" className="ac-side-mask" aria-label="关闭管理导航" onClick={closeSide} />}
      <aside ref={sideRef} id="admin-navigation" className={`ac-side ${sideOpen ? 'open' : ''}`} role={sideOpen && narrow ? 'dialog' : undefined} aria-modal={sideOpen && narrow || undefined} aria-label="管理后台导航">
        <div className="ac-side-head">
          <div className="ac-logo"><i className="fa-solid fa-baby" aria-hidden="true" /></div>
          <div className="ac-side-brand">
            <div className="ac-side-title">ABDL Space</div>
            <div className="ac-side-sub">管理控制台</div>
          </div>
          <button type="button" className="ac-side-close" aria-label="关闭管理导航" onClick={closeSide}>
            <i className="fa-solid fa-xmark" aria-hidden="true" />
          </button>
        </div>
        <nav className="ac-side-body">
          {NAV.map(group => (
            <div className="ac-nav-section" key={group.group}>
              <div className="ac-nav-group">{group.group}</div>
              {group.items.map(item => (
                <Link
                  key={item.key}
                  to={item.path}
                  className={`ac-nav-item ${active === item.key ? 'active' : ''}`}
                  aria-current={active === item.key ? 'page' : undefined}
                  onClick={() => setSideOpen(false)}
                >
                  <span className="ac-nav-icon"><i className={`fa-solid ${item.icon}`} aria-hidden="true" /></span>
                  <span>{item.label}</span>
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="ac-side-foot">
          <i className={`fa-solid ${import.meta.env.VITE_ADMIN_FIXTURE === '1' ? 'fa-flask' : 'fa-shield-halved'}`} aria-hidden="true" />
          <span>{import.meta.env.VITE_ADMIN_FIXTURE === '1' ? '本地验收' : '管理工作区'}</span>
          <span className="ac-side-version">Web v2</span>
        </div>
      </aside>

      <div className="ac-main">
        <header className="ac-topbar">
          <button
            ref={hamburgerRef}
            type="button"
            className="ac-hamburger"
            aria-label="打开管理导航"
            aria-expanded={sideOpen}
            aria-controls="admin-navigation"
            onClick={() => setSideOpen(true)}
          >
            <i className="fa-solid fa-bars" aria-hidden="true" />
          </button>
          <div className="ac-topbar-title"><span className="ac-topbar-group">{group}</span><span aria-hidden="true"> / </span><span>{meta.title}</span></div>
          <div className="ac-topbar-right">
            <a className="ac-topbar-link" href="/" aria-label="返回前台">
              <i className="fa-solid fa-arrow-up-right-from-square" aria-hidden="true" />
              <span>返回前台</span>
            </a>
            <div className="ac-topbar-divider" aria-hidden="true" />
            <span className="ac-topbar-user">
              {user.avatar ? (
                <NBWImage className="ac-avatar" src={user.avatar} alt="" onError={event => { event.currentTarget.style.display = 'none'; }} />
              ) : (
                <span className="ac-avatar ac-avatar-fallback"><i className="fa-solid fa-user" aria-hidden="true" /></span>
              )}
              <span className="ac-topbar-username">{user.username || user.display_name}</span>
              <span className="ac-pill slate ac-actor-role">{adminRoleLabel(user)}</span>
            </span>
          </div>
        </header>
        <main ref={contentRef} id="admin-main-content" className="ac-content" tabIndex={-1}>
          <div className="ac-content-inner">
            <div className="ac-page-heading">
              <div>
                <h1>{meta.title}</h1>
                {meta.description && <p>{meta.description}</p>}
              </div>
            </div>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
