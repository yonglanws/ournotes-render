// Semantic acting guardrails and context inference for BanG Dream! Our Notes (`exp_*` / `mtn_*`).
// Ported and adapted from MSST's `facialSemantics.ts` and `scenarioCues.ts` for Bandori Live2D conventions.

const stripSlotSuffix = (name) => String(name || "").trim().replace(/_(?:L|C|R)\d?(?:_omit)?$/i, "");

export const normalizeExprStem = (expression) => {
  const s = String(expression || "").trim().toLowerCase();
  return s.replace(/^exp_/, "");
};

export const normalizeMotionStem = (motion) => {
  const s = stripSlotSuffix(motion).toLowerCase();
  return s.replace(/^mtn_/, "");
};

// Dramatic context classification across user prompt / dialogue / scene beats.
const TENSION_RE = /生气|发火|吵架|争吵|哭|眼泪|泪|崩溃|绝望|害怕|恐惧|痛|伤心|难过|委屈|背叛|质问|怒|滚|闭嘴|受够了|闹够了|吵够了|(?:^|[，,！!。…\s])够了(?:[！!。…]|$)|讨厌|危机|糟糕|失踪|摔|受伤|冲突|僵持|阴影|黑暗|失控|泣|怒|喧嘩|ケンカ|辛い|苦しい|嫌い|許さない|angry|furious|cry|tears|conflict|crisis|argue|fight|pain|scared|betray/i;
const COMEDY_RE = /哈哈|噗|笑死|搞笑|吐槽|闹|玩笑|逗|捉弄|笨蛋|傻|尴尬|窘|慌张|手忙脚乱|闹剧|耍宝|恶作剧|吃货|贪吃|ツッコミ|笑|冗談|ドタバタ|funny|comedy|tease|prank|awkward|gag|haha|lol/i;
const COMFORT_RE = /安慰|放心|没关系|没事|温柔|鼓励|陪伴|拥抱|喝茶|奶茶|点心|蛋糕|夕阳|散步|休息|暖|谢谢|感谢|辛苦|大丈夫|安心|優しい|ありがとう|comfort|gentle|reassure|calm|relief|hug|tea|warm/i;
const URGENT_RE = /快|来不及|糟了|不好了|救命|赶快|立刻|马上|小心|危险|冲|急|急いで|大変|危ない|hurry|quick|urgent|watch out|emergency/i;

export const inferDramaticContext = ({ prompt = "", text = "", beats = [] } = {}) => {
  const chunks = [String(prompt || ""), String(text || "")];
  if (Array.isArray(beats)) {
    for (const b of beats) {
      if (b && typeof b === "object") {
        if (typeof b.say === "string" || typeof b.text === "string") chunks.push(String(b.text || ""));
        if (typeof b.narrate === "string") chunks.push(b.narrate);
      }
    }
  }
  const combined = chunks.join("\n");
  const tension = TENSION_RE.test(combined);
  const comedy = COMEDY_RE.test(combined);
  const comfort = COMFORT_RE.test(combined);
  const urgent = URGENT_RE.test(combined);
  return {
    tension,
    comedy,
    comfort,
    urgent,
    isCalmEveryday: !tension && !urgent,
    isComedyEveryday: comedy && !tension && !urgent,
  };
};

// Line sentiment / tone cues for Bandori bilingual (zh / ja / en) dialogue.
const FORCED_WRY_SMILE_RE = /苦笑|干笑|强笑|勉强笑|挤出.*笑|笑不出来|无奈地笑|自嘲|自暴自弃|bitter smile|forced smile|wry smile|自虐/i;
const LIGHT_TEASE_RE = /开玩笑|逗你|逗妳|骗你的|开个玩笑|吓到了吗|反应好可爱|噗嗤|哈哈.*逗|just kidding|teasing|gotcha|冗談|からか/i;
const FAREWELL_RE = /再见|拜拜|先走了|先回去了|明天见|下次见|保重|告别|一路顺风|じゃあね|またね|ばいばい|バイバイ|お先に|さよなら|bye|goodbye|see you/i;
const SING_RE = /哼唱|唱起|唱一首|唱歌|清唱|副歌|高音|练唱|试唱|啦啦啦|ラララ|歌う|歌って|sing|humming|melody|chorus/i;
const PROP_NOTE_RE = /笔记|本子|歌词本|写下来|记下来|翻开|日记|备忘|メモ|ノート|notebook|diary|lyrics/i;
const PROP_SPRAY_RE = /喷雾|喷一喷|香氛|降温|喷洒|スプレー|spray/i;
const MASK_RE = /面具|摘下|戴上|假面|仮面|マスク|mask/i;
const HARUHIKAGE_RE = /春日影|haruhikage|为什么.*演奏|なぜ春日影/i;

