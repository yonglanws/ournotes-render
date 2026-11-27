// Official-style acting, directing, and continuity linter + repair for `ournotes.story-script/1`.
// Ported from MSST `officialLinter.ts` for Bandori / Our Notes command beats.

import {
  classifyExpressionCategory,
  classifyLineTone,
  classifyMotionCategory,
  inferDramaticContext,
  isCharacterSignatureMotionAllowed,
  isCheerfulComedyContext,
  isFacialCompatibleWithLine,
  isMotionCompatibleWithLine,
  normalizeMotionStem,
  pickListenerFallbackFacial,
  pickNeutralFacial,
  recommendDramaRestraint,
  updateSceneTenseAfterTalk,
} from "./actingSemantics.js";
import {
  alignScriptTtsEmotionsAndCaptions,
  hasSpokenStageDirectionLeak,
  hasZeroWidthChars,
  normalizeLineEscapes,
  repairSpokenStageDirections,
  stripZeroWidthChars,
} from "./ttsText.js";

const HEAVY_MOTION_CATS = new Set([
  "angry", "sad", "surprised", "exclusive_haruhikage", "exclusive_maskoff",
  "exclusive_mal_rampage", "prop_spray", "prop_note", "sing", "farewell",
]);
const LONG_TRAILING_STEMS = /^(?:haruhikage|maskoff|mal_rampage|spin|jitabata|sing|scream|confrict)/i;

const isNeutralOrSubtleMotion = (motion) => {
  if (!motion) return true;
  const stem = normalizeMotionStem(motion);
  return !stem || /^(?:idle|ide|nod|look)/.test(stem);
};

const modelMapFromCatalog = (doc, catalog) => {
  const map = new Map();
  if (!catalog || !Array.isArray(catalog.models)) return map;
  const byId = new Map(catalog.models.map((m) => [m.id, m]));
  for (const [castId, entry] of Object.entries(doc?.cast || {})) {
    const model = entry?.model ? byId.get(entry.model) : null;
    if (model) map.set(castId, model);
  }
  return map;
};

