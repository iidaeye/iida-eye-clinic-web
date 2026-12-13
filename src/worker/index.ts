/**
 * Cloudflare Worker のエントリ。
 * サイト本体は今まで通り dist/ の静的アセットをそのまま配信する。
 * Worker が処理するのは /api/* (wrangler.jsonc の run_worker_first) と定期実行 (cron) だけ。
 */
import { handleInstagramApi, updateFeed, type InstagramEnv } from './instagram';

interface Env extends InstagramEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

export default {
  async fetch(request: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/instagram' && request.method === 'GET') {
      return handleInstagramApi(env, (p) => ctx.waitUntil(p));
    }
    return env.ASSETS.fetch(request);
  },

  // 1時間ごと (wrangler.jsonc の triggers.crons)。投稿の取得と、必要ならトークンの延長
  async scheduled(_event: unknown, env: Env, ctx: Ctx): Promise<void> {
    ctx.waitUntil(
      updateFeed(env).then(
        (feed) => console.log(`instagram: ${feed.items.length} posts cached`),
        (e) => console.error(String(e)),
      ),
    );
  },
};