const LINE_HAPPY_RE = /开心|高兴|太好了|太棒了|好耶|期待|喜欢|最喜欢|幸福|快乐|哈哈|嘿嘿|嘻嘻|哇塞|好赞|好厉害|真棒|真好看|真甜|美味|好吃|啦啦|哼歌|♪|♫|嬉しい|楽しい|最高|大好き|やった|わーい|happy|yay|awesome|great|wonderful|love|delicious/i;
const LINE_WARM_RE = /谢谢|感谢|辛苦了|温柔|安心|放心|没关系|有你在|一起加油|欢迎|早安|晚安|ありがとう|お疲れ|安心|優しい|thank you|thanks|welcome|glad/i;
const LINE_SAD_RE = /难过|伤心|委屈|痛苦|后悔|抱歉|对不起|对不住|失落|孤单|寂寞|害怕|恐惧|不安|心痛|哭|呜呜|抽泣|绝望|无助|撑不住|好累|疲惫|遗憾|悲しい|寂しい|ごめん|すみません|辛い|怖い|不安|泣|疲れた|sad|sorry|lonely|scared|afraid|tired|pain|regret/i;
const LINE_ANGRY_RE = /生气|愤怒|烦死了|吵死了|闭嘴|受够了|闹够了|吵够了|(?:^|[，,！!。…\s])够了(?:[！!。…]|$)|滚|讨厌|可恶|混蛋|凭什么|太过分|岂有此理|别开玩笑了|胡说|别碰我|不要再|ふざけるな|うるさい|黙れ|嫌い|許さない|むかつく|angry|shut up|enough|annoying|hate|unbelievable|stop it/i;
const LINE_SURPRISED_RE = /什么[？！?!]|真的吗[？！?!]|不会吧|吓了一跳|居然|竟然|哎[？！?!]|诶[？！?!]|哇啊|天哪|不是吧|怎么会|えっ[？！?!]|うそ|本当[？！?!]|びっくり|まさか|what[?!]|really[?!]|no way|whoa|wait what/i;
const LINE_SHY_RE = /害羞|不好意思|脸红|别看|讨厌啦|才没有|才不是|怪不好意思|羞耻|恥ずかしい|べ、別に|照れ|blush|embarrassed|shy|n-no/i;
const LINE_THINKING_RE = /为什么|怎么回事|难道说|仔细想想|思考|琢磨|我想想|那个…|嗯…|或许|是不是|大概|也就是说|どうして|なぜ|かな|だろうか|考える|えっと|why|wonder|hmm|maybe|perhaps|think/i;
const LINE_SERIOUS_RE = /必须|认真|仔细|听好|严肃|决定|责任|约定|关键|问题在于|冷静|绝对|不能输|真面目|真剣|約束|覚悟|大事|serious|listen|must|promise|focus|important/i;
const LINE_TEASE_SMUG_RE = /哼哼|这还用说|小意思|包在我身上|看我的|笨蛋|反应真有趣|猜猜看|得意|ふふん|当然|任せて|バカ|heeh|smug|easy|piece of cake/i;

export const classifyLineTone = (text) => {
  const s = String(text || "").trim();
  const forcedWrySmile = FORCED_WRY_SMILE_RE.test(s);
  const lightTease = LIGHT_TEASE_RE.test(s);
  const farewell = FAREWELL_RE.test(s);
  const sing = SING_RE.test(s);
  const propNote = PROP_NOTE_RE.test(s);
  const propSpray = PROP_SPRAY_RE.test(s);
  const maskCue = MASK_RE.test(s);
  const haruhikageCue = HARUHIKAGE_RE.test(s);

  const happy = LINE_HAPPY_RE.test(s);
  const warm = LINE_WARM_RE.test(s);
  const sad = LINE_SAD_RE.test(s);
  const angry = LINE_ANGRY_RE.test(s);
  const surprised = LINE_SURPRISED_RE.test(s) || /[？！?!]{2,}/.test(s);
  const shy = LINE_SHY_RE.test(s);
  const thinking = LINE_THINKING_RE.test(s) || /[？?]$/.test(s);
  const serious = LINE_SERIOUS_RE.test(s);
  const smug = LINE_TEASE_SMUG_RE.test(s);

  return {
    text: s,
    forcedWrySmile,
    lightTease,
    farewell,
    sing,
    propNote,
    propSpray,
    maskCue,
    haruhikageCue,
    happy,
    warm,
    sad,
    angry,
    surprised,
    shy,
    thinking,
    serious,
    smug,
    isPositive: (happy || warm || lightTease || smug) && !sad && !angry,
    isNegative: (sad || angry) && !lightTease,
  };
};

