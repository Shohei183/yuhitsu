// 毎日1回の定期実行（wrangler.jsonc の triggers）
//   1. Supabase に1回アクセスする（無料プランの「利用がないと一時停止」を避ける）
//   2. その月の控えがまだ無ければ、データベースの全テーブルを R2 の backups/年-月/ に保存する
//      （失敗した場合は manifest.json が残らないので、翌日にもう一度実行される）
// 資料ファイル（PDF など）は対象外。パスワードは Supabase から取り出せないので含まれない。

const PAGE = 1000;
const USERS_PAGE = 200;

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
  const today = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const dir = `backups/${today.slice(0, 7)}/`;
  if (await env.BACKUP_BUCKET.head(`${dir}manifest.json`)) return { skipped: true };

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

  // 最後に書く。これがあれば、その月の控えは揃っている
  const manifest = { date: today, createdAt: now.toISOString(), tables, users: users.length };
  await env.BACKUP_BUCKET.put(`${dir}manifest.json`, JSON.stringify(manifest, null, 2));
  return manifest;
}
