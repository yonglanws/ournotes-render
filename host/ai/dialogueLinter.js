// Official-fidelity deterministic anti-cliche dialogue linter (zero latency, zero LLM cost).
// Detects AI writing tells (therapy-speak, stage-direction leaks, moralizing endings, uniform cadence,
// excessive exclamation density, pairwise address mismatches, uncovered user requests, lecture walls,
// lopsided two-hander scenes and templated sentence openers) so a conditional single-pass surgical
// polish can rewrite only flagged lines without touching the rest of the script.

import { hasSpokenStageDirectionLeak, hasZeroWidthChars } from "./ttsText.js";
import { checkPersonaOoc, matchPersona } from "./personas.js";

const THERAPY_CLICHE_PATTERNS = [
  /其实我一直想说/,
  /谢谢你总是这么温柔/,
  /不管发生什么.{0,12}都在一起/,
  /今天的经历让我明白/,
  /经过今天/,
  /让我们更加明白/,
  /我终于明白了/,
  /真正的意义/,
  /内心深处/,
  /温柔地包容/,
  /心里暖暖的/,
  /心里涌起一股/,
  /谢谢你的理解/,
  /有你在真好/,
  /我们会一直走下去/,
  /只要不放弃/,
  /这正是我们的/,
  /脸上露出了笑容/,
  /彼此的?羁绊/,
  /成为更好的自己/,
  /珍惜这份/,
];

// AI customer-service / WeChat-article / meta-narrative phrasing explicitly banned in rewritten persona sheets.
const AI_SLOP_PATTERNS = [
  { re: /总的来说|综上所述|总而言之|归根结底/, label: "公众号/AI 总结腔" },
  { re: /不得不说|值得一提的是/, label: "公众号点评过渡词" },
  { re: /我(?:非常|完全)?理解你(?:此刻)?的(?:感受|心情|困扰|焦虑|痛苦)/, label: "AI 共情客服模板" },
  { re: /很高兴为您(?:服务|解答)|请问还有什么我可以帮您/, label: "AI 客服礼貌模板" },
  { re: /希望这能帮到你|希望能帮到您|祝您今天愉快/, label: "AI 客服收尾模板" },
  { re: /(?:从以下|提供以下)(?:几|三)[个条](?:方面|建议|方案|维度)/, label: "AI 分点建议腔" },
  { re: /这个问题很有(?:深度|探讨价值)|值得我们好好探讨/, label: "AI 访谈总结腔" },
  { re: /作为(?:你的朋友，我觉得|一名.{1,10}(?:乐手|主唱|吉他手|鼓手|贝斯手|键盘手|高中生))/, label: "AI 元身份自述腔" },
  { re: /每个人的经历都是宝贵的|人生总有低谷|学会接纳(?:真实|自己)的情绪/, label: "AI 心灵鸡汤腔" },
  { re: /在数字世界陪伴你|身处不同的次元/, label: "AI 破壁元叙事模板" },
  { re: /从心理学角度来看|这背后反映出/, label: "AI 论文分析腔" },
];

const STAGE_DIRECTION_LEAK_PATTERNS = [
  /[（(](?:笑|轻笑|苦笑|叹气|点头|摇头|低头|微笑|沉默|转身|看向|脸红|小声|停顿|擦泪)[^）)]{0,12}[）)]/,
  /(?:她|他)(?:转过头|低下头|笑了笑|叹了口气|摇了摇头|点点头|抬起头)/,
];

const MORALIZING_ENDING_PATTERNS = [
  /今天真是.{0,10}(?:开心|美好|难忘|有意义|太好了)/,
  /今后也要.{0,8}一起/,
  /只要.{0,10}一起.{0,10}就能/,
  /这大概就是.{0,12}吧/,
  /以后也请多多指教/,
  /明天也要(?:一起)?加油/,
  /只要不放弃/,
  /我们会一直走下去/,
];

const EXCLAMATION_RE = /[!！]/;

/** Sentence openers that read like a template when one speaker reuses them. */
const REPETITIVE_OPENERS = ["其实", "不过", "说起来", "那个", "话说"];

/**
 * Filler characters that would make any line look "covered" during prompt-coverage checks.
 * Multi-character phrases are deliberately absent: without a segmenter we only compare characters.
 */
