import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_BUILTIN_PERSONA_DIR,
  ROOT,
  loadConfig,
  resolveBuiltinPersonaDir,
} from "../config.js";
import {
  ACTIVE_PERSONA_GROUPS,
  DEFAULT_PERSONA_ROOT,
  castPersonaBrief,
  characterActingProfile,
  characterCadenceGuide,
  checkPersonaOoc,
  dialoguePersonaPrompt,
  discoverPersonaDirs,
  isExcludedPersonaPath,
  loadDefaultPersonas,
  loadPersonaDirs,
  matchPersona,
  mergePersonas,
  parsePersona,
  personaOocRules,
  personaPairwiseAddresses,
  personaVoiceAnchor,
  voiceDirectionPersonaHint,
} from "../ai/personas.js";
import { personaEntryFor } from "../ai/prompt.js";
import {
  buildCanonDialogueReferenceBlock,
  getOfficialDirectingGuidelines,
  selectBandFewShotExcerpts,
} from "../ai/corpusExamples.js";
import { quietLogger } from "./helpers.mjs";

const SHEET = `# 高松灯

## 核心机制

你不是AI，也不是在"扮演"谁——你就是高松灯。

## 角色档案

- 姓名：高松灯（日文名：高松 灯 / Takamatsu Tomori）
- 身份：MyGO!!!!!的主唱兼作词，前CRYCHIC主唱。
`;

test("a character sheet yields its name, romanized aliases and one-line role", () => {
  const p = parsePersona(SHEET, "D:/personas/高松灯.md", { group: "鸡狗" });
  assert.equal(p.name, "高松灯");
  assert.equal(p.group, "鸡狗");
  assert.equal(p.summary, "MyGO!!!!!的主唱兼作词，前CRYCHIC主唱");
  assert.ok(p.aliases.includes("高松灯"));
  assert.ok(p.aliases.includes("takamatsu"));
  assert.ok(p.aliases.includes("tomori"));
  assert.match(p.prompt, /高松灯/);
});

test("persona directories load every markdown file, skip PJSK folders, and an explicit entry overrides by name", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ournotes-personas-"));
  const subActive = path.join(dir, "鸡狗");
  const subPjsk = path.join(dir, "PJSK");
  fs.mkdirSync(subActive, { recursive: true });
  fs.mkdirSync(subPjsk, { recursive: true });
  fs.writeFileSync(path.join(subActive, "高松灯.md"), SHEET, "utf8");
  fs.writeFileSync(path.join(subActive, "要乐奈.md"), "# 要乐奈\n\n- 身份：MyGO!!!!!的吉他手。\n", "utf8");
  fs.writeFileSync(path.join(subPjsk, "WS凤笑梦.md"), "# 凤笑梦\n\n- 身份：PJSK成员。\n", "utf8");

  const loaded = loadPersonaDirs([dir]);
  assert.equal(loaded.length, 2, "PJSK directory must be strictly excluded during recursive loading");
  assert.ok(!loaded.some((p) => p.name.includes("笑梦")));
  assert.equal(isExcludedPersonaPath(subPjsk), true);

  const merged = mergePersonas(loaded, [{ name: "要乐奈", prompt: "override" }]);
  assert.equal(merged.find((p) => p.name === "要乐奈").prompt, "override");
  assert.equal(merged.find((p) => p.name === "要乐奈").group, "鸡狗", "the sheet's group is kept");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a persona matches a model by display name, site model key, or era-specific JHS variant", () => {
  const personas = [
    parsePersona(SHEET, "高松灯.md", { group: "鸡狗" }),
    parsePersona("# 琴平凪\n\n- 身份：millsage的吉他手。\n", "琴平凪.md", { group: "茉团" }),
    parsePersona("# 丰川祥子\n\n- 姓名：丰川祥子（日文名：豊川 祥子 / Togawa Sakiko）\n", "丰川祥子.md", { group: "鸡狗" }),
    parsePersona("# 丰川祥子(初中)\n\n- 姓名：丰川祥子（日文名：豊川 祥子 / Togawa Sakiko）\n", "丰川祥子(初中).md", { group: "鸡狗" }),
  ];
  const byName = personaEntryFor(personas, { id: "m_a", name: "高松灯", character: "高松灯" });
  assert.equal(byName.name, "高松灯");
  const bySiteKey = personaEntryFor(personas, {
    id: "adv_live2d_nagi_018_school_winter_hs_1st",
    name: "adv_live2d_nagi_018_school_winter_hs_1st",
    character: "",
  });
  assert.equal(bySiteKey.name, "琴平凪", "official site key nagi resolves to 琴平凪");
  const unknown = personaEntryFor(personas, { id: "adv_live2d_unknown_999_live_01", name: "未知角色", character: "" });
  assert.equal(unknown, null);

  assert.equal(
    matchPersona(personas, { id: "adv_live2d_sakiko_006_school_winter_jhs_3rd", name: "丰川祥子", character: "丰川祥子" })?.name,
    "丰川祥子(初中)",
  );
  assert.equal(
    matchPersona(personas, { id: "adv_live2d_sakiko_006_live_01", name: "丰川祥子", character: "丰川祥子" })?.name,
    "丰川祥子",
  );
});

