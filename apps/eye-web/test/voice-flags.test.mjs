import { strict as assert } from "node:assert";
import test from "node:test";
import { findFlags, flagCounts, flagSegments } from "../lib/voice-flags.js";

const flags = (text) => findFlags(text).map((flag) => `${flag.kind}:${flag.text}`);

test("左右: 右眼・左・両眼・OD/OS/R/L に印を付ける", () => {
  assert.deepEqual(flags("右眼の視力は0.8、左は(1.2)。"), ["side:右眼", "number:0.8", "side:左", "number:(1.2)"]);
  assert.deepEqual(flags("両眼とも前房清明"), ["side:両眼"]);
  assert.deepEqual(flags("OD 1.2 OS 0.6 OU"), ["side:OD", "number:1.2", "side:OS", "number:0.6", "side:OU"]);
  assert.deepEqual(flags("OD1.2 R)0.7 L 0.5"), ["side:OD", "number:1.2", "side:R", "number:0.7", "side:L", "number:0.5"]);
  assert.deepEqual(flags("左右差あり"), ["side:左右"]);
});

test("左右: 「両親」や英単語の一部には付けない", () => {
  assert.deepEqual(flags("両親は緑内障"), []);
  assert.deepEqual(flags("OCT と Lens と ROSE"), []);
  assert.deepEqual(flags("mL"), []);
});

test("否定: なし・ありません・認めず・陰性・ない・ません", () => {
  assert.deepEqual(flags("かゆみはありません。充血なし。痛くない"), ["negation:ありません", "negation:なし", "negation:ない"]);
  assert.deepEqual(flags("異常所見を認めず、陰性"), ["negation:認めず", "negation:陰性"]);
  assert.deepEqual(flags("見えない"), ["negation:ない"]);
  assert.deepEqual(flags("痛みはないです"), ["negation:ないです"]);
  assert.deepEqual(flags("症状なく経過、変わらず"), ["negation:なく", "negation:変わらず"]);
  assert.deepEqual(flags("見えませんでした"), ["negation:ませんでした"]);
  assert.deepEqual(flags("異常なし"), ["negation:異常なし"]);
});

test("否定: 少ない・危ない・すみません・しかない は否定にしない", () => {
  assert.deepEqual(flags("少ないです。危ないです。すみません"), []);
  assert.deepEqual(flags("目薬しかない"), []);
  assert.deepEqual(flags("見えにくい"), []);
});

test("数値: 視力・眼圧・度数・回数・日数・週", () => {
  assert.deepEqual(flags("眼圧は右15、左22 mmHg。"), ["side:右", "number:15", "side:左", "number:22 mmHg"]);
  assert.deepEqual(flags("S-3.00 C-0.75 Ax180 で処方"), ["number:S-3.00", "number:C-0.75", "number:Ax180"]);
  assert.deepEqual(flags("+1.50D"), ["number:+1.50D"]);
  assert.deepEqual(flags("点眼は1日4回、2週間後に再診。"), ["number:1日4回", "number:2週間後"]);
  assert.deepEqual(flags("週2回通院"), ["number:週2回"]);
  assert.deepEqual(flags("7日分、3か月後"), ["number:7日分", "number:3か月後"]);
  assert.deepEqual(flags("2〜3週後"), ["number:2〜3週後"]);
  assert.deepEqual(flags("１．２"), ["number:１．２"]);
});

test("数値: 漢数字は単位があるときだけ。十分・もう一度は数値にしない", () => {
  assert.deepEqual(flags("一日四回、二週間"), ["number:一日四回", "number:二週間"]);
  assert.deepEqual(flags("十分に説明した。もう一度。一緒に"), []);
});

test("数値: 英字の続き（HbA1c・OCT2）は付けない", () => {
  assert.deepEqual(flags("HbA1c 6.5%"), ["number:6.5%"]);
  assert.deepEqual(flags("OCT2回目"), []);
});

test("重なりは長い方を残し、区切りをつなげると元の文に戻る", () => {
  const text = "右眼圧15mmHg、左眼はありません。1日4回";
  const segments = flagSegments(text);
  assert.equal(segments.map((segment) => segment.text).join(""), text);
  assert.deepEqual(segments.filter((segment) => segment.kind).map((segment) => segment.text), ["右眼", "15mmHg", "左眼", "ありません", "1日4回"]);
  assert.deepEqual(flagCounts(text), { side: 2, negation: 1, number: 2 });
  assert.deepEqual(flagSegments(""), []);
  assert.deepEqual(flagSegments(null), []);
});
