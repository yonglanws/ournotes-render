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

const understanding = (overrides = {}) => ({
  explicitRequests: [],
  implicitSubtext: "",
  relationshipDynamic: "",
  emotionalArc: "",
  canonHooks: [],
  avoidList: [],
  ...overrides,
});

test("lintDialogue flags explicit requests and canon hooks that never land in the dialogue", () => {
  const plan = {
    cast: [
      { id: "anon", name: "千早爱音" },
      { id: "tomori", name: "高松灯" },
    ],
    understanding: understanding({
      explicitRequests: ["爱音把伞借给灯"],
      canonHooks: ["水濑女子学园天台"],
    }),
  };
  const missed = lintDialogue({
    lines: [
      { id: "l1", say: "anon", text: "今天也一起练习吧。" },
      { id: "l2", say: "tomori", text: "……嗯。" },
    ],
  }, { plan });
  const gaps = missed.issues.filter((i) => i.code === "promptCoverageGap");
  assert.equal(gaps.length, 2, "one request gap + one aggregated canon-hook gap");
  assert.ok(gaps.some((i) => i.message.includes("爱音把伞借给灯")));
  assert.equal(missed.shouldPolish, true);

  const covered = lintDialogue({
    lines: [
      { id: "l1", say: "anon", text: "伞我借你，明天在天台还我就行。" },
      { id: "l2", say: "tomori", text: "……嗯。" },
    ],
  }, { plan });
  assert.equal(covered.issues.filter((i) => i.code === "promptCoverageGap").length, 0);
});

test("lintDialogue flags a six-line lecture wall and duo speaker imbalance", () => {
  const wall = lintDialogue({
    lines: Array.from({ length: 6 }, (_, i) => ({
      id: `l${i + 1}`,
      say: i % 2 ? "b" : "a",
      text: `我觉得这件事情其实应该从头到尾再认真想一遍才不会后悔吧，毕竟我们都走到这里了第${i}次`,
    })),
  });
  assert.ok(wall.issues.some((i) => i.code === "monologueOverload"));

  const imbalance = lintDialogue({
    lines: Array.from({ length: 12 }, (_, i) => ({
      id: `l${i + 1}`,
      say: i < 10 ? "a" : "b",
      text: i < 10 ? "嗯。" : "……你也说够了吧。",
    })),
  });
  assert.ok(imbalance.issues.some((i) => i.code === "speakerImbalance"));
});

test("lintDialogue flags templated sentence openers", () => {
  const report = lintDialogue({
    lines: [
      { id: "l1", say: "a", text: "其实我昨天就想说了。" },
      { id: "l2", say: "b", text: "嗯？" },
      { id: "l3", say: "a", text: "其实那段旋律我偷偷改过。" },
      { id: "l4", say: "b", text: "……" },
      { id: "l5", say: "a", text: "其实你不用勉强自己。" },
      { id: "l6", say: "b", text: "我知道。" },
    ],
  });
  const openers = report.issues.filter((i) => i.code === "repetitiveOpener");
  assert.equal(openers.length, 1);
  assert.equal(openers[0].lineId, "l5", "flag the last repetition");
});

test("lintDialogue catches expanded AI cliches and surname misaddress", () => {
  const plan = {
    cast: [
      { id: "anon", name: "千早爱音" },
      { id: "tomori", name: "高松灯" },
    ],
    pairwiseAddress: [{ from: "anon", to: "tomori", zh: "小灯" }],
  };
  const report = lintDialogue({
    lines: [
      { id: "l1", say: "anon", text: "经过今天的练习，让我们更加明白彼此了。" },
      { id: "l2", say: "tomori", text: "……" },
      { id: "l3", say: "anon", text: "高松，你今天怎么这么安静？" },
      { id: "l4", say: "tomori", text: "心里暖暖的，有你在真好。" },
    ],
  }, { plan });
  assert.ok(report.issues.filter((i) => i.code === "therapyCliche").length >= 2);
  const mismatch = report.issues.find((i) => i.code === "addressMismatch");
  assert.ok(mismatch);
  assert.equal(mismatch.lineId, "l3");
  assert.match(mismatch.message, /姓氏「高松」/);
});

test("buildDialoguePolishMessages carries the user prompt, persona voice baseline, motif anchors and canon voice samples", () => {
  const plan = {
    title: "雨天",
    event: "便利店门口等雨停",
    tone: "温柔",
    cast: [
      { id: "anon", model: "m_a", name: "千早爱音" },
      { id: "tomori", model: "m_b", name: "高松灯" },
    ],
    pairwiseAddress: [{ from: "anon", to: "tomori", zh: "小灯" }],
    understanding: understanding({
      explicitRequests: ["爱音把伞借给灯"],
      turningPoint: "看见灯的谱子被雨打湿，爱音收起玩笑语气",
      openingMotif: "便利店门口的塑料伞架",
      closingCallback: "灯把伞收好，说明天再还",
    }),
  };
  const config = {
    story: {
      personas: [
        { name: "千早爱音", prompt: "爱音说话轻快，喜欢拖长音逗人，被认真回应时会突然小声。" },
      ],
    },
  };
  const dialogue = {
    lines: [
      { id: "l1", say: "anon", text: "其实我一直想说，谢谢你总是这么温柔。" },
      { id: "l2", say: "tomori", text: "……嗯。" },
    ],
  };
  const report = lintDialogue(dialogue, { plan });
  const messages = buildDialoguePolishMessages({
    plan,
    dialogue,
    lintReport: report,
    config,
    request: { prompt: "雨天放学后，爱音在便利店门口把伞塞给小灯" },
    ragContext: { sections: { dialogueVoice: [{ text: "爱音：诶——？\n你怎么又没带伞。" }] } },
  });
  const text = messages[1].content;
  assert.match(text, /## 用户原始需求/);
  assert.match(text, /把伞塞给小灯/, "verbatim user prompt reaches the polish stage");
  assert.match(text, /## 说话者口吻基线/);
  assert.match(text, /爱音说话轻快/, "persona voice baseline for the flagged speaker");
  assert.match(text, /便利店门口的塑料伞架/, "opening motif anchor");
  assert.match(text, /明天再还/, "closing callback anchor");
  assert.match(text, /## 官方口吻参照/);
  assert.match(text, /诶——？/);
  assert.match(text, /★需修改/);
  assert.match(text, /l2 \[上下文/);
  assert.match(messages[0].content, /外科手术式改写/);
});

test("lintDialogue detects ellipsis overuse when a speaker starts most lines with ……", () => {
  const report = lintDialogue({
    lines: [
      { id: "l1", say: "mutsumi", text: "……嗯。" },
      { id: "l2", say: "mutsumi", text: "……还好。" },
      { id: "l3", say: "mutsumi", text: "……小黄瓜。" },
      { id: "l4", say: "mutsumi", text: "……大概吧。" },
      { id: "l5", say: "mutsumi", text: "今天的谱子。" },
      { id: "l6", say: "mutsumi", text: "……没关系。" },
    ],
  });
  assert.ok(report.issues.some((i) => i.code === "ellipsisOveruse"));
});