const REQUEST_FUNCTION_CHARS = new Set([
  "的", "了", "着", "过", "吧", "呢", "吗", "啊", "呀", "哦", "嘛", "把", "被", "给",
  "和", "与", "及", "或", "是", "在", "从", "到", "向", "对", "为", "也", "都", "就", "还",
  "又", "很", "太", "更", "最", "不", "没", "要", "会", "能", "可", "让", "使", "请", "想",
  "一", "些", "点", "个", "这", "那", "们", "两", "二", "人", "场", "次", "段",
]);

const visibleLen = (text) => [...String(text || "").replace(/\s+/g, "")].length;

const HIGH_SEVERITY_CODES = new Set([
  "therapyCliche",
  "aiSlopPhrasing",
  "stageDirectionLeak",
  "moralizingEnding",
  "addressMismatch",
  "personaAddressOoc",
  "personaFactOoc",
  "personaTimelineOoc",
  "personaClicheOoc",
  "personaOoc",
]);

/**
 * Distinctive Han characters of a request/hook, with filler words, punctuation, digits and cast names
 * removed. Used for the zero-cost "did the user's ask actually land" check.
 */
const distinctiveChars = (text, castNames = []) => {
  let rest = String(text || "");
  for (const name of castNames) {
    if (String(name || "").length >= 2) rest = rest.split(name).join(" ");
  }
  const chars = new Set();
  for (const char of rest) {
    if (REQUEST_FUNCTION_CHARS.has(char)) continue;
    if (/[\s，。；、！？,.;!?…—～「」『』【】（）()\d]/.test(char)) continue;
    chars.add(char);
  }
  return [...chars];
};

/** Covered when at least two distinctive characters appear (or all of them when there are fewer). */
const isCovered = (chars, fullText) => {
  if (!chars.length) return true;
  const hits = chars.filter((char) => fullText.includes(char)).length;
  return hits >= 2 || hits === chars.length;
};

