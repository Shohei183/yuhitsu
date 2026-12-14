"use client";

import Link from "next/link";
import { useGianStore } from "@/lib/useGianStore";
import { useDistributionStore } from "@/lib/useDistributionStore";
import { useActiveView, useActiveYear } from "@/lib/useOrg";
import { setPeriod } from "@/lib/activeViewStore";
import { PERIOD_LABEL, Period } from "@/lib/yearStore";
import { Gian, STATUS_LABEL } from "@/lib/mockData";
import { gianMetaLine } from "@/lib/gianMeta";
import type { GianEntry } from "@/lib/gianStore";
import { formatJaDateTime } from "@/lib/format";
import styles from "./JoteiFiles.module.css";

const PERIODS: Period[] = ["planned", "live"];

interface FolderGian {
  gian: Gian;
  /** 配信データに収録された議案ならその配信データ（確定時点のコピーを開く） */
  distId: string | null;
  /** 収録されていなくても、そのフォルダ（会議）の配信データ（コメント用に引き継ぐ） */
  folderDistId: string | null;
}
interface Folder {
  key: string;
  title: string;
  /** 最初から開いておく */
  open?: boolean;
  /** 配信確定済みの会議なら、その最新版 */
  dist: {
    id: string;
    version: number;
    finalizedAt: string;
    board: string;
  } | null;
  byCommittee: { committee: string; items: FolderGian[] }[];
  count: number;
}

function kindLabel(g: Gian): string {
  return g.kind === "基本方針" ? "基本方針" : `${g.kind}議案`;
}
function sortKey(g: Gian): string {
  return g.submittedAt ?? g.updatedAt ?? "";
}

/** 上程した日時（submittedAt。古い議案も DB 側で補完済み）。 */
function submittedAtOf(e: GianEntry): string | null {
  return e.gian.submittedAt ?? null;
}

/** 会議名の表記ゆれ（全角数字・空白・「定例」の有無）をそろえたキー */
function meetingNameKey(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, "").replace(/定例/g, "");
}

/** 会議の並び順：回・月の小さい順。同じ月は、三役会 → 理事会 */
function meetingOrder(name: string): number {
  const n = name.normalize("NFKC");
  const no = Number(n.match(/(\d+)\s*月/)?.[1] ?? n.match(/第\s*(\d+)\s*回/)?.[1] ?? 99);
  return no * 10 + (n.includes("三役") ? 0 : n.includes("理事") ? 1 : 2);
}

/**
 * 上程ファイル：会議（配信）ごとのフォルダに、各委員会から上程された議案を委員会別に集約する。
 *  - 前回の配信以降に上程された議案 → 「上程中」フォルダ（次の配信待ち）
 *  - 配信確定すると、その会議のフォルダとして確定し、新しい「上程中」フォルダが始まる
 * 予定者期間のフォルダは、上程日時と配信確定日時から自動で決まる（手作業の振り分けは不要）。
 *
 * 本年度は、配信確定の前から、議案の「上程先の会議名」ごとのフォルダに分ける。
 * 予定者期間の議案（会議名に「予定者」が付くもの・予定者期間に配信されたもの）は入れない。
 */
