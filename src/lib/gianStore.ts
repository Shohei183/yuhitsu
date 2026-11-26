"use client";

// ─────────────────────────────────────────────────────────────
// 議案の状態ストア（上程フロー・本番: Supabase）
//
//  gians(doc jsonb) / gian_snapshots(doc jsonb) / replacement_requests
//  を起動時に読み込み、GianStore へ組み立てる。
//  変更は cache を楽観更新（同期）＋ 非同期で Supabase へ書き込み。
// ─────────────────────────────────────────────────────────────

import { Gian, GianKind } from "./mockData";
import { getGianTemplate } from "./templateStore";
import { formatJaDate } from "./format";
import { lomName } from "./settingsStore";
import { clearRed } from "./richText";
import {
  findCommittee,
  addGianToCommittee,
  removeGianFromCommittee,
  syncCommitteeGians,
} from "./yearStore";
import { markHydrateFailure, db, fire } from "./backend/client";
import { reportIfLockRejected } from "./editLockStore";
import { dbErrorResult, hasPendingSaves, queueSave } from "./backend/saveQueue";

export const AUTOSAVE_LIMIT = 5;

export type SnapshotKind = "submission" | "autosave";

export interface Snapshot {
  id: string;
  takenAt: string;
  kind: SnapshotKind;
  reason: string;
  gian: Gian;
}

export type ReplacementStatus = "pending" | "approved" | "rejected";

export interface ReplacementRequest {
  id: string;
  requestedAt: string;
  note: string;
  status: ReplacementStatus;
  decidedAt: string | null;
}

export interface GianEntry {
  gian: Gian;
  snapshots: Snapshot[];
  requests: ReplacementRequest[];
}

export type GianStore = Record<string, GianEntry>;

function clone<T>(v: T): T {
  return typeof structuredClone === "function"
    ? structuredClone(v)
    : (JSON.parse(JSON.stringify(v)) as T);
}

let seq = 0;
function newId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

// ── キャッシュ ──
let cache: GianStore = {};
let hydrated = false;
/** deleteGian 済みの id。永続化・再ハイドレートで復活させないためのガード */
const deletedGianIds = new Set<string>();
const EMPTY: GianStore = {};
const listeners = new Set<() => void>();

export function isHydrated(): boolean {
  return hydrated;
}
function notify() {
  listeners.forEach((fn) => fn());
}
export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function yearIdOf(gian: Gian): string | null {
  if (gian.yearId) return gian.yearId;
  const c = gian.committeeId ? findCommittee(gian.committeeId) : undefined;
  return c?.year.id ?? null;
}

// ── ハイドレーション ──
export async function hydrate(): Promise<void> {
  // スナップショット（履歴）は容量が大きいので起動時には読まず、
  // 議案の履歴を開くときに loadSnapshots() でその議案の分だけ取得する。
  const [gians, reqs] = await Promise.all([
    db().from("gians").select("*"),
    db().from("replacement_requests").select("*"),
  ]);
  if (gians.error || reqs.error) {
    markHydrateFailure();
    console.error(
      "[gianStore] hydrate 失敗:",
      gians.error?.message || reqs.error?.message
    );
    return;
  }

  const next: GianStore = {};
  for (const r of (gians.data ?? []) as GianRow[]) {
    if (deletedGianIds.has(r.id)) continue; // 削除処理中の議案は取り込まない
    next[r.id] = { gian: normalizeGian(r), snapshots: [], requests: [] };
  }
  for (const q of (reqs.data ?? []) as ReqRow[]) {
    next[q.gian_id]?.requests.push({
      id: q.id,
      requestedAt: q.requested_at,
      note: q.note,
      status: q.status,
      decidedAt: q.decided_at,
    });
  }
  cache = next;
  snapshotsLoaded.clear();
  hydrated = true;
  notify();

  syncCommitteeGians(
    Object.values(next).map((e) => ({
      gianId: e.gian.id,
      committeeId: e.gian.committeeId ?? null,
    }))
  );
}

