"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { requestSpecialEdit, startSpecialEdit } from "@/lib/gianStore";
import { useGianEntry } from "@/lib/useGianStore";
import { useCanIn } from "@/lib/useOrg";
import styles from "./GianView.module.css";

/**
 * 配信データの中の議案（凍結コピー）の「特別修正」の入口。
 *  - 承認の権限がある人：その場で始められる
 *  - 議案を編集できる人：理由を添えて申請（承認されると、議案を編集できるようになる）
 * 直し終えたら、議案の構築画面から「配信データに反映」で、配信データの中の議案が置き換わる。
 */
export default function SpecialEditBar({
  gianId,
  distId,
}: {
  gianId: string;
  distId: string;
}) {
  const router = useRouter();
  const entry = useGianEntry(gianId);
  const gian = entry?.gian;
  const can = useCanIn(gian?.yearId, gian?.committeeId);
  if (!gian) return null;

  const sp = gian.specialEdit;

  if (sp && sp.distId !== distId) {
    return <span className={styles.snapTag}>別の配信データの特別修正中</span>;
  }
  if (sp?.state === "requested") {
    return <span className={styles.snapTag}>特別修正を申請中（承認待ち）</span>;
  }
  if (sp?.state === "editing") {
    return (
      <>
        <span className={styles.snapTag}>特別修正中（直し終えるまで、この配信データは元のまま）</span>
        {can.editGian && (
          <Link prefetch={false} href={`/gian/${gianId}`} className={styles.navLink}>
            修正する →
          </Link>
        )}
      </>
    );
  }
  // 元の議案が配信確定のまま（ロック中）のときだけ始められる
  if (gian.status !== "locked") return null;

  if (can.approveReplacement && can.editGian) {
    return (
      <button
        type="button"
        className={styles.pdfBtn}
        title="配信済みの議案を、新しいバージョンを作らずに、その場で直します"
        onClick={() => {
          if (
            !confirm(
              "配信済みの議案を、特別に修正します。\n\n議案の編集画面で直し、「配信データに反映」を押すと、この配信データの中の議案が置き換わります（新しいバージョンは作りません）。\n直し終えるまで、配信データは元のままです。\n\n始めますか？"
            )
          )
            return;
          if (startSpecialEdit(gianId, distId)) router.push(`/gian/${gianId}`);
        }}
      >
        特別修正
      </button>
    );
  }
  if (can.requestReplacement && can.editGian) {
    return (
      <button
        type="button"
        className={styles.pdfBtn}
        title="配信済みの議案の修正を申請します（承認されると、議案を直せます）"
        onClick={() => {
          const reason = window.prompt(
            "配信済みの議案を直したい理由を入力してください（承認する人に通知されます）"
          );
          if (reason == null) return;
          requestSpecialEdit(gianId, distId, reason);
          alert("特別修正を申請しました（承認待ち）");
        }}
      >
        特別修正を申請
      </button>
    );
  }
  return null;
}
