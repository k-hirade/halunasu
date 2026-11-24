import { strict as assert } from "node:assert";
import test from "node:test";
import { applyCopy, appendRpRows, appendText, DO_MODES } from "../lib/chart-copy.js";

const empty = () => ({
  findings: { od: {}, os: {} },
  findingsText: "",
  plan: "",
  assessment: "",
  prescriptions: [],
  orders: [],
  sketches: []
});

const source = {
  findingsText: "前房清明",
  findings: { od: { anterior: "清明", cdRatio: 0.7 }, os: { lens: "NS2" }, general: "全身良好" },
  plan: "点眼継続",
  prescriptions: [
    { kind: "eye_drop", name: "ラタノプロスト", eye: "ou", rpId: "rp1" },
    { kind: "eye_drop", name: "チモロール", eye: "ou", rpId: "rp1" },
    { kind: "comment", rpId: "rp1", text: "後発品変更不可", scope: "free" },
    { kind: "oral", name: "アセタゾラミド", eye: "" }
  ],
  orders: [
    { orderId: "o1", code: "va", name: "視力検査", kind: "exam", eye: "ou", status: "performed", statusChangedBy: { memberId: "m" }, statusChangedAt: "x", rpId: "rpA" },
    { orderId: "o2", code: "iop", name: "眼圧検査", kind: "exam", eye: "ou", status: "cancelled" }
  ],
  sketches: [{ sketchId: "sk1", template: "fundus", eye: "od", caption: "", strokes: [{ color: "#000", width: 3, points: [1, 2, 3, 4] }] }]
};

test("Do (text) copies the chief complaint, history, assessment/plan and counselling, never findings or sketches", () => {
  const withText = { ...source, chiefComplaint: "右眼のかすみ", history: "1か月前から", assessment: "眼圧安定", counselling: { topics: ["eye_drop"], recipient: "patient", note: "点眼の説明" } };
  for (const kind of ["do-text", "left"]) {
    const { content, added, changed } = applyCopy(empty(), withText, kind);
    assert.equal(added, true);
    assert.equal(content.chiefComplaint, "右眼のかすみ");
    assert.equal(content.history, "1か月前から");
    assert.equal(content.assessment, "眼圧安定");
    assert.equal(content.plan, "点眼継続");
    assert.deepEqual(content.counselling, { topics: ["eye_drop"], recipient: "patient", note: "点眼の説明" });
    assert.equal(content.findingsText, "", "the findings text needs today's examination");
    assert.deepEqual(content.findings, { od: {}, os: {} }, "eye findings are not copied");
    assert.equal(content.sketches.length, 0, "sketches are not copied");
    assert.equal(content.prescriptions.length, 0, "text only");
    assert.deepEqual(changed.sort(), ["assessment", "chiefComplaint", "counselling", "history", "plan"]);
  }
});

test("Do modes: text and prescriptions / text only / prescriptions only", () => {
  assert.deepEqual(DO_MODES.map((mode) => mode.label), ["文章と処方", "文章だけ", "処方だけ"]);
  const withText = { ...source, chiefComplaint: "かすみ" };
  const all = applyCopy(empty(), withText, "do-all").content;
  assert.equal(all.chiefComplaint, "かすみ");
  assert.equal(all.prescriptions.length, 4);
  assert.equal(all.orders.length, 0, "Do brings prescriptions, not orders");
  assert.equal(all.findingsText, "");
  const rxOnly = applyCopy(empty(), withText, "do-rx").content;
  assert.equal(rxOnly.chiefComplaint, undefined);
  assert.equal(rxOnly.plan, "");
  assert.equal(rxOnly.prescriptions.length, 4);
  assert.ok(rxOnly.prescriptions.filter((row) => row.kind !== "comment").every((row) => row.carriedOver));
  const textOnly = applyCopy(empty(), withText, "do-text").content;
  assert.equal(textOnly.prescriptions.length, 0);
});

test("Do appends to filled fields after a newline and says so", () => {
  const current = { ...empty(), chiefComplaint: "今日の訴え", plan: "手術を検討" };
  const { content, note, changed } = applyCopy(current, { chiefComplaint: "右眼のかすみ", plan: "点眼継続", history: "1か月前から" }, "do-text");
  assert.equal(content.chiefComplaint, "今日の訴え\n右眼のかすみ");
  assert.equal(content.plan, "手術を検討\n点眼継続");
  assert.equal(content.history, "1か月前から");
  assert.match(note, /入力済みの2欄には末尾に足しました/u);
  assert.ok(changed.includes("chiefComplaint") && changed.includes("plan"));
  // 同じ文がもうあれば足さない
  assert.equal(appendText("点眼継続", "点眼継続"), "点眼継続");
  assert.equal(appendText("A\n", "B"), "A\nB");
  assert.equal(appendText("", "B"), "B");
  assert.equal(appendText("A", "  "), "A");
  const again = applyCopy(content, { chiefComplaint: "右眼のかすみ", plan: "点眼継続" }, "do-text");
  assert.equal(again.added, false);
});