type GianRow = {
  id: string;
  fiscal_year_id: string;
  committee_id: string | null;
  kind: string;
  status: string;
  doc: Gian;
  updated_at: string;
};
/** スナップショットを取得済みの議案 id（未取得の議案の snapshots は一部だけのことがある） */
const snapshotsLoaded = new Set<string>();
const snapshotsInflight = new Map<string, Promise<void>>();

export function areSnapshotsLoaded(id: string): boolean {
  return snapshotsLoaded.has(id);
}

/** 1 議案のスナップショット履歴を DB から取得して、手元の分とマージする */
export function loadSnapshots(id: string): Promise<void> {
  if (snapshotsLoaded.has(id)) return Promise.resolve();
  const hit = snapshotsInflight.get(id);
  if (hit) return hit;
  const p = (async () => {
    const { data, error } = await db()
      .from("gian_snapshots")
      .select("*")
      .eq("gian_id", id);
    if (error) {
      console.error("[gianStore] snapshot 取得失敗:", error.message);
      return;
    }
    const e = cache[id];
    if (!e) return;
    const byId = new Map(e.snapshots.map((s) => [s.id, s]));
    for (const s of (data ?? []) as SnapRow[]) {
      if (!byId.has(s.id)) {
        byId.set(s.id, {
          id: s.id,
          takenAt: s.taken_at,
          kind: s.kind,
          reason: s.reason,
          gian: s.doc,
        });
      }
    }
    const merged = [...byId.values()].sort((a, b) =>
      a.takenAt.localeCompare(b.takenAt)
    );
    snapshotsLoaded.add(id);
    setEntry(id, { ...(cache[id] ?? e), snapshots: merged });
  })().finally(() => {
    snapshotsInflight.delete(id);
  });
  snapshotsInflight.set(id, p);
  return p;
}

type SnapRow = {
  id: string;
  gian_id: string;
  kind: SnapshotKind;
  reason: string;
  taken_at: string;
  doc: Gian;
};
type ReqRow = {
  id: string;
  gian_id: string;
  requested_at: string;
  note: string;
  status: ReplacementStatus;
  decided_at: string | null;
};

function normalizeGian(r: GianRow): Gian {
  return {
    ...r.doc,
    id: r.id,
    yearId: r.fiscal_year_id,
    committeeId: r.committee_id ?? r.doc.committeeId,
    kind: r.kind as GianKind,
    status: r.doc.status,
    updatedAt: r.updated_at ?? r.doc.updatedAt,
  };
}

// ── 読み取り ──
export function getStore(): GianStore {
  return cache;
}
export function getStoreDefault(): GianStore {
  return EMPTY;
}
export function getEntry(id: string): GianEntry | undefined {
  return cache[id];
}
export function getEntryDefault(): GianEntry | undefined {
  return undefined;
}

export function listSubmittedGians(): GianEntry[] {
  return Object.values(cache).filter(
    (e) => e.gian.status === "submitted" || e.gian.status === "locked"
  );
}

export function showsPriorFeedback(kind: GianKind): boolean {
  return kind === "協議" || kind === "決算協議" || kind === "基本方針";
}
/** 報告議案（報告事項）：審議対象資料なし・事業要綱なし・メディア依頼書なし */
export function isReport(kind: GianKind): boolean {
  return kind === "報告";
}
export function isKihon(kind: GianKind): boolean {
  return kind === "基本方針";
}

// ── 永続化ヘルパー ──
// 保存は文書ごとに1件ずつ順番に行い（保存キュー）、失敗したら自動でやり直す。
function persistGian(id: string): Promise<void> {
  return queueSave(`gian:${id}`, async () => {
    if (deletedGianIds.has(id)) return { kind: "ok" }; // 削除済みは書き戻さない
    const e = cache[id];
    if (!e) return { kind: "ok" };
    const yid = yearIdOf(e.gian);
    if (!yid) {
      console.error("[gianStore] 年度が特定できず保存できません:", id);
      return { kind: "fatal", message: "年度が特定できず保存できません" };
    }
    const { error } = await db().from("gians").upsert({
      id,
      fiscal_year_id: yid,
      committee_id: e.gian.committeeId ?? null,
      kind: e.gian.kind,
      status: e.gian.status,
      doc: e.gian,
      updated_at: new Date().toISOString(),
    });
    if (!error) return { kind: "ok" };
    if (reportIfLockRejected("gian", id, error)) return { kind: "rejected" };
    console.error("[gianStore] gian 保存失敗:", error.message);
    return dbErrorResult(error);
  });
}