// Map Bandori `exp_*` stems into semantic categories.
export const classifyExpressionCategory = (expression) => {
  const stem = normalizeExprStem(expression);
  if (!stem) return "unknown";
  if (/^(?:mal_)?(?:idle|absent)/.test(stem)) return "neutral";
  if (/^(?:mal_)?(?:bsmile|smile|cheer|heart|kirakira|special)/.test(stem)) return "happy";
  if (/^(?:grinning|smirk|sneer|kusogaki|jitome)/.test(stem)) return "wry";
  if (/^(?:mal_)?(?:kime|motivation|serious|gaze)/.test(stem)) return "determined";
  if (/^(?:thinking|question|puzzled)/.test(stem)) return "thinking";
  if (/^(?:mal_)?(?:shy|trance)/.test(stem)) return "shy";
  if (/^(?:surprised|amazed|shock|panic|spin)/.test(stem)) return "surprised";
  if (/^(?:sing)/.test(stem)) return "sing";
  if (/^(?:mal_)?(?:sad|cry|sdeprecate|pain|dispair|dispase|tired|pale|nervous|anxiety|salk|upset|shadow|nohighlight)/.test(stem)) {
    return "sad";
  }
  if (/^(?:mal_)?(?:angry|mad|dislike|envy|hatred|nope)/.test(stem)) return "angry";
  return "other";
};

export const classifyMotionCategory = (motion) => {
  const stem = normalizeMotionStem(motion);
  if (!stem) return "unknown";
  if (/^haruhikage/.test(stem)) return "exclusive_haruhikage";
  if (/^maskoff/.test(stem)) return "exclusive_maskoff";
  if (/^mal_rampage/.test(stem)) return "exclusive_mal_rampage";
  if (/^spray/.test(stem)) return "prop_spray";
  if (/^note/.test(stem)) return "prop_note";
  if (/^habit/.test(stem)) return "exclusive_habit";
  if (/^join/.test(stem)) return "exclusive_join";
  if (/^sing/.test(stem)) return "sing";
  if (/^(?:mal_)?bye/.test(stem)) return "farewell";
  if (/^(?:mal_)?(?:idle|ide)/.test(stem)) return "neutral";
  if (/^(?:mal_)?(?:smile|happy|wink|spin)/.test(stem)) return "happy";
  if (/^nod/.test(stem)) return "nod";
  if (/^(?:thinking|question|look|check)/.test(stem)) return "thinking";
  if (/^(?:serious|kime)/.test(stem)) return "determined";
  if (/^(?:surprised|jitabata)/.test(stem)) return "surprised";
  if (/^(?:mal_)?(?:sad|cry|nervous|denial)/.test(stem)) return "sad";
  if (/^(?:mal_)?(?:angry|scream|sneer|confrict)/.test(stem)) return "angry";
  return "other";
};

export const isCharacterSignatureMotionAllowed = (motion, { character = "", modelId = "", name = "" } = {}) => {
  const stem = normalizeMotionStem(motion);
  if (!stem) return true;
  const ident = `${character} ${modelId} ${name}`.toLowerCase();
  if (/^haruhikage/.test(stem)) {
    return /soyo|nagasaki|爽世|そよ|mygo|039/.test(ident);
  }
  if (/^(?:maskoff|mal_)/.test(stem)) {
    return /mujica|sakiko|uika|mutsumi|umiri|nyamu|mortis|祥子|初华|睦|海铃|喵梦|041|042|043|044|045/.test(ident);
  }
  return true;
};

export const isMotionAutoPickAllowed = (motion, context = {}) => {
  const stem = normalizeMotionStem(motion);
  if (!stem) return false;
  if (/^(?:haruhikage|maskoff|mal_|spray|note|habit|join|sing|bye|scream|confrict)/.test(stem)) return false;
  if (!isCharacterSignatureMotionAllowed(motion, context)) return false;
  return true;
};