test("undo of a copy restores the exact previous content", () => {
  // 画面の「元に戻す」は複写の前の内容（current）をそのまま戻す。applyCopy は current を書き換えない
  const current = { ...empty(), chiefComplaint: "今日の訴え", carriedOverSections: { plan: true } };
  const snapshot = JSON.parse(JSON.stringify(current));
  const result = applyCopy(current, { ...source, chiefComplaint: "かすみ" }, "do-all");
  assert.notDeepEqual(result.content, current);
  assert.deepEqual(current, snapshot, "the content before the copy is untouched, so undo puts it back as it was");
});

test("前回と同じ fills the findings text, eye findings and sketches from the previous chart", () => {
  const text = applyCopy({ ...empty(), findingsText: "今日の所見" }, source, "prev-text");
  assert.equal(text.content.findingsText, "今日の所見\n前房清明");
  const findings = applyCopy({ ...empty(), findings: { od: { anterior: "充血" }, os: {} } }, source, "prev-findings");
  assert.equal(findings.content.findings.od.anterior, "充血\n清明");
  assert.equal(findings.content.findings.os.lens, "NS2");
  assert.equal(findings.content.findings.od.cdRatio, undefined, "C/D is re-measured");
  assert.equal(findings.content.findings.general, "全身良好");
  assert.match(findings.note, /入力済みの1欄/u);
  const sketches = applyCopy(empty(), source, "prev-sketches");
  assert.equal(sketches.content.sketches.length, 1);
  assert.equal(sketches.content.sketches[0].strokes.length, 1);
  assert.deepEqual(sketches.changed, ["sketches"]);
});

test("the right column copy re-keys Rps, keeps comments, carries over and skips cancelled orders", () => {
  const { content } = applyCopy(empty(), source, "right");
  const rx = content.prescriptions;
  assert.equal(rx.length, 4);
  assert.notEqual(rx[0].rpId, "rp1");
  assert.equal(rx[0].rpId, rx[1].rpId);
  assert.equal(rx[2].kind, "comment");
  assert.equal(rx[2].rpId, rx[0].rpId);
  assert.ok(rx.filter((row) => row.kind !== "comment").every((row) => row.carriedOver));
  assert.equal(content.orders.length, 1);
  assert.equal(content.orders[0].status, "planned");
  assert.equal(content.orders[0].statusChangedBy, null);
  assert.notEqual(content.orders[0].orderId, "o1");
});

test("copying the same Rp twice does not duplicate drugs", () => {
  const once = applyCopy(empty(), source, "rx", { rows: source.prescriptions.slice(0, 3) }).content;
  const twice = applyCopy(once, source, "rx", { rows: source.prescriptions.slice(0, 3) });
  assert.equal(twice.content.prescriptions.length, 3);
  assert.match(twice.note, /重ねていません/u);
});

test("a sketch template copy has a new id and no strokes", () => {
  const { content } = applyCopy(empty(), source, "sketch", { sketch: source.sketches[0], strokes: false });
  assert.equal(content.sketches[0].strokes.length, 0);
  assert.notEqual(content.sketches[0].sketchId, "sk1");
});

test("free text drag appends to the written text", () => {
  const { content } = applyCopy({ ...empty(), findingsText: "今回" }, source, "text");
  assert.equal(content.findingsText, "今回\n前房清明");
});

test("learning bundles become one new Rp", () => {
  const next = appendRpRows(empty(), "prescriptions", [{ kind: "eye_drop", name: "A" }, { kind: "eye_drop", name: "B" }]);
  assert.equal(next.prescriptions[0].rpId, next.prescriptions[1].rpId);
  const orders = appendRpRows(empty(), "orders", [{ kind: "exam", name: "視力検査", code: "va" }]);
  assert.equal(orders.orders[0].status, "planned");
  assert.ok(orders.orders[0].orderId);
});

test("a copy that adds nothing says so and returns the same content (no unsaved change)", () => {
  const once = applyCopy(empty(), source, "right").content;
  const again = applyCopy(once, source, "right");
  assert.equal(again.added, false);
  assert.equal(again.content, once, "the same object, so the editor does not mark it unsaved");
  const leftOnce = applyCopy(empty(), { findingsText: "前房清明", chiefComplaint: "かすみ" }, "do-text").content;
  const leftAgain = applyCopy(leftOnce, { findingsText: "前房清明", chiefComplaint: "かすみ" }, "do-text");
  assert.equal(leftAgain.added, false);
  assert.equal(applyCopy(empty(), {}, "text").added, false);
  assert.equal(applyCopy(empty(), source, "rx", { rows: source.prescriptions.slice(0, 3) }).added, true);
});
