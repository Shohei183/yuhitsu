// 毎日1回の定期実行（wrangler.jsonc の triggers）
//   1. Supabase に1回アクセスする（無料プランの「利用がないと一時停止」を避ける）
//   2. その週（月曜始まり）の控えがまだ無ければ、データベースの全テーブルを
//      R2 の backups/年-月-日/ に保存し、新しい4回分だけを残す
//      （失敗した場合は manifest.json が残らないので、翌日にもう一度実行される）
// 資料ファイル（PDF など）は対象外。パスワードは Supabase から取り出せないので含まれない。

const PAGE = 1000;
const USERS_PAGE = 200;
const KEEP = 4;
// 控えのフォルダ（以前の月単位の backups/年-月/ も含む）。これ以外は削除しない
const BACKUP_KEY = /^backups\/(\d{4}-\d{2}(?:-\d{2})?)\//;

async function listBackupKeys(bucket) {
  const keys = [];
  let cursor;
  do {
    const res = await bucket.list({ prefix: "backups/", cursor });
    keys.push(...res.objects.map((o) => o.key).filter((k) => BACKUP_KEY.test(k)));
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return keys;
}

/** 揃っている控え（manifest.json があるもの）の日付。新しい順 */
function completed(keys) {
  return keys
    .filter((k) => k.endsWith("/manifest.json"))
    .map((k) => k.match(BACKUP_KEY)[1])
    .sort()
    .reverse();
}

export async function runScheduled(env, now = new Date()) {
  const base = new URL(env.NEXT_PUBLIC_SUPABASE_URL.trim()).origin;
  const key = env.SUPABASE_SERVICE_ROLE_KEY.trim();

  const get = async (path, headers) => {
    const res = await fetch(base + path, {
      headers: { apikey: key, authorization: `Bearer ${key}`, ...headers },
    });
    if (!res.ok) throw new Error(`Supabase ${res.status}: ${path}`);
    return res;
  };

  await (await get("/rest/v1/fiscal_years?select=id&limit=1")).arrayBuffer();

  // 日付は日本時間
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);
  const today = jst.toISOString().slice(0, 10);
  const sinceMonday = (jst.getUTCDay() + 6) % 7;
  const monday = new Date(jst.getTime() - sinceMonday * 86400 * 1000).toISOString().slice(0, 10);
  if (completed(await listBackupKeys(env.BACKUP_BUCKET)).some((d) => d >= monday)) {
    return { skipped: true };
  }
  const dir = `backups/${today}/`;

  // テーブルの一覧は API の定義から取る（テーブルが増えても漏れない）
  const spec = await (await get("/rest/v1/")).json();
  const tables = {};

  for (const [name, def] of Object.entries(spec.definitions ?? {})) {
    const pk = Object.entries(def.properties ?? {})
      .filter(([, p]) => p.description?.includes("<pk/>"))
      .map(([column]) => `${column}.asc`);
    const order = pk.length ? `&order=${pk.join(",")}` : "";

    let offset = 0;
    let total = 0;
    let files = 0;
    do {
      const res = await get(`/rest/v1/${name}?select=*${order}&limit=${PAGE}&offset=${offset}`, {
        prefer: "count=exact",
      });
      // content-range は "0-999/1781"（空のテーブルは "*/0"）
      const [range, count] = (res.headers.get("content-range") ?? "").split("/");
      total = Number(count);
      if (!Number.isInteger(total)) throw new Error(`件数が分かりません: ${name}`);
      // 中身は読み解かず、そのまま保存する（処理時間の上限対策）
      await env.BACKUP_BUCKET.put(`${dir}${name}.${++files}.json`, await res.arrayBuffer());
      if (range === "*") break;
      offset = Number(range.split("-")[1]) + 1;
    } while (offset < total);

    tables[name] = { rows: total, files };
  }

  if (!Object.keys(tables).length) throw new Error("テーブルの一覧を取得できませんでした");

  const users = [];
  for (let page = 1; ; page++) {
    const body = await (await get(`/auth/v1/admin/users?page=${page}&per_page=${USERS_PAGE}`)).json();
    users.push(...body.users);
    if (body.users.length < USERS_PAGE) break;
  }
  await env.BACKUP_BUCKET.put(`${dir}auth_users.json`, JSON.stringify(users));

  // 最後に書く。これがあれば、この回の控えは揃っている
  const manifest = { date: today, createdAt: now.toISOString(), tables, users: users.length };
  await env.BACKUP_BUCKET.put(`${dir}manifest.json`, JSON.stringify(manifest, null, 2));

  // 保存できたあとで、古い控え（と途中で失敗した残り）を消す
  const keys = await listBackupKeys(env.BACKUP_BUCKET);
  const keep = new Set(completed(keys).slice(0, KEEP));
  const old = keys.filter((k) => !keep.has(k.match(BACKUP_KEY)[1]));
  for (let i = 0; i < old.length; i += 1000) await env.BACKUP_BUCKET.delete(old.slice(i, i + 1000));

  return manifest;
}
