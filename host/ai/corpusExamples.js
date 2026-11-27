// Ournotes-native band dialogue cadence excerpts & directing precedent formatter (BanG Dream! Our Notes ONLY).
// Used when adaptive RAG has no hits (or lacks dialogueVoice samples) so dialogue and directing stages
// follow authentic BanG Dream! Our Notes band rhythms without any foreign-domain contamination.

const BAND_EXCERPTS = [
  {
    id: "mygo",
    label: "MyGO!!!!!（日常练习与微妙拉扯）",
    keywords: /高松|灯|千早|爱音|长崎|素世|爽世|椎名|立希|要乐奈|乐奈|tomori|anon|soyo|taki|rana|mygo|ring/i,
    excerpt: `### 样例 A（MyGO!!!!! RiNG 练习间隙｜均值约12~16字，含大量短反应）
千早爱音：我说，Tomorin。\n你平时是怎么写歌词的呀？
高松灯：……？
千早爱音：就是选词的时候会注意什么之类的～！
高松灯：那个……把想到的写下来……
椎名立希：行了，爱音，别一大早缠着灯问东问西。\n……水拿去。
长崎素世：呵呵，真是热闹呢。\n不过立希，你的乐谱掉在地上了哦？
要乐奈：……抹茶芭菲。`,
  },
  {
    id: "avemujica",
    label: "Ave Mujica（克制试探与台前幕后）",
    keywords: /丰川|祥子|若叶|睦|三角|初华|八幡|海铃|祐天寺|若麦|墨提斯|sakiko|mutsumi|uika|umiri|nyamu|mortis|mujica/i,
    excerpt: `### 样例 B（Ave Mujica 排练室｜克制短句与停顿）
丰川祥子：刚才那段慢了半拍。\n再来一遍。
八幡海铃：明白。我这边调整一下。
祐天寺若麦：喂喂，小祥子也太严格了吧～
三角初华：不过，祥子说的也对。\n趁现在把那几小节顺下来吧。
若叶睦：……嗯。再来。`,
  },
  {
    id: "mugendai",
    label: "梦限大 MewType（阿宅高速神言与吐槽接球）",
    keywords: /仲町|阿拉蕾|千石|由乃|宫永|野乃花|峰月|律|藤|都子|薇欧拉|arale|yuno|nonoka|ritsu|miyako|viola|梦限大|mewtype/i,
    excerpt: `### 样例 C（梦限大 活动后聊曲｜短句接抛与反差）
仲町阿拉蕾：小由乃同学！！\n刚才那段Demo简直是天才！Professional！
千石由乃：仲町同学，声音太大了。
宫永野乃花：NoNo，小野乃也觉得超有力量感的～
峰月律：……小阿拉蕾。\n新歌词的截稿日不是今天吗？
仲町阿拉蕾：咿呀！？糟、糟糕糕糕糕～！！`,
  },
  {
    id: "millsage",
    label: "millsage / 茉团（车库日常与毒舌互关）",
    keywords: /伊泽|枣|琴平|凪|汐见|萤|和泉|朋花|滨崎|茉幌|泽海|奏多|natsume|nagi|hotaru|houka|mahoro|kanata|millsage|茉团/i,
    excerpt: `### 样例 D（millsage 车库排练｜自然口语与冷吐槽）
滨崎茉幌：奇怪，我的水壶去哪了？
琴平凪：啊哈。你又忘在玄关鞋柜上了，接好。
伊泽枣：真是的，连东西都管不好……\n拿去，新改好的谱子。
汐见萤：那个……前奏我可以随时开始。
和泉朋花：哼哼，那就拜托小萤啦？`,
  },
  {
    id: "ietan",
    label: "一家Dumb Rock! / 家团（Peace之家烟火气与直线球）",
    keywords: /四宫|宁月|梅里|千樱梨|矢仓|蓬咲|须贺|蕾叶|马桥|心玖|shizuku|chieri|yomogi|raika|miku|家团|peace/i,
    excerpt: `### 样例 E（一家Dumb Rock! Peace之家｜直球互动）
梅里千樱梨：锵——！！千樱梨大人带着豆芽菜回来了！！
须贺蕾叶：好好好，别把袋子甩水池里啊千梨——
梅里千樱梨：不是千梨，是千·樱·梨！！
四宫宁月：原来如此……豆芽菜在特价日买，我记下了。
矢仓蓬咲：那个……谢谢宁月。
马桥心玖：先把东西放进冰箱……宁月，记得关门哦。`,
  },
  {
    id: "general",
    label: "BanG Dream! Our Notes 通用对白节奏",
    keywords: /.*/,
    excerpt: `### 通用节奏样例（官方均值 13~20 字 + 短反应）
角色A：那个……其实……
角色B：怎么了？\n憋着不讲的话，我可要猜了哦。
角色A：……才不是那样。
角色B：好啦，那现在能说了吗？`,
  },
];