export const isFacialCompatibleWithLine = (expression, text, context = {}) => {
  const cat = classifyExpressionCategory(expression);
  const stem = normalizeExprStem(expression);
  if (!stem || cat === "unknown" || cat === "neutral" || cat === "other") {
    return { compatible: true, category: cat };
  }
  const tone = classifyLineTone(text);

  // Hollow eyes / dark shadow / self-deprecation expressions never match happy/warm/playful lines.
  if (/^(?:shadow|nohighlight|dispair|dispase|hatred|sdeprecate|mad02|grinning|mal_pale|mal_sad|mal_angry)/.test(stem)) {
    const allowsDarkOrSelfDep = /^sdeprecate/.test(stem) ? (tone.sad || tone.forcedWrySmile) : (tone.angry || tone.sad);
    if (tone.isPositive || tone.lightTease || tone.happy || tone.warm || (!allowsDarkOrSelfDep && context.isCalmEveryday)) {
      return { compatible: false, category: cat, reason: `${expression} is dark/shadowed for positive or calm line` };
    }
  }
  if (cat === "sing" && !tone.sing) {
    return { compatible: false, category: cat, reason: `${expression} requires singing context` };
  }
  if (cat === "happy") {
    // Allow wry/smile04 only if explicitly forced-wry-smile; never bsmile/kirakira/heart/cheer on negative lines.
    if (tone.angry || (tone.sad && !tone.forcedWrySmile)) {
      return { compatible: false, category: cat, reason: `${expression} (happy) clashes with sad/angry dialogue` };
    }
    if (context.listenerTense && !tone.lightTease && !tone.happy) {
      return { compatible: false, category: cat, reason: `${expression} (happy) is too cheerful during tense scene` };
    }
  }
  if (cat === "wry") {
    if ((tone.sad && !tone.forcedWrySmile) || (tone.warm && !tone.lightTease && !tone.smug)) {
      return { compatible: false, category: cat, reason: `${expression} (wry/smug) clashes with sincere warm or crying line` };
    }
  }
  if (cat === "sad") {
    if (tone.happy && !tone.sad && !tone.forcedWrySmile && !tone.shy) {
      return { compatible: false, category: cat, reason: `${expression} (sad) clashes with cheerful dialogue` };
    }
  }
  if (cat === "angry") {
    if ((tone.happy || tone.warm) && !tone.angry && !tone.lightTease) {
      return { compatible: false, category: cat, reason: `${expression} (angry) clashes with cheerful/warm dialogue` };
    }
  }
  if (cat === "shy") {
    if (tone.angry && !tone.shy) {
      return { compatible: false, category: cat, reason: `${expression} (shy) clashes with hostile anger` };
    }
  }
  return { compatible: true, category: cat };
};

export const isMotionCompatibleWithLine = (motion, text, context = {}) => {
  const cat = classifyMotionCategory(motion);
  const stem = normalizeMotionStem(motion);
  if (!stem || cat === "unknown" || cat === "neutral" || cat === "nod" || cat === "other") {
    return { compatible: true, category: cat };
  }
  if (context.castInfo && !isCharacterSignatureMotionAllowed(motion, context.castInfo)) {
    return { compatible: false, category: cat, reason: `${motion} belongs to another character` };
  }
  const tone = classifyLineTone(text);

  if (cat === "exclusive_haruhikage" && !tone.haruhikageCue) {
    return { compatible: false, category: cat, reason: `${motion} requires Haruhikage context` };
  }
  if (cat === "exclusive_maskoff" && !tone.maskCue) {
    return { compatible: false, category: cat, reason: `${motion} requires mask-off context` };
  }
  if (cat === "prop_note" && !tone.propNote) {
    return { compatible: false, category: cat, reason: `${motion} implies notebook/lyrics prop not in line` };
  }
  if (cat === "prop_spray" && !tone.propSpray) {
    return { compatible: false, category: cat, reason: `${motion} implies spray prop not in line` };
  }
  if (cat === "sing" && !tone.sing) {
    return { compatible: false, category: cat, reason: `${motion} requires singing cue` };
  }
  if (cat === "farewell" && !tone.farewell) {
    return { compatible: false, category: cat, reason: `${motion} (farewell) used on non-farewell line` };
  }
  if (cat === "happy" && (tone.angry || (tone.sad && !tone.forcedWrySmile))) {
    return { compatible: false, category: cat, reason: `${motion} (happy/playful) clashes with sad/angry line` };
  }
  if (cat === "sad" && tone.happy && !tone.sad) {
    return { compatible: false, category: cat, reason: `${motion} (sad) clashes with cheerful line` };
  }
  if (cat === "angry" && (tone.happy || tone.warm) && !tone.angry) {
    return { compatible: false, category: cat, reason: `${motion} (angry) clashes with happy/warm line` };
  }
  if (/^(?:wink|spin|jitabata)$/.test(stem) && context.sceneTense >= 2 && !tone.comedy && !tone.surprised) {
    return { compatible: false, category: cat, reason: `${motion} (energetic/comedic) clashes with high tension` };
  }
  return { compatible: true, category: cat };
};