export const lintOfficialScript = (doc, { catalog = null, prompt = "", personaMap = null } = {}) => {
  const errors = [];
  const warnings = [];
  const push = (level, code, beatIndex, message, extra = {}) => {
    const item = { level, code, beatIndex, message, ...extra };
    if (level === "error") errors.push(item);
    else warnings.push(item);
  };

  if (!doc || !Array.isArray(doc.beats)) {
    push("error", "invalid_script", -1, "Script document must contain a beats array");
    return { errors, warnings, stats: {} };
  }

  const castIds = new Set(Object.keys(doc.cast || {}));
  const modelMap = modelMapFromCatalog(doc, catalog);
  const dramatic = inferDramaticContext({ prompt, beats: doc.beats });
  let sceneTense = { tension: 0, lastTone: "neutral" };

  if (typeof doc.title === "string" && hasZeroWidthChars(doc.title)) {
    push("warning", "zero_width_chars", -1, "Script title contains invisible zero-width characters");
  }

  const onStage = new Set();
  const slotByCast = new Map();
  const silentTurnsOnStage = new Map();
  const spokeCount = new Map();
  const nonIdleMotionsByCast = new Map();
  const distinctExprsByCast = new Map();

  let currentBgm = "";
  let frameOpen = false;
  let postEffectOpen = false;
  let dofOpen = false;
  let talkHidden = false;
  let fadeOutOpen = false;
  let consecutiveNear = 0;

  const trackPresence = (positionsObj) => {
    if (!positionsObj || typeof positionsObj !== "object") return;
    onStage.clear();
    slotByCast.clear();
    silentTurnsOnStage.clear();
    for (const [cid, posVal] of Object.entries(positionsObj)) {
      const slot = typeof posVal === "object" && posVal ? posVal.slot || posVal.at || posVal.pos : posVal;
      if (slot && slot !== "off") {
        onStage.add(cid);
        slotByCast.set(cid, String(slot));
        silentTurnsOnStage.set(cid, 0);
      }
    }
  };

  const SLOT_TO_POS_NUM = { "far-left": 1, left: 3, center: 5, right: 7, "far-right": 9 };
  const isOrphanLookTarget = (lookAt, speakerId) => {
    if (lookAt === undefined || lookAt === null || lookAt === "" || lookAt === "stop") return false;
    if (lookAt === speakerId) return true;
    const targetNum = typeof lookAt === "number" ? lookAt : SLOT_TO_POS_NUM[String(lookAt)];
    if (targetNum != null) {
      return ![...slotByCast.values()].some((sl) => SLOT_TO_POS_NUM[sl] === targetNum);
    }
    return false;
  };

  const noteCastMotion = (cid, motion) => {
    if (!cid || !motion) return;
    if (!isNeutralOrSubtleMotion(motion)) {
      nonIdleMotionsByCast.set(cid, (nonIdleMotionsByCast.get(cid) || 0) + 1);
    }
  };
  const noteCastExpr = (cid, expr) => {
    if (!cid || !expr) return;
    if (!distinctExprsByCast.has(cid)) distinctExprsByCast.set(cid, new Set());
    distinctExprsByCast.get(cid).add(String(expr));
  };

  for (let i = 0; i < doc.beats.length; i++) {
    const b = doc.beats[i];
    if (!b || typeof b !== "object") continue;

    if ("scene" in b) {
      if (frameOpen) push("warning", "unclosed_effect", i, "Previous frame effect was still open at scene transition");
      if (postEffectOpen) push("warning", "unclosed_effect", i, "Previous postEffect was still open at scene transition");
      if (dofOpen) push("warning", "unclosed_effect", i, "Previous DoF effect was still active at scene transition");
      frameOpen = false;
      postEffectOpen = false;
      dofOpen = false;
      consecutiveNear = 0;
      sceneTense = { tension: 0, lastTone: "neutral" };
      if (b.positions) trackPresence(b.positions);
      if ("bgm" in b && b.bgm) {
        if (currentBgm && currentBgm === b.bgm) {
          push("warning", "duplicate_bgm", i, `Duplicate BGM cue "${b.bgm}" while already playing`);
        }
        currentBgm = String(b.bgm);
      }
      continue;
    }

    if ("positions" in b && !("say" in b)) {
      trackPresence(b.positions);
    }
    if ("move" in b && b.to) {
      const slot = typeof b.to === "object" && b.to ? b.to.slot || b.to.pos : b.to;
      if (slot === "off") {
        onStage.delete(b.move);
        slotByCast.delete(b.move);
        silentTurnsOnStage.delete(b.move);
      } else if (slot) {
        onStage.add(b.move);
        slotByCast.set(b.move, String(slot));
        silentTurnsOnStage.set(b.move, 0);
      }
    }

    if ("bgm" in b && b.bgm) {
      if (currentBgm && currentBgm === b.bgm) {
        push("warning", "duplicate_bgm", i, `Duplicate BGM cue "${b.bgm}" while already playing`);
      }
      currentBgm = String(b.bgm);
    } else if ("bgmFade" in b || ("bgmVolume" in b && Number(b.bgmVolume) === 0)) {
      currentBgm = "";
    }

    if ("frame" in b && b.frame) frameOpen = true;
    if ("frameStop" in b) frameOpen = false;
    if ("postEffect" in b && (b.postEffect || b.effect)) postEffectOpen = true;
    if ("postEffectStop" in b) postEffectOpen = false;
    if (typeof b.dof === "number") dofOpen = b.dof > 0;
    if ("hideTalk" in b) talkHidden = Boolean(b.hideTalk);
    if ("talkWindow" in b) talkHidden = b.talkWindow === false;
    if ("fade" in b) fadeOutOpen = b.fade === "out";

    if ("camera" in b) {
      if (b.camera === "near") {
        consecutiveNear += 1;
        if (consecutiveNear >= 3) {
          push("warning", "close_burst", i, `Consecutive close-up camera ("near") burst (${consecutiveNear} in a row)`);
        }
      } else {
        consecutiveNear = 0;
      }
    }

    if ("action" in b) {
      const cid = b.action;
      const castEntry = doc.cast?.[cid] || {};
      const model = modelMap.get(cid);
      const nextBeat = doc.beats[i + 1];
      const nextIsShortSay = nextBeat && "say" in nextBeat && String(nextBeat.text || "").trim().length <= 4;
      if (b.motion) {
        noteCastMotion(cid, b.motion);
        if (!isCharacterSignatureMotionAllowed(b.motion, {
          character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name,
        })) {
          push("error", "character_exclusive_motion", i, `Motion "${b.motion}" is exclusive to another character`, { castId: cid });
        }
        if ((i === doc.beats.length - 1 || nextIsShortSay) && LONG_TRAILING_STEMS.test(normalizeMotionStem(b.motion))) {
          push("warning", "trailing_short_action_motion", i, `Long animation "${b.motion}" on trailing/brief action beat may be cut short`, { castId: cid });
        }
      }
      if (b.expression) {
        noteCastExpr(cid, b.expression);
        if (sceneTense.tension >= 2 && classifyExpressionCategory(b.expression) === "happy" &&
            !(nextBeat && "say" in nextBeat && isCheerfulComedyContext(nextBeat.text, dramatic))) {
          push("warning", "listener_tense_forced_smile", i, `Cheerful expression "${b.expression}" during tense scene`, { castId: cid });
        }
      }
      if (silentTurnsOnStage.has(cid)) silentTurnsOnStage.set(cid, 0);
    }

    if ("narrate" in b) {
      const nText = String(b.narrate || "");
      if (hasZeroWidthChars(nText)) {
        push("warning", "zero_width_chars", i, "Narration contains invisible zero-width characters");
      }
      if (hasSpokenStageDirectionLeak(nText)) {
        push("warning", "stage_direction_leak", i, "Narration contains parenthetical stage cue");
      }
    }

    if ("say" in b) {
      const cid = b.say;
      const text = String(b.text || "");
      const castEntry = doc.cast?.[cid] || {};
      const model = modelMap.get(cid);

      if (!castIds.has(cid)) {
        push("error", "invalid_say_cast", i, `Unknown speaker "${cid}" not declared in cast`, { castId: cid });
      }
      if (!text.trim()) {
        push("error", "empty_spoken_line", i, "Spoken dialogue beat has empty text", { castId: cid });
      }
      if (hasZeroWidthChars(text) || hasZeroWidthChars(b.ttsText) || hasZeroWidthChars(b.ttsCaption)) {
        push("warning", "zero_width_chars", i, "Spoken beat or TTS field contains zero-width characters", { castId: cid });
      }
      if (/\\+[rn]|\\$/m.test(text)) {
        push("warning", "literal_backslash_escape", i, `Spoken text contains literal backslash or \\n escape: "${text.slice(0, 40)}"`, { castId: cid });
      }
      if (hasSpokenStageDirectionLeak(text)) {
        push("warning", "stage_direction_leak", i, `Spoken text leaks stage direction: "${text.slice(0, 40)}"`, { castId: cid });
      }

      spokeCount.set(cid, (spokeCount.get(cid) || 0) + 1);
      if (b.motion) noteCastMotion(cid, b.motion);
      if (b.expression) noteCastExpr(cid, b.expression);

      const speakerCompatFace = b.expression
        ? isFacialCompatibleWithLine(b.expression, text, { isCalmEveryday: dramatic.isCalmEveryday })
        : { compatible: true };
      if (!speakerCompatFace.compatible) {
        push("warning", "facial_line_mismatch", i, speakerCompatFace.reason || `Expression "${b.expression}" clashes with line`, { castId: cid });
      }

      const speakerCompatMotion = b.motion
        ? isMotionCompatibleWithLine(b.motion, text, {
            castInfo: { character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name },
            sceneTense: sceneTense.tension,
          })
        : { compatible: true };
      if (!speakerCompatMotion.compatible) {
        const level = /belongs to another character|Haruhikage|mask-off/i.test(speakerCompatMotion.reason || "") ? "error" : "warning";
        push(level, "motion_line_mismatch", i, speakerCompatMotion.reason || `Motion "${b.motion}" clashes with line`, { castId: cid });
      }

      if (b.motion && text.trim().length <= 4 && LONG_TRAILING_STEMS.test(normalizeMotionStem(b.motion))) {
        push("warning", "trailing_short_action_motion", i, `Long motion "${b.motion}" attached to very short utterance`, { castId: cid });
      }

      // TTS emotion alignment check
      if (b.emotion) {
        const tone = classifyLineTone(text);
        if ((b.emotion === "开心" || b.emotion === "高兴") && (tone.angry || (tone.sad && !tone.forcedWrySmile))) {
          push("warning", "tts_emotion_mismatch", i, `TTS emotion "${b.emotion}" contradicts sad/angry line`, { castId: cid });
        } else if ((b.emotion === "悲伤" || b.emotion === "哭泣" || b.emotion === "难过") && tone.lightTease && !tone.sad) {
          push("warning", "tts_emotion_mismatch", i, `TTS emotion "${b.emotion}" carries stale sadness onto light teasing`, { castId: cid });
        }
      }

      const speakerHasHeavyMotion = Boolean(b.motion && !isNeutralOrSubtleMotion(b.motion));
      const reactedCast = new Set([cid]);
      const lineTone = classifyLineTone(text);
      const effectiveTense = sceneTense.tension >= 2 || lineTone.angry || lineTone.sad;

      if (Array.isArray(b.actions)) {
        for (const act of b.actions) {
          if (!act || typeof act !== "object") continue;
          const actorId = act.cast || cid;
          reactedCast.add(actorId);
          if (act.motion) noteCastMotion(actorId, act.motion);
          if (act.expression) noteCastExpr(actorId, act.expression);

          if (actorId !== cid && act.motion && !isNeutralOrSubtleMotion(act.motion)) {
            const at = Number(act.at || 0);
            const mCat = classifyMotionCategory(act.motion);
            if (at === 0 && speakerHasHeavyMotion) {
              push("warning", "simultaneous_body_motion_collision", i,
                `Listener "${actorId}" starts "${act.motion}" at at=0 simultaneously with speaker body motion "${b.motion}"`,
                { castId: actorId });
            } else if (at > 0 && HEAVY_MOTION_CATS.has(mCat)) {
              push("warning", "staggered_listener_body_motion", i,
                `Listener "${actorId}" performs heavy body motion "${act.motion}" mid-line (at=${at})`,
                { castId: actorId });
            }
          }

          if (actorId !== cid && act.expression && effectiveTense &&
              classifyExpressionCategory(act.expression) === "happy" &&
              !isCheerfulComedyContext(text, dramatic)) {
            push("warning", "listener_tense_forced_smile", i,
              `Listener "${actorId}" smiles ("${act.expression}") during tense moment`,
              { castId: actorId });
          }
        }
      }

      if (b.lookAt && isOrphanLookTarget(b.lookAt, cid)) {
        push("warning", "orphan_look_target", i,
          `lookAt "${b.lookAt}" points to an empty stage position or self (${cid})`, { castId: cid });
      }
      if (b.lookAt) reactedCast.add(b.lookAt);

      // Update listener freeze counters
      for (const stageCid of onStage) {
        if (reactedCast.has(stageCid)) {
          silentTurnsOnStage.set(stageCid, 0);
        } else {
          const streak = (silentTurnsOnStage.get(stageCid) || 0) + 1;
          silentTurnsOnStage.set(stageCid, streak);
          if (streak === 4) {
            push("warning", "listener_frozen", i, `On-stage character "${stageCid}" has remained unreactive for 4 turns`, { castId: stageCid });
          }
        }
      }

      sceneTense = updateSceneTenseAfterTalk(sceneTense, {
        text,
        expression: b.expression || "",
        motion: b.motion || "",
      });
    }
  }

  if (frameOpen) push("warning", "unclosed_effect", doc.beats.length - 1, "frame effect left open at end of script");
  if (Array.isArray(catalog?.music) && catalog.music.length > 0 && !doc.beats.some((b) => b && (b.bgm || b.music))) {
    push("warning", "missing_bgm", 0, "Script has no BGM cue despite available catalog music");
  }
  if (postEffectOpen) push("warning", "unclosed_effect", doc.beats.length - 1, "postEffect left open at end of script");
  if (dofOpen) push("warning", "unclosed_effect", doc.beats.length - 1, "DoF effect left active at end of script");
  if (talkHidden) push("warning", "unclosed_effect", doc.beats.length - 1, "talkWindow left hidden at end of script");
  if (fadeOutOpen) {
    // Only warn if fade: out is followed by content instead of closing the script.
    const lastFadeIdx = doc.beats.findLastIndex((b) => b && "fade" in b && b.fade === "out");
    if (lastFadeIdx >= 0 && lastFadeIdx < doc.beats.length - 2) {
      push("warning", "unclosed_effect", lastFadeIdx, "fade: out left screen black before trailing beats");
    }
  }

  // Zero-motion active speaker check on substantial scripts.
  const totalSay = [...spokeCount.values()].reduce((a, n) => a + n, 0);
  if (totalSay >= 8) {
    for (const [cid, lines] of spokeCount.entries()) {
      if (lines >= 3 && (nonIdleMotionsByCast.get(cid) || 0) === 0 && (distinctExprsByCast.get(cid)?.size || 0) <= 1) {
        push("warning", "zero_motion_cast", -1, `Active speaker "${cid}" (${lines} lines) has no motion or expression variety`, { castId: cid });
      }
    }
  }

  const restraint = recommendDramaRestraint({ beats: doc.beats, prompt });
  if (restraint.cameraRestraintWarning) {
    push("warning", "camera_restraint", -1, restraint.cameraRestraintWarning);
  }
  if (restraint.shakeRestraintWarning) {
    push("warning", "shake_restraint", -1, restraint.shakeRestraintWarning);
  }

  return {
    errors,
    warnings,
    stats: {
      totalBeats: doc.beats.length,
      spokenLines: restraint.spokenLines,
      cameraMoves: restraint.cameraMoves,
      shakes: restraint.shakes,
      dramaticContext: restraint.dramaticContext,
      personaCount: personaMap?.size || 0,
    },
  };
};

