// Script validation and semantic acting repair for `ournotes.story-script/1`.
// Ported from MSST `validate.ts` and coordinated with `scripts/lib/story-author/script.js`.

import { resolveMotion } from "../../scripts/lib/story-author/script.js";
import {
  inferDramaticContext,
  isCharacterSignatureMotionAllowed,
  isFacialCompatibleWithLine,
  isMotionCompatibleWithLine,
  pickMoodMatchedFacial,
  pickNeutralFacial,
  recommendActingForLine,
} from "./actingSemantics.js";
import {
  auditStoryActingAndFidelity,
  lintOfficialScript,
  repairActingHygieneInvariants,
} from "./officialLinter.js";
import {
  normalizeDialogueLineBreaks,
  sanitizeDisplayText,
} from "./ttsText.js";

export { normalizeDialogueLineBreaks, sanitizeDisplayText };

const buildCatalogLookup = (catalog) => {
  const modelsById = new Map((catalog?.models || []).map((m) => [m.id, m]));
  const stagesById = new Set((catalog?.stages || []).map((s) => s.id));
  const musicById = new Set((catalog?.music || []).map((m) => m.id));
  const soundsById = new Set((catalog?.sounds || []).map((s) => s.id));
  return { modelsById, stagesById, musicById, soundsById };
};

const safePickExpression = (model, text, context = {}) => {
  const exprs = Array.isArray(model?.expressions) ? model.expressions : [];
  if (!exprs.length) return model?.defaultExpression || "";
  return pickMoodMatchedFacial(exprs, text, context) || pickNeutralFacial(exprs);
};

const safePickMotion = (model, text, castId, castEntry, slot, context = {}) => {
  const motions = Array.isArray(model?.motions) ? model.motions : [];
  if (!motions.length) return "";
  const rec = recommendActingForLine({
    text,
    castId,
    castEntry: { ...castEntry, character: model?.character || castEntry?.character },
    motions,
    expressions: model?.expressions || [],
    isSpeaker: context.isSpeaker !== false,
    dramaticContext: context.dramaticContext,
  });
  const resolved = resolveMotion(rec.motion, slot || "center", motions);
  return resolved || motions.find((m) => /^mtn_idle/i.test(m)) || model?.defaultMotion || motions[0] || "";
};

const NUMERIC_BEAT_FIELDS = [
  "zoom", "zoomDuration", "focusDuration", "track", "trackDuration", "cameraDuration",
  "pedestal", "pedestalDuration", "pan", "panDuration", "panFocusSlide",
  "dof", "dofDuration", "dofLayers", "cameraDelay", "role", "roleDuration", "tilt", "tiltDuration",
  "look", "lookY", "lookDuration", "seDuration", "seDelay", "bgmFade", "bgmVolume", "bgmStart",
  "frameDuration", "postEffectDuration", "cameraShakeFade", "cameraShakeStrength", "motionFadeIn",
];

const sanitizeNumericFields = (beat, beatIdx, fixes) => {
  for (const k of NUMERIC_BEAT_FIELDS) {
    if (!(k in beat)) continue;
    if (k === "look" && beat[k] === "stop") continue;
    const v = beat[k];
    if (typeof v === "number" && Number.isFinite(v)) continue;
    if (typeof v === "boolean") {
      if (k === "dof" && v === true) {
        beat[k] = 0.5;
        fixes.push(`beat ${beatIdx}: coerced boolean dof=true -> 0.5`);
      } else {
        delete beat[k];
        fixes.push(`beat ${beatIdx}: removed boolean ${k}=${v}`);
      }
      continue;
    }
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      beat[k] = Number(v);
      continue;
    }
    delete beat[k];
    fixes.push(`beat ${beatIdx}: removed invalid non-numeric ${k}`);
  }
};

const costumeGroupOf = (model) => {
  const c = String(model?.costume || "").toLowerCase();
  if (/^casual/.test(c)) return "casual";
  if (/^school/.test(c)) return "school";
  if (/^live/.test(c)) return "live";
  if (/^roomwear/.test(c)) return "roomwear";
  if (/^arbeit/.test(c)) return "arbeit";
  return "";
};