/** 1件だけ DB から読み直す（編集開始の直前・書き込みを拒否されたとき。履歴・申請は据え置き） */
export async function reloadGian(id: string): Promise<void> {
  // 保存が終わっていない手元の変更は、読み直しで消さない
  if (hasPendingSaves(`gian:${id}`)) return;
  const { data, error } = await db().from("gians").select("*").eq("id", id).maybeSingle();
  if (error || !data || deletedGianIds.has(id)) return;
  if (hasPendingSaves(`gian:${id}`)) return;
  const gian = normalizeGian(data as GianRow);
  const entry = cache[id];
  // 変わっていなければ再描画しない（更新日時は無視）
  if (
    entry &&
    JSON.stringify({ ...entry.gian, updatedAt: "" }) ===
      JSON.stringify({ ...gian, updatedAt: "" })
  )
    return;
  setEntry(id, entry ? { ...entry, gian } : { gian, snapshots: [], requests: [] });
}

async function persistSnapshot(gianId: string, snap: Snapshot): Promise<void> {
  const { error } = await db().from("gian_snapshots").insert({
    id: snap.id,
    gian_id: gianId,
    kind: snap.kind,
    reason: snap.reason,
    taken_at: snap.takenAt,
    doc: snap.gian,
  });
  if (error) console.error("[gianStore] snapshot 保存失敗:", error.message);
}

async function pruneAutosaves(gianId: string): Promise<void> {
  // 履歴が未取得のまま「手元にある分だけ残す」と DB の古い履歴まで消してしまうので、
  // 先に全履歴を取得してから、新しい AUTOSAVE_LIMIT 件を残して古い下書きを消す。
  await loadSnapshots(gianId);
  const e = cache[gianId];
  if (!e || !snapshotsLoaded.has(gianId)) return;
  const autosaves = e.snapshots.filter((s) => s.kind === "autosave");
  if (autosaves.length <= AUTOSAVE_LIMIT) return;
  const stale = autosaves.slice(0, autosaves.length - AUTOSAVE_LIMIT);
  const staleIds = new Set(stale.map((s) => s.id));
  setEntry(gianId, {
    ...e,
    snapshots: e.snapshots.filter((s) => !staleIds.has(s.id)),
  });
  await db()
    .from("gian_snapshots")
    .delete()
    .in("id", [...staleIds]);
}

function setEntry(id: string, entry: GianEntry) {
  cache = { ...cache, [id]: entry };
  notify();
}

// ── 変更操作 ──

export function saveGian(id: string, gian: Gian): void {
  const entry = cache[id];
  if (!entry) return;
  setEntry(id, {
    ...entry,
    gian: {
      ...gian,
      yearId: entry.gian.yearId,
      committeeId: entry.gian.committeeId,
      updatedAt: new Date().toISOString(),
    },
  });
  void persistGian(id);
}

export function saveDraftSnapshot(id: string, reason: string): Snapshot | null {
  const entry = cache[id];
  if (!entry) return null;

  const snapshot: Snapshot = {
    id: newId("snap"),
    takenAt: new Date().toISOString(),
    kind: "autosave",
    reason,
    gian: clone(entry.gian),
  };
  const submissions = entry.snapshots.filter((s) => s.kind === "submission");
  const autosaves = [
    ...entry.snapshots.filter((s) => s.kind === "autosave"),
    snapshot,
  ].slice(-AUTOSAVE_LIMIT);
  const merged = [...submissions, ...autosaves].sort((a, b) =>
    a.takenAt.localeCompare(b.takenAt)
  );
  setEntry(id, { ...entry, snapshots: merged });
  void persistSnapshot(id, snapshot).then(() => pruneAutosaves(id));
  return snapshot;
}

