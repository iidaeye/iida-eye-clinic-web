/**
 * Instagram フィードの取得・キャッシュ・トークン自動更新。
 *
 * - トークンは Cloudflare のシークレット INSTAGRAM_TOKEN に院長が登録する (リポジトリには置かない)
 * - トークンの種類は先頭の文字で見分ける
 *   - 「EAA…」(Facebookログイン経由、現在の運用): graph.facebook.com の {IGユーザーID}/media を読む。
 *     有効期限なしのトークンを使うため延長はしない。IGユーザーIDは INSTAGRAM_USER_ID か、トークンから自動で調べる
 *   - 「IGAA…」(Instagramログイン): graph.instagram.com の me/media を読む。
 *     60日で失効するため、7日ごとに refresh_access_token で延長し、新しいトークンを KV に保存する
 * - シークレットを登録し直した場合は、KV に残っている古いトークンより新しいシークレットを優先する
 * - 投稿一覧は KV に保存し、ページからは /api/instagram でそれを返すだけ (閲覧者のアクセスが Instagram API に届かない)
 * - キャプションは医療広告ガイドラインへの配慮から返さない。画像とリンクのみ
 *
 * 手順・運用は docs/instagram.md を参照。
 */

/** Worker の KV のうち、ここで使う部分だけ */
export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface InstagramEnv {
  /** 本番のみ。プレビュー (wrangler preview) には KV を割り当てないため、その場合はメモリで代用する */
  INSTAGRAM_KV?: KV;
  /** シークレット。院長が Cloudflare ダッシュボードで登録する */
  INSTAGRAM_TOKEN?: string;
  /** Instagram ビジネスアカウントのID (任意)。EAA トークンで自動判定できないときだけ設定する */
  INSTAGRAM_USER_ID?: string;
  /** 表示しない投稿 (投稿URLの /p/XXXX/ の XXXX か、メディアID) をカンマ区切りで */
  INSTAGRAM_EXCLUDE?: string;
}

export interface FeedItem {
  id: string;
  permalink: string;
  image: string;
  type: 'IMAGE' | 'VIDEO' | 'CAROUSEL_ALBUM';
  timestamp: string;
}

export interface Feed {
  items: FeedItem[];
  fetchedAt: string;
}

interface TokenRecord {
  token: string;
  /** トークンを発行・延長した時刻 (ms) */
  refreshedAt: number;
  /** 最後に延長を試みた時刻 (ms)。失敗時の連打を防ぐ */
  attemptedAt: number;
  /** どのシークレットから始まったトークンか (SHA-256)。シークレットの登録し直しを検知する */
  source: string;
}

export const API_BASE = 'https://graph.instagram.com';
export const FB_API_BASE = 'https://graph.facebook.com';
export const FEED_KEY = 'feed';
export const TOKEN_KEY = 'token';
const IG_USER_KEY = 'ig_user';
/** 表示件数 (除外分を見込んで多めに取得する) */
export const FEED_LIMIT = 6;
const FETCH_LIMIT = 18;
/** これより古いキャッシュは、表示しつつ裏で取り直す */
export const FEED_STALE_MS = 60 * 60 * 1000;
/** トークンの延長間隔 (トークンは 60 日有効。発行から 24 時間以上たてば延長できる) */
export const REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 24 * 60 * 60 * 1000;

const DAY = 24 * 60 * 60 * 1000;

export type TokenKind = 'instagram' | 'facebook';

/** IGAA… は Instagram ログイン、それ以外 (EAA…) は Facebook ログインのトークン */
export function tokenKind(token: string): TokenKind {
  return token.startsWith('IG') ? 'instagram' : 'facebook';
}

