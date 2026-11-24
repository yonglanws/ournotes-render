import assert from "node:assert/strict";
import { test } from "node:test";
import { lintDialogue } from "../ai/dialogueLinter.js";
import { applyDialoguePolish, buildDialoguePolishMessages } from "../ai/staged.js";

test("lintDialogue passes natural official-style dialogue with zero issues", () => {
  const dialogue = {
    lines: [
      { id: "l1", say: "a", text: "……今天雨好像变小了。" },
      { id: "l2", say: "b", text: "嗯。" },
      { id: "l3", say: "a", text: "谱子借我看一下可以吗？第二页那段我总觉得拍子怪怪的。" },
      { id: "l4", say: "b", text: "这里？刚才你进得稍微快了半拍。" },
      { id: "l5", say: "a", text: "啊……真的。" },
      { id: "l6", say: "b", text: "先走吧，便利店关门前还能买到热可可。" },
    ],
  };
  const report = lintDialogue(dialogue);
  assert.equal(report.ok, true);
  assert.equal(report.issueCount, 0);
  assert.equal(report.shouldPolish, false);
});

test("lintDialogue flags therapy cliches, stage-direction leaks, moralizing endings, and address mismatches", () => {
  const plan = {
    cast: [
      { id: "anon", name: "千早爱音" },
      { id: "tomori", name: "高松灯" },
    ],
    pairwiseAddress: [
      { from: "anon", to: "tomori", zh: "灯", ja: "燈" },
    ],
  };
  const dialogue = {
    lines: [
      { id: "l1", say: "anon", text: "高松灯，你最近还好吗？" },
      { id: "l2", say: "tomori", text: "（低头轻笑）其实我一直想说，谢谢你总是这么温柔。" },
      { id: "l3", say: "anon", text: "我终于明白了真正的意义！" },
      { id: "l4", say: "tomori", text: "今天真是太开心太有意义了，今后也要一直在一起！" },
    ],
  };
  const report = lintDialogue(dialogue, { plan });
  assert.equal(report.ok, false);
  assert.equal(report.shouldPolish, true);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has("addressMismatch"));
  assert.ok(codes.has("stageDirectionLeak"));
  assert.ok(codes.has("therapyCliche"));
  assert.ok(codes.has("moralizingEnding"));

  const msgs = buildDialoguePolishMessages({ plan, dialogue, lintReport: report });
  assert.match(msgs[1].content, /★需修改/);
  assert.match(msgs[1].content, /therapyCliche/);

  // applyDialoguePolish only updates allowed flagged IDs and preserves line count & speakers.
  const polished = applyDialoguePolish({
    dialogue,
    allowedIds: report.flaggedLineIds,
    raw: {
      replacements: [
        { id: "l1", text: "灯，谱子带了吗？" },
        { id: "l2", text: "……嗯，刚才谢谢你等我。" },
        { id: "l3", text: "那段副歌终于顺过来了。" },
        { id: "l4", text: "……明天也一起练吧。" },
      ],
    },
  });
  assert.equal(polished.lines.length, 4);
  const after = lintDialogue(polished, { plan });
  assert.equal(after.issueCount, 0);
});

test("lintDialogue detects uniform cadence and excessive exclamation density", () => {
  const dialogue = {
    lines: Array.from({ length: 6 }, (_, i) => ({
      id: `l${i + 1}`,
      say: i % 2 ? "b" : "a",
      text: `今天的排练感觉真的很棒啊${i + 1}！`,
    })),
  };
  const report = lintDialogue(dialogue);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has("uniformCadence"));
  assert.ok(codes.has("excessiveExclamation"));
  assert.equal(report.shouldPolish, true);
});