export default function JoteiFiles() {
  const year = useActiveYear();
  const { period } = useActiveView();
  const gianStore = useGianStore();
  const distStore = useDistributionStore();

  const yearId = year?.id ?? "";

  // この年度・期間の配信を会議ごとにまとめ、確定の古い順に並べる
  const dists = Object.values(distStore).filter(
    (p) => p.yearId === yearId && p.period === period
  );
  const meetingMap = new Map<
    string,
    { key: string; board: string; occurrence: string; versions: typeof dists }
  >();
  for (const d of dists) {
    const key = `${d.board}／${d.occurrence}`;
    if (!meetingMap.has(key)) {
      meetingMap.set(key, {
        key,
        board: d.board,
        occurrence: d.occurrence,
        versions: [],
      });
    }
    meetingMap.get(key)!.versions.push(d);
  }
  const meetings = [...meetingMap.values()].map((m) => {
    const sorted = [...m.versions].sort(
      (a, b) =>
        b.version - a.version || b.finalizedAt.localeCompare(a.finalizedAt)
    );
    const endAt = m.versions.reduce(
      (mx, p) => (p.finalizedAt > mx ? p.finalizedAt : mx),
      ""
    );
    const ids = new Set(m.versions.flatMap((p) => p.gianIds));
    return { ...m, versions: sorted, latest: sorted[0], endAt, ids };
  });
  meetings.sort((a, b) => a.endAt.localeCompare(b.endAt)); // 古い順

  // ── 予定者期間の議案か、本年度の議案か ──
  const idsOf = (p: Period) =>
    new Set(
      Object.values(distStore)
        .filter((d) => d.yearId === yearId && d.period === p)
        .flatMap((d) => d.gianIds)
    );
  const plannedIds = idsOf("planned");
  const liveIds = idsOf("live");
  const plannedEnd = Object.values(distStore)
    .filter((d) => d.yearId === yearId && d.period === "planned")
    .reduce((mx, d) => (d.finalizedAt > mx ? d.finalizedAt : mx), "");
  const isPlanned = (e: GianEntry): boolean => {
    const g = e.gian;
    if (liveIds.has(g.id)) return false;
    const name = (g.submissionMeeting ?? "").normalize("NFKC");
    if (name.includes("予定者")) return true;
    if (/\d+\s*月度/.test(name)) return false;
    if (plannedIds.has(g.id)) return true;
    if (name.trim()) return false;
    const at = submittedAtOf(e);
    return !!at && at <= plannedEnd;
  };

  // 議案を各フォルダへ振り分け
  const buckets = new Map<string, FolderGian[]>(); // meeting.key or "__current"
  const put = (key: string, fg: FolderGian) => {
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(fg);
  };
  /** 本年度：まだ配信データのない会議の、フォルダ名（key → 表示名） */
  const liveNames = new Map<string, string>();
  const lastEnd = meetings.length ? meetings[meetings.length - 1].endAt : "";
  for (const e of Object.values(gianStore)) {
    const g = e.gian;
    // 上程前は出さない（配信済みの議案の特別修正中は、そのまま出す）
    if (g.yearId !== yearId || (g.status === "editing" && !g.specialEdit)) continue;

    // 次第から直接リンクされて配信データに収録された議案
    const inMeeting = meetings.find((m) => m.ids.has(g.id));
    if (inMeeting) {
      put(inMeeting.key, {
        gian: g,
        distId: inMeeting.latest.id,
        folderDistId: inMeeting.latest.id,
      });
      continue;
    }

    if (period === "live") {
      if (isPlanned(e)) continue; // 予定者期間の議案は、本年度に入れない
      const name = (g.submissionMeeting ?? "").trim();
      const key = meetingNameKey(name);
      // 同じ会議の配信データがあれば、そのフォルダへ
      const m = meetings.find((x) =>
        [x.occurrence, `${x.occurrence}${x.board}`].some(
          (n) => !!key && meetingNameKey(n) === key
        )
      );
      if (m) {
        put(m.key, { gian: g, distId: null, folderDistId: m.latest.id });
      } else {
        const folderKey = `name:${key}`;
        if (!liveNames.has(folderKey)) liveNames.set(folderKey, name || "会議名が未入力");
        put(folderKey, { gian: g, distId: null, folderDistId: null });
      }
      continue;
    }

    // 予定者期間。本年度の議案は入れない
    if (!isPlanned(e)) continue;
    // 収録されていない議案（議案内のリンク先など）も、上程した時期の会議フォルダへ。
    // 前回の配信以降に上程されたものだけが「上程中」に残る。
    const at = submittedAtOf(e);
    if (!at || at > lastEnd) {
      put("__current", { gian: g, distId: null, folderDistId: null });
      continue;
    }
    let prevEnd = "";
    let placed = false;
    for (const m of meetings) {
      if (at > prevEnd && at <= m.endAt) {
        put(m.key, { gian: g, distId: null, folderDistId: m.latest.id });
        placed = true;
        break;
      }
      prevEnd = m.endAt;
    }
    if (!placed) {
      put("__current", { gian: g, distId: null, folderDistId: null });
    }
  }

  const toFolder = (
    key: string,
    title: string,
    dist: Folder["dist"]
  ): Folder => {
    const items = buckets.get(key) ?? [];
    const byC = new Map<string, FolderGian[]>();
    for (const it of items) {
      const c = it.gian.committee || "（委員会未設定）";
      if (!byC.has(c)) byC.set(c, []);
      byC.get(c)!.push(it);
    }
    const byCommittee = [...byC.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], "ja"))
      .map(([committee, its]) => ({
        committee,
        items: its.sort((x, y) =>
          sortKey(y.gian).localeCompare(sortKey(x.gian))
        ),
      }));
    return { key, title, dist, byCommittee, count: items.length };
  };

  const distFolder = (m: (typeof meetings)[number]) =>
    toFolder(m.key, m.occurrence, {
      id: m.latest.id,
      version: m.latest.version,
      finalizedAt: m.latest.finalizedAt,
      board: m.board,
    });

  // 予定者期間：「上程中」＋確定した会議（新しい順）。本年度：会議の順
  const folders: Folder[] =
    period === "live"
      ? [
          ...meetings.map((m) => ({
            order: meetingOrder(`${m.occurrence}${m.board}`),
            folder: distFolder(m),
          })),
          ...[...liveNames].map(([key, name]) => ({
            order: meetingOrder(name),
            folder: { ...toFolder(key, name, null), open: true },
          })),
        ]
          .sort(
            (a, b) =>
              a.order - b.order || a.folder.title.localeCompare(b.folder.title, "ja")
          )
          .map((x) => x.folder)
      : [
          { ...toFolder("__current", "上程中（次の配信待ち）", null), open: true },
          ...[...meetings].reverse().map(distFolder),
        ];

  const renderCommittees = (f: Folder) =>
    f.byCommittee.length === 0 ? (
      <p className={styles.empty}>この期間に上程された議案はありません。</p>
    ) : (
      <div className={styles.committees}>
        {f.byCommittee.map((c) => (
          <div key={c.committee} className={styles.committee}>
            <div className={styles.committeeName}>
              📁 {c.committee}
              <span className={styles.count}>{c.items.length}件</span>
            </div>
            <ul className={styles.gianList}>
              {c.items.map(({ gian, distId, folderDistId }) => (
                <li key={gian.id} className={styles.gianRow}>
                  <span className={styles.kind}>{kindLabel(gian)}</span>
                  <span className={styles.gianMain}>
                    <Link prefetch={false}
                      href={
                        distId
                          ? `/haishin/${distId}/gian/${gian.id}`
                          : `/gian/${gian.id}/view${
                              folderDistId ? `?dist=${folderDistId}` : ""
                            }`
                      }
                      className={styles.gianLink}
                    >
                      {gian.topic}
                    </Link>
                    <span className={styles.gianSub}>{gianMetaLine(gian)}</span>
                  </span>
                  <span
                    className={`${styles.state} ${
                      distId ? styles.stateDone : ""
                    }`}
                  >
                    {distId
                      ? "配信済み"
                      : f.dist
                        ? "上程済み"
                        : STATUS_LABEL[gian.status]}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );

  return (
    <main className={styles.wrap}>
      <div className={styles.head}>
        <div className={styles.crumb}>{year?.label} ／ 上程ファイル</div>
        <h1 className={styles.title}>上程ファイル</h1>
        <p className={styles.note}>
          各委員会から上程された議案が、会議ごとのフォルダに委員会別でまとまります。
          <br />
          {period === "live" ? (
            <>
              本年度は、上程した時点で、議案の「上程先の会議名」ごとのフォルダに入ります。
              予定者期間の議案は表示しません。
            </>
          ) : (
            <>
              上程 → 「上程中」フォルダに委員会ごとに並ぶ → 配信確定 →
              その会議のフォルダとして確定し、新しい「上程中」フォルダが始まります。
              配信すると、次第から直接リンクされた議案だけでなく、その時点で上程されていたすべての議案（議案内リンクの参照先を含む）が会議フォルダへ移ります。
            </>
          )}
        </p>
        <div className={styles.tabs}>
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              className={p === period ? styles.tabOn : styles.tab}
              onClick={() => setPeriod(p)}
            >
              {PERIOD_LABEL[p]}
            </button>
          ))}
        </div>
        <Link prefetch={false} href="/" className={styles.back}>
          ← トップへ
        </Link>
      </div>

      {folders.length === 0 && (
        <p className={styles.empty}>本年度の上程議案は、まだありません。</p>
      )}
      {folders.map((f) => (
        <details key={f.key} className={styles.folder} open={f.open}>
          <summary className={styles.folderHead}>
            <span className={styles.folderIcon}>{f.open ? "📂" : "📁"}</span>
            <span className={styles.folderTitle}>{f.title}</span>
            <span className={styles.folderMeta}>
              {f.dist &&
                `${f.dist.board}　最新 v${f.dist.version}（${formatJaDateTime(f.dist.finalizedAt)}）`}
            </span>
            <span className={styles.count}>{f.count}件</span>
          </summary>
          <div className={styles.folderBody}>
            {f.dist && (
              <Link prefetch={false} href={`/haishin/${f.dist.id}`} className={styles.distLink}>
                この会議の配信データを開く →
              </Link>
            )}
            {renderCommittees(f)}
          </div>
        </details>
      ))}
    </main>
  );
}