/** KV がない環境 (プレビュー) 用。Worker のインスタンスが生きている間だけ保持する */
const memory = new Map<string, string>();
const memoryKV: KV = {
  get: async (k) => memory.get(k) ?? null,
  put: async (k, v) => void memory.set(k, v),
};
const kv = (env: InstagramEnv): KV => env.INSTAGRAM_KV ?? memoryKV;

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 使うトークンを決める。シークレットが変わっていれば KV の古いトークンは捨てる */
export async function currentToken(env: InstagramEnv, now: number): Promise<TokenRecord | null> {
  const secret = env.INSTAGRAM_TOKEN?.trim();
  if (!secret) return null;
  const source = await sha256(secret);
  const raw = await kv(env).get(TOKEN_KEY);
  if (raw) {
    try {
      const rec = JSON.parse(raw) as TokenRecord;
      if (rec.source === source && rec.token) return rec;
    } catch {
      /* 壊れていれば作り直す */
    }
  }
  // 新しく登録されたシークレット: 発行直後とみなす (24時間以内は延長できないため)
  const rec: TokenRecord = { token: secret, refreshedAt: now, attemptedAt: now, source };
  await kv(env).put(TOKEN_KEY, JSON.stringify(rec));
  return rec;
}

/** 7日以上たっていればトークンを延長する。失敗しても今のトークンで続行する */
export async function maybeRefreshToken(
  env: InstagramEnv,
  rec: TokenRecord,
  now: number,
): Promise<TokenRecord> {
  // Facebook ログインの有効期限なしトークンは延長しない (延長の API もない)
  if (tokenKind(rec.token) === 'facebook') return rec;
  if (now - rec.refreshedAt < REFRESH_INTERVAL_MS) return rec;
  if (now - rec.attemptedAt < RETRY_INTERVAL_MS) return rec;

  const url = new URL('/refresh_access_token', API_BASE);
  url.searchParams.set('grant_type', 'ig_refresh_token');
  url.searchParams.set('access_token', rec.token);
  try {
    const res = await fetch(url);
    const body = (await res.json()) as { access_token?: string; expires_in?: number; error?: { message?: string } };
    if (!res.ok || !body.access_token) throw new Error(body.error?.message ?? `HTTP ${res.status}`);
    const next: TokenRecord = { ...rec, token: body.access_token, refreshedAt: now, attemptedAt: now };
    await kv(env).put(TOKEN_KEY, JSON.stringify(next));
    console.log(`instagram: token refreshed (expires in ${Math.round((body.expires_in ?? 0) / 86400)} days)`);
    return next;
  } catch (e) {
    const age = Math.floor((now - rec.refreshedAt) / DAY);
    console.error(`instagram: token refresh failed (token age ${age} days): ${e instanceof Error ? e.message : e}`);
    const next = { ...rec, attemptedAt: now };
    await kv(env).put(TOKEN_KEY, JSON.stringify(next));
    return next;
  }
}