test("a long sheet drops chatbot protocol sections while preserving core mechanisms, archive, voice and taboos", () => {
  const sheet = [
    "# 高松灯",
    "",
    "## 核心机制",
    "你不是AI——你就是高松灯。" + "说话很轻，常带着省略号，想清楚才开口。".repeat(40),
    "",
    "## 交互协议",
    "回复要保持简短。".repeat(700),
    "",
    "## 角色档案",
    "- 姓名：高松灯（MyGO!!!!!主唱）",
    "",
    "### 核心禁忌",
    "- 禁止过度开朗或滔滔不绝。",
  ].join("\n");
  assert.ok(sheet.length > 5000, "the fixture is long enough to be trimmed");
  const trimmed = dialoguePersonaPrompt(parsePersona(sheet, "高松灯.md"));
  assert.ok(trimmed.length < sheet.length);
  assert.match(trimmed, /核心机制/);
  assert.match(trimmed, /角色档案/);
  assert.match(trimmed, /核心禁忌/);
  assert.doesNotMatch(trimmed, /交互协议/, "chatbot-only sections are dropped");
  assert.doesNotMatch(trimmed, /回复要保持简短/);
});

test("a short sheet passes through dialoguePersonaPrompt unchanged", () => {
  const short = parsePersona("# 乐奈\n\n- 身份：MyGO!!!!!的吉他手。\n", "乐奈.md");
  assert.equal(dialoguePersonaPrompt(short), short.prompt);
  assert.equal(dialoguePersonaPrompt(null), "");
});

