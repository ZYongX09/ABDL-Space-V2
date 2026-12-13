import { useState, useEffect, useLayoutEffect, lazy, Suspense } from 'react';
import { Routes, Route, useLocation, useNavigate, useNavigationType, useParams, Navigate } from 'react-router-dom';
import { useAuth } from './contexts/AuthContext';
import { authAPI, usersAPI } from './api';
import { rememberScroll, restoreScroll } from './utils/navigationState';

const API_BASE = import.meta.env.VITE_API_BASE ?? '';
import { NotificationProvider } from './contexts/NotificationContext';
import { NsfwProvider } from './contexts/NsfwContext';
import { initNBWEndpointDiscovery } from './utils/nbwEndpoints.js';
import { initNBWOAuthSessionInvalidation } from './utils/nbwOAuth.js';
import { MobileHeaderProvider, useMobileHeaderActions } from './contexts/MobileHeaderContext';
import Sidebar from './components/Sidebar';
import MobileHeader from './components/MobileHeader';
import MobileBottomNav from './components/MobileBottomNav';
import RedirectNotice from './components/RedirectNotice';
import CookieConsent from './components/CookieConsent';
import AdBlockNotice from './components/AdBlockNotice';
import BackToTop from './components/BackToTop';
import ToastPopup from './components/ToastPopup';
import ScrollProgress from './components/ScrollProgress';
import ErrorBoundary from './components/ErrorBoundary';
import PushPrompt from './components/PushPrompt';
import { useExternalLinkInterceptor } from './hooks/useExternalLinkInterceptor';
import AdminRouteGate, { AdminUnknownRoute } from './pages/admin/gate.jsx';
import SiteUnavailablePage from './components/SiteUnavailablePage';
import ContentAccessNotice, { useContentAccessGate } from './components/ContentAccessNotice.jsx';
import { getSiteAccess, isAdminPage, isClosedFor, isRegistrationPath, isStaticPage } from './siteAccess';

// 路由级懒加载 — 首屏只加载 HomeV2
const HomeV2 = lazy(() => import('./pages/HomeV2'));
const Search = lazy(() => import('./pages/Search'));
const ForumFeed = lazy(() => import('./pages/ForumFeed'));
const PostDetail = lazy(() => import('./pages/PostDetail'));
const Home = lazy(() => import('./pages/Home'));
const DiaperDetail = lazy(() => import('./pages/DiaperDetail'));
const Rankings = lazy(() => import('./pages/Rankings'));
const ComparePage = lazy(() => import('./pages/ComparePage'));
const Recommendations = lazy(() => import('./pages/Recommendations'));
const TermWiki = lazy(() => import('./pages/TermWiki'));
const DiaperWiki = lazy(() => import('./pages/DiaperWiki'));
const DiaperWikiList = lazy(() => import('./pages/DiaperWikiList'));
const About = lazy(() => import('./pages/About'));
const CookiePolicy = lazy(() => import('./pages/CookiePolicy'));
const PrivacyPolicy = lazy(() => import('./pages/PrivacyPolicy'));

const TermsOfService = lazy(() => import('./pages/TermsOfService'));
const Login = lazy(() => import('./pages/Login'));
const Register = lazy(() => import('./pages/Register'));
const NBWCallback = lazy(() => import('./pages/NBWCallback'));
const Profile = lazy(() => import('./pages/Profile'));
const Settings = lazy(() => import('./pages/Settings'));
const SponsorCenter = lazy(() => import('./sponsors/SponsorCenter'));

