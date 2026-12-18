// Cloudflare Worker の入口。画面と API は OpenNext の生成物にそのまま任せ、
// 定期実行（scheduled）だけを足す。.open-next は `opennextjs-cloudflare build` で作られる。
import app from "../.open-next/worker.js";
import { runScheduled } from "./backup.mjs";

export * from "../.open-next/worker.js";

export default {
  fetch: app.fetch,
  async scheduled(_event, env) {
    const result = await runScheduled(env);
    console.log("[scheduled]", JSON.stringify(result));
  },
};