const harmonizeCastCostumes = (doc, catalog, { prompt = "", fixes = [] } = {}) => {
  if (!doc?.cast || !Array.isArray(catalog?.models) || catalog.models.length < 2) return;
  if (/换装|演出服|live服|舞台服|打歌服|衣装|costume/i.test(String(prompt || ""))) return;
  const modelsById = new Map(catalog.models.map((m) => [m.id, m]));
  const byBand = new Map();
  for (const [cid, entry] of Object.entries(doc.cast)) {
    const m = entry?.model ? modelsById.get(entry.model) : null;
    if (!m?.band || m.isStillOrMask) continue;
    const cg = costumeGroupOf(m);
    if (!cg) continue;
    if (!byBand.has(m.band)) byBand.set(m.band, []);
    byBand.get(m.band).push({ cid, entry, model: m, cg });
  }
  for (const [, members] of byBand) {
    if (members.length < 2) continue;
    const counts = new Map();
    for (const mem of members) counts.set(mem.cg, (counts.get(mem.cg) || 0) + 1);
    if (counts.size <= 1) continue;
    // Prefer casual/school over live on ties in non-live scenes.
    const prefOrder = { casual: 0, school: 1, roomwear: 2, arbeit: 3, live: 4 };
    const [majorityCg] = [...counts.entries()]
      .sort((a, b) => (b[1] - a[1]) || ((prefOrder[a[0]] ?? 9) - (prefOrder[b[0]] ?? 9)))[0];
    for (const mem of members) {
      if (mem.cg === majorityCg) continue;
      const charKey = mem.model.character || mem.model.name;
      const replacement = catalog.models.find((m) =>
        m.actionsKnown !== false && !m.isStillOrMask &&
        (m.character === charKey || m.name === mem.model.name) &&
        costumeGroupOf(m) === majorityCg);
      if (replacement && replacement.id !== mem.model.id) {
        fixes.push(`cast ${mem.cid}: harmonized costume ${mem.model.id} (${mem.cg}) -> ${replacement.id} (${majorityCg})`);
        mem.entry.model = replacement.id;
      }
    }
  }
};

const SLOT_TO_NUM = { "far-left": 1, left: 3, center: 5, right: 7, "far-right": 9 };
const slotNumOf = (posVal) => {
  const s = posVal && typeof posVal === "object" ? (posVal.at || posVal.slot || posVal.pos) : posVal;
  return SLOT_TO_NUM[String(s || "").trim()] ?? null;
};

// Guard against LLM cast-index `focus` hallucinations (`1`/`2`/`3` meaning 1st/2nd/3rd speaker
// instead of PositionType 1..9), which pan the camera off-center and clip speakers.
export const sanitizeBeatFocusTargets = (beats, { fixes = [] } = {}) => {
  if (!Array.isArray(beats)) return 0;
  let count = 0;
  let positions = {};

  const coerceFocus = (rawFocus, b, i, label) => {
    const isNum = (typeof rawFocus === "number" && Number.isFinite(rawFocus)) ||
      (typeof rawFocus === "string" && /^\d+$/.test(rawFocus.trim()));
    if (!isNum) return rawFocus;
    const n = Number(rawFocus);
    if (n === 5) return 5;
    if ("say" in b) {
      const speakerSlot = b.say && (b.say in positions) ? slotNumOf(positions[b.say]) : null;
      if (speakerSlot === null) {
        fixes.push(`beat ${i}: coerced unplaced speaker numeric ${label}=${rawFocus} -> 5`);
        count += 1;
        return 5;
      }
      if (n !== speakerSlot) {
        fixes.push(`beat ${i}: coerced hallucinated ${label}=${rawFocus} -> "${b.say}" (slot ${speakerSlot})`);
        count += 1;
        return b.say;
      }
      return n;
    }
    const occupiedSlots = Object.values(positions).map(slotNumOf).filter((x) => x !== null);
    if (occupiedSlots.length >= 2 && !occupiedSlots.includes(n)) {
      fixes.push(`beat ${i}: coerced empty-slot ${label}=${rawFocus} -> 5`);
      count += 1;
      return 5;
    }
    return n;
  };

  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (!b || typeof b !== "object") continue;
    if ("scene" in b) {
      positions = b.positions && typeof b.positions === "object" ? { ...b.positions } : {};
    } else if ("positions" in b && b.positions && typeof b.positions === "object") {
      positions = { ...b.positions };
    } else if ("move" in b && b.to) {
      const sl = b.to && typeof b.to === "object" ? (b.to.at || b.to.slot || b.to.pos) : b.to;
      if (sl === "off") delete positions[b.move];
      else if (sl) positions[b.move] = b.to;
    }

    if ("focus" in b && b.focus !== undefined) {
      b.focus = coerceFocus(b.focus, b, i, "focus");
    }
    if (b.camera && typeof b.camera === "object" && "focus" in b.camera && b.camera.focus !== undefined) {
      b.camera.focus = coerceFocus(b.camera.focus, b, i, "camera.focus");
    }
  }
  return count;
};

