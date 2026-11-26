"use client";

// 配信済みの議案の「特別修正」を終える（サーバーで、配信データの中の議案を置き換える／元に戻す）

import { callApi } from "./backend/client";
import { notifyFiles } from "./backend/files";
import { refreshDistribution } from "./distributionStore";
import { flushSaves } from "./backend/saveQueue";
import { reloadGian } from "./gianStore";

export type SpecialEditResult = { ok: true } | { ok: false; error: string };

export async function finishSpecialEdit(
  gianId: string,
  distId: string,
  action: "apply" | "cancel"
): Promise<SpecialEditResult> {
  // 手元の変更が DB に届いてから行う（届く前だと、直した内容が反映されない）
  if (!(await flushSaves(`gian:${gianId}`))) {
    return {
      ok: false,
      error: "保存がまだ完了していません。通信状況を確認して、少し待ってからもう一度お試しください。",
    };
  }
  const res = await callApi("/api/distributions/special-edit", { gianId, distId, action });
  if (!res.ok) return { ok: false, error: res.error ?? "処理に失敗しました" };
  await Promise.all([reloadGian(gianId), refreshDistribution(distId)]);
  notifyFiles();
  return { ok: true };
}
