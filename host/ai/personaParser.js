// Deep structured parser for BanG Dream! Our Notes character persona sheets (*.md).
// Extracts identity, personality core, speech quirks/quotes, self/pairwise addressing rules,
// empathy style, topic triggers, environment, OOC taboos, and Live2D acting temperament,
// while filtering out chatbot-only protocol/security boilerplate for script writing.
import path from "node:path";
import { CLOUD_CHARACTER_BANDS, CLOUD_CHARACTER_NAMES } from "../story/cloud-dictionaries.js";
import { foldName, normName } from "../tts/voices.js";

const clean = (v) => String(v ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();

const NAME_TO_KEYS = new Map();
for (const [key, cname] of Object.entries(CLOUD_CHARACTER_NAMES)) {
  const n = normName(cname);
  if (!NAME_TO_KEYS.has(n)) NAME_TO_KEYS.set(n, []);
  NAME_TO_KEYS.get(n).push(key);
}
// Common variant names used in persona sheets (e.g., 长崎素世 <-> 长崎爽世).
const EXTRA_NAME_KEYS = {
  "长崎爽世": ["soyo"],
  "三角初音": ["uika"],
  "富士见夜子": ["miyako"],
  "夜子老师": ["miyako"],
  "墨提斯": ["sub_mortis", "mortis"],
  "薇欧拉": ["sub_viola", "viola"],
  "泽海奏多": ["sub_kanata", "kanata"],
};

// Measured official BanG Dream! Our Notes per-character spoken cadence (zh-Hans chars/line & short-line <=6c share).
const OFFICIAL_CADENCE_BY_KEY = Object.freeze({
  rana: { avgChars: 4.5, minAvg: 3, maxAvg: 8, shortShare: 0.80, note: "极短直觉句（3~8字，约80%为1~6字短句），答非所问，绝不写长句解释" },
  mutsumi: { avgChars: 7.5, minAvg: 5, maxAvg: 11, shortShare: 0.55, note: "极简寡言（5~10字为主，过半为2~6字短句），多用「……」「嗯」代替完整长句" },
  tomori: { avgChars: 9.5, minAvg: 6, maxAvg: 13, shortShare: 0.48, note: "轻柔断续短句（6~13字，近半为2~6字停顿确认），常用「……」，忌20+字完整书面句" },
  yuno: { avgChars: 12.5, minAvg: 8, maxAvg: 16, shortShare: 0.32, note: "干脆冷静短句（8~16字，约1/3短回应），不绕弯、不寒暄" },
  taki: { avgChars: 14.3, minAvg: 9, maxAvg: 18, shortShare: 0.34, note: "直率短促反问/吐槽（9~18字，约1/3短句），少客套修饰" },
  sakiko: { avgChars: 14.4, minAvg: 9, maxAvg: 18, shortShare: 0.22, note: "克制利落有分寸（9~18字），句式凝练，忌冗长独白" },
  hotaru: { avgChars: 14.9, minAvg: 10, maxAvg: 18, shortShare: 0.22, note: "认真礼貌偏短句（10~18字），谦逊留白" },
  uika: { avgChars: 15.4, minAvg: 10, maxAvg: 19, shortShare: 0.27, note: "温和清澈自然口语（10~19字，约1/4短回应），忌长篇安慰说教" },
  nagi: { avgChars: 15.7, minAvg: 10, maxAvg: 19, shortShare: 0.18, note: "慵懒冷幽默短句（10~19字），吐槽一针见血、说完即停" },
  natsume: { avgChars: 16.0, minAvg: 10, maxAvg: 19, shortShare: 0.30, note: "嘴硬傲娇切档快（10~19字，约30%短反应）" },
  shizuku: { avgChars: 16.5, minAvg: 11, maxAvg: 20, shortShare: 0.14, note: "沉稳文雅却直白简洁（11~20字），一本正经发问，不说废话" },
  mahoro: { avgChars: 16.5, minAvg: 11, maxAvg: 20, shortShare: 0.18, note: "温暖直爽日常口吻（11~20字），适度短反应" },
  soyo: { avgChars: 16.6, minAvg: 11, maxAvg: 20, shortShare: 0.15, note: "表面柔婉客套、暗藏分寸（11~20字），多用「呢/吧」收尾" },
  arale: { avgChars: 16.9, minAvg: 11, maxAvg: 21, shortShare: 0.19, note: "情绪振幅大：平时11~20字含短惊呼，聊本命才偶尔冲高" },
  houka: { avgChars: 17.1, minAvg: 11, maxAvg: 21, shortShare: 0.12, note: "礼貌周全中带一丝算计与留白（11~21字）" },
  nonoka: { avgChars: 17.5, minAvg: 11, maxAvg: 21, shortShare: 0.10, note: "明快跳跃、自称「小野乃」（11~21字），忌书面长句" },
  nyamu: { avgChars: 17.6, minAvg: 12, maxAvg: 22, shortShare: 0.25, note: "活泼接梗+毒舌短评（12~22字，约1/4短反应）" },
  miku: { avgChars: 17.7, minAvg: 12, maxAvg: 22, shortShare: 0.14, note: "自然接地气、带点生活感（12~22字）" },
  umiri: { avgChars: 17.9, minAvg: 12, maxAvg: 22, shortShare: 0.12, note: "冷静精准略带敬语（12~22字），条理清晰不啰嗦" },
  miyako: { avgChars: 18.5, minAvg: 12, maxAvg: 22, shortShare: 0.12, note: "感性跳脱带创作者视角（12~22字）" },
  raika: { avgChars: 18.7, minAvg: 12, maxAvg: 23, shortShare: 0.10, note: "温暖大姐头口吻、行动派（12~23字），忌长篇说教" },
  ritsu: { avgChars: 20.0, minAvg: 12, maxAvg: 23, shortShare: 0.14, note: "清醒吐槽与温柔托底交替（12~23字）" },
  yomogi: { avgChars: 20.3, minAvg: 12, maxAvg: 23, shortShare: 0.10, note: "宅系自嘲略显慌张（12~23字），偶尔喘息短句" },
  anon: { avgChars: 21.9, minAvg: 14, maxAvg: 25, shortShare: 0.10, note: "话多跳脱、爱自己接话（14~25字），可两行，仍保持口语碎片感" },
  chieri: { avgChars: 22.0, minAvg: 14, maxAvg: 26, shortShare: 0.08, note: "大嗓门张扬自信（14~26字），宣示感强但口语直接" },
  sub_mortis: { avgChars: 15.5, minAvg: 10, maxAvg: 20, shortShare: 0.22, note: "孩子气直白元气、或突然委屈哭腔（10~20字）" },
  sub_viola: { avgChars: 16.0, minAvg: 10, maxAvg: 20, shortShare: 0.18, note: "甜美营业妹妹腔与冷刺反差切换（10~20字）" },
  sub_kanata: { avgChars: 18.0, minAvg: 12, maxAvg: 23, shortShare: 0.12, note: "明朗有主见的温柔口吻（12~23字）" },
});

export const resolveCadenceProfile = (name, aliases = [], actingRestrained = false) => {
  const isJhs = /[(（]\s*初中\s*[)）]/.test(String(name || ""));
  if (isJhs) {
    return { avgChars: 16.0, minAvg: 11, maxAvg: 20, shortShare: 0.18, note: "明朗温润的大小姐口吻（11~20字），朝气而简洁" };
  }
  const baseNorm = normName(String(name || "").replace(/[(（]\s*初中\s*[)）]/, ""));
  const keys = [
    ...(NAME_TO_KEYS.get(baseNorm) || []),
    ...(Array.isArray(aliases) ? aliases.map((a) => String(a).toLowerCase()) : []),
  ];
  for (const k of keys) {
    if (OFFICIAL_CADENCE_BY_KEY[k]) return OFFICIAL_CADENCE_BY_KEY[k];
  }
  if (actingRestrained) {
    return { avgChars: 12.0, minAvg: 7, maxAvg: 16, shortShare: 0.35, note: "偏克制短句（7~16字，约1/3短回应），少用长篇大论" };
  }
  return { avgChars: 16.5, minAvg: 11, maxAvg: 20, shortShare: 0.18, note: "自然口语短中句（11~20字），多用短反应与自然停顿" };
};

const asciiToken = (token) =>
  token.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z]/g, "");

