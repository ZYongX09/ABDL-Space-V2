/**
 * API 数据层 v2 — 对接 B 站点后端 (ZhX589/abdl-space)
 * Base URL: 生产 https://api.abdl.space / 本地 http://localhost:8787
 * 双模式：VITE_API_BASE 为空时走 localStorage 离线模式
 */
import { fetchFollowStatuses } from './utils/followStatus.js';
import { createAppClientsAPI } from './appClients/api.js';
import { createAppAIAPI } from './appAI/api.js';
import { createAppHumanCheckAPI } from './appHumanCheck/api.js';
import { createBabyVerificationPolicyAPI } from './babyVerificationPolicy/api.js';
import { contentAccess } from './contentAccess.js';
import { createTranslationPolicyAPI } from './translationPolicy/api.js';
import { createTranslationGlossaryAPI } from './translationGlossary/api.js';
import { createNBWUpstreamAPI } from './nbwUpstream/api.js';
import { createNovelReviewAPI } from './novelReview/api.js';
import { createQQGroupReviewAPI } from './qqGroupReview/api.js';
import { isReservedAppClientSetting } from './appClients/model.js';
import { withAvatarPreviews } from './utils/mediaUrl.js';
import { NBWError, getNBWEndpointState, hasNBWDisplayData, markNBWAcquisition } from './utils/nbwEndpoints.js';
import { requestTestVerificationCode } from './pages/admin/testVerificationCode.js';
import { nbwRegistrationFields } from './utils/nbwOAuth.js';
import { shouldRequestAdViewability } from './merchant/viewability.js';

const API_BASE = import.meta.env.VITE_API_BASE ?? '';
// 空字符串也是有效值（相对路径），只有显式设为 undefined/null 时才走离线
const USE_API = API_BASE !== undefined && API_BASE !== null;

// 评分维度权重
const ADULT_WEIGHTS = {
  absorption_score: 0.30,
  comfort_score: 0.35,
  thickness_score: 0.10,
  appearance_score: 0.20,
  value_score: 0.05,
};
const BABY_WEIGHTS = {
  absorption_score: 0.07,
  comfort_score: 0.35,
  thickness_score: 0.03,
  appearance_score: 0.35,
  value_score: 0.20,
};
const DIM_KEYS = Object.keys(ADULT_WEIGHTS);

/** 加权评分（本地离线模式用） */
function weightedScore(rating, isBaby) {
  const w = isBaby ? BABY_WEIGHTS : ADULT_WEIGHTS;
  return DIM_KEYS.reduce((sum, dim) => sum + (rating[dim] || 0) * w[dim], 0);
}

// ====== 通用 fetch ======
async function apiFetch(path, options = {}) {
  const contentEpoch = contentAccess.getEpoch();
  const nbwEpoch = getNBWEndpointState().epoch;
  const headers = { 'Content-Type': 'application/json', ...options.headers };
  // 自动附加 Authorization header（从 localStorage 读取 token）
  try {
    const accounts = JSON.parse(localStorage.getItem('abdl_accounts') || '[]');
    const activeId = localStorage.getItem('abdl_active_account');
    const active = accounts.find(a => String(a.id) === String(activeId));
    if (active?.token) headers['Authorization'] = `Bearer ${active.token}`;
  } catch {}
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers, credentials: 'include' });
  if (res.status === 204) return null;
  const text = await res.text(); // AbortError 原样向上传递，不转成解析失败或自动重试。
  let data;
  let validJSON = true;
  try {
    data = JSON.parse(text);
  } catch {
    validJSON = false;
  }
  const accessError = contentAccess.observe(res, data, path, contentEpoch);
  if (accessError) throw accessError;
  contentAccess.assertResponse(path, contentEpoch);
  if (!res.ok || !validJSON) {
    const error = new Error(data?.error || (validJSON ? `请求失败 (${res.status})` : `服务器响应异常 (${res.status})`));
    error.status = res.status;
    error.code = data?.code ?? (validJSON || !res.ok ? `HTTP_${res.status}` : 'INVALID_RESPONSE');
    error.retryAfter = res.headers.get('Retry-After') ?? data?.retryAfter ?? null;
    throw error;
  }
  if ((path === '/api/posts' || path.startsWith('/api/posts?') || path.startsWith('/api/posts/'))
    && (!options.method || options.method === 'GET') && nbwEpoch !== getNBWEndpointState().epoch && hasNBWDisplayData(data)) throw new NBWError('NBW_ENDPOINT_CHANGED');
  // 头像字段在这里统一换成 160px 预览地址：帖子、评论、私信、搜索结果等渲染点不必各自改写。
  return withAvatarPreviews(data);
}

// ====== 内存缓存层 ======
const _cache = new Map();
if (typeof window !== 'undefined') window.__apiCache = _cache;
const CACHE_TTL = {
  short: 30 * 1000,      // 30秒 — 帖子列表、评论
  medium: 2 * 60 * 1000,  // 2分钟 — 帖子详情、用户信息
  long: 5 * 60 * 1000,    // 5分钟 — 纸尿裤、排行榜、静态数据
};

function cacheGet(key) {
  contentAccess.assertCache();
  const entry = _cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expireAt || (entry.nbwEpoch !== null && entry.nbwEpoch !== getNBWEndpointState().epoch)) { _cache.delete(key); return null; }
  return entry.data;
}

function cacheSet(key, data, ttl = CACHE_TTL.short, nbwEpoch = getNBWEndpointState().epoch) {
  contentAccess.assertCache();
  const remote = /^(feed:|post:)/.test(key) && hasNBWDisplayData(data);
  if (remote && nbwEpoch !== getNBWEndpointState().epoch) throw new NBWError('NBW_ENDPOINT_CHANGED');
  // 缓存大小限制：超过 100 条时驱逐最早的
  if (_cache.size > 100) {
    const firstKey = _cache.keys().next().value;
    if (firstKey) _cache.delete(firstKey);
  }
  _cache.set(key, { data, expireAt: Date.now() + ttl, nbwEpoch: remote ? nbwEpoch : null });
}

function cacheInvalidate(pattern) {
  for (const key of _cache.keys()) {
    if (key.includes(pattern)) _cache.delete(key);
  }
}

// 只读 NBW 帖子事务可在观察到代次变化后整笔重取一次；租约涵盖 fetch 与 cacheSet。
// 首次 discovery 0→1 同样恢复；第二次又变则终止。不用于 POST/写操作或不明派送。
async function readNBWPosts(fetchFn, accept = () => {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const lease = getNBWEndpointState().epoch;
    try {
      const data = await fetchFn();
      if (hasNBWDisplayData(data) && lease !== getNBWEndpointState().epoch) throw new NBWError('NBW_ENDPOINT_CHANGED');
      accept(data, lease);
      markNBWAcquisition(data, lease);
      return data;
    } catch (error) {
      if (attempt || error?.code !== 'NBW_ENDPOINT_CHANGED' || !getNBWEndpointState().endpoints) throw error;
    }
  }
}

// 带缓存的 fetch：先返回缓存，后台刷新
async function cachedFetch(key, fetchFn, ttl = CACHE_TTL.short) {
  const fresh = () => /^(feed:|post:)/.test(key)
    ? readNBWPosts(fetchFn, (data, lease) => cacheSet(key, data, ttl, lease))
    : fetchFn().then(data => { cacheSet(key, data, ttl); return data; });
  const cached = cacheGet(key);
  if (cached) {
    // 只丢弃 NBW 旧代次数据；非 NBW 的本站缓存保持原 SWR 行为。
    void fresh().catch(() => {});
    return cached;
  }
  return fresh();
}

// ====== localStorage 工具 ======
const LS = {
  get(key) { try { return JSON.parse(localStorage.getItem('abdl_' + key)); } catch { return null; } },
  set(key, val) { localStorage.setItem('abdl_' + key, JSON.stringify(val)); },
  del(key) { localStorage.removeItem('abdl_' + key); },
};

// ====== 静态数据 ======
let _diapers = null, _terms = null;