export const isCheerfulComedyContext = (text, dramaticContext = null) => {
  const tone = classifyLineTone(text);
  if (tone.angry || tone.sad) return false;
  if (tone.lightTease || tone.happy) return true;
  return Boolean(dramaticContext?.isComedyEveryday && !tone.serious);
};

export const updateSceneTenseAfterTalk = (prevState, { text = "", expression = "", motion = "" } = {}) => {
  const state = prevState && typeof prevState === "object"
    ? { tension: Number(prevState.tension) || 0, lastTone: prevState.lastTone || "neutral" }
    : { tension: 0, lastTone: "neutral" };
  const tone = classifyLineTone(text);
  const exprCat = classifyExpressionCategory(expression);
  const mtnCat = classifyMotionCategory(motion);

  if (tone.angry || exprCat === "angry" || mtnCat === "angry") {
    return { tension: 3, lastTone: "angry" };
  }
  if (tone.sad || exprCat === "sad" || mtnCat === "sad") {
    return { tension: Math.max(2, state.tension), lastTone: "sad" };
  }
  if (tone.serious || exprCat === "determined") {
    return { tension: Math.max(1, state.tension), lastTone: "serious" };
  }
  if (tone.lightTease || tone.happy || tone.warm) {
    return { tension: Math.max(0, state.tension - 1), lastTone: tone.lightTease ? "tease" : "positive" };
  }
  return { tension: Math.max(0, state.tension - 0.5), lastTone: state.lastTone };
};

const pickByPreference = (candidates, preferences, fallback = "") => {
  if (!Array.isArray(candidates) || !candidates.length) return fallback;
  const lowerMap = new Map(candidates.map((c) => [String(c).toLowerCase(), String(c)]));
  for (const pref of preferences) {
    const exact = lowerMap.get(pref.toLowerCase());
    if (exact) return exact;
    const hit = candidates.find((c) => String(c).toLowerCase().includes(pref.toLowerCase()));
    if (hit) return String(hit);
  }
  return fallback;
};

export const pickNeutralFacial = (expressions = []) =>
  pickByPreference(expressions, ["exp_idle01", "exp_idle", "idle01", "idle"], expressions[0] || "exp_idle01");

export const pickMoodMatchedFacial = (expressions = [], text = "", context = {}) => {
  const tone = classifyLineTone(text);
  let prefs = ["exp_idle01", "exp_idle"];
  if (tone.angry) prefs = ["exp_angry01", "exp_mad01", "exp_serious01", "exp_jitome01", "exp_idle01"];
  else if (tone.sad) prefs = ["exp_sad01", "exp_cry01", "exp_nervous01", "exp_upset01", "exp_idle01"];
  else if (tone.surprised) prefs = ["exp_surprised01", "exp_amazed01", "exp_shock01", "exp_idle01"];
  else if (tone.shy) prefs = ["exp_shy01", "exp_shy02", "exp_smile02", "exp_idle01"];
  else if (tone.smug || tone.lightTease) prefs = ["exp_grinning01", "exp_smirk01", "exp_smile03", "exp_smile01", "exp_idle01"];
  else if (tone.happy || tone.warm) {
    prefs = context.listenerTense
      ? ["exp_idle01", "exp_serious01", "exp_smile02"]
      : ["exp_smile01", "exp_bsmile01", "exp_smile02", "exp_idle01"];
  } else if (tone.thinking) prefs = ["exp_thinking01", "exp_question01", "exp_puzzled01", "exp_idle01"];
  else if (tone.serious) prefs = ["exp_serious01", "exp_kime01", "exp_idle01"];

  const chosen = pickByPreference(expressions, prefs, "");
  if (chosen && isFacialCompatibleWithLine(chosen, text, context).compatible) return chosen;
  for (const cand of expressions) {
    if (isFacialCompatibleWithLine(cand, text, context).compatible && classifyExpressionCategory(cand) !== "wry") {
      return cand;
    }
  }
  return pickNeutralFacial(expressions);
};