const MessagesPage = lazy(() => import('./pages/MessagesPage'));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage'));
const ForgotPassword = lazy(() => import('./pages/ForgotPassword'));
const BetaRegister = lazy(() => import('./pages/BetaRegister'));
const AccountPrivacy = lazy(() => import('./pages/AccountPrivacy'));
const ProfilePageV2 = lazy(() => import('./pages/ProfilePageV2'));
const AdminOverview = lazy(() => import('./pages/admin/overview'));
const AdminUsers = lazy(() => import('./pages/admin/users'));
const AdminAppClients = lazy(() => import('./pages/admin/appClients.jsx'));
const AdminSponsors = lazy(() => import('./pages/admin/sponsors.jsx'));
const AdminAdvertising = lazy(() => import('./pages/admin/advertising.jsx'));
const AdminBabyVerifications = lazy(() => import('./pages/admin/babyVerifications.jsx'));
const CertificateVerify = lazy(() => import('./pages/CertificateVerify.jsx'));
const BabyVerificationStatus = lazy(() => import('./pages/BabyVerificationStatus.jsx'));
const AdminPosts = lazy(() => import('./pages/admin/posts'));
const AdminComments = lazy(() => import('./pages/admin/comments'));
const AdminNovels = lazy(() => import('./pages/admin/novels'));
const AdminQQGroups = lazy(() => import('./pages/admin/qqGroups'));
const AdminDiapers = lazy(() => import('./pages/admin/diapers'));
const AdminBadges = lazy(() => import('./pages/admin/badges'));
const AdminReports = lazy(() => import('./pages/admin/reports'));
const AdminAlbumReports = lazy(() => import('./pages/admin/albumReports'));
const AdminSecurity = lazy(() => import('./pages/admin/security'));
const AdminSettings = lazy(() => import('./pages/admin/settings'));
const AdminSiteAccess = lazy(() => import('./pages/admin/siteAccess.jsx'));
const AdminNotifications = lazy(() => import('./pages/admin/notifications'));
const ConfirmProvider = lazy(() => import('./pages/admin/ui').then(m => ({ default: m.ConfirmProvider })));
const CaptchaApiPage = lazy(() => import('./pages/CaptchaApiPage'));
const PointsPage = lazy(() => import('./pages/PointsPage'));
const InvitePage = lazy(() => import('./pages/InvitePage'));
const OAuthAuthorize = lazy(() => import('./pages/OAuthAuthorize'));
const OAuthCallback = lazy(() => import('./pages/OAuthCallback'));
const OAuthClientsPage = lazy(() => import('./pages/OAuthClientsPage'));
const ExternalLink = lazy(() => import('./pages/ExternalLink'));
const CreatePost = lazy(() => import('./pages/CreatePost'));
const BugDashboard = lazy(() => import('./pages/BugDashboard'));
const FollowersPage = lazy(() => import('./pages/FollowersPage'));
const AppDownload = lazy(() => import('./pages/AppDownload'));
const NBWBindGuidePage = lazy(() => import('./pages/NBWBindGuidePage'));
const NBWOneClickRegister = lazy(() => import('./pages/NBWOneClickRegister'));
const MerchantHost = lazy(() => import('./pages/merchant/Host.jsx'));

function PageFallback() {
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '40vh' }}>
      <div className="spinner" />
    </div>
  );
}

// 测试里会用 renderToString 渲染路由，useLayoutEffect 在服务端渲染会告警；这里退化到 useEffect。
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