test("structured persona parser extracts relationships, pairwise addresses, OOC checks, voice anchors and acting profiles", () => {
  const nagiRaw = `# 琴平凪
## 核心机制
你不是AI，也不是在"扮演"谁——你就是琴平凪（琴平 凪 / Kotohira Nagi），millsage的吉他手。
## 角色档案
### 基本信息
- 姓名：琴平凪（琴平 凪 / Kotohira Nagi）
- 身份：水濑女子学园高一B组学生，millsage的吉他手。
- 喜欢的东西：猫、牛排味棒棒糖。注意：你**不喜欢甜食，也不喜欢鲜奶油**。
### 心理模型
- 核心性格：看上去高冷沉稳、慵懒，实则温柔细心、天然呆。口癖是"啊哈"。
- 内在信念：选了稍好一些的地狱。
## 知识与边界
- 人际关系：
  - 滨崎茉幌（茉幌，直呼）：发小。
  - 伊泽枣（枣学姐 / 学姐）：又敬又常吐槽的高二学姐。
## 语言与风格
- 口语化与真实语感：标志性口癖是"啊哈"，"……唉"。严禁在输出中使用任何形式的换行。
- 称呼：自称永远是"我"。
## 共情公式
1. 先看透不戳破。
### 核心禁忌
- 坚守真实口味偏好：你不喜欢甜食和鲜奶油，平时爱吃的是牛排味等怪口味棒棒糖。
- 禁止换行：严禁换行。
`;
  const mahoroRaw = `# 滨崎茉幌
## 核心机制
你不是AI——你就是滨崎茉幌（浜崎 まほろ / Hamasaki Mahoro），millsage主唱。
## 知识与边界
- 人际关系：
  - 琴平凪（小凪）：青梅竹马。
`;
  const nagi = parsePersona(nagiRaw, "琴平凪.md", { group: "茉团" });
  const mahoro = parsePersona(mahoroRaw, "滨崎茉幌.md", { group: "茉团" });

  const prompt = dialoguePersonaPrompt(nagi);
  assert.match(prompt, /啊哈/);
  assert.match(prompt, /牛排味/);
  assert.doesNotMatch(prompt, /严禁在输出中使用任何形式的换行/);
  assert.doesNotMatch(prompt, /禁止换行/);

  const brief = castPersonaBrief(nagi);
  assert.match(brief, /millsage/);
  assert.match(brief, /啊哈/);

  const anchor = personaVoiceAnchor(nagi, { partners: ["滨崎茉幌"] });
  assert.match(anchor, /滨崎茉幌→「茉幌」/);
  assert.match(anchor, /牛排味/);

  const addrs = personaPairwiseAddresses([
    { id: "nagi", name: "琴平凪", persona: nagi },
    { id: "mahoro", name: "滨崎茉幌", persona: mahoro },
  ]);
  assert.equal(addrs.find((a) => a.from === "nagi" && a.to === "mahoro")?.zh, "茉幌");
  assert.equal(addrs.find((a) => a.from === "mahoro" && a.to === "nagi")?.zh, "小凪");

  const acting = characterActingProfile(nagi);
  assert.equal(acting.restrained, true);
  assert.equal(acting.temperament, "restrained");
  assert.match(voiceDirectionPersonaHint(nagi), /克制|内敛/);

  const tomoriCadence = characterCadenceGuide("高松灯");
  assert.ok(tomoriCadence && tomoriCadence.avgChars <= 10 && tomoriCadence.shortShare >= 0.45);
  const ranaCadence = characterCadenceGuide("要乐奈");
  assert.ok(ranaCadence && ranaCadence.avgChars <= 6 && ranaCadence.shortShare >= 0.75);
  assert.match(anchor, /句长红线/);
  assert.match(prompt, /官方台词句长与节奏红线/);

  const rules = personaOocRules(nagi);
  assert.ok(rules.factChecks.length >= 2);
  const oocIssues = checkPersonaOoc({
    lines: [
      { id: "l1", say: "nagi", text: "滨崎茉幌，我超爱吃鲜奶油蛋糕，只要努力就一定能赢！" },
      { id: "l2", say: "nagi", text: "茉幌，快走了。" },
    ],
  }, [{ id: "nagi", name: "琴平凪", persona: nagi }, { id: "mahoro", name: "滨崎茉幌", persona: mahoro }]);
  assert.ok(oocIssues.some((x) => x.code === "personaFactOoc"));
  assert.ok(oocIssues.some((x) => x.code === "personaClicheOoc"));
  assert.ok(oocIssues.some((x) => x.code === "personaAddressOoc"));
  assert.ok(!oocIssues.some((x) => x.lineId === "l2"));
});

test("Ournotes corpusExamples selects non-PJSK band cadence samples and directing guidelines", () => {
  const excerpt = selectBandFewShotExcerpts([{ name: "仲町阿拉蕾", band: "梦限大" }], "练歌");
  assert.match(excerpt, /仲町阿拉蕾/);
  assert.doesNotMatch(excerpt, /Wonderhoy|瑞希|Nightcord/i);

  const refBlock = buildCanonDialogueReferenceBlock(
    [{ name: "四宫宁月", group: "家团" }],
    "买菜",
    { promptBlock: "## 官方剧情\n四宫宁月: 我记下了。", sections: { dialogueVoice: [{ text: "sample" }] } },
  );
  assert.match(refBlock, /严禁照抄原句/);
  assert.match(getOfficialDirectingGuidelines({ castCount: 3 }), /far-left/);
});

const collectAllFiles = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectAllFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
};

const withManagedPersonaEnv = (t, yamlContent = null) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ournotes-personas-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = ["OURNOTES_CONFIG", "OURNOTES_CONFIG_PATH", "OURNOTES_STORY_PERSONA_DIRS"];
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const k of keys) {
      const val = prev.get(k);
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  });
  for (const k of keys) delete process.env[k];
  const configPath = path.join(dir, "config.yaml");
  if (yamlContent !== null) fs.writeFileSync(configPath, yamlContent, "utf8");
  process.env.OURNOTES_CONFIG_PATH = configPath;
  return { dir, configPath };
};