export function submitGian(id: string): Snapshot | null {
  const entry = cache[id];
  if (!entry || entry.gian.status !== "editing") return null;
  const now = new Date().toISOString();
  const snapshot: Snapshot = {
    id: newId("snap"),
    takenAt: now,
    kind: "submission",
    reason: `会議へ上程〔${entry.gian.submissionMeeting}〕`,
    gian: clone({ ...entry.gian, status: "submitted" as const }),
  };
  setEntry(id, {
    ...entry,
    gian: { ...entry.gian, status: "submitted", submittedAt: now, updatedAt: now },
    snapshots: [...entry.snapshots, snapshot],
  });
  void persistGian(id).then(() => persistSnapshot(id, snapshot));
  return snapshot;
}

export function requestReplacement(id: string, note: string): void {
  const entry = cache[id];
  if (!entry) return;
  const req: ReplacementRequest = {
    id: newId("req"),
    requestedAt: new Date().toISOString(),
    note: note.trim(),
    status: "pending",
    decidedAt: null,
  };
  setEntry(id, { ...entry, requests: [...entry.requests, req] });
  fire(
    db().from("replacement_requests").insert({
      id: req.id,
      gian_id: id,
      requested_at: req.requestedAt,
      note: req.note,
      status: req.status,
      decided_at: null,
    })
  );
}

export function decideReplacement(
  id: string,
  requestId: string,
  approve: boolean
): void {
  const entry = cache[id];
  if (!entry) return;
  const now = new Date().toISOString();
  const special = entry.gian.specialEdit;
  let gian = approve
    ? { ...entry.gian, status: "editing" as const, updatedAt: now }
    : entry.gian;
  if (special) {
    // 配信済み議案の特別修正：承認なら「修正中」へ、却下なら申請を取り下げる（配信確定のまま）
    if (approve) {
      gian = { ...gian, specialEdit: { ...special, state: "editing" } };
    } else {
      const { specialEdit: _drop, ...rest } = gian;
      void _drop;
      gian = rest;
    }
  }
  setEntry(id, {
    ...entry,
    gian,
    requests: entry.requests.map((r) =>
      r.id === requestId
        ? { ...r, status: approve ? "approved" : "rejected", decidedAt: now }
        : r
    ),
  });
  fire(
    db()
      .from("replacement_requests")
      .update({
        status: approve ? "approved" : "rejected",
        decided_at: now,
      })
      .eq("id", requestId)
  );
  if (approve || special) void persistGian(id);
}

/**
 * 配信済み（配信確定）の議案の特別修正を申請する。承認（decideReplacement）されると、
 * 議案が編集できるようになる。申請は差し替え申請と同じ通知に出る。
 */
export function requestSpecialEdit(id: string, distId: string, reason: string): void {
  const entry = cache[id];
  if (!entry || entry.gian.status !== "locked" || entry.gian.specialEdit) return;
  const note = `【配信済みの特別修正】${reason.trim() || "（理由未記入）"}`;
  const req: ReplacementRequest = {
    id: newId("req"),
    requestedAt: new Date().toISOString(),
    note,
    status: "pending",
    decidedAt: null,
  };
  setEntry(id, {
    ...entry,
    gian: {
      ...entry.gian,
      specialEdit: { distId, state: "requested", reason: reason.trim() },
    },
    requests: [...entry.requests, req],
  });
  void persistGian(id);
  fire(
    db().from("replacement_requests").insert({
      id: req.id,
      gian_id: id,
      requested_at: req.requestedAt,
      note: req.note,
      status: req.status,
      decided_at: null,
    })
  );
}

/** 承認の権限がある人が、申請なしで、すぐに特別修正を始める */
export function startSpecialEdit(id: string, distId: string): boolean {
  const entry = cache[id];
  if (!entry || entry.gian.status !== "locked" || entry.gian.specialEdit) return false;
  setEntry(id, {
    ...entry,
    gian: {
      ...entry.gian,
      status: "editing",
      specialEdit: { distId, state: "editing" },
      updatedAt: new Date().toISOString(),
    },
  });
  void persistGian(id);
  return true;
}

