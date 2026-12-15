import { NextResponse } from "next/server";
import { requireUser, hasCapability, getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { copyObject, deleteObject, buildKey, r2Configured } from "@/lib/r2";

export const runtime = "nodejs";

/**
 * POST /api/distributions/special-edit
 * body: { gianId, distId, action: "apply" | "cancel" }
 *
 * 配信済み（配信データに収録済み）の議案の「特別修正」を終える。
 *  - apply  … 直した議案（と資料）で、配信データの中の議案を、その場で置き換える（新しいバージョンは作らない）
 *  - cancel … 修正を取りやめる。議案（と資料）を、配信データの内容に戻す
 *
 * 配信データへの書き込みは、ふつうは「配信確定」の権限が必要。ここでは、
 *  ・配信確定の権限がある人、または
 *  ・議案の編集権限があり、その議案が「この配信データの特別修正を承認済み」の人
 * に限って、サーバー側で実行する。
 */

type FileRow = {
  id: string;
  scope: string;
  owner_id: string;
  gian_id: string | null;
  category: string | null;
  name: string;
  size: number;
  mime: string;
  r2_key: string;
};

type GianDoc = {
  status?: string;
  kind?: string;
  specialEdit?: { distId: string; state: string };
  priorFeedback?: unknown[];
  [k: string]: unknown;
};

type DistDoc = {
  gians: Array<GianDoc & { id: string }>;
  gianFiles: Record<
    string,
    { review: Array<Record<string, unknown>>; reference: Array<Record<string, unknown>> }
  >;
  [k: string]: unknown;
};

export async function POST(req: Request) {
  const auth = await requireUser(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  if (!r2Configured()) {
    return NextResponse.json({ error: "R2 未設定" }, { status: 503 });
  }

  let body: { gianId?: string; distId?: string; action?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "不正なリクエスト" }, { status: 400 });
  }
  const { gianId, distId, action } = body;
  if (!gianId || !distId || (action !== "apply" && action !== "cancel")) {
    return NextResponse.json({ error: "パラメータ不足" }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data: gRow, error: gErr } = await admin
    .from("gians")
    .select("id,fiscal_year_id,committee_id,kind,status,doc")
    .eq("id", gianId)
    .maybeSingle();
  const { data: dRow, error: dErr } = await admin
    .from("distributions")
    .select("id,doc")
    .eq("id", distId)
    .maybeSingle();
  if (gErr || dErr) {
    return NextResponse.json({ error: "データの取得に失敗しました" }, { status: 500 });
  }
  if (!gRow || !dRow) {
    return NextResponse.json({ error: "議案または配信データが見つかりません" }, { status: 404 });
  }

  const liveDoc = gRow.doc as GianDoc;
  const distDoc = dRow.doc as DistDoc;
  const frozenIdx = (distDoc.gians ?? []).findIndex((g) => g.id === gianId);
  if (frozenIdx < 0) {
    return NextResponse.json({ error: "この配信データにこの議案は収録されていません" }, { status: 400 });
  }

  const approved =
    liveDoc.specialEdit?.distId === distId && liveDoc.specialEdit?.state === "editing";
  const allowed =
    (await hasCapability(auth.userId, "finalizeDistribution")) ||
    (approved && (await hasCapability(auth.userId, "editGian")));
  if (!allowed) {
    return NextResponse.json({ error: "権限がありません" }, { status: 403 });
  }
  if (!approved) {
    return NextResponse.json(
      { error: "この議案は、この配信データの特別修正中ではありません" },
      { status: 400 }
    );
  }

  const listFiles = async (scope: string, ownerId: string, gianFilter?: string) => {
    let q = admin.from("file_objects").select("*").eq("scope", scope).eq("owner_id", ownerId);
    if (gianFilter) q = q.eq("gian_id", gianFilter);
    const { data, error } = await q;
    if (error) throw new Error("資料の取得に失敗しました");
    return (data ?? []) as FileRow[];
  };

  /** 資料を R2 内で複製して、新しい持ち主に付ける（途中で失敗したら、作ったぶんを消す） */
  const copyAll = async (
    sources: FileRow[],
    destScope: "gian" | "dist",
    destOwnerId: string
  ): Promise<FileRow[]> => {
    const made: FileRow[] = [];
    try {
      for (const src of sources) {
        const newId = `f-${crypto.randomUUID()}`;
        const newKey = buildKey(destScope, destOwnerId, newId, src.name);
        await copyObject(src.r2_key, newKey);
        made.push({
          id: newId,
          scope: destScope,
          owner_id: destOwnerId,
          gian_id: gianId,
          category: src.category,
          name: src.name,
          size: src.size,
          mime: src.mime,
          r2_key: newKey,
        });
      }
      // 登録はまとめて1回（サーバーからの呼び出し回数の上限があるため）
      if (made.length) {
        const { error } = await admin.from("file_objects").insert(made);
        if (error) throw new Error("資料の登録に失敗しました");
      }
    } catch (e) {
      for (const r of made) await deleteObject(r.r2_key).catch(() => {});
      throw e;
    }
    return made;
  };

  const removeAll = async (rows: FileRow[]) => {
    if (!rows.length) return;
    for (const r of rows) {
      await deleteObject(r.r2_key).catch(() => {}); // R2 側が既に無い場合は無視
    }
    await admin
      .from("file_objects")
      .delete()
      .in(
        "id",
        rows.map((r) => r.id)
      );
  };

  const now = new Date().toISOString();
  const { specialEdit: _drop, ...liveRest } = liveDoc;
  void _drop;

  try {
    if (action === "apply") {
      // 直した議案（凍結版）。基本方針は、配信データでは「前回までの流れ」を持たない
      const frozen: GianDoc & { id: string } = {
        ...liveRest,
        id: gianId,
        yearId: gRow.fiscal_year_id,
        committeeId: gRow.committee_id ?? undefined,
        kind: gRow.kind,
        status: "locked",
      };
      if (frozen.kind === "基本方針") frozen.priorFeedback = [];

      const liveFiles = await listFiles("gian", gianId);
      const oldDistFiles = await listFiles("dist", distId, gianId);
      const made = await copyAll(liveFiles, "dist", distId);

      const meta = (rows: FileRow[], category: string) =>
        rows
          .filter((r) => (r.category ?? "review") === category)
          .map((r) => ({
            id: r.id,
            gianId,
            category,
            name: r.name,
            size: r.size,
            type: r.mime,
            addedAt: now,
          }));

      const nextDist: DistDoc = {
        ...distDoc,
        gians: distDoc.gians.map((g, i) => (i === frozenIdx ? frozen : g)),
        gianFiles: {
          ...(distDoc.gianFiles ?? {}),
          [gianId]: { review: meta(made, "review"), reference: meta(made, "reference") },
        },
      };
      const { error: uErr } = await admin
        .from("distributions")
        .update({ doc: nextDist })
        .eq("id", distId);
      if (uErr) {
        await removeAll(made);
        return NextResponse.json({ error: "配信データの更新に失敗しました" }, { status: 500 });
      }
      await removeAll(oldDistFiles);

      // 元の議案は、配信確定の状態（編集ロック）に戻す
      await admin
        .from("gians")
        .update({
          status: "locked",
          doc: { ...liveRest, status: "locked", updatedAt: now },
          updated_at: now,
        })
        .eq("id", gianId);
      return NextResponse.json({ ok: true });
    }

    // cancel：配信データの内容に戻す
    const pkgGian = distDoc.gians[frozenIdx];
    const restored: GianDoc = {
      ...pkgGian,
      status: "locked",
      updatedAt: now,
      // 基本方針の「前回までの流れ」は、配信データには持たないので、今の議案のものを残す
      ...(pkgGian.kind === "基本方針" ? { priorFeedback: liveDoc.priorFeedback ?? [] } : {}),
    };
    delete restored.specialEdit;

    const pkgFiles = await listFiles("dist", distId, gianId);
    const oldLive = await listFiles("gian", gianId);
    await copyAll(pkgFiles, "gian", gianId);
    await removeAll(oldLive);

    await admin
      .from("gians")
      .update({ status: "locked", doc: restored, updated_at: now })
      .eq("id", gianId);
    return NextResponse.json({ ok: true });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "処理に失敗しました";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