const ROUTE_TITLES = {
  '/': '广场 — ABDL Space',
  '/diapers': '纸尿裤列表 — ABDL Space',
  '/rankings': '排行榜 — ABDL Space',
  '/compare': '对比工具 — ABDL Space',
  '/recommend': 'AI 推荐 — ABDL Space',
  '/termwiki': '术语 Wiki — ABDL Space',
  '/diaper-wiki': '裤裤百科 — ABDL Space',
  '/profile': '个人中心 — ABDL Space',
  '/login': '登录 — ABDL Space',
  '/register': '注册 — ABDL Space',
  '/beta-register': '创始成员计划 — ABDL Space',
  '/forgot-password': '找回密码 — ABDL Space',
  '/account': '账户与隐私 — ABDL Space',
  '/messages': '私信 — ABDL Space',
  '/notifications': '通知 — ABDL Space',
  '/admin': '仪表盘 — ABDL Space',
  '/admin/users': '用户管理 — ABDL Space',
  '/admin/app-clients': 'App 管理 — ABDL Space',
  '/admin/sponsors': '赞助者管理 — ABDL Space',
  '/admin/advertising': '广告投放 — ABDL Space',
  '/admin/baby-verifications': '宝宝认证审核 — ABDL Space',
  '/baby-verification': '宝宝认证 — ABDL Space',
  '/settings/baby-verification': '宝宝认证 — ABDL Space',
  '/admin/badges': '徽章体系 — ABDL Space',
  '/admin/posts': '帖子管理 — ABDL Space',
  '/admin/comments': '评论管理 — ABDL Space',
  '/admin/novels': '小说作品 — ABDL Space',
  '/admin/qq-groups': 'QQ群收录审核 — ABDL Space',
  '/admin/reports': '举报中心 — ABDL Space',
  '/admin/album-reports': '相册举报 — ABDL Space',
  '/admin/security': '安全中心 — ABDL Space',
  '/admin/settings': '站点设置 — ABDL Space',
  '/admin/diapers': '纸尿裤 / 品牌 — ABDL Space',
  '/admin/notifications': '推送管理 — ABDL Space',
  '/external': '外部链接 — ABDL Space',
  '/about': '关于 — ABDL Space',
  '/app': 'ABDL Space APP 下载',
  '/terms': '用户协议 — ABDL Space',
  '/privacy': '隐私政策 — ABDL Space',
  '/cookies': 'Cookie 政策 — ABDL Space',
  '/settings': '设置 — ABDL Space',
  '/sponsors': '赞助者中心 — ABDL Space',
  '/create-post': '发帖 — ABDL Space',
  '/bugs': 'Bug 追踪面板 — ABDL Space',
  '/captcha-api': 'Captcha API — ABDL Space',
  '/oauth/authorize': 'OAuth 授权 — ABDL Space',
  '/oauth/callback': '授权回调 — ABDL Space',
  '/oauth-clients': '应用管理 — ABDL Space',
  '/auth/nbw/choose': '关联账户 — ABDL Space',
  '/nbw-bind-guide': '绑定宝宝新天地 — ABDL Space',
  '/nbw-one-click-register': '一键注册 — ABDL Space',
  '/points': '积分 — ABDL Space',
  '/invite': '邀请码 — ABDL Space',
  '/explore': '探索 — ABDL Space',
  '/merchant': '商家服务中心 — ABDL Space',
};

function getTitle(pathname) {
  if (/^\/app\/?$/i.test(pathname)) return ROUTE_TITLES['/app'];
  if (ROUTE_TITLES[pathname]) return ROUTE_TITLES[pathname];
  if (pathname.startsWith('/c/')) return '证书验真 — ABDL Space';
  if (pathname.startsWith('/admin')) return '管理后台 — ABDL Space';
  if (pathname.startsWith('/diaper/')) return '纸尿裤详情 — ABDL Space';
  if (pathname.startsWith('/diaper-wiki/')) return '裤裤百科 — ABDL Space';
  if (pathname.startsWith('/forum/')) return '帖子详情 — ABDL Space';
  if (pathname.startsWith('/user/')) return '用户主页 — ABDL Space';
  if (pathname.startsWith('/@')) return '用户主页 — ABDL Space';
  if (pathname.startsWith('/tags/')) return '标签 — ABDL Space';
  if (pathname.startsWith('/profile/')) return '用户主页 — ABDL Space';
  return 'ABDL Space';
}

function ScrollToTop() {
  const location = useLocation();
  const navType = useNavigationType();

  // 前进/首次进入回到顶部；返回（POP）还原离开该页面时的位置，避免列表被弹回顶部。
  useIsomorphicLayoutEffect(() => {
    document.title = getTitle(location.pathname);
    if (navType === 'POP') {
      restoreScroll(location.key);
      return;
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [location.pathname, location.key, navType]);

  // 持续记录当前位置，供返回时还原。
  useEffect(() => {
    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
    const key = location.key;
    let frame = 0;
    const save = () => { frame = 0; rememberScroll(key); };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(save); };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
      rememberScroll(key);
    };
  }, [location.key]);

  return null;
}

function MobileHeaderLayout() {
  const { pathname } = useLocation();
  const { actions, leftActions } = useMobileHeaderActions();
  const title = getTitle(pathname).split(' — ')[0] || 'ABDL Space';
  return <MobileHeader title={title} actions={actions} leftActions={leftActions} />;
}