async function getJson(url: URL): Promise<any> {
  const res = await fetch(url);
  const body = (await res.json()) as any;
  if (!res.ok || body?.error) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

/**
 * Facebook ログインのトークンから Instagram ビジネスアカウントのIDを調べる。
 * ページのトークンなら /me、ユーザー・システムユーザーのトークンなら /me/accounts (管理しているページ) から探す。
 * 結果は KV に保存し、トークンが変わるまで使い回す。
 */
export async function resolveIgUserId(env: InstagramEnv, rec: TokenRecord): Promise<string> {
  const fixed = env.INSTAGRAM_USER_ID?.trim();
  if (fixed) return fixed;

  const cached = await kv(env).get(IG_USER_KEY);
  if (cached) {
    try {
      const c = JSON.parse(cached) as { id: string; source: string };
      if (c.source === rec.source && c.id) return c.id;
    } catch {
      /* 作り直す */
    }
  }

  let id: string | undefined;
  const me = new URL('/me', FB_API_BASE);
  me.searchParams.set('fields', 'instagram_business_account');
  me.searchParams.set('access_token', rec.token);
  try {
    id = (await getJson(me))?.instagram_business_account?.id;
  } catch {
    /* ユーザーのトークンでは fields が使えないことがある。次へ */
  }
  if (!id) {
    const accounts = new URL('/me/accounts', FB_API_BASE);
    accounts.searchParams.set('fields', 'name,instagram_business_account');
    accounts.searchParams.set('access_token', rec.token);
    const pages = (await getJson(accounts))?.data ?? [];
    id = pages.find((p: any) => p?.instagram_business_account?.id)?.instagram_business_account.id;
  }
  if (!id) throw new Error('instagram: Instagram business account not found for this token (set INSTAGRAM_USER_ID)');
  await kv(env).put(IG_USER_KEY, JSON.stringify({ id, source: rec.source }));
  return id;
}

function isExcluded(item: { id: string; permalink: string }, exclude: string[]): boolean {
  return exclude.some((x) => x === item.id || item.permalink.includes(`/${x}/`));
}

/** Instagram API の投稿一覧を、ページで使う形にする */
export function toFeedItems(data: any[], excludeList = ''): FeedItem[] {
  const exclude = excludeList
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const items: FeedItem[] = [];
  for (const m of data) {
    const type = m.media_type as FeedItem['type'];
    // 動画・リールはサムネイル、それ以外は画像そのもの
    const image = type === 'VIDEO' ? m.thumbnail_url : m.media_url;
    if (!m.id || !m.permalink || !image) continue;
    if (isExcluded(m, exclude)) continue;
    items.push({ id: String(m.id), permalink: m.permalink, image, type, timestamp: m.timestamp });
    if (items.length >= FEED_LIMIT) break;
  }
  return items;
}

/** トークンを延長し、最新の投稿を取得して KV に保存する。cron と、キャッシュが空のときに呼ぶ */
export async function updateFeed(env: InstagramEnv, now = Date.now()): Promise<Feed> {
  let rec = await currentToken(env, now);
  if (!rec) throw new Error('INSTAGRAM_TOKEN is not set');
  rec = await maybeRefreshToken(env, rec, now);

  const url =
    tokenKind(rec.token) === 'instagram'
      ? new URL('/me/media', API_BASE)
      : new URL(`/${await resolveIgUserId(env, rec)}/media`, FB_API_BASE);
  url.searchParams.set('fields', 'id,media_type,media_url,thumbnail_url,permalink,timestamp');
  url.searchParams.set('limit', String(FETCH_LIMIT));
  url.searchParams.set('access_token', rec.token);
  let body: { data?: any[] };
  try {
    body = await getJson(url);
  } catch (e) {
    throw new Error(`instagram: media fetch failed: ${e instanceof Error ? e.message : e}`);
  }
  if (!Array.isArray(body.data)) throw new Error('instagram: media fetch failed: no data');
  const feed: Feed = { items: toFeedItems(body.data, env.INSTAGRAM_EXCLUDE), fetchedAt: new Date(now).toISOString() };
  await kv(env).put(FEED_KEY, JSON.stringify(feed));
  return feed;
}

/** KV の投稿一覧を読む */
export async function readFeed(env: InstagramEnv): Promise<Feed | null> {
  const raw = await kv(env).get(FEED_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Feed;
  } catch {
    return null;
  }
}

/**
 * GET /api/instagram
 * - キャッシュがあれば返す。古ければ返したうえで裏で取り直す
 * - キャッシュが空なら (初回・cron が動かないプレビュー) その場で取得する
 * - 取得できなければ 503。ページ側は「Instagramを見る」ボタンだけの表示に戻る
 */
export async function handleInstagramApi(
  env: InstagramEnv,
  waitUntil: (p: Promise<unknown>) => void,
  now = Date.now(),
): Promise<Response> {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  let feed = await readFeed(env);
  if (feed && now - Date.parse(feed.fetchedAt) > FEED_STALE_MS) {
    waitUntil(updateFeed(env, now).catch((e) => console.error(String(e))));
  }
  if (!feed) {
    try {
      feed = await updateFeed(env, now);
    } catch (e) {
      console.error(String(e));
      return new Response(JSON.stringify({ items: [], error: 'unavailable' }), {
        status: 503,
        headers: { ...headers, 'cache-control': 'no-store' },
      });
    }
  }
  return new Response(JSON.stringify(feed), {
    headers: { ...headers, 'cache-control': 'public, max-age=300' },
  });
}