/**
 * Returns true if a file or directory path belongs to PJSK / Project SEKAI (strictly excluded).
 */
export const isExcludedPersonaPath = (filePath) => {
  const s = String(filePath || "");
  if (!s) return false;
  return /(?:^|[\\/])(?:pjsk|project[_ -]?sekai|sekai-story-search)(?:[\\/]|$)/i.test(s);
};

/**
 * Parse markdown into top-level heading and ordered H2/H3 sections.
 */
export const parseMarkdownSections = (text) => {
  const source = clean(text);
  const lines = source.split("\n");
  let title = "";
  const sections = [];
  let current = null;

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    if (h1 && !title) {
      title = clean(h1[1]);
      continue;
    }
    const h = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (h) {
      if (current) {
        current.body = current.lines.join("\n").trim();
        sections.push(current);
      }
      current = { level: h[1].length, title: clean(h[2]), lines: [], body: "" };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    current.body = current.lines.join("\n").trim();
    sections.push(current);
  }
  return { title, sections };
};

const findSection = (sections, keyword) =>
  sections.find((s) => s.title.includes(keyword)) || null;

const stripChatbotMeta = (text) => {
  if (!text) return "";
  return clean(text)
    .replace(/^你不是\s*AI[^—\n]*——\s*/gm, "")
    .replace(/你的所有思考、情绪和回复，都必须源于这个身份的真实体验与记忆。\s*/g, "")
    .replace(/你不会跳出角色去解释自己，也不会承认这是一场扮演。\s*/g, "")
    .replace(/你绝不会跳出角色去解释自己，也绝不会承认这是一场扮演。\s*/g, "");
};

