// 音声の下書きの数値（視力・眼圧・屈折）と今日の検査の値の照らし合わせ（checkVoiceNumbers）
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkVoiceNumbers, normalizeNumberText } from "../src/index.js";

const EXAM = {
  va: { R: "0.3 (1.2)", L: "0.7（1.0×S-1.00D）" },
  iop: { R: "22", L: "16 mmHg" },
  refraction: { R: "S-1.25 C-0.50 Ax180", L: "" }
};

const brief = (results) => results.map(({ text, kind, eye, examValue, status }) => ({ text, kind, eye, examValue, status }));

test("IOP: Japanese and digit forms, both eyes, matching values give no warning", () => {
  for (const text of [
    "眼圧 右22 左16",
    "眼圧は右が22、左が16で落ち着いています。",
    "右眼圧22mmHg、左眼圧16mmHg",
    "右眼の眼圧は 22",
    "IOP R 22 L 16",
    "IOP: OD 22 / OS 16",
    "眼圧 22/16",
    "眼圧１６ｍｍＨｇ（左）",
    "眼圧 右 22.0"
  ]) {
    assert.deepEqual(checkVoiceNumbers(text, EXAM), [], text);
  }
});

test("IOP: a different value is a mismatch with the exam value for that eye", () => {
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 右20 左16", EXAM)), [{ text: "20", kind: "iop", eye: "R", examValue: "22", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("眼圧は右が15、左が17", EXAM)), [
    { text: "15", kind: "iop", eye: "R", examValue: "22", status: "mismatch" },
    { text: "17", kind: "iop", eye: "L", examValue: "16 mmHg", status: "mismatch" }
  ]);
  assert.deepEqual(brief(checkVoiceNumbers("左眼圧 18mmHg", EXAM)), [{ text: "18mmHg", kind: "iop", eye: "L", examValue: "16 mmHg", status: "mismatch" }]);
  // 「15/16」は 右/左 の順
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 16/22", EXAM)).map((item) => item.eye), ["R", "L"]);
  // 両眼とも → それぞれの眼で比べる
  assert.deepEqual(brief(checkVoiceNumbers("両眼とも眼圧16", EXAM)), [{ text: "16", kind: "iop", eye: "R", examValue: "22", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 左右とも 22", EXAM)), [{ text: "22", kind: "iop", eye: "L", examValue: "16 mmHg", status: "mismatch" }]);
});

test("IOP: mmHg alone marks a number as IOP; full-width digits are read", () => {
  assert.deepEqual(brief(checkVoiceNumbers("右 25mmHg", EXAM)), [{ text: "25mmHg", kind: "iop", eye: "R", examValue: "22", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("眼圧１５／１６ｍｍＨｇ", EXAM)), [{ text: "15", kind: "iop", eye: "R", examValue: "22", status: "mismatch" }]);
  assert.equal(normalizeNumberText("眼圧１５．５／ｍｍＨｇ").length, "眼圧１５．５／ｍｍＨｇ".length, "positions are kept");
});

test("IOP without an eye is fine when it matches either eye, a mismatch (eye null) when it matches neither", () => {
  assert.deepEqual(checkVoiceNumbers("眼圧は16で安定", EXAM), []);
  assert.deepEqual(brief(checkVoiceNumbers("眼圧は18", EXAM)), [{ text: "18", kind: "iop", eye: null, examValue: "右 22 / 左 16 mmHg", status: "mismatch" }]);
});

test("a number with no exam record is reported as missing", () => {
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 右15", {})), [{ text: "15", kind: "iop", eye: "R", examValue: null, status: "missing" }]);
  assert.deepEqual(brief(checkVoiceNumbers("眼圧は15", { iop: { R: "", L: null } })), [{ text: "15", kind: "iop", eye: null, examValue: null, status: "missing" }]);
  assert.deepEqual(brief(checkVoiceNumbers("左 S-1.00", EXAM)), [{ text: "S-1.00", kind: "refraction", eye: "L", examValue: null, status: "missing" }]);
  assert.deepEqual(brief(checkVoiceNumbers("視力 左0.7", { va: { R: "1.0" } })), [{ text: "0.7", kind: "va", eye: "L", examValue: null, status: "missing" }]);
  // 引数がなくても落ちない
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 右15")), [{ text: "15", kind: "iop", eye: "R", examValue: null, status: "missing" }]);
});

test("VA: uncorrected and corrected values, VD/VS, R/L, bare 右 0.7 and parenthesized values", () => {
  for (const text of [
    "視力 右0.3 左0.7",
    "右 0.3（1.2）",
    "右眼視力 0.3 (1.2)",
    "矯正視力 右1.2 左1.0",
    "VD 0.3 VS 0.7",
    "V.d. 0.3",
    "R 0.3 L 0.7",
    "視力 右1.2p",
    "右 0.3（1.2×S-1.00D）"
  ]) {
    assert.deepEqual(checkVoiceNumbers(text, EXAM), [], text);
  }
  assert.deepEqual(brief(checkVoiceNumbers("視力 右0.7 左1.0", EXAM)), [{ text: "0.7", kind: "va", eye: "R", examValue: "0.3 (1.2)", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("R 0.4", EXAM)), [{ text: "0.4", kind: "va", eye: "R", examValue: "0.3 (1.2)", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("右 0.3（1.5）", EXAM)), [{ text: "1.5", kind: "va", eye: "R", examValue: "0.3 (1.2)", status: "mismatch" }]);
  // （1.5×S-2.00D）の × 以降はレンズの度数なので屈折として比べない
  assert.deepEqual(brief(checkVoiceNumbers("右 0.3（1.5×S-2.00D）", EXAM)).map((item) => item.kind), ["va"]);
  assert.deepEqual(brief(checkVoiceNumbers("VS 0.9", EXAM)), [{ text: "0.9", kind: "va", eye: "L", examValue: "0.7（1.0×S-1.00D）", status: "mismatch" }]);
});

test("refraction: S / C / Ax tokens, signs, axis 0 = 180, missing cylinder, kind word with bare numbers", () => {
  for (const text of [
    "右 S-1.25 C-0.50 Ax180",
    "屈折 右 S-1.25D C-0.5D A180°",
    "右眼 球面-1.25 円柱-0.50 軸180度",
    "右 S-1.25 C-0.50 Ax0",
    "屈折 右 -1.25 -0.50 180"
  ]) {
    assert.deepEqual(checkVoiceNumbers(text, EXAM), [], text);
  }
  assert.deepEqual(brief(checkVoiceNumbers("右 S-1.25 C-0.50 Ax90", EXAM)), [{ text: "Ax90", kind: "refraction", eye: "R", examValue: "S-1.25 C-0.50 Ax180", status: "mismatch" }]);
  assert.deepEqual(brief(checkVoiceNumbers("屈折 右 -2.00", EXAM)), [{ text: "-2.00", kind: "refraction", eye: "R", examValue: "S-1.25 C-0.50 Ax180", status: "mismatch" }]);
  // 検査に円柱がなければ C0 だけが合う
  const sphereOnly = { refraction: { R: "S+0.75" } };
  assert.deepEqual(checkVoiceNumbers("右 S+0.75 C0", sphereOnly), []);
  assert.deepEqual(brief(checkVoiceNumbers("右 S+0.75 C-0.25", sphereOnly)).map((item) => item.text), ["C-0.25"]);
  // 左右なしの S は、どちらかの眼と合えばよい
  assert.deepEqual(brief(checkVoiceNumbers("S-1.50 C-0.50 Ax180", EXAM)), [{ text: "S-1.50", kind: "refraction", eye: null, examValue: "右 S-1.25 C-0.50 Ax180", status: "mismatch" }]);
});

test("numbers that are not exam values are not checked", () => {
  for (const text of [
    "4週後に再診",
    "1日2回点眼、0.1%フルメトロン",
    "キサラタン 1日1回 1滴 両眼",
    "3か月前から右眼がかすむ",
    "70代、2本処方",
    "OCT で 3 層",
    "眼圧の点眼を1日2回に",
    "視力が落ちて2年",
    "右眼 白内障 グレード2",
    "C3F8 ガス",
    "眼圧が高めなので 2 週後"
  ]) {
    assert.deepEqual(checkVoiceNumbers(text, EXAM), [], text);
  }
  assert.deepEqual(checkVoiceNumbers("", EXAM), []);
  assert.deepEqual(checkVoiceNumbers(null, EXAM), []);
});

test("the kind and the eye stop at a sentence end; a used eye stops when the kind changes", () => {
  // 「。」で種類が切れる → 0.5 は調べない
  assert.deepEqual(checkVoiceNumbers("眼圧 右22。0.5 は別の話", EXAM), []);
  // 視力の右を使ったあとの「眼圧 18」は左右不明（どちらとも違う → eye null）
  assert.deepEqual(brief(checkVoiceNumbers("視力 右0.3 眼圧 18", EXAM)), [{ text: "18", kind: "iop", eye: null, examValue: "右 22 / 左 16 mmHg", status: "mismatch" }]);
  // まだ使っていない左右は残る（右眼の眼圧）
  assert.deepEqual(checkVoiceNumbers("右眼 眼圧22", EXAM), []);
  // 改行でも切れる
  assert.deepEqual(brief(checkVoiceNumbers("眼圧 右22\n16", EXAM)), []);
  // 位置（index）は下書きの中の数値の位置
  const [first] = checkVoiceNumbers("所見: 眼圧 右20", EXAM);
  assert.equal("所見: 眼圧 右20".slice(first.index, first.index + first.text.length), "20");
});

test("implausible values for the kind are not checked; letters inside words are not read as eyes or S/C/A", () => {
  assert.deepEqual(checkVoiceNumbers("眼圧 右22 (GAT)", EXAM), []);
  // 眼圧の文脈でも 80 を超える数は眼圧ではない
  assert.deepEqual(checkVoiceNumbers("眼圧 右22 BS 140", EXAM), []);
  // 視力の文脈でも 2.5 を超える数・符号付きの数は視力ではない
  assert.deepEqual(checkVoiceNumbers("視力 右 3.5", EXAM), []);
  // 英単語の中の R・L・S・C・A は読まない
  assert.deepEqual(checkVoiceNumbers("CLEAR 0.5", EXAM), []);
  assert.deepEqual(checkVoiceNumbers("OCTA 1.5", EXAM), []);
});