/**
 * Select Ournotes-native few-shot dialogue cadence excerpts matching the active cast and scene.
 */
export const selectBandFewShotExcerpts = (cast = [], scene = "") => {
  const haystack = `${scene} ${(cast || []).map((m) => `${m?.name || ""} ${m?.character || ""} ${m?.group || ""} ${m?.band || ""} ${m?.model || ""}`).join(" ")}`;
  const picked = [];
  for (const band of BAND_EXCERPTS) {
    if (band.id === "general") continue;
    if (band.keywords.test(haystack)) picked.push(band);
  }
  if (picked.length === 0) {
    picked.push(BAND_EXCERPTS[0], BAND_EXCERPTS[2]);
  } else if (picked.length === 1) {
    picked.push(BAND_EXCERPTS[BAND_EXCERPTS.length - 1]);
  }
  return picked.slice(0, 2).map((u) => u.excerpt).join("\n\n");
};

/**
 * Combine adaptive RAG retrieval results with Ournotes band fallback cadence samples.
 */
export const buildCanonDialogueReferenceBlock = (cast = [], scene = "", ragContext = null) => {
  const ragBlock = String(ragContext?.promptBlock || "").trim();
  if (!ragBlock) return selectBandFewShotExcerpts(cast, scene);
  const hasVoiceSamples = (ragContext?.sections?.dialogueVoice?.length || 0) > 0;
  const guardrail =
    "（以上官方参考只用于学习称呼、断句、潜台词与互动节奏，以及核对官方事实，严禁照抄原句或复述原事件。）";
  if (hasVoiceSamples) return `${ragBlock}\n\n${guardrail}`;
  return `${ragBlock}\n\n${guardrail}\n\n${selectBandFewShotExcerpts(cast, scene)}`;
};

/**
 * Return concise BanG Dream! Our Notes official directing guidelines for storyboard / director agents.
 */
export const getOfficialDirectingGuidelines = ({ castCount = 2, tone = "", isFlashback = false } = {}) => {
  const parts = [
    "1. 官方构图与站位：两人同台默认 left(3) / right(7) + middle(1.4×) focus:5；三人同台用 far-left(1) / center(5) / far-right(9) + near(1.2×) focus:5，近景只拍单人 close(2.8×, focus 指向该角色)。",
    "2. 镜头切换节奏：约 3~4 句换一次构图；close 停 1~2 句后必须拉回 middle/near，不连续切 close 也不要在 close 上结束全片。",
    "3. 动作与表情比例：约 75%~85% 台词在句首配 1 个贴合语气的 motion + expression（默认 exp_idle01，勿每句都笑）；约 15%~20% 静默保持；严禁把黑化阴影表情（exp_grinning01 / exp_shadow*）用于温暖、友好或日常收尾。",
    "4. 听者反应与视线：听者反应写进 actions（at: 0，每句最多 1 条）；双人戏每 3~4 句给 1 次 lookAt，低头回避用独立 look/lookY 并在结束时收回。",
    "5. 运镜与音效节制：日常/谈心戏保持克制（少量 slow zoom 1.03~1.10 或安静 pause）；只在台词确实对应动作时放 Se；情感转折处可先 bgm: \"stop\" 留白再切入。",
  ];
  if (castCount >= 3) {
    parts.push("6. 群像轮换：三人同台严禁使用 far(1.8×) 或群像 zoom 推近（会裁切两侧角色），需特写时只对单人 focus + close。");
  }
  if (isFlashback || /回忆|过去/.test(tone)) {
    parts.push("7. 回忆段落：使用淡白转场、postEffect（reminiscence1/2）或 frame（letterbox），结束时务必成对关闭（postEffectStop / frameStop）。");
  }
  return parts.join("\n");
};