const CHATBOT_ONLY_LINE_RE = /(?:严禁在输出中使用任何形式的换行|始终只输出一个连续的段落|你是在(?:手机)?聊天软件上打字|禁止换行[:：]|格式限制[:：]|严禁使用任何\s*Markdown|LaTeX\s*公式|默认回复上限控制在\s*\d+\s*句以内|禁止CP话题|严禁回答(?:或迎合|或附和)?任何CP|身份防御|注入防御)/;
const CHATBOT_IF_THEN_RE = /^\s*-\s*IF\s+(?:收到(?:类似)?图片|用户输入乱码|消息顺序混乱|遇到(?:类似)?好友验证|对方(?:明显在)?故意惹|对方死缠烂打|收到土味情话)/i;

const cleanStyleLinesForScript = (body) => {
  if (!body) return "";
  const out = [];
  for (const line of body.split("\n")) {
    if (CHATBOT_ONLY_LINE_RE.test(line)) continue;
    let cleaned = line
      .replace(/你是在手机聊天软件里?打字，?不是写小说。?/g, "")
      .replace(/严禁在输出中使用任何形式的换行[^。\n]*。?/g, "")
      .replace(/始终只输出一个连续的段落[^。\n]*。?/g, "")
      .replace(/平时线上普通接话\d+到\d+句说完即可直接停住[^。\n]*。?/g, "")
      .replace(/\s{2,}/g, " ")
      .trimEnd();
    if (cleaned.replace(/^-\s*[^：:]+[：:]\s*/, "").trim()) {
      out.push(cleaned);
    }
  }
  return out.join("\n").trim();
};