export const validateAndFixStory = (doc, {
  catalog = null,
  prompt = "",
  personaMap = null,
  fix = true,
} = {}) => {
  const fixes = [];
  const lookup = catalog ? buildCatalogLookup(catalog) : null;
  const dramaticContext = inferDramaticContext({ prompt, beats: doc?.beats || [] });

  if (fix && doc && Array.isArray(doc.beats)) {
    if (catalog) harmonizeCastCostumes(doc, catalog, { prompt, fixes });
    for (let i = 0; i < doc.beats.length; i++) {
      if (doc.beats[i] && typeof doc.beats[i] === "object") sanitizeNumericFields(doc.beats[i], i, fixes);
    }
    sanitizeBeatFocusTargets(doc.beats, { fixes });
    const hygiene = repairActingHygieneInvariants(doc, { catalog, prompt, personaMap });
    fixes.push(...hygiene.fixes);

    const positions = {};
    for (let i = 0; i < doc.beats.length; i++) {
      const b = doc.beats[i];
      if (!b || typeof b !== "object") continue;

      if ("positions" in b && b.positions && typeof b.positions === "object") {
        Object.assign(positions, b.positions);
      }
      if ("move" in b && b.to) positions[b.move] = b.to;

      if ("narrate" in b && typeof b.narrate === "string") {
        const cleanedNarrate = sanitizeDisplayText(b.narrate);
        if (cleanedNarrate && cleanedNarrate !== b.narrate) {
          b.narrate = cleanedNarrate;
          fixes.push(`beat ${i}: normalized narration line breaks / whitespace`);
        }
      }

      if ("say" in b) {
        if (typeof b.text === "string") {
          const cleanedText = sanitizeDisplayText(b.text);
          if (cleanedText && cleanedText !== b.text) {
            b.text = cleanedText;
            fixes.push(`beat ${i}: normalized dialogue line breaks / whitespace`);
          }
        }
        const cid = b.say;
        const castEntry = doc.cast?.[cid] || {};
        const model = lookup?.modelsById.get(castEntry.model) || null;
        const text = String(b.text || "");
        const slot = positions[cid] || "center";

        if (b.expression) {
          const validExprs = model?.expressions || [];
          const existsInModel = !validExprs.length || validExprs.includes(b.expression);
          const compat = isFacialCompatibleWithLine(b.expression, text, {
            isCalmEveryday: dramaticContext.isCalmEveryday,
          });
          if (!existsInModel || !compat.compatible) {
            const replacement = safePickExpression(model, text, { dramaticContext });
            if (replacement && replacement !== b.expression) {
              fixes.push(`beat ${i}: fixed speaker expression ${b.expression} -> ${replacement} (${cid})`);
              b.expression = replacement;
            } else if (!existsInModel) {
              delete b.expression;
              fixes.push(`beat ${i}: removed unknown expression on ${cid}`);
            }
          }
        }

        if (b.motion) {
          const validMotions = model?.motions || [];
          const resolved = validMotions.length ? resolveMotion(b.motion, slot, validMotions) : b.motion;
          const charAllowed = isCharacterSignatureMotionAllowed(b.motion, {
            character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name,
          });
          const compat = isMotionCompatibleWithLine(b.motion, text, {
            castInfo: { character: model?.character || castEntry?.character, modelId: castEntry?.model, name: castEntry?.name },
          });
          if ((validMotions.length && !resolved) || !charAllowed || !compat.compatible) {
            const replacement = safePickMotion(model, text, cid, castEntry, slot, { dramaticContext, isSpeaker: true });
            if (replacement && replacement !== b.motion) {
              fixes.push(`beat ${i}: fixed speaker motion ${b.motion} -> ${replacement} (${cid})`);
              b.motion = replacement;
            } else if (validMotions.length && !resolved) {
              delete b.motion;
              fixes.push(`beat ${i}: removed unknown motion on ${cid}`);
            }
          }
        }

        if (Array.isArray(b.actions)) {
          for (const act of b.actions) {
            if (!act || typeof act !== "object") continue;
            const aid = act.cast || cid;
            const aEntry = doc.cast?.[aid] || {};
            const aModel = lookup?.modelsById.get(aEntry.model) || null;
            const aSlot = positions[aid] || "center";

            if (act.expression) {
              const validExprs = aModel?.expressions || [];
              const existsInModel = !validExprs.length || validExprs.includes(act.expression);
              const compat = aid === cid
                ? isFacialCompatibleWithLine(act.expression, text, { isCalmEveryday: dramaticContext.isCalmEveryday })
                : { compatible: true };
              if (!existsInModel || !compat.compatible) {
                const replacement = aid === cid
                  ? safePickExpression(aModel, text, { dramaticContext })
                  : pickNeutralFacial(validExprs);
                if (replacement) {
                  fixes.push(`beat ${i}: fixed action expression ${act.expression} -> ${replacement} (${aid})`);
                  act.expression = replacement;
                } else {
                  delete act.expression;
                }
              }
            }

            if (act.motion) {
              const validMotions = aModel?.motions || [];
              const resolved = validMotions.length ? resolveMotion(act.motion, aSlot, validMotions) : act.motion;
              const charAllowed = isCharacterSignatureMotionAllowed(act.motion, {
                character: aModel?.character || aEntry?.character, modelId: aEntry?.model, name: aEntry?.name,
              });
              if ((validMotions.length && !resolved) || !charAllowed) {
                const replacement = safePickMotion(aModel, text, aid, aEntry, aSlot, {
                  dramaticContext,
                  isSpeaker: aid === cid,
                });
                if (replacement) {
                  fixes.push(`beat ${i}: fixed action motion ${act.motion} -> ${replacement} (${aid})`);
                  act.motion = replacement;
                } else {
                  delete act.motion;
                }
              }
            }
          }
        }
      }

      if ("action" in b) {
        const aid = b.action;
        const aEntry = doc.cast?.[aid] || {};
        const aModel = lookup?.modelsById.get(aEntry.model) || null;
        const aSlot = positions[aid] || "center";
        if (b.expression && aModel?.expressions?.length && !aModel.expressions.includes(b.expression)) {
          const replacement = pickNeutralFacial(aModel.expressions);
          fixes.push(`beat ${i}: fixed action expression ${b.expression} -> ${replacement} (${aid})`);
          b.expression = replacement;
        }
        if (b.motion) {
          const validMotions = aModel?.motions || [];
          const resolved = validMotions.length ? resolveMotion(b.motion, aSlot, validMotions) : b.motion;
          const charAllowed = isCharacterSignatureMotionAllowed(b.motion, {
            character: aModel?.character || aEntry?.character, modelId: aEntry?.model, name: aEntry?.name,
          });
          if ((validMotions.length && !resolved) || !charAllowed) {
            const replacement = safePickMotion(aModel, "", aid, aEntry, aSlot, { dramaticContext, isSpeaker: false });
            if (replacement) {
              fixes.push(`beat ${i}: fixed action motion ${b.motion} -> ${replacement} (${aid})`);
              b.motion = replacement;
            } else {
              delete b.motion;
            }
          }
        }
      }
    }
  }

  const lint = lintOfficialScript(doc, { catalog, prompt, personaMap });
  const audit = auditStoryActingAndFidelity(doc, { catalog, prompt, personaMap });
  return {
    doc,
    fixed: fixes.length > 0,
    fixes,
    lint,
    audit,
  };
};