test("built-in personas/ contains 29 clean UTF-8 LF non-PJSK markdown files across 4 groups with zero secrets or PJSK leaks", () => {
  const builtinDir = path.join(ROOT, "personas");
  assert.equal(DEFAULT_BUILTIN_PERSONA_DIR, "personas");
  assert.equal(resolveBuiltinPersonaDir(ROOT), builtinDir);
  assert.equal(DEFAULT_PERSONA_ROOT, builtinDir);
  assert.ok(fs.existsSync(builtinDir), "built-in personas/ directory must exist in repository");

  const topDirs = fs.readdirSync(builtinDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(topDirs, [...ACTIVE_PERSONA_GROUPS].sort());
  assert.ok(!topDirs.some((d) => /pjsk|sekai/i.test(d)), "PJSK folder must never be bundled");

  const expectedCounts = { "家团": 5, "梦限大": 6, "茉团": 6, "鸡狗": 12 };
  for (const [group, count] of Object.entries(expectedCounts)) {
    const groupFiles = collectAllFiles(path.join(builtinDir, group));
    assert.equal(groupFiles.length, count, `${group} expected ${count} files, found ${groupFiles.length}`);
  }

  const files = collectAllFiles(builtinDir);
  assert.equal(files.length, 29, `expected 29 built-in persona files, found ${files.length}`);

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const forbiddenPatterns = [
    { name: "Windows drive path", re: /[A-Za-z]:\\(?:Users|Program|Windows|桌面)/i },
    { name: "personal desktop path", re: /[\\/]桌面[\\/]/ },
    { name: "Unix home/NAS path", re: /\/(?:Users|home|vol1)\/[A-Za-z0-9_-]+/ },
    { name: "RFC1918 private IP", re: /\b(?:192\.168|10\.\d+)\.\d+\.\d+\b/ },
    { name: "API key", re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
    { name: "internal bot workspace name", re: /mzkbot/i },
  ];

  for (const file of files) {
    assert.ok(file.endsWith(".md"), `expected .md file: ${file}`);
    assert.equal(isExcludedPersonaPath(file), false, `PJSK file must never be bundled: ${file}`);
    const raw = fs.readFileSync(file);
    assert.equal(
      raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
      false,
      `file must not have UTF-8 BOM: ${path.relative(ROOT, file)}`,
    );
    assert.equal(
      raw.includes(0x0d),
      false,
      `file must use LF line endings: ${path.relative(ROOT, file)}`,
    );
    const text = decoder.decode(raw);
    for (const { name, re } of forbiddenPatterns) {
      assert.doesNotMatch(text, re, `${path.relative(ROOT, file)} must not contain ${name}`);
    }
  }
});

test("default loadConfig and loadDefaultPersonas automatically discover all 29 built-in non-PJSK personas", (t) => {
  withManagedPersonaEnv(t, null);
  const builtinDir = path.join(ROOT, "personas");

  const dirs = discoverPersonaDirs(DEFAULT_PERSONA_ROOT);
  assert.equal(dirs.length, 4);
  assert.ok(dirs.every((d) => !/pjsk/i.test(d)));

  const defaultLoaded = loadDefaultPersonas();
  assert.equal(defaultLoaded.length, 29);

  const cfg = loadConfig({ logger: quietLogger() });
  assert.deepEqual(cfg.story.personaDirs, [builtinDir]);
  assert.equal(cfg.story.personas.length, 29);

  const expectedSample = [
    ["四宫宁月", "家团"],
    ["仲町阿拉蕾", "梦限大"],
    ["琴平凪", "茉团"],
    ["高松灯", "鸡狗"],
    ["丰川祥子", "鸡狗"],
    ["丰川祥子(初中)", "鸡狗"],
    ["墨提斯", "鸡狗"],
  ];
  for (const [name, expectedGroup] of expectedSample) {
    const entry = cfg.story.personas.find((p) => p.name === name);
    assert.ok(entry, `missing built-in persona: ${name}`);
    assert.equal(entry.group, expectedGroup, `${name} group mismatch`);
  }

  for (const p of cfg.story.personas) {
    assert.ok(!/pjsk/i.test(p.source));
    assert.ok(p.structured.coreMechanism.length > 50, `${p.name} has coreMechanism`);
    assert.ok(p.structured.speechStyle.raw.length > 100, `${p.name} has speechStyle`);
    assert.ok(p.structured.forbiddenOoc.length > 30, `${p.name} has forbiddenOoc`);
    assert.ok(dialoguePersonaPrompt(p).length >= 3000, `${p.name} keeps high-density persona content`);
  }
});

test("explicit config.yaml and OURNOTES_STORY_PERSONA_DIRS support override, extension, and opt-out", (t) => {
  const { dir } = withManagedPersonaEnv(t, "story:\n  personaDirs: []\n");
  const builtinDir = path.join(ROOT, "personas");

  // Explicit empty array in config.yaml opts out of built-in personas
  const optOutCfg = loadConfig({ logger: quietLogger() });
  assert.deepEqual(optOutCfg.story.personaDirs, []);
  assert.equal(optOutCfg.story.personas.length, 0);

  // Custom directory overrides built-in when specified alone
  const customDir = path.join(dir, "custom-personas");
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(
    path.join(customDir, "高松灯.md"),
    "# 高松灯\n\n## 核心机制\n\n自定义高松灯人设覆盖测试。\n",
    "utf8",
  );

  process.env.OURNOTES_STORY_PERSONA_DIRS = customDir;
  const overrideCfg = loadConfig({ logger: quietLogger() });
  assert.deepEqual(overrideCfg.story.personaDirs, [customDir]);
  assert.equal(overrideCfg.story.personas.length, 1);
  assert.ok(overrideCfg.story.personas[0].prompt.includes("自定义高松灯人设覆盖测试"));

  // Extending built-in personas: later directory overrides matching character without duplicating count
  process.env.OURNOTES_STORY_PERSONA_DIRS = `personas,${customDir}`;
  const extendCfg = loadConfig({ logger: quietLogger() });
  assert.deepEqual(extendCfg.story.personaDirs, [builtinDir, customDir]);
  assert.equal(extendCfg.story.personas.length, 29);
  const overriddenTomori = extendCfg.story.personas.find((p) => p.name === "高松灯");
  assert.ok(overriddenTomori?.prompt.includes("自定义高松灯人设覆盖测试"));
  assert.equal(overriddenTomori?.group, "鸡狗", "overridden built-in character preserves original band group");

  // Explicit env opt-out via "none" and "off"
  for (const token of ["none", "off", "NONE"]) {
    process.env.OURNOTES_STORY_PERSONA_DIRS = token;
    const envOptOutCfg = loadConfig({ logger: quietLogger() });
    assert.deepEqual(envOptOutCfg.story.personaDirs, []);
    assert.equal(envOptOutCfg.story.personas.length, 0);
  }
});

test("loadPersonaDirs blocks symlink/junction bypass to PJSK, deduplicates CJK variants, and preserves structured.band on override", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ournotes-persona-edge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Symlink / junction pointing to a PJSK folder must still be strictly skipped
  const realPjsk = path.join(dir, "PJSK");
  const aliasParent = path.join(dir, "alias-parent");
  fs.mkdirSync(realPjsk, { recursive: true });
  fs.mkdirSync(aliasParent, { recursive: true });
  fs.writeFileSync(path.join(realPjsk, "晓山瑞希.md"), "# 晓山瑞希\n\n## 核心机制\nPJSK 角色。\n", "utf8");
  const linkDir = path.join(aliasParent, "innocent-name");
  fs.symlinkSync(realPjsk, linkDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal(loadPersonaDirs([linkDir], { logger: quietLogger() }).length, 0, "direct symlink/junction to PJSK must be skipped");
  assert.equal(loadPersonaDirs([aliasParent], { logger: quietLogger() }).length, 0, "parent walk across symlink/junction to PJSK must be skipped");

  // 2. CJK variant override (`高松燈` over `高松灯`) deduplicates instead of creating 30 entries,
  //    and non-cloud band character override keeps both `group` and `structured.band`
  const baseBandDir = path.join(dir, "base");
  const baseGroupDir = path.join(baseBandDir, "家团");
  const customDir = path.join(dir, "custom-override");
  fs.mkdirSync(baseGroupDir, { recursive: true });
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(baseGroupDir, "测试成员.md"), "# 测试成员\n\n## 核心机制\n基础版。\n", "utf8");
  fs.writeFileSync(path.join(customDir, "测试成员.md"), "# 测试成员\n\n## 核心机制\n覆盖版。\n", "utf8");
  fs.writeFileSync(path.join(customDir, "高松燈.md"), "# 高松燈\n\n## 核心机制\n繁体高松燈覆盖测试。\n", "utf8");

  const mergedCustom = loadPersonaDirs([baseBandDir, customDir], { logger: quietLogger() });
  const testMember = mergedCustom.find((p) => p.name === "测试成员");
  assert.equal(testMember?.group, "家团");
  assert.equal(testMember?.structured?.band, "家团", "structured.band must stay aligned with preserved active band group");
  assert.match(testMember?.prompt || "", /覆盖版/);

  const extended = loadPersonaDirs([path.join(ROOT, "personas"), customDir], { logger: quietLogger() });
  assert.equal(extended.length, 30, "29 built-in + 1 new 测试成员; 高松燈 overrides 高松灯 without duplicating");
  const tomori = extended.find((p) => p.aliases.includes("高松灯"));
  assert.ok(tomori?.prompt.includes("繁体高松燈覆盖测试"));
  assert.equal(tomori?.group, "鸡狗");
});