export const pickListenerFallbackFacial = (expressions = [], sceneTenseState = null, context = {}) => {
  const tense = Number(sceneTenseState?.tension || 0);
  const lastTone = sceneTenseState?.lastTone || "neutral";
  if (tense >= 2 || lastTone === "angry" || lastTone === "sad") {
    const prefs = lastTone === "angry"
      ? ["exp_serious01", "exp_nervous01", "exp_surprised01", "exp_sad01", "exp_idle01"]
      : ["exp_sad01", "exp_nervous01", "exp_serious01", "exp_idle01"];
    return pickByPreference(expressions, prefs, pickNeutralFacial(expressions));
  }
  if (lastTone === "positive" && !context.dramaticContext?.tension) {
    return pickByPreference(expressions, ["exp_smile01", "exp_smile02", "exp_idle01"], pickNeutralFacial(expressions));
  }
  return pickNeutralFacial(expressions);
};

export const characterActingProfile = (castId = "", castEntry = {}, persona = null) => {
  const ident = `${castId} ${castEntry?.character || ""} ${castEntry?.name || ""} ${castEntry?.model || ""}`.toLowerCase();
  const st = typeof persona === "object" && persona ? persona.structured : null;
  const ap = st?.actingProfile || null;
  const personaText = typeof persona === "string"
    ? persona
    : [
        persona?.summary,
        st?.coreMechanism,
        st?.corePersonality,
        st?.speechStyle?.raw,
        persona?.personality,
        persona?.speech,
        persona?.prompt,
        persona?.raw,
      ].filter(Boolean).join("\n");
  const combined = `${ident}\n${personaText}`;

  const quietStoic = /沉默|寡言|内向|高冷|冷静|面无表情|淡漠|少言|三无|静水|超龄沉稳|quiet|stoic|reserved|cool|tomori|燈|灯|mutsumi|睦|umiri|海铃|taki|立希|yukina|友希那|sayo|纱夜|sakiko|祥子|shizuku|宁月|nagi|琴平凪|凪|yuno|由乃|hotaru|汐见萤|萤|kanata|奏多/i.test(combined);
  const energetic = /元气|活泼|开朗|粘人|爱笑|吵闹|积极|乐观|高扬|阳光|中二|话痨|鬼马|energetic|cheerful|lively|anon|爱音|raana|乐奈|kokoro|心|kasumi|香澄|hagumi|育美|nyamu|喵梦|arale|阿拉蕾|chieri|千樱梨|mahoro|茉幌|nonoka|野乃花|yomogi|蓬咲|raika|蕾叶/i.test(combined);

  let temper = "balanced";
  if (ap && typeof ap.restrained === "boolean") {
    if (ap.restrained) temper = "restrained";
    else if (ap.temperament === "playful" || ap.temperament === "theatrical") temper = "expressive";
    else if (quietStoic && !energetic) temper = "restrained";
    else if (energetic && !quietStoic) temper = "expressive";
  } else {
    temper = quietStoic && !energetic ? "restrained" : energetic && !quietStoic ? "expressive" : "balanced";
  }

  return {
    temper,
    preferredSubtleMotions: temper === "restrained" ? ["mtn_nod", "mtn_thinking", "mtn_look", "mtn_idle"] : ["mtn_smile", "mtn_nod", "mtn_idle"],
    avoidExpressions: Array.isArray(ap?.avoidExpressions) ? ap.avoidExpressions : [],
    actingNote: typeof ap?.actingNote === "string" ? ap.actingNote : "",
  };
};

