import { strict as assert } from "node:assert";
import test from "node:test";
import { clampPanelRect, panelMaxHeight, PANEL_LIMITS } from "../lib/voice-panel-rect.js";

const view = { width: 1440, height: 900, top: 40, bottom: 72 };

test("録音の窓: 画面の中に収め、大きさは決まった範囲にする", () => {
  assert.deepEqual(clampPanelRect({ right: 16, bottom: 84, width: 480, height: null }, view), { right: 16, bottom: 84, width: 480, height: null });
  // 小さすぎ・大きすぎ
  assert.equal(clampPanelRect({ right: 16, bottom: 84, width: 100, height: 50 }, view).width, PANEL_LIMITS.minWidth);
  assert.equal(clampPanelRect({ right: 16, bottom: 84, width: 100, height: 50 }, view).height, PANEL_LIMITS.minHeight);
  assert.equal(clampPanelRect({ right: 16, bottom: 84, width: 5000, height: 5000 }, view).width, PANEL_LIMITS.maxWidth);
  assert.equal(clampPanelRect({ right: 16, bottom: 84, width: 480, height: 5000 }, view).height, 900 - 40 - 72 - 16);
  // 画面の外へは出さない（左へ・上へ・下の操作帯の下へ）
  const left = clampPanelRect({ right: 5000, bottom: 84, width: 480, height: null }, view);
  assert.equal(left.right, 1440 - 480 - 8);
  const low = clampPanelRect({ right: 16, bottom: 0, width: 480, height: 300 }, view);
  assert.equal(low.bottom, 72 + 8);
  const high = clampPanelRect({ right: 16, bottom: 5000, width: 480, height: 300 }, view);
  assert.equal(high.bottom, 900 - 40 - 300 - 8);
  assert.equal(panelMaxHeight({ bottom: 84 }, view), 900 - 40 - 84 - 8);
});