export const syncBeatEmotionContinuity = (doc, { catalog = null, prompt = "" } = {}) => {
  if (!doc || !Array.isArray(doc.beats)) return { fixedCount: 0, fixes: [] };
  const fixes = [];
  const modelMap = modelMapFromCatalog(doc, catalog);
  const dramatic = inferDramaticContext({ prompt, beats: doc.beats });
  let sceneTense = { tension: 0, lastTone: "neutral" };

  let currentBgm = "";
  let frameOpen = false;
  let postEffectOpen = false;
  let dofOpen = false;
  const isDofCapableBeat = (beat) =>
    "say" in beat || "narrate" in beat || "positions" in beat || "action" in beat || "camera" in beat;
  const slotByCast = new Map();
  let currentCamera = "middle";
  const trackCam = (b) => {
    const raw = typeof b?.camera === "string" ? b.camera : b?.camera?.distance;
    if (raw && raw !== "close" && raw !== "very-close" && raw !== "macro") currentCamera = raw;
  };
  const SLOT_TO_POS_NUM = { "far-left": 1, left: 3, center: 5, right: 7, "far-right": 9 };
  const updateSlots = (posObj) => {
    if (!posObj || typeof posObj !== "object") return;
    slotByCast.clear();
    for (const [cid, posVal] of Object.entries(posObj)) {
      const slot = typeof posVal === "object" && posVal ? posVal.slot || posVal.at || posVal.pos : posVal;
      if (slot && slot !== "off") slotByCast.set(cid, String(slot));
    }
  };
  const fixOrphanLookAt = (owner, targetVal, beatIdx) => {
    if (targetVal === undefined || targetVal === null || targetVal === "" || targetVal === "stop") return targetVal;
    const ownerId = owner.say || owner.action || owner.cast || "";
    const targetNum = typeof targetVal === "number" ? targetVal : SLOT_TO_POS_NUM[String(targetVal)];
    const isEmptySlot = targetNum != null && ![...slotByCast.values()].some((sl) => SLOT_TO_POS_NUM[sl] === targetNum);
    if (isEmptySlot || (ownerId && targetVal === ownerId)) {
      const partner = [...slotByCast.keys()].find((id) => id !== ownerId);
      if (partner) {
        fixes.push(`beat ${beatIdx}: redirected orphan lookAt "${targetVal}" -> "${partner}"`);
        return partner;
      }
      fixes.push(`beat ${beatIdx}: cleared orphan lookAt "${targetVal}" (no partner on stage)`);
      return null;
    }
    return targetVal;
  };

  for (let i = 0; i < doc.beats.length; i++) {
    const b = doc.beats[i];
    if (!b || typeof b !== "object") continue;

    if ("scene" in b) {
      if (dofOpen) {
        doc.beats.splice(i, 0, { camera: slotByCast.size >= 3 ? "near" : currentCamera, dof: 0 });
        i += 1;
        dofOpen = false;
        fixes.push(`beat ${i}: closed dangling dof before scene transition`);
      }
      if (frameOpen) {
        doc.beats.splice(i, 0, { frameStop: true });
        i += 1;
        frameOpen = false;
        fixes.push(`beat ${i}: closed dangling frame before scene transition`);
      }
      if (postEffectOpen) {
        doc.beats.splice(i, 0, { postEffectStop: true });
        i += 1;
        postEffectOpen = false;
        fixes.push(`beat ${i}: closed dangling postEffect before scene transition`);
      }
      sceneTense = { tension: 0, lastTone: "neutral" };
      if (b.positions) updateSlots(b.positions);
      currentCamera = slotByCast.size >= 3 ? "near" : "middle";
      trackCam(b);
      if ("bgm" in b && b.bgm) {
        if (currentBgm && currentBgm === b.bgm) {
          delete b.bgm;
          fixes.push(`beat ${i}: removed duplicate BGM "${currentBgm}" on scene`);
        } else {
          currentBgm = String(b.bgm);
        }
      }
      if (typeof b.dof === "number" && b.dof > 0) {
        if (!b.dofTarget && b.dofLayers === 2) {
          b.dofLayers = 0;
          fixes.push(`beat ${i}: switched un-targeted scene dofLayers=2 to background layer 0`);
        }
        dofOpen = true;
      }
      continue;
    }

    if (dofOpen) {
      if ("fade" in b) {
        doc.beats.splice(i, 0, { camera: slotByCast.size >= 3 ? "near" : currentCamera, dof: 0 });
        i += 1;
        dofOpen = false;
        fixes.push(`beat ${i}: closed active dof before fade`);
      } else if (!("dof" in b) || b.dof === undefined) {
        if (isDofCapableBeat(b)) {
          b.dof = 0;
          dofOpen = false;
          fixes.push(`beat ${i}: auto-reset dof=0 after previous dof shot`);
        } else {
          doc.beats.splice(i, 0, { camera: slotByCast.size >= 3 ? "near" : currentCamera, dof: 0 });
          i += 1;
          dofOpen = false;
          fixes.push(`beat ${i}: inserted dof=0 reset after previous dof shot`);
        }
      } else if (typeof b.dof === "number") {
        dofOpen = b.dof > 0;
      }
    } else if (typeof b.dof === "number" && b.dof > 0) {
      if (b.dofTarget && "say" in b && b.dofTarget === b.say) {
        delete b.dofTarget;
        b.dofLayers = 0;
        fixes.push(`beat ${i}: cleared speaker dofTarget to keep face sharp`);
      } else if (!b.dofTarget && b.dofLayers === 2) {
        b.dofLayers = 0;
        fixes.push(`beat ${i}: switched un-targeted dofLayers=2 to background layer 0`);
      }
      dofOpen = true;
    } else if (typeof b.dof === "number" && b.dof === 0) {
      dofOpen = false;
    }
    trackCam(b);

    if ("positions" in b && !("say" in b)) updateSlots(b.positions);
    if ("move" in b && b.to) {
      const slot = typeof b.to === "object" && b.to ? b.to.slot || b.to.pos : b.to;
      if (slot === "off") slotByCast.delete(b.move);
      else if (slot) slotByCast.set(b.move, String(slot));
    }

    if ("bgm" in b && b.bgm) {
      if (currentBgm && currentBgm === b.bgm) {
        delete b.bgm;
        if (!Object.keys(b).length) {
          doc.beats.splice(i, 1);
          i -= 1;
        }
        fixes.push(`beat ${i}: removed duplicate BGM "${currentBgm}"`);
        continue;
      }
      currentBgm = String(b.bgm);
    } else if ("bgmFade" in b || ("bgmVolume" in b && Number(b.bgmVolume) === 0)) {
      currentBgm = "";
    }

    if ("frame" in b && b.frame) frameOpen = true;
    if ("frameStop" in b) frameOpen = false;
    if ("postEffect" in b && (b.postEffect || b.effect)) postEffectOpen = true;
    if ("postEffectStop" in b) postEffectOpen = false;

    if ("action" in b) {
      const cid = b.action;
      const exprs = modelMap.get(cid)?.expressions || [];
      const nextBeat = doc.beats[i + 1];
      if (b.expression && sceneTense.tension >= 2 && classifyExpressionCategory(b.expression) === "happy" &&
          !(nextBeat && "say" in nextBeat && isCheerfulComedyContext(nextBeat.text, dramatic))) {
        const replacement = pickListenerFallbackFacial(exprs, sceneTense, { dramaticContext: dramatic });
        b.expression = replacement;
        fixes.push(`beat ${i}: replaced tense forced smile on ${cid} with ${replacement}`);
      }
      continue;
    }

    if ("say" in b) {
      const cid = b.say;
      const text = String(b.text || "");
      if (b.lookAt !== undefined) {
        const nextLook = fixOrphanLookAt(b, b.lookAt, i);
        if (nextLook === null) delete b.lookAt;
        else b.lookAt = nextLook;
      }
      const speakerHasHeavyMotion = Boolean(b.motion && !isNeutralOrSubtleMotion(b.motion));
      const lineTone = classifyLineTone(text);
      const effectiveTenseState = (lineTone.angry || lineTone.sad)
        ? { tension: Math.max(2, sceneTense.tension), lastTone: lineTone.angry ? "angry" : "sad" }
        : sceneTense;

      if (Array.isArray(b.actions)) {
        for (const act of b.actions) {
          if (!act || typeof act !== "object") continue;
          const actorId = act.cast || cid;
          const exprs = modelMap.get(actorId)?.expressions || [];

          if (actorId !== cid && act.motion && !isNeutralOrSubtleMotion(act.motion)) {
            const at = Number(act.at || 0);
            const mCat = classifyMotionCategory(act.motion);
            if ((at === 0 && speakerHasHeavyMotion) || (at > 0 && HEAVY_MOTION_CATS.has(mCat))) {
              const oldMtn = act.motion;
              const safeMotions = modelMap.get(actorId)?.motions || [];
              const nodOrIdle = safeMotions.find((m) => /^mtn_(?:nod|idle)/i.test(m)) || "";
              if (nodOrIdle) act.motion = nodOrIdle;
              else delete act.motion;
              fixes.push(`beat ${i}: softened simultaneous/staggered listener motion "${oldMtn}" on ${actorId}`);
            }
          }

          if (actorId !== cid && act.expression && effectiveTenseState.tension >= 2 &&
              classifyExpressionCategory(act.expression) === "happy" &&
              !isCheerfulComedyContext(text, dramatic)) {
            const replacement = pickListenerFallbackFacial(exprs, effectiveTenseState, { dramaticContext: dramatic });
            act.expression = replacement;
            fixes.push(`beat ${i}: replaced listener forced smile on ${actorId} with ${replacement}`);
          }
        }
      }

      // Also fix speaker incompatible expression if scene tense/sad/angry makes happy look broken
      if (b.expression && !isFacialCompatibleWithLine(b.expression, text, { isCalmEveryday: dramatic.isCalmEveryday }).compatible) {
        const exprs = modelMap.get(cid)?.expressions || [];
        const fallback = pickNeutralFacial(exprs);
        fixes.push(`beat ${i}: replaced incompatible facial "${b.expression}" on ${cid} with "${fallback}"`);
        b.expression = fallback;
      }

      sceneTense = updateSceneTenseAfterTalk(sceneTense, {
        text,
        expression: b.expression || "",
        motion: b.motion || "",
      });
    }
  }

  if (frameOpen) {
    doc.beats.push({ frameStop: true });
    fixes.push("tail: closed open frame effect");
  }
  if (postEffectOpen) {
    doc.beats.push({ postEffectStop: true });
    fixes.push("tail: closed open postEffect");
  }
  if (dofOpen) {
    doc.beats.push({ camera: slotByCast.size >= 3 ? "near" : currentCamera, dof: 0 });
    fixes.push("tail: closed open dof effect");
  }

  return { fixedCount: fixes.length, fixes };
};