export const recommendActingForLine = ({
  text = "",
  castId = "",
  castEntry = {},
  persona = null,
  motions = [],
  expressions = [],
  isSpeaker = true,
  dramaticContext = null,
  sceneTense = null,
} = {}) => {
  const tone = classifyLineTone(text);
  const profile = characterActingProfile(castId, castEntry, persona);
  const listenerTense = !isSpeaker && Number(sceneTense?.tension || 0) >= 2;
  const expression = isSpeaker
    ? pickMoodMatchedFacial(expressions, text, { dramaticContext, listenerTense })
    : pickListenerFallbackFacial(expressions, sceneTense, { dramaticContext });

  const safeMotions = (Array.isArray(motions) ? motions : [])
    .filter((m) => isMotionAutoPickAllowed(m, {
      character: castEntry?.character, modelId: castEntry?.model, name: castEntry?.name,
    }) || (tone.farewell && /^farewell$/i.test(classifyMotionCategory(m))) || (tone.sing && classifyMotionCategory(m) === "sing"));

  let mtnPrefs = profile.temper === "restrained"
    ? ["mtn_idle01", "mtn_nod01", "mtn_thinking01", "mtn_serious01"]
    : ["mtn_idle01", "mtn_smile01", "mtn_nod01"];
  if (!isSpeaker) {
    // Listener defaults to idle/nod/look only — never steal loud body motions from speaker.
    mtnPrefs = Number(sceneTense?.tension || 0) >= 2
      ? ["mtn_serious01", "mtn_nervous01", "mtn_idle01"]
      : ["mtn_nod01", "mtn_look01", "mtn_idle01"];
  } else if (tone.farewell) {
    mtnPrefs = ["mtn_bye01", "mtn_bye02", "mtn_nod01", "mtn_idle01"];
  } else if (tone.sing) {
    mtnPrefs = ["mtn_sing01", "mtn_smile01", "mtn_idle01"];
  } else if (tone.angry) {
    mtnPrefs = ["mtn_angry01", "mtn_angry02", "mtn_serious01", "mtn_denial01", "mtn_idle01"];
  } else if (tone.sad) {
    mtnPrefs = ["mtn_sad01", "mtn_cry01", "mtn_sad02", "mtn_nervous01", "mtn_idle01"];
  } else if (tone.surprised) {
    mtnPrefs = ["mtn_surprised01", "mtn_surprised02", "mtn_jitabata01", "mtn_idle01"];
  } else if (tone.thinking) {
    mtnPrefs = ["mtn_thinking01", "mtn_question01", "mtn_look01", "mtn_idle01"];
  } else if (tone.happy || tone.warm) {
    mtnPrefs = profile.temper === "restrained"
      ? ["mtn_nod01", "mtn_smile01", "mtn_idle01"]
      : ["mtn_smile01", "mtn_smile02", "mtn_nod01", "mtn_idle01"];
  }

  let motion = pickByPreference(safeMotions, mtnPrefs, "");
  if (motion && !isMotionCompatibleWithLine(motion, text, {
    castInfo: castEntry, sceneTense: Number(sceneTense?.tension || 0),
  }).compatible) {
    motion = pickByPreference(safeMotions, ["mtn_idle01", "mtn_idle"], safeMotions[0] || "mtn_idle01");
  }
  return {
    expression: expression || "exp_idle01",
    motion: motion || (Array.isArray(motions) && motions[0]) || "mtn_idle01",
    temper: profile.temper,
  };
};

export const recommendDramaRestraint = ({ beats = [], prompt = "" } = {}) => {
  const ctx = inferDramaticContext({ prompt, beats });
  const list = Array.isArray(beats) ? beats : [];
  let spokenLines = 0;
  let cameraMoves = 0;
  let shakes = 0;
  for (const b of list) {
    if (!b || typeof b !== "object") continue;
    if ("say" in b || "narrate" in b) spokenLines += 1;
    if ("camera" in b || "move" in b || "angle" in b) cameraMoves += 1;
    if ("shake" in b || "cameraShake" in b) shakes += 1;
  }
  const hasDramaticPeak = ctx.tension || ctx.urgent;
  const maxCalmCameras = Math.max(2, Math.floor(Math.max(1, spokenLines) / 6));
  const maxCalmShakes = hasDramaticPeak ? 3 : 0;
  return {
    dramaticContext: ctx,
    spokenLines,
    cameraMoves,
    shakes,
    cameraRestraintWarning: ctx.isCalmEveryday && cameraMoves > maxCalmCameras
      ? `Calm everyday scene has ${cameraMoves} camera/move cuts (recommended <= ${maxCalmCameras})`
      : "",
    shakeRestraintWarning: shakes > maxCalmShakes
      ? (ctx.isCalmEveryday
          ? `Calm scene uses ${shakes} shake effects — reserve shake/cameraShake strictly for crisis/shock peaks`
          : `Scene uses ${shakes} shake effects — keep shake restraint (<= ${maxCalmShakes})`)
      : "",
  };
};
