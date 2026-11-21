// 眼鏡・CL 処方の 1 眼 1 行の要約（処置・行為の列に出す。表そのものは幅の広い窓で開く）。
// 例: 「R S-2.00 C-0.50 Ax180 ADD+2.00 VA1.2」。値の無い眼は「—」。

import { formatDiopter } from "./format.js";

const SIDES = [["od", "R"], ["os", "L"]];

function sideText(values = {}, contact) {
  const parts = [];
  if (Number.isFinite(values.sphere)) parts.push(`S${formatDiopter(values.sphere)}`);
  if (Number.isFinite(values.cylinder)) parts.push(`C${formatDiopter(values.cylinder)}`);
  if (Number.isFinite(values.axis)) parts.push(`Ax${values.axis}`);
  if (contact) {
    if (Number.isFinite(values.bc)) parts.push(`BC${values.bc}`);
    if (Number.isFinite(values.dia)) parts.push(`DIA${values.dia}`);
    if (values.product) parts.push(values.product);
  } else {
    if (Number.isFinite(values.add)) parts.push(`ADD${formatDiopter(values.add)}`);
    if (Number.isFinite(values.prism)) parts.push(`P${values.prism}${values.base ? ` ${values.base}` : ""}`);
  }
  if (values.va) parts.push(`VA${values.va}`);
  return parts.join(" ");
}

export function opticalSummaryLines(optical = {}) {
  const contact = optical.type === "contact";
  return SIDES.map(([side, label]) => `${label} ${sideText(optical[side] || {}, contact) || "—"}`);
}