// Mastodon 兼容路径 /@:username —— 通过后端 /api/users/:username 精确匹配，
// 命中后用 SPA 内跳转（replace）到 /user/:id，避免整页刷新。
// 注意：不能用 users/search（LIKE 模糊匹配，limit=1 会跳到错误用户）。
function MastodonProfile() {
  const { username } = useParams();
  const navigate = useNavigate();
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (!username) { setError('用户名无效'); return; }
    usersAPI.getUser(username)
      .then(({ user }) => {
        if (cancelled) return;
        if (user && user.id) {
          // 额外校验：避免后端把纯数字 username 当成 ID 返回了别的用户
          if (user.username && user.username !== username) {
            setError(`用户 "@${username}" 不存在`);
            return;
          }
          navigate(`/user/${user.id}`, { replace: true });
        } else {
          setError(`用户 "@${username}" 不存在`);
        }
      })
      .catch(() => {
        if (!cancelled) setError(`用户 "@${username}" 不存在`);
      });
    return () => { cancelled = true; };
  }, [username, navigate]);

  if (error) {
    return (
      <div style={{ textAlign: 'center', padding: '4rem 1rem' }}>
        <i className="fa-solid fa-user-slash" style={{ fontSize: 48, color: 'var(--text-muted)', marginBottom: 16, display: 'block' }} />
        <h2 style={{ marginBottom: 8 }}>{error}</h2>
        <a href="/" style={{ color: 'var(--primary)', marginTop: 16, display: 'inline-block' }}>返回首页</a>
      </div>
    );
  }
  return (
    <div style={{ textAlign: 'center', padding: '4rem' }}>
      <i className="fa-solid fa-spinner fa-spin text-2xl" style={{ color: 'var(--primary)' }} />
      <p style={{ marginTop: 16 }}>正在跳转 @{username} 的个人主页...</p>
    </div>
  );
}


function AdminOnlyProfile() {
  const { user } = useAuth();
  if (!user || user.role !== 'admin') {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', color: 'var(--text-muted)' }}>
        <div style={{ textAlign: 'center' }}>
          <i className="fa-solid fa-lock" style={{ fontSize: '36px', marginBottom: '12px', opacity: 0.3, display: 'block' }} />
          <p>仅管理员可访问</p>
        </div>
      </div>
    );
  }
  return <Profile />;
}

function isPhone() {
  return /Android|webOS|iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
    && !/iPad|Tablet/i.test(navigator.userAgent);
}

