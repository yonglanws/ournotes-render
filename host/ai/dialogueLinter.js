// Official-fidelity deterministic anti-cliche dialogue linter (zero latency, zero LLM cost).
// Detects AI writing tells (therapy-speak, stage-direction leaks, moralizing endings, uniform cadence,
// excessive exclamation density, and pairwise address mismatches) so a conditional single-pass surgical
// polish can rewrite only flagged lines without touching the rest of the script.

const THERAPY_CLICHE_PATTERNS = [
  /其实我一直想说/,
  /谢谢你总是这么温柔/,
  /不管发生什么.{0,12}都在一起/,
  /今天的经历让我明白/,
  /我终于明白了/,
  /真正的意义/,
  /内心深处/,
  /温柔地包容/,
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
];

const EXCLAMATION_RE = /[!！]/;

const visibleLen = (text) => [...String(text || "").replace(/\s+/g, "")].length;

const HIGH_SEVERITY_CODES = new Set([
  "therapyCliche",
  "stageDirectionLeak",
  "moralizingEnding",
  "addressMismatch",
]);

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

  // 2. Pairwise address consistency check (if cast plan declared explicit pairwiseAddress)
  const addrs = Array.isArray(plan?.pairwiseAddress) ? plan.pairwiseAddress : [];
  const castById = new Map((plan?.cast || []).map((c) => [c.id, c]));
  if (addrs.length) {
    for (let i = 0; i < sayLines.length; i++) {
      const line = sayLines[i];
      const text = String(line.text || "");
      const lineId = line.id || `l${i + 1}`;
      for (const rule of addrs) {
        if (!rule || rule.from !== line.say || !rule.zh) continue;
        const target = castById.get(rule.to);
        const targetFull = target?.name ? String(target.name).trim() : "";
        // If the speaker uses the target's full display name when a distinct shorter nickname was planned
        if (targetFull && targetFull.length >= 3 && targetFull !== rule.zh &&
            !rule.zh.includes(targetFull) && text.includes(targetFull)) {
          push({
            code: "addressMismatch",
            lineId,
            index: i,
            speaker: line.say,
            message: `称呼与设定不符：${line.say} 应称呼 ${rule.to} 为「${rule.zh}」，而非「${targetFull}」`,
          });
          break;
        }
      }
    }
  }

  // 3. Structural rhythm: > 4 consecutive lines with near-identical length (band <= 4 chars).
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

  // 4. Excessive exclamation density (> 28% across >= 6 speaking lines)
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