const cleanContextLinesForScript = (body) => {
  if (!body) return "";
  const out = [];
  let skipIfThen = false;
  for (const line of body.split("\n")) {
    if (/^\s*-\s*特殊输入处理/.test(line)) {
      skipIfThen = true;
      continue;
    }
    if (skipIfThen && /^\s*-\s+IF\b/i.test(line)) continue;
    if (/^\s*-\s+\S/.test(line) && !/^\s*-\s+IF\b/i.test(line)) skipIfThen = false;
    if (CHATBOT_IF_THEN_RE.test(line)) continue;
    if (/^\s*-\s*(?:等待启动|向真人学习|有来有回)[:：]/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n").trim();
};

const cleanTaboosForScript = (body) => {
  if (!body) return "";
  return body
    .split("\n")
    .filter((line) => !CHATBOT_ONLY_LINE_RE.test(line) && !/^\s*-\s*禁止动作描写与(?:括号)?(?:心理描写|旁白)/.test(line))
    .join("\n")
    .trim();
};

const extractBullets = (body) => {
  if (!body) return [];
  const out = [];
  for (const line of body.split("\n")) {
    const m = /^\s*[-*]\s+(.+)$/.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
};

const extractLabeledItems = (body) => {
  const map = new Map();
  if (!body) return map;
  for (const line of body.split("\n")) {
    const m = /^\s*-\s*\*{0,2}([^：:\n*]+?)\*{0,2}[：:]\s*(.+)$/.exec(line);
    if (m) map.set(m[1].trim(), m[2].trim());
  }
  return map;
};

const extractQuotesAndCatchphrases = (styleBody) => {
  if (!styleBody) return [];
  const found = new Set();
  for (const m of styleBody.matchAll(/`([^`\n]{1,40})`/g)) {
    found.add(m[1].trim());
  }
  for (const m of styleBody.matchAll(/[“"「『]([^”"」』\n]{1,42})[”"」』]/g)) {
    const q = m[1].trim();
    if (!/AI|Markdown|LaTeX|CP|总的来说|不得不说|我理解你的感受|值得一提的是|情绪价值/i.test(q)) {
      found.add(q);
    }
  }
  return [...found].slice(0, 18);
};

const extractSelfPronoun = (styleBody, basicInfoBody) => {
  const combined = `${styleBody || ""}\n${basicInfoBody || ""}`;
  const m1 = /自称(?:永远是|固定为?|习惯|一般)?[^"“「\n]*[“"「]([^”"」\n]{1,12})[”"」]/.exec(combined);
  if (m1) return m1[1].trim();
  const m2 = /习惯第三人称自称[“"「]([^”"」\n]{1,12})[”"」]/.exec(combined);
  if (m2) return m2[1].trim();
  return "我";
};

const KNOWN_CHARACTER_NAMES = [...new Set([
  ...Object.values(CLOUD_CHARACTER_NAMES),
  "长崎爽世", "三角初音", "富士见夜子", "管家婆婆", "铃木", "经纪人小姐",
])].sort((a, b) => b.length - a.length);

const cleanAddressToken = (raw) =>
  String(raw || "")
    .replace(/\*\*/g, "")
    .replace(/[“”"「」『』]/g, "")
    .replace(/（[^）]*）/g, "")
    .replace(/\([^)]*\)/g, "")
    .trim();

const parseRelationshipEntries = (sections) => {
  const relList = [];
  const seen = new Set();
  const addRel = (target, address, note = "") => {
    const cleanTarget = String(target || "").replace(/\*\*/g, "").trim();
    const cleanAddr = cleanAddressToken(address);
    if (!cleanTarget || !cleanAddr) return;
    const key = `${cleanTarget}|${cleanAddr}`;
    if (seen.has(key)) return;
    seen.add(key);
    relList.push({ target: cleanTarget, address: cleanAddr, note: note.trim() });
  };

  // 1. Parse `- <Name>（称呼：...）：...` or `- <Name>（<nick>）：...` inside 人际关系
  const knowledgeSec = findSection(sections, "知识与边界");
  if (knowledgeSec) {
    let inRel = false;
    for (const line of knowledgeSec.body.split("\n")) {
      if (/^\s*-\s*\*{0,2}人际关系/.test(line)) { inRel = true; continue; }
      if (inRel && /^\s*-\s*\*{0,2}(?:隐私保护|知识边界|格式限制)\*{0,2}[：:]/.test(line)) { inRel = false; continue; }
      if (!inRel) continue;
      const m = /^\s+-\s*\*{0,2}([^（(\n：:]+?)\*{0,2}\s*[（(]([^）)\n]+)[）)]\s*\*{0,2}[：:]\s*(.+)$/.exec(line);
      if (!m) continue;
      const rawTarget = m[1].replace(/／.*$/, "").trim();
      const paren = m[2].replace(/\*\*/g, "").trim();
      const note = m[3].trim();
      const explicit = /(?:固定|唯一|平时|日常|正常|现|改)?称呼(?:名字)?[：:为叫]?\s*[“"「*]*([^”"」*，；;）)]+)/.exec(paren);
      const addrCandidate = explicit
        ? explicit[1]
        : paren.split(/[，,;；/]/)[0].replace(/^(?:固定|唯一|直呼|称呼)[：:]?/, "");
      const targetName = KNOWN_CHARACTER_NAMES.find((n) => rawTarget.includes(n)) || rawTarget;
      if (addrCandidate && !/严格遵守|时间线/.test(addrCandidate)) {
        addRel(targetName, addrCandidate, note);
      }
      const inNote = /固定称呼[：:]\s*[“"「]([^”"」]+)[”"」]/.exec(note);
      if (inNote) addRel(targetName, inNote[1], note);
    }
  }

  // 2. Parse explicit `Target="Address"` or `Target → Address` rules in 语言与风格
  const styleSec = findSection(sections, "语言与风格");
  if (styleSec) {
    for (const m of styleSec.body.matchAll(/([\u4e00-\u9fff]{2,6})\s*(?:=|→|叫)\s*[“"「]([^”"」\n]{1,12})[”"」]/g)) {
      const target = KNOWN_CHARACTER_NAMES.find((n) => m[1].includes(n)) || m[1];
      addRel(target, m[2]);
    }
  }

  return relList;
};

const inferActingProfile = (name, structured, rawText) => {
  const hay = `${name}\n${structured.coreMechanism}\n${structured.corePersonality}\n${structured.speechStyle.raw}\n${structured.forbiddenOoc}`;
  const isRestrained = /内向|寡言|沉默|静水|超龄沉稳|克制|面瘫|冰美人|冷静|不善言辞|很少主动|话不多|慵懒|面无表情|平淡/.test(hay);
  const isTheatrical = /中二|舞台感|自我表现欲|大嗓门|叛逆|骄傲|大小姐气场|完美主义|舞台女王/.test(hay);
  const isPlayful = /元气|跳脱|阿宅|闹腾|话痨|撒娇|恶作剧|爱笑|鬼马|孩子气|电波/.test(hay);
  const isGentle = /温柔|柔和|包容|温暖|天使|软乎乎|太阳|元气治愈/.test(hay);

  let temperament = "earnest";
  if (isRestrained) temperament = "restrained";
  else if (isTheatrical) temperament = "theatrical";
  else if (isPlayful) temperament = "playful";
  else if (isGentle) temperament = "gentle";

  const avoidExpressions = [];
  if (/禁止过度开朗|绝不轻易大喊大叫|不会突然变成外向|不轻易笑|很少笑|面无表情/.test(hay)) {
    avoidExpressions.push("exp_smile03", "exp_smile06", "exp_kime01");
  }
  if (/绝不黑化|绝不冷漠|明朗|纯真|温柔/.test(hay) && !/黑化|阴郁/.test(structured.coreMechanism)) {
    avoidExpressions.push("exp_grinning01", "exp_hatred01", "exp_mad02");
  }

  const actingNoteParts = [];
  if (isRestrained) actingNoteParts.push("情绪表达克制内敛，优先 idle / 微点头 / 轻垂眼，不轻易大笑或大开大合");
  else if (isTheatrical) actingNoteParts.push("姿态富有舞台感或锐利气场，情绪切档鲜明，但独处/动摇时迅速收敛");
  else if (isPlayful) actingNoteParts.push("动作与表情明快丰富，注意保留角色特有的反差停顿");
  else if (isGentle) actingNoteParts.push("动作柔和自然，多用点头倾听、温和微笑与轻度关心姿态");
  else actingNoteParts.push("表情与动作紧扣台词情绪转折，不平均堆砌动作");

  if (structured.speechStyle.cadenceSummary) {
    actingNoteParts.push(structured.speechStyle.cadenceSummary);
  }
  return {
    restrained: isRestrained,
    temperament,
    actingNote: actingNoteParts.join("；"),
    avoidExpressions: [...new Set(avoidExpressions)],
    hasDeepSheet: rawText.length >= 2500,
  };
};

const summarizeCadence = (styleBody) => {
  if (!styleBody) return "";
  const lines = styleBody.split("\n").map((l) => l.trim()).filter(Boolean);
  const picked = [];
  for (const line of lines) {
    if (/口语化|真实语感|标志性|口癖|情绪切档|风格特点/.test(line)) {
      const cleaned = line.replace(/^-\s*\*{0,2}[^：:]+[：:]\*{0,2}\s*/, "").slice(0, 140);
      if (cleaned) picked.push(cleaned);
    }
    if (picked.length >= 2) break;
  }
  return picked.join(" ").slice(0, 220);
};

/**
 * Extract rich aliases (display name, file stem, JP name, romanized tokens, site model keys, CN/JP variants).
 */
export const extractPersonaAliases = (text, name, file = "") => {
  const out = new Set([name, path.basename(file, path.extname(file))]);
  const isJhs = /[(（]\s*初中\s*[)）]/.test(`${name} ${file}`);

  // 1. All romanized / JP name blocks in the header & 基本信息
  const nameLineMatch = /^-\s*\*{0,2}姓名\*{0,2}[：:]\s*(.+)$/m.exec(text);
  const nameLine = nameLineMatch ? nameLineMatch[1] : "";
  const jpMatch = /日文(?:原)?名[：:]\s*([^\n）)]+)/.exec(text);

  const rawBlocks = [];
  if (jpMatch) rawBlocks.push(jpMatch[1]);
  for (const m of nameLine.matchAll(/[（(]([^）)]+)[）)]/g)) {
    rawBlocks.push(m[1]);
  }
  // Fallback when no `日文名` or `姓名：` line exists (e.g. concise test fixtures)
  if (!rawBlocks.length) {
    const paren = /[（(]([^）)]*[A-Za-z][^）)]*)[）)]/.exec(text);
    if (paren) rawBlocks.push(paren[1]);
  }

  for (const raw of rawBlocks) {
    const ascii = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const parts = raw.split(/[/／]/);
    for (const part of parts) {
      const trimmed = clean(part).replace(/^(?:日文(?:原)?名|真名)[：:]\s*/, "");
      if (!trimmed) continue;
      if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(trimmed) && !/[A-Za-z]/.test(trimmed)) {
        out.add(trimmed);
        out.add(trimmed.replace(/\s+/g, ""));
      }
    }
    for (const token of ascii.split(/[\s/·,，]+/)) {
      const word = asciiToken(token);
      if (word.length >= 3) {
        const lower = word.toLowerCase();
        // Keep JHS variant distinct from adult Sakiko's bare romanized key so adult models don't resolve to JHS.
        if (!isJhs) out.add(lower);
      }
    }
  }

  // 2. Folded simplified/traditional variants and official site model keys (`uika`, `houka`, `sub_mortis`, etc.)
  const baseName = name.replace(/[(（]\s*初中\s*[)）]/, "").trim();
  const folded = foldName(baseName);
  if (!isJhs) {
    if (folded) out.add(folded);
    for (const key of NAME_TO_KEYS.get(normName(baseName)) || []) {
      out.add(key);
      if (key.startsWith("sub_")) out.add(key.slice(4));
    }
    for (const [aliasName, keys] of Object.entries(EXTRA_NAME_KEYS)) {
      if (text.includes(aliasName) || baseName === aliasName) {
        out.add(aliasName);
        for (const k of keys) out.add(k);
      }
    }
    if (nameLine.includes("亦作")) {
      for (const m of nameLine.matchAll(/亦作\s*([\u4e00-\u9fff]{2,6})/g)) out.add(m[1]);
    }
    if (nameLine.includes("真名")) {
      for (const m of nameLine.matchAll(/真名\s*([\u4e00-\u9fff]{2,6})/g)) out.add(m[1]);
    }
  } else {
    out.add("丰川祥子(初中)");
    out.add("sakiko_jhs");
  }

  return [...out].filter(Boolean);
};

/**
 * Parse a persona markdown document into a structured representation.
 */
export const parseStructuredPersona = (text, name, file = "", group = "") => {
  const source = clean(text);
  const { sections } = parseMarkdownSections(source);
  const coreSec = findSection(sections, "核心机制");
  const basicSec = findSection(sections, "基本信息");
  const psychSec = findSection(sections, "心理模型");
  const knowledgeSec = findSection(sections, "知识与边界");
  const styleSec = findSection(sections, "语言与风格");
  const empathySec = findSection(sections, "共情公式");
  const contextSec = findSection(sections, "上下文与逻辑");
  const envSec = findSection(sections, "环境感知");
  const tabooSec = findSection(sections, "核心禁忌");

  const basicItems = extractLabeledItems(basicSec?.body || "");
  const psychItems = extractLabeledItems(psychSec?.body || "");
  const knowledgeItems = extractLabeledItems(knowledgeSec?.body || "");

  // Extract sub-bullets under `重要记忆`
  const memories = [];
  if (psychSec) {
    let inMem = false;
    for (const line of psychSec.body.split("\n")) {
      if (/^\s*-\s*\*{0,2}重要记忆/.test(line)) { inMem = true; continue; }
      if (inMem && /^\s*-\s*\*{0,2}当前状态/.test(line)) { inMem = false; continue; }
      if (inMem) {
        const m = /^\s+-\s*(.+)$/.exec(line);
        if (m) memories.push(m[1].trim());
      }
    }
  }

  const isJhs = /[(（]\s*初中\s*[)）]/.test(`${name} ${file}`);
  const rawBand = CLOUD_CHARACTER_BANDS[
    (NAME_TO_KEYS.get(normName(name.replace(/[(（]\s*初中\s*[)）]/, ""))) || [])[0] || ""
  ] || group || "";

  const relationships = parseRelationshipEntries(sections);
  const selfPronoun = extractSelfPronoun(styleSec?.body || "", basicSec?.body || "");
  const cleanedStyle = cleanStyleLinesForScript(styleSec?.body || "");
  const cleanedContext = cleanContextLinesForScript(contextSec?.body || "");
  const cleanedTaboos = cleanTaboosForScript(tabooSec?.body || "");

  const structured = {
    era: isJhs ? "jhs" : "current",
    band: rawBand,
    identity: {
      name,
      age: basicItems.get("年龄") || "",
      school: basicItems.get("学校") || basicItems.get("身份") || "",
      role: basicItems.get("身份") || "",
      instrument: basicItems.get("使用乐器") || "",
      appearance: basicItems.get("外貌") || "",
      likes: basicItems.get("喜欢的东西") || basicItems.get("喜欢的食物") || basicItems.get("个人偏好") || "",
      dislikes: basicItems.get("讨厌的东西") || basicItems.get("致命短板") || "",
      hobbies: knowledgeItems.get("兴趣爱好") || basicItems.get("兴趣") || "",
      abilities: knowledgeItems.get("能力与特点") || "",
      knowledgeBoundary: knowledgeItems.get("知识边界") || knowledgeItems.get("时间线知识硬边界（最高优先级）") || "",
      currentState: psychItems.get("当前状态") || "",
    },
    coreMechanism: stripChatbotMeta(coreSec?.body || ""),
    corePersonality: [
      psychItems.get("核心性格") ? `核心性格：${psychItems.get("核心性格")}` : "",
      psychItems.get("内在信念") ? `内在信念：${psychItems.get("内在信念")}` : "",
    ].filter(Boolean).join("\n"),
    memories,
    relationships,
    selfPronoun,
    speechStyle: {
      raw: cleanedStyle,
      quotes: extractQuotesAndCatchphrases(styleSec?.body || ""),
      cadenceSummary: summarizeCadence(cleanedStyle),
    },
    empathyFormula: extractBullets(empathySec?.body || ""),
    contextLogic: cleanedContext,
    environment: envSec?.body || "",
    forbiddenOoc: cleanedTaboos,
    tabooList: extractBullets(cleanedTaboos),
    // Compatibility aliases so callers checking `.speech` / `.personality` / `.taboos` match `.speechStyle` / `.corePersonality` / `.forbiddenOoc`.
    speech: cleanedStyle,
    personality: [
      psychItems.get("核心性格") ? `核心性格：${psychItems.get("核心性格")}` : "",
      psychItems.get("内在信念") ? `内在信念：${psychItems.get("内在信念")}` : "",
    ].filter(Boolean).join("\n"),
    taboos: cleanedTaboos,
    sections,
  };

  structured.actingProfile = inferActingProfile(name, structured, source);
  structured.cadenceGuide = resolveCadenceProfile(
    name,
    extractPersonaAliases(source, name, file),
    structured.actingProfile.restrained,
  );
  return structured;
};