export default function App() {
  const navigate = useNavigate();
  const { user, loading } = useAuth();
  const { pathname, search } = useLocation();
  const contentGate = useContentAccessGate(pathname);
  const isAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/');
  const isMerchantRoute = pathname === '/merchant' || pathname.startsWith('/merchant/');
  const isAppDownload = /^\/app\/?$/i.test(pathname);
  useExternalLinkInterceptor(!isAppDownload);

  // 手机端访问 /profile/* 强制跳转 m.abdl-space.top
  useEffect(() => {
    if (!isPhone()) return;
    if (window.location.hostname.startsWith('m.')) return;
    if (pathname.startsWith('/profile')) {
      window.location.replace('https://m.abdl-space.top' + pathname + window.location.search);
    }
  }, [pathname]);

  // 公共端点发现服务冷启动与可见恢复；无 state OAuth 配置只由授权入口 consumer 请求。
  useEffect(() => initNBWEndpointDiscovery(), []);
  // session invalidation 跨路由保持，保护真实 state/context 授权事务。
  useEffect(() => initNBWOAuthSessionInvalidation(), []);

  // 全局键盘快捷键
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable) return;
      const key = e.key.toLowerCase();
      // Alt+数字导航
      const navMap = { '1': '/', '2': '/diapers', '3': '/rankings', '4': '/recommend', '5': '/profile' };
      if (e.altKey && navMap[key]) { e.preventDefault(); navigate(navMap[key]); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  // 站点可访问性投影：关闭态只保留管理后台与登录入口；登录态未登录时先等会话恢复再判定。
  const access = getSiteAccess();
  if (isClosedFor(pathname)) return <SiteUnavailablePage message={access.message} />;
  if (access.status !== 'ok' && isRegistrationPath(pathname)) {
    return <Navigate to="/login" replace state={{ notice: access.login_prompt || '当前暂不开放注册' }} />;
  }
  if (access.status === 'login' && !isAdminPage(pathname)) {
    if (loading) return <PageFallback />;
    if (!user && !isStaticPage(pathname)) {
      return <Navigate to="/login" replace state={{ from: `${pathname}${search}`, notice: access.login_prompt }} />;
    }
  }

  // 组合策略取更严格者：必要入口不绕过既有全站关闭/登录策略。
  if (contentGate) return <ContentAccessNotice access={contentGate} />;

  // 商家控制台独立挂载，不进入前台 provider / Sidebar / 导航 / footer / Toast。
  if (isMerchantRoute) return <Suspense fallback={<PageFallback />}><MerchantHost /></Suspense>;

  if (isAppDownload) return (
    <>
      <ScrollToTop />
      <ErrorBoundary>
        <Suspense fallback={<PageFallback />}><AppDownload /></Suspense>
      </ErrorBoundary>
    </>
  );

  return (
    <MobileHeaderProvider>
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <RedirectNotice />}
    <div className="app-layout">
      <ScrollToTop />
      <NotificationProvider>
      <NsfwProvider>
      {/* 独立布局页面 — 无侧边栏/导航/footer（admin 控制台 + 内测注册页） */}
      {pathname === '/beta-register' || pathname.startsWith('/admin') || pathname.startsWith('/merchant') || pathname.startsWith('/c/') ? (
        <div
          style={pathname.startsWith('/admin') || pathname.startsWith('/c/')
            ? { flex: 1, width: '100%', minHeight: '100vh', overflowY: 'auto' }
            : { flex: 1, width: '100%', minHeight: '100vh', padding: '20px 16px', overflowY: 'auto' }}
          className={pathname === '/beta-register' ? 'page-transition-enter' : ''}
        >
          <ErrorBoundary>
            <Suspense fallback={<PageFallback />}>
              <ConfirmProvider>
                <Routes>
                  <Route path="/beta-register" element={<BetaRegister />} />
                  <Route path="/c/:token" element={<CertificateVerify />} />
                  <Route element={<AdminRouteGate />}>
                  <Route path="/admin" element={<AdminOverview />} />
                  <Route path="/admin/users" element={<AdminUsers />} />
                  <Route path="/admin/app-clients" element={<AdminAppClients />} />
                  <Route path="/admin/sponsors" element={<AdminSponsors />} />
                  <Route path="/admin/advertising" element={<AdminAdvertising />} />
                  <Route path="/admin/baby-verifications" element={<AdminBabyVerifications />} />
                  <Route path="/admin/badges" element={<AdminBadges />} />
                  <Route path="/admin/posts" element={<AdminPosts />} />
                  <Route path="/admin/comments" element={<AdminComments />} />
                  <Route path="/admin/novels" element={<AdminNovels />} />
                  <Route path="/admin/qq-groups" element={<AdminQQGroups />} />
                  <Route path="/admin/reports" element={<AdminReports />} />
                  <Route path="/admin/album-reports" element={<AdminAlbumReports />} />
                  <Route path="/admin/security" element={<AdminSecurity />} />
                  <Route path="/admin/settings" element={<AdminSettings />} />
                  <Route path="/admin/site-access" element={<AdminSiteAccess />} />
                  <Route path="/admin/diapers" element={<AdminDiapers />} />
                  <Route path="/admin/notifications" element={<AdminNotifications />} />
                  <Route path="/admin/*" element={<AdminUnknownRoute />} />
                  </Route>
                </Routes>
              </ConfirmProvider>
            </Suspense>
          </ErrorBoundary>
        </div>
      ) : (
      <>
      <Sidebar />
      <MobileHeaderLayout />
      <div className="app-main-content">
        <div key={pathname} className={`${pathname === '/' || pathname.startsWith('/oauth/') ? '' : 'container mx-auto px-5 py-6'} page-transition-enter`} style={pathname === '/' || pathname.startsWith('/oauth/') ? {} : { maxWidth: 'min(1920px, calc(100vw - 80px))' }}>
          <ErrorBoundary>
            <Suspense fallback={<PageFallback />}>
              <Routes>
                <Route path="/" element={<HomeV2 />} />
                <Route path="/search" element={<Search />} />
                <Route path="/search" element={<Search />} />
                <Route path="/forum/:id" element={<PostDetail />} />
                <Route path="/diapers" element={<Home />} />
                <Route path="/diaper/:id" element={<DiaperDetail />} />
                <Route path="/rankings" element={<Rankings />} />
                <Route path="/compare" element={<ComparePage />} />
                <Route path="/recommend" element={<Recommendations />} />
                <Route path="/termwiki" element={<TermWiki />} />
                <Route path="/diaper-wiki" element={<DiaperWikiList />} />
                <Route path="/diaper-wiki/:id" element={<DiaperWiki />} />
                <Route path="/about" element={<About />} />
                <Route path="/cookies" element={<CookiePolicy />} />
                <Route path="/privacy" element={<PrivacyPolicy />} />

                <Route path="/terms" element={<TermsOfService />} />
                <Route path="/login" element={<Login />} />
                <Route path="/register" element={<Register />} />
                <Route path="/auth/nbw/callback" element={<NBWCallback />} />
                <Route path="/nbw-bind-guide" element={<NBWBindGuidePage />} />
                <Route path="/nbw-one-click-register" element={<NBWOneClickRegister />} />
                <Route path="/profile" element={<ProfilePageV2 />} />
                <Route path="/profile/:id" element={<ProfilePageV2 />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/sponsors" element={<SponsorCenter />} />
                <Route path="/user/:id" element={<ProfilePageV2 />} />
                <Route path="/user/:id/followers" element={<FollowersPage />} />
                <Route path="/user/:id/following" element={<FollowersPage />} />
                <Route path="/messages" element={<MessagesPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/captcha-api" element={<CaptchaApiPage />} />
                <Route path="/oauth/authorize" element={<OAuthAuthorize />} />
                <Route path="/oauth/callback" element={<OAuthCallback />} />
                <Route path="/oauth-clients" element={<OAuthClientsPage />} />
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/account" element={<AccountPrivacy />} />
                <Route path="/baby-verification" element={<BabyVerificationStatus />} />
                <Route path="/settings/baby-verification" element={<BabyVerificationStatus />} />
                <Route path="/profile-legacy" element={<AdminOnlyProfile />} />
                <Route path="/profile-legacy/:id" element={<AdminOnlyProfile />} />
                <Route path="/external" element={<ExternalLink />} />
                <Route path="/create-post" element={<CreatePost />} />
                <Route path="/bugs" element={<BugDashboard />} />
                <Route path="/points" element={<PointsPage />} />
                <Route path="/invite" element={<InvitePage />} />
                {/* Mastodon-compatible routes */}
                <Route path="/@:username" element={<MastodonProfile />} />
                <Route path="/@:username/:postId" element={<PostDetail />} />
                <Route path="/tags/:name" element={<HomeV2 />} />
                <Route path="/explore" element={<HomeV2 />} />
                <Route path="/auth/sign_in" element={<Login />} />
                <Route path="/auth/sign_up" element={<Register />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </div>
        <footer className="text-center py-5 text-xs space-y-2" style={{ color: 'var(--text-muted)' }}>
          <div className="flex items-center justify-center gap-4 flex-wrap">
            <i className="fa-solid fa-baby" style={{ color: 'var(--primary)' }} />
            <span>ABDL Space v2 · © {new Date().getFullYear()}</span>
          </div>
          <div className="flex items-center justify-center gap-4 flex-wrap">
            <a href="/" style={{ color: 'var(--link-color)', textDecoration: 'none' }}>广场</a>
            <a href="/termwiki" style={{ color: 'var(--link-color)', textDecoration: 'none' }}><i className="fa-solid fa-book mr-1" />术语 Wiki</a>
            <a href="/settings" style={{ color: 'var(--link-color)', textDecoration: 'none' }}><i className="fa-solid fa-gear mr-1" />设置</a>
            <a href="/about" style={{ color: 'var(--link-color)', textDecoration: 'none' }}><i className="fa-solid fa-circle-info mr-1" />关于</a>
            {user?.role === 'admin' && (
              <a href="/admin" style={{ color: 'var(--link-color)', textDecoration: 'none' }}><i className="fa-solid fa-shield-halved mr-1" />管理</a>
            )}
          </div>
        </footer>
      </div>
      </>
      )}
      {!pathname.startsWith('/c/') && <div className={isAdminRoute ? 'ac-admin-theme' : undefined}><ToastPopup /></div>}
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <PushPrompt />}
      {pathname !== '/beta-register' && !pathname.startsWith('/admin') && !pathname.startsWith('/merchant') && !pathname.startsWith('/c/') && <MobileBottomNav />}
      </NsfwProvider>
      </NotificationProvider>
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <AdBlockNotice />}
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <CookieConsent />}
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <ScrollProgress />}
      {!isAdminRoute && !isMerchantRoute && !pathname.startsWith('/c/') && <BackToTop />}
    </div>
    </MobileHeaderProvider>
  );
}