export function lockGian(id: string): void {
  const entry = cache[id];
  if (!entry || entry.gian.status === "editing") return;
  const snapshot: Snapshot = {
    id: newId("snap"),
    takenAt: new Date().toISOString(),
    kind: "submission",
    reason: "配信確定",
    gian: clone({ ...entry.gian, status: "locked" as const }),
  };
  setEntry(id, {
    ...entry,
    gian: { ...entry.gian, status: "locked", updatedAt: snapshot.takenAt },
    snapshots: [...entry.snapshots, snapshot],
  });
  void persistGian(id).then(() => persistSnapshot(id, snapshot));
}

const KIND_TYPE: Record<GianKind, string> = {
  協議: "協議事項",
  審議: "審議事項",
  決算協議: "協議事項",
  決算審議: "審議事項",
  報告: "報告事項",
  基本方針: "基本方針",
};

export function createGian(opts: {
  yearId: string;
  committee: string;
  committeeId: string;
  kind: GianKind;
}): string {
  const id = newId("gian");
  const tpl = getGianTemplate(opts.yearId, opts.kind);
  const today = formatJaDate(new Date());

  const gian: Gian = {
    id,
    committee: opts.committee,
    committeeId: opts.committeeId,
    yearId: opts.yearId,
    kind: opts.kind,
    status: "editing",
    lomName: lomName(),
    submissionMeeting: "",
    topic:
      opts.kind === "基本方針" ? "（新規）事業計画（案）" : `（新規）${opts.kind}議案`,
    proposalType: KIND_TYPE[opts.kind],
    proposalDate: "",
    proposerRole: `${opts.committee}　委員長`,
    proposerName: "",
    author: "",
    createdAt: today,
    courtesyLetter: "",
    mediaRequest: "",
    submissionSchedule: [],
    vpConfirmDate: "",
    confirmerRole: "",
    confirmerName: "",
    priorFeedback: [],
    outline: tpl.outline.map((it, i) => ({ no: i + 1, label: it.label, body: "" })),
    overview: tpl.overview.map((it, i) => ({ no: i + 1, label: it.label, body: "" })),
    implementationSchedule: [{ id: newId("sch"), date: "", content: "" }],
    reviewResources: [],
    referenceResources: [],
  };

  if (opts.kind === "基本方針") {
    gian.assignedLeads = [{ id: newId("al"), role: "担当副理事長", name: "" }];
    gian.assignedMembers = [{ id: newId("am"), role: "事務局長", name: "" }];
    gian.committeeBudget = {
      income: [{ id: newId("bi"), label: "", amount: "" }],
      expense: [{ id: newId("be"), label: "", amount: "" }],
    };
  }

  setEntry(id, { gian, snapshots: [], requests: [] });
  addGianToCommittee(opts.committeeId, id);
  void persistGian(id);
  return id;
}

export function duplicateGian(
  sourceId: string,
  targetKind?: GianKind
): string | null {
  const src = cache[sourceId]?.gian;
  if (!src) return null;

  const id = newId("gian");
  const kind = targetKind ?? src.kind;
  const kindChanged = kind !== src.kind;

  // 赤文字・赤リンクは複製時にすべて黒へ戻す
  const copy: Gian = {
    ...clearRed(clone(src)),
    id,
    kind,
    status: "editing",
    proposalType: KIND_TYPE[kind],
    topic: kindChanged
      ? src.topic.replace(/（.*?）$/, "") + `（${kind}）`
      : `${src.topic}（複製）`,
    priorFeedback: showsPriorFeedback(kind)
      ? clearRed(clone(src.priorFeedback))
      : [],
    createdAt: formatJaDate(new Date()),
  };

  setEntry(id, { gian: copy, snapshots: [], requests: [] });
  if (copy.committeeId) addGianToCommittee(copy.committeeId, id);
  void persistGian(id);
  return id;
}

export function deleteGian(id: string): boolean {
  const entry = cache[id];
  if (!entry || entry.gian.status !== "editing") return false;
  const committeeId = entry.gian.committeeId;
  deletedGianIds.add(id);
  const next = { ...cache };
  delete next[id];
  cache = next;
  notify();
  if (committeeId) removeGianFromCommittee(committeeId, id);
  fire(db().from("gians").delete().eq("id", id));
  return true;
}