export const repairActingHygieneInvariants = (doc, { catalog = null, prompt = "", personaMap = null } = {}) => {
  if (!doc || !Array.isArray(doc.beats)) return { fixedCount: 0, fixes: [] };
  const fixes = [];

  if (typeof doc.title === "string" && hasZeroWidthChars(doc.title)) {
    doc.title = stripZeroWidthChars(doc.title);
    fixes.push("title: stripped zero-width chars");
  }

  const modelMap = modelMapFromCatalog(doc, catalog);
  for (let i = 0; i < doc.beats.length; i++) {
    const b = doc.beats[i];
    if (!b || typeof b !== "object") continue;

    if ("narrate" in b && typeof b.narrate === "string") {
      const cleaned = repairSpokenStageDirections(b.narrate);
      if (cleaned && cleaned !== b.narrate) {
        b.narrate = cleaned;
        fixes.push(`beat ${i}: cleaned narration text`);
      }
    }

    if ("say" in b) {
      if (typeof b.text === "string") {
        const cleaned = repairSpokenStageDirections(normalizeLineEscapes(b.text));
        if (cleaned && cleaned !== b.text) {
          b.text = cleaned;
          fixes.push(`beat ${i}: removed stage-direction leak / escaped newlines / zero-width chars from dialogue`);
        }
      }
      const cid = b.say;
      const castEntry = doc.cast?.[cid] || {};
      const model = modelMap.get(cid);
      if (b.motion && !isCharacterSignatureMotionAllowed(b.motion, {
        character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name,
      })) {
        const fallback = (model?.motions || []).find((m) => /^mtn_idle/i.test(m)) || model?.defaultMotion || "";
        if (fallback) b.motion = fallback;
        else delete b.motion;
        fixes.push(`beat ${i}: stripped character-exclusive motion on ${cid}`);
      }
      if (b.motion && String(b.text || "").trim().length <= 4 && LONG_TRAILING_STEMS.test(normalizeMotionStem(b.motion))) {
        const fallback = (model?.motions || []).find((m) => /^mtn_(?:nod|idle)/i.test(m)) || model?.defaultMotion || "";
        if (fallback) b.motion = fallback;
        else delete b.motion;
        fixes.push(`beat ${i}: replaced long motion on short line (${cid})`);
      }
    }

    if ("action" in b && b.motion) {
      const cid = b.action;
      const castEntry = doc.cast?.[cid] || {};
      const model = modelMap.get(cid);
      if (!isCharacterSignatureMotionAllowed(b.motion, {
        character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name,
      })) {
        const fallback = (model?.motions || []).find((m) => /^mtn_idle/i.test(m)) || model?.defaultMotion || "";
        if (fallback) b.motion = fallback;
        else delete b.motion;
        fixes.push(`beat ${i}: stripped character-exclusive motion on action ${cid}`);
      }
    }
  }

  const ttsRes = alignScriptTtsEmotionsAndCaptions(doc, { prompt });
  if (ttsRes.updated > 0 || ttsRes.strippedZwc > 0 || ttsRes.specialSceneDemoted > 0) {
    fixes.push(`tts: aligned ${ttsRes.updated} beat(s), stripped ${ttsRes.strippedZwc} zwc, demoted ${ttsRes.specialSceneDemoted} specialScene`);
  }

  const contRes = syncBeatEmotionContinuity(doc, { catalog, prompt, personaMap });
  fixes.push(...contRes.fixes);

  return { fixedCount: fixes.length, fixes };
};

export const auditStoryActingAndFidelity = (doc, opts = {}) => {
  const lint = lintOfficialScript(doc, opts);
  const score = Math.max(0, 100 - lint.errors.length * 15 - lint.warnings.length * 4);
  return {
    ok: lint.errors.length === 0,
    score,
    lint,
    stats: lint.stats,
    summary: `score=${score}/100 errors=${lint.errors.length} warnings=${lint.warnings.length}`,
  };
};
