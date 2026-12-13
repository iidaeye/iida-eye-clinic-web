// Instagram フィード (src/worker/instagram.ts) の単体テスト。実際の API には接続せず、fetch を差し替えて確認する
// 実行: pnpm test
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  updateFeed,
  handleInstagramApi,
  toFeedItems,
  tokenKind,
  FEED_KEY,
  TOKEN_KEY,
  REFRESH_INTERVAL_MS,
  FEED_STALE_MS,
} from '../src/worker/instagram.ts';

const DAY = 24 * 60 * 60 * 1000;

function memoryKV() {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) };
}

const media = (n, extra = {}) => ({
  id: `m${n}`,
  media_type: 'IMAGE',
  media_url: `https://scontent.cdninstagram.com/${n}.jpg`,
  permalink: `https://www.instagram.com/p/CODE${n}/`,
  timestamp: '2026-12-01T01:00:00+0000',
  caption: `本文${n}`,
  ...extra,
});

let calls;
let routes;
const realFetch = globalThis.fetch;
beforeEach(() => {
  calls = [];
  routes = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    calls.push(url);
    for (const [match, handler] of routes) {
      if (match(url)) {
        const [status, body] = handler(url);
        return new Response(JSON.stringify(body), { status });
      }
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected ' + url.pathname } }), { status: 500 });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
const route = (match, handler) => routes.push([match, handler]);

test('トークンの種類を先頭で見分ける', () => {
  assert.equal(tokenKind('EAAlu-dummy'), 'facebook');
  assert.equal(tokenKind('IGAAdummy'), 'instagram');
});

test('toFeedItems: 6件まで・動画はサムネイル・キャプションは含めない・除外できる', () => {
  const data = [
    media(1),
    media(2, { media_type: 'VIDEO', media_url: 'https://x/video.mp4', thumbnail_url: 'https://x/thumb.jpg' }),
    media(3),
    media(4, { media_url: undefined }), // 画像のない投稿 (著作権で制限された動画など) は飛ばす
    ...[5, 6, 7, 8, 9].map((n) => media(n)),
  ];
  const items = toFeedItems(data, 'CODE3, m5');
  assert.deepEqual(
    items.map((i) => i.id),
    ['m1', 'm2', 'm6', 'm7', 'm8', 'm9'],
  );
  assert.equal(items[1].image, 'https://x/thumb.jpg');
  assert.ok(items.every((i) => !('caption' in i)));
});

test('EAA トークン: IGビジネスアカウントIDを自動で調べ、graph.facebook.com から取得する。延長はしない', async () => {
  const kv = memoryKV();
  route((u) => u.pathname === '/me' && u.host === 'graph.facebook.com', () => [200, { id: 'user1' }]);
  route((u) => u.pathname === '/me/accounts', () => [
    200,
    { data: [{ name: '別ページ' }, { name: 'イイダ眼科', instagram_business_account: { id: '1784' } }] },
  ]);
  route((u) => u.pathname === '/1784/media', () => [200, { data: [media(1), media(2)] }]);

  const now = Date.parse('2026-12-13T00:00:00Z');
  const feed = await updateFeed({ INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'EAAlu-dummy' }, now);
  assert.equal(feed.items.length, 2);
  assert.equal(JSON.parse(kv.m.get(FEED_KEY)).items.length, 2);

  // 2回目は ID をキャッシュから使う。60日後でも refresh は呼ばない
  calls = [];
  await updateFeed({ INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'EAAlu-dummy' }, now + 60 * DAY);
  assert.deepEqual(calls.map((u) => u.pathname), ['/1784/media']);
  assert.equal(calls[0].searchParams.get('access_token'), 'EAAlu-dummy');
});

test('EAA トークン: INSTAGRAM_USER_ID を設定すれば自動判定しない', async () => {
  const kv = memoryKV();
  route((u) => u.pathname === '/999/media', () => [200, { data: [media(1)] }]);
  await updateFeed({ INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'EAAx', INSTAGRAM_USER_ID: '999' });
  assert.deepEqual(calls.map((u) => u.pathname), ['/999/media']);
});

test('IGAA トークン: 7日たったら延長し、新しいトークンを KV に保存して使う', async () => {
  const kv = memoryKV();
  const env = { INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'IGAA-old' };
  route((u) => u.pathname === '/refresh_access_token', () => [200, { access_token: 'IGAA-new', expires_in: 5184000 }]);
  route((u) => u.pathname === '/me/media', () => [200, { data: [media(1)] }]);

  const t0 = Date.parse('2026-12-13T00:00:00Z');
  await updateFeed(env, t0);
  assert.ok(!calls.some((u) => u.pathname === '/refresh_access_token'), '登録直後は延長しない');

  calls = [];
  await updateFeed(env, t0 + REFRESH_INTERVAL_MS + 1000);
  assert.deepEqual(calls.map((u) => u.pathname), ['/refresh_access_token', '/me/media']);
  assert.equal(calls[1].searchParams.get('access_token'), 'IGAA-new');
  assert.equal(JSON.parse(kv.m.get(TOKEN_KEY)).token, 'IGAA-new');
});

test('IGAA トークン: 延長に失敗しても今のトークンで取得を続け、24時間は再試行しない', async () => {
  const kv = memoryKV();
  const env = { INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'IGAA-old' };
  route((u) => u.pathname === '/refresh_access_token', () => [400, { error: { message: 'boom' } }]);
  route((u) => u.pathname === '/me/media', () => [200, { data: [media(1)] }]);
  const t0 = Date.parse('2026-12-13T00:00:00Z');
  await updateFeed(env, t0);
  const t1 = t0 + REFRESH_INTERVAL_MS + 1000;
  const errors = [];
  const origError = console.error;
  console.error = (m) => errors.push(m);
  try {
    const feed = await updateFeed(env, t1);
    assert.equal(feed.items.length, 1);
    calls = [];
    await updateFeed(env, t1 + 60 * 60 * 1000);
    assert.deepEqual(calls.map((u) => u.pathname), ['/me/media']);
  } finally {
    console.error = origError;
  }
  assert.match(errors[0], /refresh failed/);
});

test('シークレットを登録し直したら、KV の古いトークンより新しいシークレットを使う', async () => {
  const kv = memoryKV();
  route((u) => u.pathname === '/me/media', () => [200, { data: [media(1)] }]);
  await updateFeed({ INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'IGAA-first' });
  await updateFeed({ INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'IGAA-second' });
  assert.equal(calls.at(-1).searchParams.get('access_token'), 'IGAA-second');
});

test('/api/instagram: トークン未設定なら 503 (ページはボタンだけの表示に戻る)', async () => {
  const errors = [];
  const origError = console.error;
  console.error = (m) => errors.push(m);
  try {
    const res = await handleInstagramApi({ INSTAGRAM_KV: memoryKV() }, () => {});
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally {
    console.error = origError;
  }
});

test('/api/instagram: キャッシュが新しければ API を呼ばずに返す。古ければ返したうえで裏で取り直す', async () => {
  const kv = memoryKV();
  const now = Date.parse('2026-12-13T00:00:00Z');
  kv.m.set(FEED_KEY, JSON.stringify({ items: [{ id: 'cached' }], fetchedAt: new Date(now - 10 * 60 * 1000).toISOString() }));
  const env = { INSTAGRAM_KV: kv, INSTAGRAM_TOKEN: 'EAAx', INSTAGRAM_USER_ID: '1' };
  const pending = [];
  let res = await handleInstagramApi(env, (p) => pending.push(p), now);
  assert.equal((await res.json()).items[0].id, 'cached');
  assert.equal(pending.length, 0);
  assert.equal(calls.length, 0);
  assert.match(res.headers.get('cache-control'), /max-age=300/);

  route((u) => u.pathname === '/1/media', () => [200, { data: [media(7)] }]);
  res = await handleInstagramApi(env, (p) => pending.push(p), now + FEED_STALE_MS);
  assert.equal((await res.json()).items[0].id, 'cached');
  await Promise.all(pending);
  assert.equal(JSON.parse(kv.m.get(FEED_KEY)).items[0].id, 'm7');
});

test('/api/instagram: キャッシュが空なら (初回・プレビュー) その場で取得する', async () => {
  route((u) => u.pathname === '/1/media', () => [200, { data: [media(1), media(2)] }]);
  const res = await handleInstagramApi({ INSTAGRAM_KV: memoryKV(), INSTAGRAM_TOKEN: 'EAAx', INSTAGRAM_USER_ID: '1' }, () => {});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).items.length, 2);
});

test('KV がない環境 (プレビュー) でも取得して返す', async () => {
  route((u) => u.pathname === '/1/media', () => [200, { data: [media(1)] }]);
  const env = { INSTAGRAM_TOKEN: 'EAAx', INSTAGRAM_USER_ID: '1' };
  const res = await handleInstagramApi(env, () => {});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).items.length, 1);
  // 2回目はメモリのキャッシュから返し、API を呼ばない
  calls = [];
  await handleInstagramApi(env, () => {});
  assert.equal(calls.length, 0);
});
