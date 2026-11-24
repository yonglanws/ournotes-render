// Official-fidelity deterministic anti-cliche dialogue linter (zero latency, zero LLM cost).
// Detects AI writing tells (therapy-speak, stage-direction leaks, moralizing endings, uniform cadence,
// excessive exclamation density, pairwise address mismatches, uncovered user requests, lecture walls,
// lopsided two-hander scenes and templated sentence openers) so a conditional single-pass surgical
// polish can rewrite only flagged lines without touching the rest of the script.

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
  "stageDirectionLeak",
  "moralizingEnding",
  "addressMismatch",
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
export const lintDialogue = (dialogue, { plan = null } = {}) => {
  const lines = Array.isArray(dialogue?.lines) ? dialogue.lines : [];
  const sayLines = lines.filter((l) => l && l.say && typeof l.text === "string");
  const issues = [];

  const push = (issue) => issues.push(issue);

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
          message: `台词出现 AI 说教/心理咨询腔（命中 ${re.source}），请改用具体物件、停顿或潜台词表达`,
        });
        break;
      }
    }

    for (const re of STAGE_DIRECTION_LEAK_PATTERNS) {
      if (re.test(text)) {
        push({
          code: "stageDirectionLeak",
          lineId,
          index: i,
          speaker: line.say,
          message: "台词中混入了括号动作或第三人称叙述，请删除动作描写，只保留说出口的话",
        });
        break;
      }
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

  const flaggedLineIds = [...new Set(issues.map((x) => x.lineId).filter(Boolean))];
  const hasHighSeverity = issues.some((x) => HIGH_SEVERITY_CODES.has(x.code));
  const shouldPolish = hasHighSeverity || issues.length >= 2;

  return {
    ok: issues.length === 0,
    issueCount: issues.length,
    issues,
    flaggedLineIds,
    shouldPolish,
  };
};