async function hashPasswordOffline(password) {
  const data = new TextEncoder().encode(password);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function loadJSON(path) {
  const res = await fetch(path);
  return res.json();
}

export async function loadData() {
  const [d, t] = await Promise.all([loadJSON('/data/diapers.json'), loadJSON('/data/terms.json')]);
  _diapers = d; _terms = t;
  return { diapers: d, terms: t };
}

// =====================================================================
// 认证 Auth
// =====================================================================
export const authAPI = {
  register: async ({ username, password, email, code, captchaToken, inviteCode, ...nbw }) => {
    const headers = {};
    if (captchaToken) headers['X-Captcha-Token'] = captchaToken;
    return apiFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password, username, code, invite_code: inviteCode, ...nbwRegistrationFields(nbw) }),
      headers,
    });
  },

  sendCode: async ({ email, type, captchaToken }) => {
    const headers = {};
    if (captchaToken) headers['X-Captcha-Token'] = captchaToken;
    return apiFetch('/api/auth/send-code', {
      method: 'POST',
      body: JSON.stringify({ email, type }),
      headers,
    });
  },

  resetPassword: async ({ email, code, newPassword }) => {
    return apiFetch('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email, code, newPassword }),
    });
  },

  bindEmail: async ({ email, code }) => {
    return apiFetch('/api/auth/bind-email', {
      method: 'POST',
      body: JSON.stringify({ email, code }),
    });
  },

  login: async ({ login, password, captchaToken }) => {
    if (USE_API) {
      const headers = {};
      if (captchaToken) headers['X-Captcha-Token'] = captchaToken;
      return apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ login, password }),
        headers,
      });
    }
    const users = LS.get('users') || {};
    const user = Object.values(users).find(u => u.username === login || u.email === login) || users[login];
    const hash = await hashPasswordOffline(password);
    if (!user || user.passwordHash !== hash) throw new Error('用户名或密码错误');
    LS.set('currentUser', user);
    return { token: 'local-' + user.id, user: { ...user, password: undefined } };
  },

  me: async () => {
    if (USE_API) {
      const user = await apiFetch('/api/auth/me');
      return { user };
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('未登录');
    return { user: { ...user, password: undefined } };
  },

  updateProfile: async (body) => {
    if (USE_API) {
      const data = await apiFetch('/api/users/me', { method: 'PATCH', body: JSON.stringify(body) });
      return data;
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('未登录');
    Object.assign(user, body);
    const users = LS.get('users') || {};
    users[user.username] = user;
    LS.set('users', users);
    LS.set('currentUser', user);
    return { user: { ...user, password: undefined } };
  },

  getUser: async (id) => {
    if (USE_API) {
      const data = await apiFetch(`/api/users/${id}`);
      return data;
    }
    const users = LS.get('users') || {};
    const u = Object.values(users).find(uu => uu.id === Number(id));
    if (!u) throw new Error('用户不存在');
    return { user: { ...u, password: undefined } };
  },

  deleteAccount: async () => {
    if (USE_API) {
      await apiFetch('/api/auth/account', { method: 'DELETE' });
      fetch(`${API_BASE}/api/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => {});
      return { message: '已删除' };
    }
    const user = LS.get('currentUser');
    if (user) { const users = LS.get('users') || {}; delete users[user.username]; LS.set('users', users); }
    LS.del('currentUser');
    return { message: '已删除' };
  },
};

// =====================================================================
// 纸尿裤 Diapers
// =====================================================================
export const diapersAPI = {
  list: async (params = {}) => {
    if (USE_API) {
      const qs = new URLSearchParams();
      if (params.search) qs.set('search', params.search);
      if (params.brand) qs.set('brand', params.brand);
      if (params.size) qs.set('size', params.size);
      if (params.sort) qs.set('sort', params.sort);
      if (params.order) qs.set('order', params.order);
      if (params.page) qs.set('page', params.page);
      if (params.limit) qs.set('limit', params.limit);
      const cacheKey = `diapers:${qs}`;
      if (params.search) return apiFetch(`/api/diapers?${qs}`);
      return cachedFetch(cacheKey, () => apiFetch(`/api/diapers?${qs}`), CACHE_TTL.long);
    }
    if (!_diapers) await loadData();
    let list = [..._diapers];
    if (params.search) { const s = params.search.toLowerCase(); list = list.filter(d => d.brand.toLowerCase().includes(s) || d.model.toLowerCase().includes(s)); }
    if (params.brand) list = list.filter(d => d.brand === params.brand);
    if (params.size) list = list.filter(d => d.sizes?.some(s => s.label === params.size));
    // 附加评分
    const ratings = LS.get('ratings') || {};
    const dims = DIM_KEYS;
    list = list.map(d => {
      const r = Object.values(ratings).filter(rr => rr.diaper_id === d.id);
      const avgScore = r.length > 0 ? r.reduce((s, ri) => s + weightedScore(ri, d.is_baby_diaper), 0) / r.length : 0;
      return { ...d, avg_score: Math.round(avgScore * 10) / 10, rating_count: r.length };
    });
    // 排序
    const sort = params.sort || 'id';
    const order = params.order || 'ASC';
    const sortFns = {
      avg_score: (a, b) => (a.avg_score || 0) - (b.avg_score || 0),
      rating_count: (a, b) => (a.rating_count || 0) - (b.rating_count || 0),
      thickness: (a, b) => (a.thickness || 0) - (b.thickness || 0),
      id: (a, b) => a.id - b.id,
    };
    const sortFn = sortFns[sort] || sortFns.id;
    list.sort((a, b) => order === 'DESC' ? sortFn(b, a) : sortFn(a, b));
    const page = Number(params.page) || 1, limit = Number(params.limit) || 20;
    const total = list.length;
    list = list.slice((page - 1) * limit, page * limit);
    return { diapers: list, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  },

  get: async (id) => {
    if (USE_API) return cachedFetch(`diaper:${id}`, () => apiFetch(`/api/diapers/${id}`), CACHE_TTL.long);
    if (!_diapers) await loadData();
    const d = _diapers.find(dd => dd.id === Number(id));
    if (!d) throw new Error('纸尿裤不存在');
    const ratings = LS.get('ratings') || {};
    const r = Object.values(ratings).filter(rr => rr.diaper_id === d.id).map(rr => {
      const users = LS.get('users') || {};
      const u = Object.values(users).find(uu => uu.id === rr.user_id);
      return { ...rr, user: { id: u?.id, username: u?.username, avatar: u?.avatar } };
    });
    return { diaper: d, reviews: r, wiki: null };
  },

  brands: async () => {
    if (USE_API) return apiFetch('/api/diapers/brands');
    if (!_diapers) await loadData();
    return { brands: [...new Set(_diapers.map(d => d.brand))] };
  },

  sizes: async () => {
    if (USE_API) return apiFetch('/api/diapers/sizes');
    if (!_diapers) await loadData();
    return { sizes: [...new Set(_diapers.flatMap(d => d.sizes?.map(s => s.label) || []))] };
  },

  compare: async (ids) => {
    if (USE_API) return apiFetch(`/api/diapers/compare?ids=${ids.join(',')}`);
    if (!_diapers) await loadData();
    const ratings = LS.get('ratings') || {};
    const dims = DIM_KEYS;
    const diapers = ids.map(id => {
      const d = _diapers.find(dd => dd.id === Number(id));
      if (!d) return null;
      const r = Object.values(ratings).filter(rr => rr.diaper_id === d.id);
      const dimensions = {};
      for (const dim of dims) {
        const scores = r.map(rr => rr[dim]).filter(v => v != null);
        dimensions[dim] = { avg: scores.length > 0 ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length * 10) / 10 : 0 };
      }
      const avgScore = r.length > 0 ? r.reduce((s, ri) => s + weightedScore(ri, d.is_baby_diaper), 0) / r.length : 0;
      return { ...d, dimensions, avg_score: Math.round(avgScore * 10) / 10, rating_count: r.length };
    }).filter(Boolean);
    return { diapers };
  },
};

// =====================================================================
// 评分 Ratings
// =====================================================================
export const ratingsAPI = {
  create: async ({ diaper_id, review, captchaToken, ...scores }) => {
    if (USE_API) {
      return apiFetch('/api/ratings', {
        method: 'POST',
        body: JSON.stringify({ diaper_id, review: review || undefined, captchaToken, ...scores }),
      });
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const ratings = LS.get('ratings') || {};
    const key = `${user.id}-${diaper_id}`;
    if (ratings[key]) throw new Error('已经评过分了');
    ratings[key] = { id: Date.now(), user_id: user.id, diaper_id, ...scores, review: review || null, review_status: 'approved', created_at: new Date().toISOString() };
    LS.set('ratings', ratings);
    return { message: '评分成功', review_status: 'approved', id: ratings[key].id };
  },

  getForDiaper: async (id) => {
    if (USE_API) return apiFetch(`/api/diapers/${id}/ratings`);
    const ratings = LS.get('ratings') || {};
    const reviews = Object.values(ratings).filter(r => r.diaper_id === Number(id));
    return { reviews, stats: { composite: 0, count: reviews.length, dimensions: {} } };
  },

  getMine: async (diaperId) => {
    if (USE_API) return apiFetch(`/api/ratings/me/${diaperId}`);
    const user = LS.get('currentUser');
    if (!user) return { rating: null };
    const ratings = LS.get('ratings') || {};
    return { rating: ratings[`${user.id}-${diaperId}`] || null };
  },

  delete: async (id) => {
    if (USE_API) return apiFetch(`/api/ratings/${id}`, { method: 'DELETE' });
    const ratings = LS.get('ratings') || {};
    const key = Object.keys(ratings).find(k => ratings[k].id === id);
    if (key) { delete ratings[key]; LS.set('ratings', ratings); }
    return { message: '删除成功' };
  },
};

// =====================================================================
// 使用感受 Feelings
// =====================================================================
export const feelingsAPI = {
  create: async ({ diaper_id, size, ...dims }) => {
    if (USE_API) {
      return apiFetch('/api/feelings', {
        method: 'POST',
        body: JSON.stringify({ diaper_id, size, ...dims }),
      });
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const feelings = LS.get('feelings') || {};
    const key = `${user.id}-${diaper_id}-${size}`;
    if (feelings[key]) throw new Error('已经提交过该尺码的感受');
    feelings[key] = { id: Date.now(), user_id: user.id, diaper_id, size, ...dims, created_at: new Date().toISOString() };
    LS.set('feelings', feelings);
    return { message: '提交成功', id: feelings[key].id };
  },

  getForDiaper: async (id) => {
    if (USE_API) return apiFetch(`/api/diapers/${id}/feelings`);
    const feelings = LS.get('feelings') || {};
    const list = Object.values(feelings).filter(f => f.diaper_id === Number(id));
    return { feelings: list, stats: {}, count: list.length };
  },

  getMine: async (diaperId, size) => {
    if (USE_API) return apiFetch(`/api/feelings/me/${diaperId}/${size}`);
    const user = LS.get('currentUser');
    if (!user) return { feeling: null };
    const feelings = LS.get('feelings') || {};
    return { feeling: feelings[`${user.id}-${diaperId}-${size}`] || null };
  },

  delete: async (id) => {
    if (USE_API) return apiFetch(`/api/feelings/${id}`, { method: 'DELETE' });
    const feelings = LS.get('feelings') || {};
    const key = Object.keys(feelings).find(k => feelings[k].id === id);
    if (key) { delete feelings[key]; LS.set('feelings', feelings); }
    return { message: '删除成功' };
  },
};

// =====================================================================
// 排行榜 Rankings
// =====================================================================
export const rankingsAPI = {
  get: async (type = 'hot', dimension, limit, offset = 0, pageSize = 20) => {
    if (USE_API) {
      const qs = new URLSearchParams({ type });
      if (dimension) qs.set('dimension', dimension);
      qs.set('limit', String(limit || pageSize));
      qs.set('offset', String(offset));
      // 分页不缓存
      return apiFetch(`/api/rankings?${qs}`);
    }
    if (!_diapers) await loadData();
    const ratings = LS.get('ratings') || {};
    const dims = DIM_KEYS;
    const scored = _diapers.map(d => {
      const r = Object.values(ratings).filter(rr => rr.diaper_id === d.id);
      const avgScore = r.length > 0 ? r.reduce((s, ri) => s + weightedScore(ri, d.is_baby_diaper), 0) / r.length : 0;
      return { ...d, avg_score: Math.round(avgScore * 10) / 10, rating_count: r.length };
    });
    if (type === 'absorbency') {
      const extract = t => { if (!t) return 0; const m = t.match(/(\d+)\s*ml/gi); return m ? Math.max(...m.map(x => parseInt(x))) : 0; };
      scored.sort((a, b) => (extract(b.absorbency_adult) || extract(b.absorbency_mfr) || 0) - (extract(a.absorbency_adult) || extract(a.absorbency_mfr) || 0));
    } else if (type === 'popular') {
      scored.sort((a, b) => b.rating_count - a.rating_count);
    } else if (type === 'dimension' && dimension) {
      scored.sort((a, b) => {
        const aScores = Object.values(ratings).filter(rr => rr.diaper_id === a.id).map(rr => rr[dimension]).filter(Boolean);
        const bScores = Object.values(ratings).filter(rr => rr.diaper_id === b.id).map(rr => rr[dimension]).filter(Boolean);
        const aAvg = aScores.length > 0 ? aScores.reduce((s, v) => s + v, 0) / aScores.length : 0;
        const bAvg = bScores.length > 0 ? bScores.reduce((s, v) => s + v, 0) / bScores.length : 0;
        return bAvg - aAvg;
      });
    } else {
      scored.sort((a, b) => b.avg_score - a.avg_score);
    }
    return { rankings: scored.slice(0, 20), type };
  },
};

// =====================================================================
// 广场 Posts（后端路径 /api/posts）
// =====================================================================
export const forumAPI = {
  feed: async ({ page = 1, limit = 20, search, excludeNsfw, filter, adViewability, signal } = {}) => {
    if (USE_API) {
      const qs = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (search) qs.set('search', search);
      if (excludeNsfw) qs.set('exclude_nsfw', '1');
      if (filter) qs.set('filter', filter);
      if (shouldRequestAdViewability({ page, search, filter, excludeNsfw, adViewability })) {
        qs.set('ad_viewability', '1');
        return readNBWPosts(() => apiFetch(`/api/posts?${qs}`, { signal, cache: 'no-store' }));
      }
      const cacheKey = `feed:${qs}`;
      if (search || filter) return readNBWPosts(() => apiFetch(`/api/posts?${qs}`));
      return cachedFetch(cacheKey, () => apiFetch(`/api/posts?${qs}`), CACHE_TTL.short);
    }
    let posts = LS.get('posts') || [];
    if (search) { const s = search.toLowerCase(); posts = posts.filter(p => p.content?.toLowerCase().includes(s)); }
    posts.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const users = LS.get('users') || {};
    const likes = LS.get('likes') || {};
    const comments = LS.get('comments') || {};
    const currentUser = LS.get('currentUser');
    const enriched = posts.slice((page - 1) * limit, page * limit).map(p => {
      const u = Object.values(users).find(uu => uu.id === p.user_id);
      const likeCount = Object.values(likes).filter(l => l.target_type === 'post' && l.target_id === p.id).length;
      const commentCount = Object.values(comments).filter(c => c.post_id === p.id).length;
      const hasLiked = currentUser ? Object.values(likes).some(l => l.user_id === currentUser.id && l.target_type === 'post' && l.target_id === p.id) : false;
      return { ...p, user: { id: u?.id, username: u?.username, avatar: u?.avatar, role: u?.role }, like_count: likeCount, has_liked: hasLiked, comment_count: commentCount };
    });
    return { posts: enriched, pagination: { page, limit, total: posts.length, totalPages: Math.ceil(posts.length / limit) } };
  },

  getPost: async (id) => {
    if (USE_API) return cachedFetch(`post:${id}`, () => apiFetch(`/api/posts/${id}`), CACHE_TTL.medium);
    const posts = LS.get('posts') || [];
    const post = posts.find(p => p.id === Number(id));
    if (!post) throw new Error('帖子不存在');
    const users = LS.get('users') || {};
    const u = Object.values(users).find(uu => uu.id === post.user_id);
    const likes = LS.get('likes') || {};
    const currentUser = LS.get('currentUser');
    const likeCount = Object.values(likes).filter(l => l.target_type === 'post' && l.target_id === post.id).length;
    const hasLiked = currentUser ? Object.values(likes).some(l => l.user_id === currentUser.id && l.target_type === 'post' && l.target_id === post.id) : false;
    const comments = LS.get('comments') || {};
    const postComments = Object.values(comments).filter(c => c.post_id === post.id).map(c => {
      const cu = Object.values(users).find(uu => uu.id === c.user_id);
      return { ...c, user: { id: cu?.id, username: cu?.username, avatar: cu?.avatar, role: cu?.role } };
    });
    return {
      post: { ...post, user: { id: u?.id, username: u?.username, avatar: u?.avatar, role: u?.role }, like_count: likeCount, has_liked: hasLiked, comment_count: postComments.length },
      comments: postComments,
    };
  },

  /** 浏览打点：进入帖子详情或打开帖子大图时调用，服务端做 12h 去重，失败静默 */
  recordView: async (id) => {
    if (USE_API) return apiFetch(`/api/v1/statuses/${id}/view`, { method: 'POST' }).catch(() => null);
    return null;
  },

  create: async ({ content, diaper_id, images, captchaToken, repost_id, is_announcement, nbw_fid }) => {
    if (USE_API) {
      const result = await apiFetch('/api/posts', { method: 'POST', body: JSON.stringify({ content, diaper_id, images, captchaToken, repost_id, is_announcement, nbw_fid }) });
      cacheInvalidate('feed:');
      return result;
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const posts = LS.get('posts') || [];
    const post = { id: Date.now(), user_id: user.id, content, diaper_id: diaper_id || null, pinned: false, created_at: new Date().toISOString() };
    posts.unshift(post);
    LS.set('posts', posts);
    return { id: post.id, message: '发布成功' };
  },

  repost: async (postId, comment, captchaToken) => {
    if (USE_API) {
      const result = await apiFetch('/api/posts', { method: 'POST', body: JSON.stringify({ content: comment || '', repost_id: postId, captchaToken }) });
      cacheInvalidate('feed:');
      return result;
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const posts = LS.get('posts') || [];
    const post = { id: Date.now(), user_id: user.id, content: comment || '', repost_id: postId, pinned: false, is_announcement: 0, created_at: new Date().toISOString() };
    posts.unshift(post);
    LS.set('posts', posts);
    return { id: post.id, message: '转发成功' };
  },

  latestAnnouncement: async () => {
    if (USE_API) return apiFetch('/api/posts/announcements/latest');
    const posts = LS.get('posts') || [];
    const ann = posts.filter(p => p.is_announcement).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    return { announcement: ann || null };
  },

  delete: async (id) => {
    if (USE_API) {
      // 先获取帖子图片，删除图床图片
      try {
        const postData = await apiFetch(`/api/posts/${id}`);
        const images = postData.post?.images || [];
        for (const img of images) {
          if (img.image_url) {
            try { await imagesAPI.delete(img.image_url); } catch {}
          }
        }
      } catch {}
      const result = await apiFetch(`/api/posts/${id}`, { method: 'DELETE' });
      cacheInvalidate('feed:');
      cacheInvalidate(`post:${id}`);
      return result;
    }
    let posts = LS.get('posts') || [];
    posts = posts.filter(p => p.id !== Number(id));
    LS.set('posts', posts);
    return { message: '已删除' };
  },

  editPost: async (id, { content }) => {
    if (USE_API) {
      const result = await apiFetch(`/api/posts/${id}`, { method: 'PATCH', body: JSON.stringify({ content }) });
      cacheInvalidate('feed:');
      cacheInvalidate(`post:${id}`);
      return result;
    }
    const posts = LS.get('posts') || [];
    const post = posts.find(p => p.id === Number(id));
    if (!post) throw new Error('帖子不存在');
    post.content = content;
    LS.set('posts', posts);
    return { message: '已修改' };
  },

  comment: async (postId, { content, parent_id, images, captchaToken }) => {
    if (USE_API) {
      const headers = {};
      if (captchaToken) headers['X-Captcha-Token'] = captchaToken;
      const result = await apiFetch(`/api/posts/${postId}/comments`, { method: 'POST', body: JSON.stringify({ content, parent_id, images }), headers });
      cacheInvalidate(`post:${postId}`);
      return result;
    }
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const comments = LS.get('comments') || {};
    const c = { id: Date.now(), post_id: Number(postId), user_id: user.id, parent_id: parent_id || null, content, created_at: new Date().toISOString() };
    comments[c.id] = c;
    LS.set('comments', comments);
    return { message: '评论成功', id: c.id };
  },

  // 点赞（后端 POST /api/likes，toggle）
  like: async ({ target_type, target_id }) => {
    if (USE_API) return apiFetch('/api/likes', { method: 'POST', body: JSON.stringify({ target_type, target_id }) });
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const likes = LS.get('likes') || {};
    const key = `${user.id}-${target_type}-${target_id}`;
    if (likes[key]) { delete likes[key]; LS.set('likes', likes); return { liked: false }; }
    likes[key] = { user_id: user.id, target_type, target_id };
    LS.set('likes', likes);
    return { liked: true };
  },
};

// =====================================================================
// 裤裤百科 Diaper Wiki（本地 JSON /data/diaper-wiki.json）
// 数据源：ABUniverse Australia + Rearz Inc.（爬取整理 2026-06）
// =====================================================================
let _diaperWiki = null;
let _diaperWikiAt = 0;
const WIKI_TTL_MS = 60 * 1000; // 1 分钟过期，避免 merge 后老用户看到陈旧 CDN URL
async function loadDiaperWiki() {
  if (_diaperWiki && Date.now() - _diaperWikiAt < WIKI_TTL_MS) return _diaperWiki;
  const res = await fetch('/data/diaper-wiki.json', { cache: 'no-store' });
  _diaperWiki = await res.json();
  _diaperWikiAt = Date.now();
  return _diaperWiki;
}

export const diaperWikiAPI = {
  meta: async () => {
    const w = await loadDiaperWiki();
    return w.meta;
  },
  brands: async () => {
    const w = await loadDiaperWiki();
    return w.brands;
  },
  cn: async () => {
    const w = await loadDiaperWiki();
    return w.cn;
  },
  list: async (params = {}) => {
    const w = await loadDiaperWiki();
    let list = Object.values(w.products);
    if (params.brand) list = list.filter(p => p.brand === params.brand);
    if (params.search) {
      const s = params.search.toLowerCase();
      list = list.filter(p => (p.name || '').toLowerCase().includes(s) || (p.model || '').toLowerCase().includes(s));
    }
    return { products: list, total: list.length };
  },
  get: async (id) => {
    const w = await loadDiaperWiki();
    return { product: w.products[id] || null };
  },
  getByBrandSlug: async (brand, slug) => {
    const w = await loadDiaperWiki();
    const id = `${brand.toLowerCase()}-${slug}`;
    return { product: w.products[id] || null };
  },
};

// =====================================================================
// 术语 Terms（后端路径 /api/terms）
// =====================================================================
export const termWikiAPI = {
  list: async (params = {}) => {
    if (USE_API) {
      const qs = new URLSearchParams();
      if (params.search) qs.set('search', params.search);
      if (params.category) qs.set('category', params.category);
      return apiFetch(`/api/terms?${qs}`);
    }
    if (!_terms) await loadData();
    let list = [..._terms];
    if (params.search) { const s = params.search.toLowerCase(); list = list.filter(t => t.term.toLowerCase().includes(s) || t.definition.toLowerCase().includes(s)); }
    if (params.category) list = list.filter(t => t.category === params.category);
    return { terms: list };
  },

  categories: async () => {
    if (USE_API) return apiFetch('/api/terms/categories');
    if (!_terms) await loadData();
    return { categories: [...new Set(_terms.map(t => t.category).filter(Boolean))] };
  },
};

// =====================================================================
// 推荐 Recommend（后端 POST /api/recommend + GET /api/recommend/guess）
// =====================================================================
export const recommendAPI = {
  // AI 推荐（走后端，后端内部调用 DeepSeek）
  getRecommend: async (selected = {}) => {
    if (USE_API) {
      return apiFetch('/api/recommend', {
        method: 'POST',
        body: JSON.stringify({ selected: { basic: true, body: true, prefs: true, bio: true, feelings: true, ...selected } }),
      });
    }
    // 离线模式：返回空
    return { recommendations: [], summary: '离线模式下无法使用 AI 推荐' };
  },

  // 猜你喜欢（纯数据，无需 AI）
  guess: async () => {
    if (USE_API) return apiFetch('/api/recommend/guess');
    if (!_diapers) await loadData();
    const ratings = LS.get('ratings') || {};
    const dims = DIM_KEYS;
    const scored = _diapers.map(d => {
      const r = Object.values(ratings).filter(rr => rr.diaper_id === d.id);
      const avgScore = r.length > 0 ? r.reduce((s, ri) => s + weightedScore(ri, d.is_baby_diaper), 0) / r.length : 0;
      return { ...d, avg_score: Math.round(avgScore * 10) / 10, rating_count: r.length };
    }).sort((a, b) => b.avg_score - a.avg_score).slice(0, 5);
    return {
      recommendations: scored.map(d => ({
        ...d,
        reason: d.avg_score >= 8 ? '综合评分超高，社区力荐' : d.thickness <= 2 ? '超薄设计，适合日常穿着' : '热门之选',
      })),
    };
  },
};

export const wikiAPI = {
  list: async (params = {}) => {
    if (USE_API) {
      const qs = new URLSearchParams();
      if (params.diaper_id) qs.set('diaper_id', params.diaper_id);
      if (params.page) qs.set('page', params.page);
      if (params.limit) qs.set('limit', params.limit);
      return apiFetch(`/api/pages?${qs}`);
    }
    return { pages: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } };
  },

  get: async (slug) => {
    if (USE_API) return apiFetch(`/api/pages/${slug}`);
    return null;
  },

  create: async ({ slug, title, content, diaper_id }) => {
    if (USE_API) return apiFetch('/api/pages', { method: 'POST', body: JSON.stringify({ slug, title, content, diaper_id }) });
    throw new Error('离线模式不支持创建 Wiki');
  },

  update: async (slug, body) => {
    if (USE_API) return apiFetch(`/api/pages/${slug}`, { method: 'PUT', body: JSON.stringify(body) });
    throw new Error('离线模式不支持编辑 Wiki');
  },

  delete: async (slug) => {
    if (USE_API) return apiFetch(`/api/pages/${slug}`, { method: 'DELETE' });
    throw new Error('离线模式不支持删除 Wiki');
  },

  // 段评
  getInlineComments: async (slug, paragraph_hash) => {
    if (USE_API) {
      const qs = paragraph_hash ? `?paragraph_hash=${paragraph_hash}` : '';
      return apiFetch(`/api/pages/${slug}/inline-comments${qs}`);
    }
    return { comments: [] };
  },

  createInlineComment: async (slug, { paragraph_hash, content }) => {
    if (USE_API) return apiFetch(`/api/pages/${slug}/inline-comments`, { method: 'POST', body: JSON.stringify({ paragraph_hash, content }) });
    throw new Error('离线模式不支持段评');
  },

  deleteInlineComment: async (slug, id) => {
    if (USE_API) return apiFetch(`/api/pages/${slug}/inline-comments/${id}`, { method: 'DELETE' });
    throw new Error('离线模式不支持删除段评');
  },
};

// =====================================================================
// 消息 Messages（后端暂未实现，localStorage 兜底）
// =====================================================================
export const messagesAPI = {
  // 获取会话列表
  conversations: async ({ signal } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch('/api/messages/conversations', { signal });
    const conversations = LS.get('conversations') || [];
    return { conversations };
  },

  // 获取与某用户的消息
  getMessages: async (userId, { signal } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch(`/api/messages/${userId}`, { signal });
    const msgs = LS.get('messages') || {};
    const key = Object.keys(msgs).find(k => k.includes(String(userId)));
    const allMsgs = key ? msgs[key] : [];
    // 也兼容旧格式 (key = userId)
    const legacyMsgs = msgs[userId] || [];
    const merged = [...new Map([...allMsgs, ...legacyMsgs].map(m => [m.id, m])).values()]
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    return { messages: merged };
  },

  // 发送消息
  send: async (receiverId, content, { signal } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch('/api/messages', { method: 'POST', body: JSON.stringify({ receiver_id: receiverId, content }), signal });
    const user = LS.get('currentUser');
    if (!user) throw new Error('请先登录');
    const msgs = LS.get('messages') || {};
    const key = [user.id, receiverId].sort().join('-');
    if (!msgs[key]) msgs[key] = [];
    const msg = { id: Date.now(), sender_id: user.id, receiver_id: receiverId, content, created_at: new Date().toISOString(), read: false };
    msgs[key].push(msg);
    LS.set('messages', msgs);
    // 更新会话列表
    const convos = LS.get('conversations') || [];
    const existing = convos.find(c => c.user_id === receiverId);
    if (existing) {
      existing.last_message = content;
      existing.last_message_at = msg.created_at;
      existing.unread = 0;
    } else {
      convos.unshift({ user_id: receiverId, last_message: content, last_message_at: msg.created_at, unread: 0 });
    }
    LS.set('conversations', convos);
    return { message: '发送成功', id: msg.id };
  },

  // 标记已读
  markRead: async (userId, { signal } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch(`/api/messages/${userId}/read`, { method: 'POST', signal });
    const convos = LS.get('conversations') || [];
    const convo = convos.find(c => c.user_id === userId);
    if (convo) convo.unread = 0;
    LS.set('conversations', convos);
    return { message: '已标为已读' };
  },

  // 检查是否可以发消息
  canMessage: async (userId) => {
    if (USE_API) return apiFetch(`/api/users/${userId}/can-message`);
    return { allowed: true };
  },

  // 兼容旧接口
  withUser: (userId) => {
    const msgs = LS.get('messages') || {};
    const users = LS.get('users') || {};
    const u = Object.values(users).find(uu => uu.id === userId);
    return { messages: msgs[userId] || [], other: { id: userId, username: u?.username || '用户' } };
  },
};

// =====================================================================
// 通知 Notifications（后端 /api/notifications）
// =====================================================================
export const imagesAPI = {
  // 删除图床图片（后端代理，API Key 不暴露）
  delete: async (url) => {
    if (USE_API) return apiFetch('/api/images/delete', { method: 'POST', body: JSON.stringify({ url }) });
    return { message: '已删除' };
  },

  // 列出图床图片（管理员）
  list: async (page = 1, perPage = 20) => {
    if (USE_API) return apiFetch(`/api/images/list?page=${page}&perPage=${perPage}`);
    return { files: [], total: 0 };
  },
};

export const notificationsAPI = {
  list: async ({ signal, summary = false } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch(summary ? '/api/notifications?view=summary' : '/api/notifications', { signal });
    return { notifications: [], unread_count: 0 };
  },

  readAll: async ({ signal } = {}) => {
    signal?.throwIfAborted();
    if (USE_API) return apiFetch('/api/notifications/read-all', { method: 'POST', signal });
    return { message: '已全部标为已读' };
  },
};

// =====================================================================
// 举报 Reports（后端 /api/reports）
// =====================================================================
export const reportsAPI = {
  submit: async ({ target_type, target_id, reason, description }) => {
    if (USE_API) return apiFetch('/api/reports', { method: 'POST', body: JSON.stringify({ target_type, target_id, reason, description }) });
    return { message: '举报已提交' };
  },
};

// =====================================================================
// 用户等级 & 历史（后端 /api/users/:id/level 等）
// =====================================================================
export const usersAPI = {
  search: async (q) => {
    if (USE_API) return apiFetch(`/api/users/search?q=${encodeURIComponent(q || '')}`);
    const users = LS.get('users') || {};
    const s = (q || '').toLowerCase();
    const matched = Object.values(users).filter(u => u.username?.toLowerCase().includes(s)).slice(0, 10);
    return { users: matched.map(u => ({ id: u.id, username: u.username, avatar: u.avatar ?? null, role: u.role })) };
  },
  getLevel: async (id) => {
    if (USE_API) return apiFetch(`/api/users/${id}/level`);
    return { level: { level: 1, exp: 0, total_exp: 0, badge_name: '婴儿奶瓶', badge_icon: 'fa-baby', next_level: 2, next_exp_required: 100, progress: 0 } };
  },

  getPosts: async (id, params = {}) => {
    if (USE_API) {
      const qs = new URLSearchParams();
      if (params.page) qs.set('page', params.page);
      if (params.limit) qs.set('limit', params.limit);
      return apiFetch(`/api/users/${id}/posts?${qs}`);
    }
    const posts = LS.get('posts') || [];
    return { posts: posts.filter(p => p.user_id === Number(id)) };
  },

  getRatings: async (id) => {
    if (USE_API) return apiFetch(`/api/users/${id}/ratings`);
    const ratings = LS.get('ratings') || {};
    return { reviews: Object.values(ratings).filter(r => r.user_id === Number(id)) };
  },

  getFeelings: async (id) => {
    if (USE_API) return apiFetch(`/api/users/${id}/feelings`);
    const feelings = LS.get('feelings') || {};
    return { feelings: Object.values(feelings).filter(f => f.user_id === Number(id)) };
  },

  getWorn: async (id) => {
    if (USE_API) return apiFetch(`/api/users/${id}/worn`);
    return { worn: [], total: 0 };
  },
};

// =====================================================================
// 商家 Merchant（后端 /api/merchant/*）
// =====================================================================
export const merchantAPI = {
  billableImpression: (id, token) => apiFetch(`/api/merchant/ads/${encodeURIComponent(id)}/billable-impression`, {
    method: 'POST', cache: 'no-store', redirect: 'error', body: JSON.stringify({ token }),
  }),
  profile: async () => {
    if (USE_API) return apiFetch('/api/merchant/profile');
    return { profile: null, activated: false };
  },
  info: async () => {
    if (USE_API) return apiFetch('/api/merchant/info');
    return { merchant: null, active: false, is_super_admin: false };
  },

  activate: async (code) => {
    if (USE_API) return apiFetch('/api/merchant/activate', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    throw new Error('注册码激活需要连接服务端');
  },

  updateProfile: async (body) => {
    if (USE_API) return apiFetch('/api/merchant/profile', {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    return { profile: body };
  },

  ads: async () => {
    if (USE_API) return apiFetch('/api/merchant/ads');
    return { items: [] };
  },

  createAd: async (body) => {
    if (USE_API) return apiFetch('/api/merchant/ads', {
      method: 'POST',
      body: JSON.stringify({ title: body.title || '未命名广告', body: body.content || body.body || '', landing_url: body.url || body.landing_url, image_url: body.image_url || null, status: body.enabled === false ? 'draft' : 'active' }),
    });
    throw new Error('广告发布需要连接服务端');
  },

  updateAd: async (id, body) => {
    if (USE_API) return apiFetch(`/api/merchant/ads/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...(body.title !== undefined ? { title: body.title } : {}), ...(body.content !== undefined ? { body: body.content } : {}), ...(body.url !== undefined ? { landing_url: body.url || null } : {}), ...(body.image_url !== undefined ? { image_url: body.image_url || null } : {}), ...(body.enabled !== undefined ? { status: body.enabled ? 'active' : 'paused' } : {}), ...(body.status !== undefined ? { status: body.status } : {}) }),
    });
    throw new Error('广告编辑需要连接服务端');
  },

  deleteAd: async (id) => {
    if (USE_API) return apiFetch(`/api/merchant/ads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    throw new Error('广告删除需要连接服务端');
  },

  stats: async () => {
    if (USE_API) return apiFetch('/api/merchant/stats');
    return { stats: {} };
  },

  event: async ({ adId, eventType, placement, impressionId }) => {
    if (USE_API) return apiFetch(`/api/merchant/ads/${encodeURIComponent(adId)}/events`, {
      method: 'POST',
      body: JSON.stringify({ ad_id: adId, event_type: eventType, event_key: `${adId}:${eventType}:${placement || 'feed'}:${impressionId || crypto.randomUUID()}`, placement }),
    }).catch(() => null);
    return null;
  },
};

// =====================================================================
// 管理 Admin（后端 /api/admin/*）
// =====================================================================
export const POST_CONTENT_WARNING_LIMIT = 500;

export const adminAPI = {
  ...createAppClientsAPI(apiFetch),
  ...createAppAIAPI(apiFetch),
  ...createAppHumanCheckAPI(apiFetch),
  ...createNBWUpstreamAPI(apiFetch),
  ...createBabyVerificationPolicyAPI(apiFetch),
  ...createTranslationPolicyAPI(apiFetch),
  ...createTranslationGlossaryAPI(apiFetch),
  advertising: async (params = {}) => {
    const query = new URLSearchParams();
    if (params.status) query.set('status', params.status);
    if (params.merchantId) query.set('merchant_id', params.merchantId);
    if (USE_API) return apiFetch(`/api/admin/advertising${query.toString() ? `?${query}` : ''}`, { cache: 'no-store' });
    return { ads: [], pagination: { total: 0 } };
  },
  advertisingBillingStatus: (options = {}) => apiFetch('/api/admin/advertising/billing-status', { ...options, cache: 'no-store', redirect: 'error' }),
  advertisingBillingCodes: ({ page, limit }, options = {}) => apiFetch(`/api/admin/advertising/billing-codes?${new URLSearchParams({ page, limit })}`, { ...options, cache: 'no-store', redirect: 'error' }),
  createAdvertisingBillingCode: (amountMinor, options = {}) => apiFetch('/api/admin/advertising/billing-codes', {
    ...options, cache: 'no-store', redirect: 'error', method: 'POST', body: JSON.stringify({ amount_minor: amountMinor }),
  }),
  advertisingAction: async (id, action) => {
    if (USE_API) return apiFetch(`/api/admin/advertising/ads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status: action === 'approve' ? 'active' : 'paused' }) });
    return { ok: true };
  },
  advertisingStats: async () => {
    if (USE_API) return apiFetch('/api/admin/advertising/stats');
    return { stats: {} };
  },
  advertisingPolicy: async () => {
    if (USE_API) return apiFetch('/api/admin/advertising/policy');
    return { enabled: 0, max_per_timeline: 1, min_interval_seconds: 8, ad_probability: 20, fallback_probability: 5 };
  },
  updateAdvertisingPolicy: async (policy) => {
    if (USE_API) return apiFetch('/api/admin/advertising/policy', { method: 'PUT', body: JSON.stringify(policy) });
    return { ok: true };
  },
  // ── 统计卡片（简单合计） ──────────────────────────
  stats: async () => {
    if (USE_API) return apiFetch('/api/admin/stats');
    return { users: Object.keys(LS.get('users') || {}).length, posts: (LS.get('posts') || []).length, diapers: _diapers?.length || 0, comments: 0, ratings: 0 };
  },

  // ── 运营总览（新版 /stats/overview） ──────────────
  overview: async () => {
    if (USE_API) return apiFetch('/api/admin/stats/overview');
    return { totals: {}, today: {}, yesterday: {}, week: {}, prevWeek: {}, novels: {}, pending: {}, provinces: [], topBadges: [], recentUsers: [], recentPosts: [] };
  },

  // ── 每日趋势序列（day=7~90） ──────────────────────
  trends: async (days = 30) => {
    if (USE_API) return apiFetch(`/api/admin/stats/trends?days=${days}`);
    return { days, series: {} };
  },

  // ── 用户管理（分页 + 搜索 + 角色 / QQ 绑定筛选） ─────
  users: async ({ page = 1, limit = 20, q = '', role = '', qq_bound = '' } = {}) => {
    const params = new URLSearchParams({ page, limit, q, role });
    if (qq_bound === 'bound' || qq_bound === 'unbound') params.set('qq_bound', qq_bound);
    if (USE_API) return apiFetch(`/api/admin/users?${params}`);
    const users = LS.get('users') || {};
    let list = Object.values(users).map(u => ({ ...u, password: undefined, qq_bound: u.qq_bound === true }));
    if (qq_bound === 'bound') list = list.filter(u => u.qq_bound);
    if (qq_bound === 'unbound') list = list.filter(u => !u.qq_bound);
    return { users: list, pagination: { page: 1, limit, total: list.length, totalPages: 1 } };
  },

  userDetail: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/users/${id}/detail`);
    return { user: {}, counts: {}, badges: [], tracking: {}, trackEvents: [], recentPosts: [] };
  },

  userTracking: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/security/users/${id}/tracking`);
    return { enabled: false, ips: [] };
  },

  deleteUser: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/users/${id}`, { method: 'DELETE' });
    return { message: '已删除' };
  },

  banUser: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/users/${id}/ban`, { method: 'POST' });
    return { banned: true };
  },

  trackAndBanUserIp: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/security/users/${id}/track-and-ban`, { method: 'POST' });
    return { tracked: true, banned_ip_count: 0 };
  },

  promoteUser: async (id) => {
    if (USE_API) return apiFetch('/api/admin/add', { method: 'POST', body: JSON.stringify({ user_ids: [id] }) });
    return { message: '已提升' };
  },

  setUserRole: async (id, role) => {
    if (role !== 'admin' && role !== 'user') throw new Error('角色必须为 admin 或 user');
    if (String(id) === '1' && role === 'user') throw new Error('超级管理员不能被降权');
    if (USE_API) return apiFetch(`/api/admin/users/${encodeURIComponent(id)}/role`, { method: 'PATCH', body: JSON.stringify({ role }) });
    throw new Error('角色管理需要连接安全服务端');
  },

  resetPassword: async (old_password, new_password) => {
    if (USE_API) return apiFetch('/api/admin/reset/password', { method: 'POST', body: JSON.stringify({ old_password, new_password }) });
    return { message: '密码已修改' };
  },

  // ── 帖子管理（分页 + 搜索） ───────────────────────
  posts: async ({ page = 1, limit = 20, q = '' } = {}) => {
    const params = new URLSearchParams({ page, limit, q });
    if (USE_API) return apiFetch(`/api/admin/posts?${params}`);
    const posts = LS.get('posts') || [];
    return { posts, pagination: { page: 1, limit, total: posts.length, totalPages: 1 } };
  },

  pinPost: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/posts/${id}/pin`, { method: 'POST' });
    return { pinned: true };
  },

  setPostNsfw: async (id, hasNsfw) => {
    if (USE_API) return apiFetch(`/api/admin/posts/${id}/nsfw`, {
      method: 'PATCH',
      body: JSON.stringify({ has_nsfw: !!hasNsfw }),
    });
    const posts = LS.get('posts') || [];
    LS.set('posts', posts.map(post => post.id === Number(id) ? {
      ...post,
      has_nsfw: !!hasNsfw,
      images: (post.images || []).map(image => ({ ...image, is_nsfw: !!hasNsfw })),
    } : post));
    return { has_nsfw: !!hasNsfw };
  },

  setPostContentWarning: async (id, value) => {
    if (typeof value !== 'string') throw new Error('内容警告必须为文本');
    const spoiler_text = value.trim();
    if (spoiler_text.length > POST_CONTENT_WARNING_LIMIT) throw new Error(`内容警告最多 ${POST_CONTENT_WARNING_LIMIT} 个字符单位`);
    if (USE_API) {
      const result = await apiFetch(`/api/admin/posts/${encodeURIComponent(id)}/content-warning`, {
        method: 'PATCH',
        body: JSON.stringify({ spoiler_text }),
      });
      if (typeof result?.spoiler_text !== 'string') throw new Error('服务器未返回有效的内容警告');
      return result;
    }
    const posts = LS.get('posts') || [];
    if (!posts.some(post => String(post.id) === String(id))) throw new Error('帖子不存在');
    LS.set('posts', posts.map(post => String(post.id) === String(id) ? { ...post, spoiler_text } : post));
    return { spoiler_text };
  },

  deletePost: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/posts/${id}`, { method: 'DELETE' });
    let posts = LS.get('posts') || [];
    posts = posts.filter(p => p.id !== Number(id));
    LS.set('posts', posts);
    return { message: '已删除' };
  },

  // ── 评论管理（分页 + 搜索） ───────────────────────
  listComments: async ({ page = 1, limit = 20, q = '', post_id = 0 } = {}) => {
    const params = new URLSearchParams({ page, limit, q, post_id });
    if (USE_API) return apiFetch(`/api/admin/comments?${params}`);
    return { comments: [], pagination: { page: 1, limit, total: 0, totalPages: 0 } };
  },

  deleteComment: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/comments/${id}`, { method: 'DELETE' });
    return { message: '已删除' };
  },

  // ── 小说管理：完整快照审核，不再允许旧入口直接发布或离线假成功 ──
  get novelReview() { return createNovelReviewAPI(apiFetch); },
  get qqGroupReview() { return createQQGroupReviewAPI(apiFetch); },
  novels: (params, options) => adminAPI.novelReview.works(params, options),
  novelStatus: async () => { throw new Error('旧小说状态直改已停用，请在完整候选审核中认领并填写理由后提交人工决定。'); },


  // ── 纸尿裤 / 品牌管理 ────────────────────────────
  listDiapers: async () => {
    if (USE_API) return apiFetch('/api/admin/diapers');
    return { diapers: _diapers || [] };
  },

  createDiaper: async (data) => {
    if (USE_API) return apiFetch('/api/admin/diapers', { method: 'POST', body: JSON.stringify(data) });
    return { id: Date.now(), message: '创建成功' };
  },

  updateDiaper: async (id, data) => {
    if (USE_API) return apiFetch(`/api/admin/diapers/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
    return { message: '更新成功' };
  },

  deleteDiaper: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/diapers/${id}`, { method: 'DELETE' });
    return { message: '已删除' };
  },

  // 品牌管理
  listBrands: async () => {
    if (USE_API) return apiFetch('/api/admin/brands');
    return { brands: [] };
  },
  saveBrand: async (data) => {
    if (USE_API) return apiFetch('/api/admin/brands', { method: 'POST', body: JSON.stringify(data) });
    return { message: '成功' };
  },
  deleteBrand: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/brands/${id}`, { method: 'DELETE' });
    return { message: '删除成功' };
  },

  // ── 徽章管理 ─────────────────────────────────────
  badges: async () => {
    if (USE_API) return apiFetch('/api/admin/badges');
    return { badges: [] };
  },
  createBadge: async (data) => {
    if (USE_API) return apiFetch('/api/admin/badges', { method: 'POST', body: JSON.stringify(data) });
    return { success: true, key: data.key };
  },
  updateBadge: async (key, data) => {
    if (USE_API) return apiFetch(`/api/admin/badges/${key}`, { method: 'PATCH', body: JSON.stringify(data) });
    return { success: true };
  },
  deleteBadge: async (key) => {
    if (USE_API) return apiFetch(`/api/admin/badges/${key}`, { method: 'DELETE' });
    return { success: true };
  },
  badgeHolders: async (key) => {
    if (USE_API) return apiFetch(`/api/admin/badges/${key}/holders`);
    return { holders: [], total: 0 };
  },
  badgeGrant: async (data) => {
    if (USE_API) return apiFetch('/api/admin/badges/grant', { method: 'POST', body: JSON.stringify(data) });
    return { success: true };
  },
  badgeRevoke: async (data) => {
    if (USE_API) return apiFetch('/api/admin/badges/revoke', { method: 'POST', body: JSON.stringify(data) });
    return { success: true };
  },

  // ── 站点设置 / 内测模式 ──────────────────────────
  settings: async () => {
    if (USE_API) return apiFetch('/api/admin/settings');
    return { settings: [] };
  },
  saveSetting: async (key, value) => {
    if (isReservedAppClientSetting(key)) throw new Error('App 提醒、版本废弃与仅本站模式为保留配置，请前往 App 管理使用专用表单保存');
    if (USE_API) return apiFetch('/api/admin/settings', { method: 'PUT', body: JSON.stringify({ key, value }) });
    return { ok: true };
  },
  betaMode: async () => {
    if (USE_API) return apiFetch('/api/admin/beta-mode');
    return { enabled: false, allowedRoutes: [], message: '' };
  },
  setBetaMode: async (cfg) => {
    if (USE_API) return apiFetch('/api/admin/beta-mode', { method: 'PUT', body: JSON.stringify(cfg) });
    return { ok: true };
  },

  // ── 站点可访问范围 ────────────────────────────────
  siteAccess: async () => {
    if (USE_API) return apiFetch('/api/admin/site-access');
    return { web_mode: 'off', web_message: '', web_login_prompt: '', app_mode: 'off', app_message: '', fake_posts: [], revision: '0' };
  },
  saveSiteAccess: async (doc) => {
    if (USE_API) return apiFetch('/api/admin/site-access', { method: 'PUT', body: JSON.stringify(doc) });
    return doc;
  },

  // ── 邮箱屏蔽名单 ──────────────────────────────────
  blockedEmails: async () => {
    if (USE_API) return apiFetch('/api/admin/blocked-emails');
    return { emails: [] };
  },
  addBlockedEmail: async (email, reason) => {
    if (USE_API) return apiFetch('/api/admin/blocked-emails', { method: 'POST', body: JSON.stringify({ email, reason }) });
    return { ok: true, email };
  },
  removeBlockedEmail: async (email) => {
    if (USE_API) return apiFetch(`/api/admin/blocked-emails/${encodeURIComponent(email)}`, { method: 'DELETE' });
    return { ok: true, email };
  },

  // ── 举报管理 ─────────────────────────────────────
  reports: async (status = 'pending', page = 1) => {
    if (USE_API) return apiFetch(`/api/reports/admin?status=${status}&page=${page}`);
    return { reports: [], pagination: { page: 1, total: 0 } };
  },

  resolveReport: async (id, action, deleteContent = false) => {
    if (USE_API) return apiFetch(`/api/reports/admin/${id}`, { method: 'PATCH', body: JSON.stringify({ action, delete_content: deleteContent }) });
    return { message: '已处理' };
  },

  // ── 安全中心 ─────────────────────────────────────
  getTestVerificationCode: (input, options) => requestTestVerificationCode(API_BASE, input, { ...options, enabled: USE_API }),

  getSecurityLogs: async (page = 1, limit = 50, type = '') => {
    if (USE_API) return apiFetch(`/api/admin/security/logs?page=${page}&limit=${limit}&type=${type}`);
    return { logs: [], total: 0, page, limit };
  },

  getSecurityStats: async () => {
    if (USE_API) return apiFetch('/api/admin/security/stats');
    return { dayCount: 0, weekCount: 0, typeStats: [], scoreDistribution: [], trend: [] };
  },

  // ── 交友请求举报管理 ─────────────────────────────
  friendRequestReports: async (status = 'pending', page = 1) => {
    if (USE_API) return apiFetch(`/api/friend-request/admin/reports?status=${status}&page=${page}`);
    return { reports: [], pagination: { page: 1, limit: 20, total: 0 } };
  },

  acceptFriendRequestReport: async (id) => {
    if (USE_API) return apiFetch(`/api/friend-request/admin/reports/${id}/accept`, { method: 'POST' });
    return { message: '已采纳' };
  },

  dismissFriendRequestReport: async (id, reply) => {
    if (USE_API) return apiFetch(`/api/friend-request/admin/reports/${id}/dismiss`, { method: 'POST', body: JSON.stringify({ reply }) });
    return { message: '已驳回' };
  },

  // ── 相册举报管理 ─────────────────────────────────
  // 契约：列表 ?status=open|resolved|all&limit&offset -> { reports, total }
  //      详情 -> report + photos[{ id, admin_blocked, preview_url, width, height, description }]
  //      block { photo_ids, operation_id } 幂等全量期望状态 -> { blocked_photo_ids }
  albumReports: async (status = 'open', limit = 20, offset = 0) => {
    if (USE_API) return apiFetch(`/api/admin/album-reports?status=${encodeURIComponent(status)}&limit=${limit}&offset=${offset}`);
    return { reports: [], total: 0 };
  },

  albumReport: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/album-reports/${encodeURIComponent(id)}`);
    return null;
  },

  blockAlbumPhotos: async (id, photo_ids, operation_id) => {
    if (USE_API) return apiFetch(`/api/admin/album-reports/${encodeURIComponent(id)}/block`, { method: 'POST', body: JSON.stringify({ photo_ids, operation_id }) });
    return { blocked_photo_ids: [...photo_ids] };
  },

  resolveAlbumReport: async (id) => {
    if (USE_API) return apiFetch(`/api/admin/album-reports/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify({}) });
    return { message: '已处理' };
  },
};

// =====================================================================
// 关注 Follows（后端 /api/follows）
// =====================================================================
export const followsAPI = {
  follow: async (userId) => {
    if (USE_API) {
      const result = await apiFetch(`/api/follows/${userId}`, { method: 'POST' });
      cacheInvalidate(`followers:${userId}`);
      cacheInvalidate(`following:${userId}`);
      cacheInvalidate(`follow_status:${userId}`);
      return result;
    }
    return { message: '已关注', mutual: false };
  },

  unfollow: async (userId) => {
    if (USE_API) {
      const result = await apiFetch(`/api/follows/${userId}`, { method: 'DELETE' });
      cacheInvalidate(`followers:${userId}`);
      cacheInvalidate(`following:${userId}`);
      cacheInvalidate(`follow_status:${userId}`);
      return result;
    }
    return { message: '已取消关注' };
  },

  status: async (userId) => {
    if (USE_API) return apiFetch(`/api/follows/${userId}/status`);
    return { following: false, follower: false, mutual: false };
  },

  // 每批最多 99 个目标 ID：加上当前用户参数后仍满足 D1 的 100 参数上限。
  // 任一批次失败即上抛，禁止把 401/429/5xx 放大为 N 个逐用户请求。
  statusMany: async (userIds) => fetchFollowStatuses(userIds, async ids => {
    if (!USE_API) {
      return Object.fromEntries(ids.map(id => [id, { following: false, follower: false, mutual: false }]));
    }
    const data = await apiFetch(`/api/follows/batch-status?ids=${ids.join(',')}`);
    return data.statuses || {};
  }),

  followers: async (userId, page = 1) => {
    if (USE_API) return apiFetch(`/api/follows/${userId}/followers?page=${page}`);
    return { users: [], total: 0 };
  },

  following: async (userId, page = 1) => {
    if (USE_API) return apiFetch(`/api/follows/${userId}/following?page=${page}`);
    return { users: [], total: 0 };
  },
};

// =====================================================================
// Captcha 验证码（后端 /api/captcha）
// =====================================================================
export const captchaAPI = {
  /**
   * 创建验证挑战
   * @param {string} type - 验证类型，默认 'quantum'
   * @returns {{ session_id, type, challenge, ttl }}
   */
  createChallenge: async (type = 'quantum') => {
    if (!USE_API) {
      // 离线模式: 返回空，前端走本地验证
      return { session_id: null, type, challenge: null, ttl: 300 };
    }
    return apiFetch('/api/captcha/challenge', {
      method: 'POST',
      body: JSON.stringify({ type }),
    });
  },

  /**
   * 提交验证答案
   * @param {string} sessionId
   * @param {string} answer - 逗号分隔的节点顺序
   * @returns {{ success, token?, attempts_left?, locked?, lock_seconds? }}
   */
  verify: async (sessionId, answer) => {
    if (!USE_API) {
      // 离线模式: 始终返回成功
      return { success: true, token: 'offline' };
    }
    return apiFetch('/api/captcha/verify', {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId, answer }),
    });
  },

  /** 健康检查 */
  status: async () => {
    return apiFetch('/api/captcha/status');
  },
};

// ====== 签到系统 ======
export const checkinAPI = {
  /** 每日签到 */
  checkin: async () => {
    return apiFetch('/api/checkin', { method: 'POST' });
  },

  /** 获取签到状态 */
  getStatus: async () => {
    return apiFetch('/api/checkin/status');
  },

  /** 补签 */
  makeup: async (targetDate) => {
    return apiFetch('/api/checkin/makeup', {
      method: 'POST',
      body: JSON.stringify({ target_date: targetDate }),
    });
  },
};

// ====== 积分系统 ======
export const pointsAPI = {
  /** 获取积分余额 */
  getBalance: async (userId) => {
    return apiFetch(`/api/users/${userId}/points`);
  },

  /** 获取积分流水 */
  getLogs: async (userId, page = 1, limit = 20) => {
    return apiFetch(`/api/users/${userId}/points/logs?page=${page}&limit=${limit}`);
  },

  /** 获取经验流水 */
  getExpLogs: async (userId, page = 1, limit = 20) => {
    return apiFetch(`/api/users/${userId}/exp/logs?page=${page}&limit=${limit}`);
  },

  /** 获取等级详情 */
  getLevel: async (userId) => {
    return apiFetch(`/api/users/${userId}/level`);
  },
};

// ====== 邀请系统 ======
export const inviteAPI = {
  /** 生成邀请码 */
  generate: async () => {
    return apiFetch('/api/invite/generate', { method: 'POST' });
  },

  /** 获取我的邀请码 */
  getMyCodes: async () => {
    return apiFetch('/api/invite/my-codes');
  },
};

// ====== 徽章系统 ======
export const badgesAPI = {
  /** 获取用户徽章 */
  getUserBadges: async (userId) => {
    return apiFetch(`/api/users/${userId}/badges`);
  },

  /** 设置展示徽章 */
  setDisplay: async (userId, badgeKey) => {
    return apiFetch(`/api/users/${userId}/badges/display`, {
      method: 'POST',
      body: JSON.stringify({ badge_key: badgeKey || null }),
    });
  },

  /** 获取所有徽章定义 */
  getAll: async () => {
    return apiFetch('/api/badges');
  },
};

// ====== 移动端同步 ======
export const syncAPI = {
  /** 增量同步 */
  bootstrap: async (since) => {
    const query = since ? `?since=${encodeURIComponent(since)}` : '';
    return apiFetch(`/api/sync/bootstrap${query}`);
  },
};

// ====== 内测预注册 ======
const BETA_ENV_INFO = {
  name: import.meta.env.VITE_BETA_NAME || 'ABDL Space 创始成员计划',
  endsAt: import.meta.env.VITE_BETA_ENDS_AT || '2026-07-31T23:59:59Z',
  capacity: parseInt(import.meta.env.VITE_BETA_CAPACITY || '120', 10),
  used: 0,
  status: 'active',
};

export const betaInfoAPI = {
  /**
   * 获取内测活动信息（env 兑底）
   * 后端接口未就绪时静默兑底，不影响前端流程
   */
  get: async () => {
    try {
      const data = await apiFetch('/api/beta/info');
      return { ...BETA_ENV_INFO, ...(data || {}) };
    } catch {
      return { ...BETA_ENV_INFO };
    }
  },
};

/**
 * App 版本管理
 * 对接后端 GET /api/v1/version，返回最新安装包信息。
 */
export const appVersionAPI = {
  getLatest: async ({ signal } = {}) => {
    // Vite 的本地预览不执行 Pages Functions，直接查询公开版本接口。
    const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
    const base = API_BASE || (import.meta.env.DEV || isLoopback ? 'https://api.abdl-space.top' : '');
    const res = await fetch(`${base}/api/v1/version`, { signal });
    if (!res.ok) return null;
    return res.json();
  },
};

// =====================================================================
// 推送 Push（Web Push + JPush）
// =====================================================================
export const pushAPI = {
  subscribe: async (subscription) => {
    return apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subscription),
    });
  },
  unsubscribe: async () => {
    return apiFetch('/api/push/subscribe', { method: 'DELETE' });
  },
  status: async () => {
    return apiFetch('/api/push/status');
  },
  getVapidKey: async () => {
    return apiFetch('/api/push/vapid-key');
  },
};

export const adminPushAPI = {
  stats: async () => {
    return apiFetch('/api/push/admin/stats');
  },
  logs: async (page = 1) => {
    return apiFetch(`/api/push/admin/logs?page=${page}`);
  },
  send: async ({ targetType, targetIds, title, body, url, platform }) => {
    return apiFetch('/api/push/admin/send', {
      method: 'POST',
      body: JSON.stringify({ target_type: targetType, target_ids: targetIds, title, body, url, platform }),
    });
  },
  platforms: async () => {
    return apiFetch('/api/push/admin/platforms');
  },
  test: async (userId) => {
    return apiFetch('/api/push/admin/test', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId }),
    });
  },
  jpushStats: async (msgIds) => {
    return apiFetch(`/api/push/admin/jpush-stats?msg_ids=${msgIds.join(',')}`);
  },
};