const leadingOpener = (text) => {
  const trimmed = String(text || "").replace(/^[「『“"'（(…—\s]+/, "");
  return REPETITIVE_OPENERS.find((opener) => trimmed.startsWith(opener)) || null;
};

/**
 * Deterministically lint a staged `dialogue` object (`{ lines: [{ id, say?, narrate?, text? }] }`).
 * Returns `{ ok, issueCount, issues, flaggedLineIds, shouldPolish }`.
 */
export const lintDialogue = (dialogue, { plan = null, personas = null, castWithPersonas = null } = {}) => {
  const lines = Array.isArray(dialogue?.lines) ? dialogue.lines : [];
  const sayLines = lines.filter((l) => l && l.say && typeof l.text === "string");
  const issues = [];

  const push = (issue) => issues.push(
    HIGH_SEVERITY_CODES.has(issue?.code) && !issue.severity
      ? { ...issue, severity: "high" }
      : issue,
  );

  // 1. Line-level checks: therapy-speak, stage-direction leaks, moralizing endings
  for (let i = 0; i < sayLines.length; i++) {
    const line = sayLines[i];
    const text = String(line.text || "");
    const lineId = line.id || `l${i + 1}`;

    for (const re of THERAPY_CLICHE_PATTERNS) {
      if (re.test(text)) {
        push({
          code: "therapyCliche",
          lineId,
          index: i,
          speaker: line.say,
          severity: "high",
          message: `台词出现 AI 说教/心理咨询腔（命中 ${re.source}），请改用具体物件、停顿或潜台词表达`,
        });
        break;
      }
    }

    for (const rule of AI_SLOP_PATTERNS) {
      if (rule.re.test(text)) {
        push({
          code: "aiSlopPhrasing",
          lineId,
          index: i,
          speaker: line.say,
          severity: "high",
          message: `命中人设禁用的${rule.label}，请改为符合角色口语与年龄的真实对话`,
        });
        break;
      }
    }

    if (hasZeroWidthChars(text)) {
      push({
        code: "zeroWidthChars",
        lineId,
        index: i,
        speaker: line.say,
        message: "台词中混入了不可见零宽字符，请清理",
      });
    }

    if (hasSpokenStageDirectionLeak(text) || STAGE_DIRECTION_LEAK_PATTERNS.some((re) => re.test(text))) {
      push({
        code: "stageDirectionLeak",
        lineId,
        index: i,
        speaker: line.say,
        message: "台词中混入了括号动作或第三人称叙述，请删除动作描写，只保留说出口的话",
      });
    }

    if (i >= Math.max(0, sayLines.length - 2)) {
      for (const re of MORALIZING_ENDING_PATTERNS) {
        if (re.test(text)) {
          push({
            code: "moralizingEnding",
            lineId,
            index: i,
            speaker: line.say,
            message: "结尾出现说教/总结收束句，请改成自然日常短句、小动作反应或未说完的余韵",
          });
          break;
        }
      }
    }
  }

  // 2. Pairwise address consistency check (if cast plan declared explicit pairwiseAddress).
  // Catches both the full display name and a 2-character surname used instead of the planned nickname.
  const addrs = Array.isArray(plan?.pairwiseAddress) ? plan.pairwiseAddress : [];
  const castById = new Map((plan?.cast || []).map((c) => [c.id, c]));
  if (addrs.length) {
    for (let i = 0; i < sayLines.length; i++) {
      const line = sayLines[i];
      const text = String(line.text || "");
      const lineId = line.id || `l${i + 1}`;
      for (const rule of addrs) {
        if (!rule || rule.from !== line.say || !rule.zh) continue;
        const zh = String(rule.zh).trim();
        if (!zh) continue;
        const target = castById.get(rule.to);
        const targetFull = target?.name ? String(target.name).trim() : "";
        if (targetFull && targetFull !== zh && !zh.includes(targetFull) && text.includes(targetFull)) {
          push({
            code: "addressMismatch",
            lineId,
            index: i,
            speaker: line.say,
            message: `称呼与设定不符：${line.say} 应称呼 ${rule.to} 为「${zh}」，而非「${targetFull}」`,
          });
          break;
        }
        // A 2-character surname is enough for a BanG Dream!-style misaddress (高松 rather than 灯),
        // but only when the planned nickname is not already in the line (it is often a substring of the full name).
        const familyName = targetFull.length >= 3 ? targetFull.slice(0, 2) : "";
        if (familyName.length === 2 && familyName !== zh && !zh.includes(familyName) &&
            !text.includes(zh) && text.includes(familyName)) {
          push({
            code: "addressMismatch",
            lineId,
            index: i,
            speaker: line.say,
            message: `称呼与设定不符：${line.say} 应称呼 ${rule.to} 为「${zh}」，而非姓氏「${familyName}」`,
          });
          break;
        }
      }
    }
  }

  // 3. Prompt coverage: explicit asks and canon hooks that never appear in any line.
  const understanding = plan?.understanding;
  if (understanding && sayLines.length) {
    const fullText = sayLines.map((l) => String(l.text || "")).join("\n");
    const anchorId = sayLines[0].id || "l1";
    const castNames = (plan?.cast || []).flatMap((c) =>
      [c?.name].filter((v) => typeof v === "string" && v.length >= 2));
    for (const request of (understanding.explicitRequests || []).slice(0, 4)) {
      const chars = distinctiveChars(request, castNames);
      if (!chars.length || isCovered(chars, fullText)) continue;
      push({
        code: "promptCoverageGap",
        lineId: anchorId,
        index: 0,
        speaker: sayLines[0].say,
        message: `用户明示要求「${request}」没有在任何台词里落地，请让人物在对话中自然提到相关的人/物/事`,
      });
    }
    const hooks = Array.isArray(understanding.canonHooks) ? understanding.canonHooks : [];
    if (hooks.length) {
      const hookChars = distinctiveChars(hooks.join("、"), castNames);
      if (hookChars.length && !isCovered(hookChars, fullText)) {
        push({
          code: "promptCoverageGap",
          lineId: anchorId,
          index: 0,
          speaker: sayLines[0].say,
          message: `官方钩子（${hooks.join("；")}）一个都没在台词里出现，请挑一个不突兀地自然带进对话`,
        });
      }
    }
  }

  // 4. Structural rhythm: > 4 consecutive lines with near-identical length (band <= 4 chars).
  // Emit at most one summary issue for the longest uniform run so mild cadence runs do not double-count.
  if (sayLines.length >= 5) {
    const lens = sayLines.map((l) => visibleLen(l.text));
    let bestRun = null;
    let runStart = 0;
    for (let i = 1; i <= lens.length; i++) {
      const slice = lens.slice(runStart, i);
      const minL = Math.min(...slice);
      const maxL = Math.max(...slice);
      if (i === lens.length || maxL - minL > 4 || minL < 8) {
        const isEndValid = i === lens.length && maxL - minL <= 4 && minL >= 8;
        const runLen = isEndValid ? slice.length : slice.length - 1;
        if (runLen >= 5 && (!bestRun || runLen > bestRun.runLen)) {
          const validSlice = isEndValid ? slice : slice.slice(0, -1);
          bestRun = {
            runStart,
            runLen,
            minL: Math.min(...validSlice),
            maxL: Math.max(...validSlice),
          };
        }
        runStart = i;
      }
    }
    if (bestRun) {
      const midIdx = bestRun.runStart + Math.floor(bestRun.runLen / 2);
      const midLine = sayLines[midIdx];
      push({
        code: "uniformCadence",
        lineId: midLine.id || `l${midIdx + 1}`,
        index: midIdx,
        speaker: midLine.say,
        message: `连续 ${bestRun.runLen} 句台词字数过于均匀（均在 ${bestRun.minL}~${bestRun.maxL} 字），请错开长短句节奏`,
      });
    }
  }

  // 5. Excessive exclamation density (> 28% across >= 6 speaking lines)
  if (sayLines.length >= 6) {
    const exclaimLines = sayLines.filter((l) => EXCLAMATION_RE.test(l.text));
    const share = exclaimLines.length / sayLines.length;
    if (share > 0.28) {
      const sample = exclaimLines[exclaimLines.length - 1];
      const idx = sayLines.indexOf(sample);
      push({
        code: "excessiveExclamation",
        lineId: sample.id || `l${idx + 1}`,
        index: idx,
        speaker: sample.say,
        message: `感叹号密度偏高（${Math.round(share * 100)}% > 28%），请把部分平淡句的叹号改为句号或省略号`,
      });
    }
  }

  // 6. Lecture walls: six or more consecutive long lines.
  let wallRun = 0;
  for (let i = 0; i < sayLines.length; i++) {
    if (visibleLen(sayLines[i].text) > 30) {
      wallRun += 1;
      if (wallRun === 6) {
        push({
          code: "monologueOverload",
          lineId: sayLines[i].id || `l${i + 1}`,
          index: i,
          speaker: sayLines[i].say,
          message: "连续 6 句以上都是长句，形成说教墙；请把其中几句拆成短反应、抢话或停顿",
        });
      }
    } else {
      wallRun = 0;
    }
  }

  // 7. Two-hander imbalance: one speaker owns > 72% of a scene with 10+ lines.
  if (sayLines.length >= 10) {
    const perSpeaker = new Map();
    for (const line of sayLines) perSpeaker.set(line.say, (perSpeaker.get(line.say) || 0) + 1);
    if (perSpeaker.size === 2) {
      const [dominant] = [...perSpeaker.entries()].sort((a, b) => b[1] - a[1]);
      if (dominant[1] / sayLines.length > 0.72) {
        const target = sayLines.find((line) => line.say === dominant[0]);
        push({
          code: "speakerImbalance",
          lineId: target?.id || sayLines[0].id || "l1",
          index: sayLines.indexOf(target),
          speaker: dominant[0],
          message: `双人场景里 ${dominant[0]} 占了 ${dominant[1]}/${sayLines.length} 句，另一人几乎没接上；请把部分解释性长句让给对方用短反应或反问接住`,
        });
      }
    }
  }

  // 8. Templated sentence openers reused by the same script.
  if (sayLines.length >= 6) {
    const occurrences = new Map();
    for (const line of sayLines) {
      const opener = leadingOpener(line.text);
      if (!opener) continue;
      const list = occurrences.get(opener) || [];
      list.push(line);
      occurrences.set(opener, list);
    }
    for (const [opener, list] of occurrences) {
      if (list.length < 3) continue;
      const last = list[list.length - 1];
      push({
        code: "repetitiveOpener",
        lineId: last.id || `l${sayLines.indexOf(last) + 1}`,
        index: sayLines.indexOf(last),
        speaker: last.say,
        message: `「${opener}……」这类句首填充词出现 ${list.length} 次，过于模板化；请换掉这一句的开头，直接从具体内容说起`,
      });
    }
  }

  // 8b. Ellipsis opener overuse: one character starting nearly half their lines with `……`.
  const bySpeaker = new Map();
  for (let i = 0; i < sayLines.length; i++) {
    const l = sayLines[i];
    const list = bySpeaker.get(l.say) || [];
    list.push({ line: l, index: i });
    bySpeaker.set(l.say, list);
  }
  for (const [speaker, entries] of bySpeaker) {
    if (entries.length < 6) continue;
    const ellipsisHits = entries.filter((e) => /^(?:……|\.\.\.)/.test(String(e.line.text || "").trim()));
    if (ellipsisHits.length / entries.length > 0.48) {
      const sample = ellipsisHits[Math.floor(ellipsisHits.length / 2)];
      push({
        code: "ellipsisOveruse",
        lineId: sample.line.id || `l${sample.index + 1}`,
        index: sample.index,
        speaker,
        message: `${speaker} 有 ${ellipsisHits.length}/${entries.length} 句以「……」开头，过度依赖省略号；请改成具体的动作指代、简短提问或自然接话`,
      });
    }
  }

  // 8c. Overall dialogue verbosity check: Bandori scenes average 13~20 chars/line with punchy short turns.
  if (sayLines.length >= 8) {
    const totalChars = sayLines.reduce((sum, l) => sum + visibleLen(l.text), 0);
    const avgChars = totalChars / sayLines.length;
    const shortCount = sayLines.filter((l) => visibleLen(l.text) <= 7).length;
    if (avgChars > 21.5) {
      const longest = [...sayLines].sort((a, b) => visibleLen(b.text) - visibleLen(a.text))[0];
      const idx = sayLines.indexOf(longest);
      push({
        code: "verboseCadence",
        lineId: longest.id || `l${idx + 1}`,
        index: idx,
        speaker: longest.say,
        message: `整体台词偏啰嗦（均长 ${avgChars.toFixed(1)} 字 > 21.5 字）；原作均长约 13~19 字，请精简冗长修饰并增加短回应`,
      });
    } else if (shortCount / sayLines.length < 0.08 && sayLines.length >= 14) {
      const sample = sayLines[Math.floor(sayLines.length / 2)];
      const idx = sayLines.indexOf(sample);
      push({
        code: "missingShortReactions",
        lineId: sample.id || `l${idx + 1}`,
        index: idx,
        speaker: sample.say,
        message: `缺少 2~7 字短反应句（当前 ${shortCount}/${sayLines.length}）；请穿插轻声停顿、反问或吐槽短句`,
      });
    }
  }

  // 9. Persona-grounded canon fact / timeline / addressing OOC checks.
  // Pass scene/plan eraHint cleanly so full persona pools containing both high-school & JHS variants
  // never falsely activate variant-only rules on the base character.
  const eraHint = [
    plan?.event || "",
    plan?.tone || "",
    plan?.setting?.location || "",
    ...(plan?.understanding?.explicitRequests || []),
    ...(plan?.understanding?.canonHooks || []),
  ].filter(Boolean).join(" ");
  const resolvedCast = Array.isArray(castWithPersonas) && castWithPersonas.length
    ? castWithPersonas
    : (Array.isArray(plan?.cast) && Array.isArray(personas) && personas.length
        ? plan.cast.map((c) => ({
            ...c,
            persona: c.persona || matchPersona(personas, {
              id: c.model,
              name: c.name,
              character: c.character || c.name,
            }, { eraHint }),
          }))
        : []);
  if (resolvedCast.length) {
    const oocIssues = checkPersonaOoc({ lines }, resolvedCast, { plan });
    for (const ooc of oocIssues) {
      if (!issues.some((x) => x.lineId === ooc.lineId && x.code === ooc.code)) {
        issues.push(ooc);
      }
    }
  }

  const flaggedLineIds = [...new Set(issues.map((x) => x.lineId).filter(Boolean))];
  const hasHighSeverity = issues.some((x) => HIGH_SEVERITY_CODES.has(x.code) || x.severity === "high");
  // Overall cadence metrics stay visible in `issues` / agent tools without double-counting
  // `uniformCadence` into an extra staged `polish` LLM pass on synthetic/uniform drafts.
  const ADVISORY_CADENCE_CODES = new Set(["verboseCadence", "missingShortReactions"]);
  const nonAdvisoryCount = issues.filter((x) => !ADVISORY_CADENCE_CODES.has(x.code)).length;
  const shouldPolish = hasHighSeverity || nonAdvisoryCount >= 2;

  return {
    ok: issues.length === 0,
    issueCount: issues.length,
    issues,
    flaggedLineIds,
    shouldPolish,
  };
};
