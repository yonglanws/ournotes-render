//! Parallel native Rust audio mixer:
//! 1. `mix_recording_events`: 1:1 parity with `ournotes-player/host/render/audioMix.js`
//! 2. `mix_audio_plan`: MSST-style BGM + SE + TTS Voices + CRI Ducking + Tweens + LipSync
//! 3. `mix_tracks_to_wav`: simple parallel track mixer
//! Writes 48kHz (or custom sampleRate) stereo 16-bit WAV or direct AAC via FFmpeg stdin.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Instant;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::decode::{DecodedAudio, LoopMetadata, decode_audio_bytes, decode_audio_file};
use crate::duck::{
    ACF_GAIN_BGM, ACF_GAIN_SE, ACF_GAIN_VOICE, BgmVolumeTweenPoint, DuckKind, DuckSpan,
    MONO_PAN_GAIN, compute_bgm_duck_gain_buffer, compute_bgm_volume_tween_buffer,
    resolve_loop_sample_index,
};
use crate::lipsync::{LipSyncEnvelope, build_lip_sync_envelope};

pub const MIX_RATE: u32 = 48_000;
const MIX_CHANNELS: usize = 2;

#[derive(Debug, Clone)]
pub struct MixTrack {
    pub path: PathBuf,
    pub start_ms: f64,
    pub end_ms: Option<f64>,
    pub volume: f32,
    pub looping: bool,
    pub fade_in_ms: f64,
    pub fade_out_ms: f64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BgmCueInput {
    pub time_ms: f64,
    #[serde(default)]
    pub fade_ms: f64,
    #[serde(default)]
    pub stop: bool,
    pub path: Option<String>,
    pub volume: Option<f32>,
    pub loop_start_ms: Option<f64>,
    pub loop_end_ms: Option<f64>,
    pub loop_start_sample: Option<usize>,
    pub loop_end_sample: Option<usize>,
    pub source_sample_rate: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BgmPlanInput {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_bgm_volume")]
    pub volume: f32,
    pub global_path: Option<String>,
    pub global_loop: Option<LoopMetadata>,
    #[serde(default)]
    pub cues: Vec<BgmCueInput>,
    #[serde(default)]
    pub volume_tweens: Vec<BgmVolumeTweenPoint>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SeCueInput {
    pub time_ms: f64,
    #[serde(default)]
    pub file: String,
    pub path: Option<String>,
    #[serde(default)]
    pub stop: bool,
    #[serde(default = "default_one")]
    pub volume: f32,
    #[serde(default)]
    pub loop_flag: bool,
    #[serde(default)]
    pub fade_ms: f64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SeCueRawInput {
    pub time_ms: f64,
    #[serde(default)]
    pub file: String,
    pub path: Option<String>,
    #[serde(default)]
    pub stop: bool,
    #[serde(default = "default_one")]
    pub volume: f32,
    #[serde(default, rename = "loop")]
    pub is_loop: bool,
    #[serde(default)]
    pub fade_ms: f64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SePlanInput {
    #[serde(default)]
    pub cues: Vec<SeCueRawInput>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTrackInput {
    pub path: Option<String>,
    #[serde(default)]
    pub audio_bytes: Option<Vec<u8>>,
    pub start_ms: f64,
    pub end_ms: Option<f64>,
    pub snippet_index: Option<usize>,
    #[serde(default)]
    pub compute_lip_sync: bool,
    pub target_value_scale: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioMixPlan {
    pub duration_ms: f64,
    pub output_path: String,
    pub output_format: Option<String>,
    pub audio_bitrate: Option<String>,
    pub ffmpeg_path: Option<String>,
    pub bgm: Option<BgmPlanInput>,
    pub se: Option<SePlanInput>,
    #[serde(default)]
    pub voices: Vec<VoiceTrackInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LipSyncPlanOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet_index: Option<usize>,
    #[serde(flatten)]
    pub envelope: LipSyncEnvelope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioMixResult {
    pub ok: bool,
    pub output_path: String,
    pub frames: usize,
    pub file_size: u64,
    pub elapsed_ms: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lip_syncs: Option<Vec<LipSyncPlanOutput>>,
}

// ---- Ournotes RecordingAudio event-log mix structs -----------------------------------------

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordingCueInput {
    pub sound_id: String,
    pub path: String,
    pub sample_rate: Option<f64>,
    pub loop_start: Option<f64>,
    pub loop_end: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordingEventInput {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub t: f64,
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub sound_id: serde_json::Value,
    #[serde(default)]
    pub start_sec: f64,
    #[serde(default)]
    pub offset_seconds: f64,
    #[serde(default)]
    pub loop_flag: bool,
    #[serde(rename = "loop", default)]
    pub is_loop: bool,
    pub speed: Option<f64>,
    pub cross_fade: Option<f64>,
    #[serde(default)]
    pub is_auto_cross_fade: bool,
    #[serde(default)]
    pub force_fade_in: bool,
    pub volume: Option<f64>,
    pub category: Option<serde_json::Value>,
    #[serde(default)]
    pub cue_categories: Vec<String>,
    #[serde(default)]
    pub fade_out: bool,
    pub dur: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RecordingMixPlan {
    pub frames: u32,
    pub fps: u32,
    #[serde(default = "default_sample_rate")]
    pub sample_rate: u32,
    #[serde(default)]
    pub bgm_enabled: Option<bool>,
    #[serde(default)]
    pub bgm_volume: Option<f64>,
    pub output_path: String,
    pub output_format: Option<String>,
    pub audio_bitrate: Option<String>,
    pub ffmpeg_path: Option<String>,
    #[serde(default)]
    pub cues: Vec<RecordingCueInput>,
    #[serde(default)]
    pub events: Vec<RecordingEventInput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingMixResult {
    pub ok: bool,
    pub output_path: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: usize,
    pub duration: f64,
    pub mixed: usize,
    pub file_size: u64,
    pub elapsed_ms: u128,
}

pub const DEFAULT_BGM_VOLUME: f32 = 0.35;

fn default_sample_rate() -> u32 {
    MIX_RATE
}
fn default_true() -> bool {
    true
}
fn default_one() -> f32 {
    1.0
}
fn default_bgm_volume() -> f32 {
    DEFAULT_BGM_VOLUME
}

fn sound_id_string(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn category_name_of(ev: &RecordingEventInput) -> &'static str {
    for c in &ev.cue_categories {
        if c == "Bgm" {
            return "Bgm";
        }
        if c == "Se" {
            return "Se";
        }
        if c == "Voice" {
            return "Voice";
        }
    }
    match ev.category.as_ref().and_then(|v| v.as_i64()) {
        Some(0) => "Bgm",
        Some(1) => "Se",
        _ => "Voice",
    }
}

fn stop_end_at(e: &RecordingEventInput) -> f64 {
    let dur = if e.fade_out {
        e.dur.unwrap_or(0.0).max(0.0)
    } else {
        0.0
    };
    e.t + dur - e.offset_seconds.max(0.0)
}

fn stop_of<'a>(
    events: &'a [RecordingEventInput],
    id: i64,
    from: f64,
) -> Option<&'a RecordingEventInput> {
    let mut best: Option<&RecordingEventInput> = None;
    for e in events {
        if e.kind != "stop" || e.id != id || e.t < from {
            continue;
        }
        if best.is_none_or(|b| stop_end_at(e) < stop_end_at(b)) {
            best = Some(e);
        }
    }
    best
}

fn end_of<'a>(
    events: &'a [RecordingEventInput],
    id: i64,
    from: f64,
) -> Option<&'a RecordingEventInput> {
    let mut best: Option<&RecordingEventInput> = None;
    for e in events {
        if e.kind != "end" || e.id != id || e.t < from {
            continue;
        }
        if best.is_none_or(|b| e.t < b.t) {
            best = Some(e);
        }
    }
    best
}

fn decode_with_ffmpeg_fallback(path: &Path, sample_rate: u32, ffmpeg: Option<&Path>) -> Result<DecodedAudio, String> {
    if let Ok(decoded) = decode_audio_file(path) {
        return Ok(decoded);
    }
    let Some(ff) = ffmpeg else {
        return decode_audio_file(path);
    };
    let out = Command::new(ff)
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
        ])
        .arg(path)
        .args(["-f", "f32le", "-ac", "2", "-ar", &sample_rate.to_string(), "-"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("ffmpeg decode spawn failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "ffmpeg decode failed for {}: {}",
            path.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let usable = out.stdout.len() - (out.stdout.len() % 4);
    let mut samples = Vec::with_capacity(usable / 4);
    for c in out.stdout[..usable].chunks_exact(4) {
        samples.push(f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
    }
    Ok(DecodedAudio {
        sample_rate,
        channels: 2,
        samples,
        loop_meta: None,
    })
}

/// Exact 1:1 Rust port of `ournotes-player/host/render/audioMix.js::mixAudio`
/// using parallel `rayon` + `symphonia` decoding (with optional FFmpeg fallback for exotic formats).
pub fn mix_recording_events(plan: &RecordingMixPlan) -> Result<RecordingMixResult, String> {
    let started = Instant::now();
    let sample_rate = plan.sample_rate.max(8000);
    let fps = plan.fps.max(1);
    let duration = (f64::from(plan.frames.max(1)) / f64::from(fps)).max(0.1);
    let total = (duration * f64::from(sample_rate)).ceil() as usize;

    let plays: Vec<&RecordingEventInput> = plan
        .events
        .iter()
        .filter(|e| e.kind == "play")
        .collect();
    if plays.is_empty() {
        return Ok(RecordingMixResult {
            ok: true,
            output_path: plan.output_path.clone(),
            sample_rate,
            channels: 2,
            samples: 0,
            duration,
            mixed: 0,
            file_size: 0,
            elapsed_ms: started.elapsed().as_millis(),
        });
    }

    let cue_map: HashMap<&str, &RecordingCueInput> = plan
        .cues
        .iter()
        .map(|c| (c.sound_id.as_str(), c))
        .collect();
    let mut unique_ids: Vec<String> = Vec::new();
    for p in &plays {
        let sid = sound_id_string(&p.sound_id);
        if !sid.is_empty() && cue_map.contains_key(sid.as_str()) && !unique_ids.contains(&sid) {
            unique_ids.push(sid);
        }
    }

    let ff_path = plan.ffmpeg_path.as_deref().map(Path::new);
    let decoded_vec: Vec<(String, Option<PreparedAudio>)> = unique_ids
        .par_iter()
        .map(|sid| {
            let Some(cue) = cue_map.get(sid.as_str()) else {
                return (sid.clone(), None);
            };
            let p = Path::new(&cue.path);
            if !p.exists() {
                return (sid.clone(), None);
            }
            match decode_with_ffmpeg_fallback(p, sample_rate, ff_path) {
                Ok(d) => {
                    let (ch0, ch1) = d.to_stereo_at_rate(sample_rate);
                    (
                        sid.clone(),
                        Some(PreparedAudio {
                            ch0,
                            ch1,
                            is_mono: d.channels <= 1,
                            loop_meta: d.loop_meta,
                        }),
                    )
                }
                Err(err) => {
                    eprintln!(
                        "[ournotes-audio] failed to decode cue '{}' ('{}'): {err}",
                        sid, cue.path
                    );
                    (sid.clone(), None)
                }
            }
        })
        .collect();

    let cache: HashMap<String, PreparedAudio> = decoded_vec
        .into_iter()
        .filter_map(|(k, v)| v.map(|a| (k, a)))
        .collect();

    let mut left = vec![0.0_f32; total];
    let mut right = vec![0.0_f32; total];
    let mut mixed: usize = 0;

    for play in plays {
        let sid = sound_id_string(&play.sound_id);
        let Some(src) = cache.get(&sid) else {
            continue;
        };
        let Some(cue) = cue_map.get(sid.as_str()) else {
            continue;
        };
        let src_frames = src.ch0.len();
        if src_frames == 0 {
            continue;
        }
        let cue_duration = (src_frames as f64) / f64::from(sample_rate);
        let speed = match play.speed {
            Some(s) if s.is_finite() && s > 0.0 => s,
            _ => 1.0,
        };
        let raw_t = if play.t.is_finite() { play.t } else { 0.0 };
        let play_t = raw_t.max(0.0);
        let offset_sec = play.offset_seconds.max(0.0) + if raw_t < 0.0 { -raw_t } else { 0.0 };
        let start_sec = play.start_sec.max(0.0) + offset_sec * speed;
        let stop = stop_of(&plan.events, play.id, play.t);
        let is_loop = play.is_loop || play.loop_flag;
        let end_ev = if stop.is_none() && is_loop {
            end_of(&plan.events, play.id, play.t)
        } else {
            None
        };

        let cat_name = category_name_of(play);
        let mut vol_events: Vec<(f64, f64)> = plan
            .events
            .iter()
            .filter(|e| {
                e.kind == "volume"
                    && e.category.as_ref().and_then(|v| v.as_str()) == Some(cat_name)
            })
            .map(|e| (e.t, e.volume.filter(|v| v.is_finite()).map(|v| v.max(0.0)).unwrap_or(1.0)))
            .collect();
        vol_events.sort_by(|a, b| a.0.total_cmp(&b.0));

        let mut vi: isize = -1;
        let mut cat_vol: f64 = 1.0;
        while ((vi + 1) as usize) < vol_events.len() && vol_events[(vi + 1) as usize].0 <= play_t {
            vi += 1;
            cat_vol = vol_events[vi as usize].1;
        }

        let start_frame = (play_t * f64::from(sample_rate)).round() as usize;
        if start_frame >= total {
            continue;
        }
        let raw_vol = play
            .volume
            .filter(|v| v.is_finite())
            .map(|v| v.max(0.0))
            .unwrap_or(1.0);
        let bgm_bus = if plan.bgm_enabled == Some(false) {
            0.0
        } else {
            plan.bgm_volume
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(0.0, 1.0))
                .unwrap_or(0.7)
        };
        let bus_gain = if cat_name == "Bgm" { bgm_bus } else { 1.0 };
        let gain = raw_vol * bus_gain;
        if gain <= 0.0 {
            continue;
        }
        let fade_in = if play.is_auto_cross_fade || play.force_fade_in {
            play.cross_fade.unwrap_or(0.0).max(0.0)
        } else {
            0.0
        };
        let stop_offset = stop.map(|s| s.offset_seconds.max(0.0)).unwrap_or(0.0);
        let fade_out = stop
            .filter(|s| s.fade_out)
            .and_then(|s| s.dur)
            .unwrap_or(0.0)
            .max(0.0);
        let stop_at = stop.map(|s| (s.t + fade_out - stop_offset).max(0.0));

        let mut end_sec = if let Some(sa) = stop_at {
            sa
        } else if let Some(eev) = end_ev {
            (eev.t - eev.offset_seconds.max(0.0)).max(0.0)
        } else if is_loop {
            duration
        } else {
            duration.min(play_t + (cue_duration - start_sec).max(0.0) / speed)
        };
        end_sec = duration.min(end_sec);
        let end_frame = total.min((end_sec * f64::from(sample_rate)).round() as usize);

        let (loop_start, loop_end) = match (cue.loop_start, cue.loop_end) {
            (Some(ls), Some(le)) => {
                let cue_sr = cue.sample_rate.filter(|&r| r.is_finite() && r > 0.0).unwrap_or(48000.0);
                let s = ls / cue_sr;
                let e = le / cue_sr;
                if e > s && s >= 0.0 {
                    (s, e.min(cue_duration))
                } else {
                    (0.0, cue_duration)
                }
            }
            _ => (0.0, cue_duration),
        };

        let mut wrote = false;
        let sr_f = f64::from(sample_rate);
        for i in 0..end_frame.saturating_sub(start_frame) {
            let t = play_t + (i as f64) / sr_f;
            while ((vi + 1) as usize) < vol_events.len() && vol_events[(vi + 1) as usize].0 <= t {
                vi += 1;
                cat_vol = vol_events[vi as usize].1;
            }
            let mut pos = start_sec + ((i as f64) / sr_f) * speed;
            if is_loop {
                if pos >= loop_end {
                    let span = loop_end - loop_start;
                    if span <= 0.0 {
                        break;
                    }
                    pos = loop_start + ((pos - loop_start) % span);
                }
            } else if pos >= cue_duration {
                break;
            }

            let mut g = gain * cat_vol;
            let elapsed = (t - play_t) + offset_sec;
            if fade_in > 0.0 && elapsed < fade_in {
                g *= elapsed / fade_in;
            }
            if fade_out > 0.0
                && let Some(sa) = stop_at
            {
                let rem = sa - t;
                if rem <= 0.0 {
                    break;
                }
                if rem < fade_out {
                    g *= rem / fade_out;
                }
            }
            if g <= 0.0 {
                continue;
            }
            let si = ((pos * sr_f).round() as isize).clamp(0, (src_frames - 1) as isize) as usize;
            let oi = start_frame + i;
            let gf = g as f32;
            left[oi] += src.ch0[si] * gf;
            right[oi] += src.ch1[si] * gf;
            wrote = true;
        }
        if wrote {
            mixed += 1;
        }
    }

    if mixed == 0 {
        return Ok(RecordingMixResult {
            ok: true,
            output_path: plan.output_path.clone(),
            sample_rate,
            channels: 2,
            samples: 0,
            duration,
            mixed: 0,
            file_size: 0,
            elapsed_ms: started.elapsed().as_millis(),
        });
    }

    let output_path = Path::new(&plan.output_path);
    let wants_aac = plan
        .output_format
        .as_deref()
        .is_some_and(|f| f.eq_ignore_ascii_case("aac") || f.eq_ignore_ascii_case("m4a"))
        || output_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("m4a") || e.eq_ignore_ascii_case("aac"));

    let file_size = if wants_aac {
        let ffmpeg = plan.ffmpeg_path.as_deref().unwrap_or("ffmpeg");
        let bitrate = plan.audio_bitrate.as_deref().unwrap_or("192k");
        write_stereo_aac(Path::new(ffmpeg), output_path, bitrate, sample_rate, &left, &right)?
    } else {
        write_stereo_wav_at_rate(output_path, sample_rate, &left, &right)?
    };

    Ok(RecordingMixResult {
        ok: true,
        output_path: plan.output_path.clone(),
        sample_rate,
        channels: 2,
        samples: total,
        duration,
        mixed,
        file_size,
        elapsed_ms: started.elapsed().as_millis(),
    })
}

/// Simple multi-track parallel decode + parallel block mix entry point.
pub fn mix_tracks_to_wav(
    duration_ms: f64,
    tracks: &[MixTrack],
    output: &Path,
) -> Result<(usize, u64), String> {
    let total_frames = ((duration_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE)).round() as usize;

    let decoded: Vec<Result<Arc<DecodedAudio>, String>> = tracks
        .par_iter()
        .map(|t| decode_audio_file(&t.path).map(Arc::new))
        .collect();

    let mut loaded: Vec<(&MixTrack, Arc<DecodedAudio>)> = Vec::with_capacity(tracks.len());
    for (track, res) in tracks.iter().zip(decoded) {
        loaded.push((track, res?));
    }

    let threads = rayon::current_num_threads().max(1);
    let block_frames = total_frames.div_ceil(threads).max(1);
    let blocks: Vec<Vec<f32>> = (0..total_frames)
        .step_by(block_frames)
        .collect::<Vec<_>>()
        .into_par_iter()
        .map(|start_frame| {
            let end_frame = (start_frame + block_frames).min(total_frames);
            mix_simple_block(&loaded, start_frame, end_frame)
        })
        .collect();

    let mut left = vec![0.0_f32; total_frames];
    let mut right = vec![0.0_f32; total_frames];
    let mut cursor = 0usize;
    for block in blocks {
        for pair in block.chunks_exact(2) {
            left[cursor] = pair[0];
            right[cursor] = pair[1];
            cursor += 1;
        }
    }

    let file_size = write_stereo_wav(output, &left, &right)?;
    Ok((total_frames, file_size))
}

fn mix_simple_block(
    tracks: &[(&MixTrack, Arc<DecodedAudio>)],
    block_start: usize,
    block_end: usize,
) -> Vec<f32> {
    let len = block_end - block_start;
    let mut out = vec![0.0f32; len * MIX_CHANNELS];
    for (track, wav) in tracks {
        let src_ch = usize::from(wav.channels.max(1));
        let src_frames = wav.samples.len() / src_ch;
        if src_frames == 0 {
            continue;
        }
        let ratio = f64::from(wav.sample_rate) / f64::from(MIX_RATE);
        let t_start = ((track.start_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE)).round() as usize;
        let t_end = match track.end_ms {
            Some(ms) => ((ms.max(0.0) / 1000.0) * f64::from(MIX_RATE)).round() as usize,
            None if track.looping => usize::MAX,
            None => t_start + ((src_frames as f64) / ratio).ceil() as usize,
        };
        if t_end <= block_start || t_start >= block_end {
            continue;
        }
        let s0 = t_start.max(block_start);
        let s1 = t_end.min(block_end);
        let fade_in_frames = (track.fade_in_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE);
        let fade_out_frames = (track.fade_out_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE);

        for frame in s0..s1 {
            let rel = frame - t_start;
            let mut gain = track.volume;
            if fade_in_frames > 0.0 && (rel as f64) < fade_in_frames {
                gain *= (rel as f64 / fade_in_frames) as f32;
            }
            if fade_out_frames > 0.0 && t_end < usize::MAX {
                let rem = t_end.saturating_sub(frame) as f64;
                if rem < fade_out_frames {
                    gain *= (rem / fade_out_frames) as f32;
                }
            }
            let src_pos = (rel as f64) * ratio;
            let idx_f = if track.looping {
                src_pos % (src_frames as f64)
            } else {
                if src_pos >= src_frames as f64 {
                    break;
                }
                src_pos
            };
            let i0 = (idx_f.floor() as usize).min(src_frames - 1);
            let i1 = if track.looping {
                (i0 + 1) % src_frames
            } else {
                (i0 + 1).min(src_frames - 1)
            };
            let frac = (idx_f - idx_f.floor()) as f32;

            let l0 = wav.samples[i0 * src_ch];
            let l1 = wav.samples[i1 * src_ch];
            let r0 = wav.samples[i0 * src_ch + (src_ch - 1).min(1)];
            let r1 = wav.samples[i1 * src_ch + (src_ch - 1).min(1)];
            let l = (l0 + (l1 - l0) * frac) * gain;
            let r = (r0 + (r1 - r0) * frac) * gain;

            let dst = (frame - block_start) * MIX_CHANNELS;
            out[dst] += l;
            out[dst + 1] += r;
        }
    }
    out
}

struct PreparedAudio {
    ch0: Vec<f32>,
    ch1: Vec<f32>,
    is_mono: bool,
    loop_meta: Option<LoopMetadata>,
}

fn prepare_from_decoded(decoded: DecodedAudio) -> PreparedAudio {
    let is_mono = decoded.channels <= 1;
    let (ch0, ch1) = decoded.to_stereo_at_rate(MIX_RATE);
    PreparedAudio {
        ch0,
        ch1,
        is_mono,
        loop_meta: decoded.loop_meta,
    }
}

/// Full native Rust story audio pipeline (BGM + SE + TTS Voices + CRI Ducking + Tweens + LipSync).
pub fn mix_audio_plan(plan: &AudioMixPlan) -> Result<AudioMixResult, String> {
    let started = Instant::now();
    let clamped_ms = if plan.duration_ms.is_finite() {
        plan.duration_ms.max(0.0)
    } else {
        0.0
    };
    let total_samples = ((clamped_ms / 1000.0) * f64::from(MIX_RATE)).ceil() as usize;

    let voice_results: Vec<Result<(Option<PreparedAudio>, Option<LipSyncPlanOutput>), String>> =
        plan.voices
            .par_iter()
            .map(|v| {
                let decoded_opt = if let Some(ref bytes) = v.audio_bytes
                    && !bytes.is_empty()
                {
                    Some(decode_audio_bytes(bytes, None)?)
                } else if let Some(ref p) = v.path
                    && !p.is_empty()
                {
                    let path = Path::new(p);
                    if path.exists() {
                        Some(decode_audio_file(path)?)
                    } else {
                        None
                    }
                } else {
                    None
                };

                let Some(decoded) = decoded_opt else {
                    return Ok((None, None));
                };

                let lip = if v.compute_lip_sync {
                    let planar = decoded.to_planar_channels();
                    let refs: Vec<&[f32]> = planar.iter().map(Vec::as_slice).collect();
                    let env = build_lip_sync_envelope(&refs, decoded.sample_rate, v.target_value_scale);
                    Some(LipSyncPlanOutput {
                        snippet_index: v.snippet_index,
                        envelope: env,
                    })
                } else {
                    None
                };

                Ok((Some(prepare_from_decoded(decoded)), lip))
            })
            .collect();

    let mut prepared_voices: Vec<(&VoiceTrackInput, PreparedAudio)> = Vec::new();
    let mut lip_syncs: Vec<LipSyncPlanOutput> = Vec::new();
    let want_lip_sync = plan.voices.iter().any(|v| v.compute_lip_sync);
    for (v, res) in plan.voices.iter().zip(voice_results) {
        let (audio, lip) = res?;
        if let Some(a) = audio {
            prepared_voices.push((v, a));
        }
        if let Some(l) = lip {
            lip_syncs.push(l);
        }
    }

    let mut unique_paths: Vec<String> = Vec::new();
    if let Some(ref se) = plan.se {
        for cue in &se.cues {
            if !cue.stop
                && let Some(ref p) = cue.path
                && !p.is_empty()
                && !unique_paths.contains(p)
            {
                unique_paths.push(p.clone());
            }
        }
    }
    if let Some(ref bgm) = plan.bgm
        && bgm.enabled
    {
        if let Some(ref gp) = bgm.global_path
            && !gp.is_empty()
            && !unique_paths.contains(gp)
        {
            unique_paths.push(gp.clone());
        }
        for cue in &bgm.cues {
            if !cue.stop
                && let Some(ref p) = cue.path
                && !p.is_empty()
                && !unique_paths.contains(p)
            {
                unique_paths.push(p.clone());
            }
        }
    }

    let decoded_media_vec: Vec<(String, Option<PreparedAudio>)> = unique_paths
        .par_iter()
        .map(|p| {
            let path = Path::new(p);
            if !path.exists() {
                return (p.clone(), None);
            }
            match decode_audio_file(path) {
                Ok(d) => (p.clone(), Some(prepare_from_decoded(d))),
                Err(err) => {
                    eprintln!("[ournotes-audio] failed to decode audio file '{p}': {err}");
                    (p.clone(), None)
                }
            }
        })
        .collect();
    let media_cache: HashMap<String, PreparedAudio> = decoded_media_vec
        .into_iter()
        .filter_map(|(k, v)| v.map(|a| (k, a)))
        .collect();

    let mut left = vec![0.0_f32; total_samples];
    let mut right = vec![0.0_f32; total_samples];
    let mut duck_spans: Vec<DuckSpan> = Vec::new();

    for (v, audio) in &prepared_voices {
        if audio.ch0.is_empty() {
            continue;
        }
        let start_sample = ((v.start_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE)).floor() as usize;
        if start_sample >= total_samples {
            continue;
        }
        let end_by_track = v
            .end_ms
            .filter(|&e| e > v.start_ms)
            .map(|e| ((e / 1000.0) * f64::from(MIX_RATE)).round() as usize)
            .unwrap_or(usize::MAX);
        let end_sample = total_samples
            .min(start_sample + audio.ch0.len())
            .min(end_by_track);
        if end_sample <= start_sample {
            continue;
        }
        duck_spans.push(DuckSpan {
            start_sample,
            end_sample: Some(end_sample),
            kind: DuckKind::Voice,
        });
        let scale = ACF_GAIN_VOICE * if audio.is_mono { MONO_PAN_GAIN } else { 1.0 };
        for i in start_sample..end_sample {
            let s = i - start_sample;
            left[i] += audio.ch0[s] * scale;
            right[i] += audio.ch1[s] * scale;
        }
    }

    if let Some(ref se) = plan.se
        && !se.cues.is_empty()
    {
        mix_se_cues(&se.cues, &media_cache, &mut left, &mut right, &mut duck_spans);
    }

    if let Some(ref bgm) = plan.bgm
        && bgm.enabled
    {
        let duck_gains = compute_bgm_duck_gain_buffer(total_samples, MIX_RATE, &duck_spans);
        let tween_gains =
            compute_bgm_volume_tween_buffer(total_samples, MIX_RATE, &bgm.volume_tweens, 1.0);
        mix_bgm_plan(
            bgm,
            &media_cache,
            &mut left,
            &mut right,
            &duck_gains,
            &tween_gains,
        );
    }

    let output_path = Path::new(&plan.output_path);
    let wants_aac = plan
        .output_format
        .as_deref()
        .is_some_and(|f| f.eq_ignore_ascii_case("aac") || f.eq_ignore_ascii_case("m4a"))
        || output_path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("m4a") || e.eq_ignore_ascii_case("aac"));

    let file_size = if wants_aac {
        let ffmpeg = plan.ffmpeg_path.as_deref().unwrap_or("ffmpeg");
        let bitrate = plan.audio_bitrate.as_deref().unwrap_or("128k");
        write_stereo_aac(Path::new(ffmpeg), output_path, bitrate, MIX_RATE, &left, &right)?
    } else {
        write_stereo_wav(output_path, &left, &right)?
    };

    Ok(AudioMixResult {
        ok: true,
        output_path: plan.output_path.clone(),
        frames: total_samples,
        file_size,
        elapsed_ms: started.elapsed().as_millis(),
        lip_syncs: want_lip_sync.then_some(lip_syncs),
    })
}

fn mix_se_cues(
    cues: &[SeCueRawInput],
    cache: &HashMap<String, PreparedAudio>,
    left: &mut [f32],
    right: &mut [f32],
    duck_spans: &mut Vec<DuckSpan>,
) {
    let total_samples = left.len().min(right.len());
    let mut sorted = cues.to_vec();
    sorted.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));

    #[derive(Clone, Copy)]
    struct LoopVol {
        sample: usize,
        volume: f32,
        fade_samples: usize,
        is_stop: bool,
    }
    struct LoopInst<'a> {
        audio: &'a PreparedAudio,
        start: usize,
        end: usize,
        volumes: Vec<LoopVol>,
    }

    let mut active_loop_start: HashMap<String, usize> = HashMap::new();
    let mut loops: HashMap<String, LoopInst<'_>> = HashMap::new();
    let mut closed_loops: Vec<LoopInst<'_>> = Vec::new();

    fn close_loop<'a>(
        file: &str,
        at_sample: usize,
        fade_samples: usize,
        total_samples: usize,
        loops: &mut HashMap<String, LoopInst<'a>>,
        closed: &mut Vec<LoopInst<'a>>,
    ) {
        if let Some(mut inst) = loops.remove(file) {
            inst.end = total_samples.min(inst.start.max(at_sample));
            if fade_samples > 0 {
                let fade = fade_samples.min(inst.end.saturating_sub(inst.start));
                let fade_start = inst.start.max(inst.end.saturating_sub(fade));
                let first_vol = inst.volumes.first().copied();
                inst.volumes.retain(|v| v.sample <= fade_start);
                if inst.volumes.is_empty()
                    && let Some(fv) = first_vol
                {
                    inst.volumes.push(fv);
                }
                inst.volumes.push(LoopVol {
                    sample: fade_start,
                    volume: 0.0,
                    fade_samples: fade,
                    is_stop: true,
                });
            }
            closed.push(inst);
        }
    }

    for cue in &sorted {
        let span_start = ((cue.time_ms / 1000.0) * f64::from(MIX_RATE))
            .round()
            .max(0.0) as usize;
        let at = ((cue.time_ms / 1000.0) * f64::from(MIX_RATE))
            .floor()
            .clamp(0.0, total_samples as f64) as usize;
        let key = if !cue.file.is_empty() {
            cue.file.clone()
        } else {
            cue.path.clone().unwrap_or_else(|| "loop".to_owned())
        };

        if cue.stop {
            let fade_samples = ((cue.fade_ms / 1000.0) * f64::from(MIX_RATE)).round() as usize;
            close_loop(
                &key,
                at,
                fade_samples,
                total_samples,
                &mut loops,
                &mut closed_loops,
            );

            let keys: Vec<String> = active_loop_start.keys().cloned().collect();
            for k in keys {
                if (cue.file.is_empty() || k == key)
                    && let Some(s_start) = active_loop_start.remove(&k)
                {
                    duck_spans.push(DuckSpan {
                        start_sample: s_start,
                        end_sample: Some(total_samples.min(s_start.max(span_start))),
                        kind: DuckKind::Se,
                    });
                }
            }
            continue;
        }

        let Some(audio) = cue.path.as_ref().and_then(|p| cache.get(p)) else {
            continue;
        };
        if audio.ch0.is_empty() {
            continue;
        }

        let pan = if audio.is_mono { MONO_PAN_GAIN } else { 1.0 };
        let vol = cue.volume.max(0.0) * pan;

        if cue.is_loop {
            active_loop_start.entry(key.clone()).or_insert(span_start);
            let fade_samples = ((cue.fade_ms / 1000.0) * f64::from(MIX_RATE)).round() as usize;
            if let Some(existing) = loops.get_mut(&key) {
                existing.volumes.push(LoopVol {
                    sample: at,
                    volume: vol,
                    fade_samples,
                    is_stop: false,
                });
            } else {
                loops.insert(
                    key,
                    LoopInst {
                        audio,
                        start: at,
                        end: total_samples,
                        volumes: vec![LoopVol {
                            sample: at,
                            volume: vol,
                            fade_samples,
                            is_stop: false,
                        }],
                    },
                );
            }
            continue;
        }

        duck_spans.push(DuckSpan {
            start_sample: span_start,
            end_sample: Some(total_samples.min(span_start + audio.ch0.len())),
            kind: DuckKind::Se,
        });

        let end = total_samples.min(at + audio.ch0.len());
        let fade = (((cue.fade_ms / 1000.0) * f64::from(MIX_RATE)).round() as usize)
            .min(end.saturating_sub(at));
        for sample in at..end {
            let local = sample - at;
            let gain = if fade > 0 && local < fade {
                (local as f32) / (fade as f32)
            } else {
                1.0
            };
            left[sample] += audio.ch0[local] * vol * ACF_GAIN_SE * gain;
            right[sample] += audio.ch1[local] * vol * ACF_GAIN_SE * gain;
        }
    }

    for (_, s_start) in active_loop_start {
        duck_spans.push(DuckSpan {
            start_sample: s_start,
            end_sample: None,
            kind: DuckKind::Se,
        });
    }
    let open_keys: Vec<String> = loops.keys().cloned().collect();
    for k in open_keys {
        close_loop(&k, total_samples, 0, total_samples, &mut loops, &mut closed_loops);
    }

    for mut inst in closed_loops {
        if inst.end <= inst.start || inst.audio.ch0.is_empty() {
            continue;
        }
        let src_len = inst.audio.ch0.len();
        for v in &mut inst.volumes {
            v.sample = v.sample.clamp(inst.start, inst.end);
        }
        inst.volumes
            .sort_by(|a, b| a.sample.cmp(&b.sample).then(a.is_stop.cmp(&b.is_stop)));
        let mut vol_idx = 0usize;
        let mut current_vol = inst.volumes.first().map(|v| v.volume).unwrap_or(0.0);
        let mut fade_start = inst.start;
        let mut fade_from = 0.0_f32;
        let mut fade_to = current_vol;
        let mut fade_samples = inst.volumes.first().map(|v| v.fade_samples).unwrap_or(0);

        let gain_at = |s: usize, fs: usize, f_samples: usize, ff: f32, ft: f32, cv: f32| -> f32 {
            if f_samples > 0 && s.saturating_sub(fs) < f_samples {
                ff + (ft - ff) * ((s - fs) as f32 / f_samples as f32)
            } else {
                cv
            }
        };

        for sample in inst.start..inst.end {
            while vol_idx + 1 < inst.volumes.len() && sample >= inst.volumes[vol_idx + 1].sample {
                let cg = gain_at(
                    sample,
                    fade_start,
                    fade_samples,
                    fade_from,
                    fade_to,
                    current_vol,
                );
                vol_idx += 1;
                fade_from = cg;
                fade_to = inst.volumes[vol_idx].volume;
                fade_start = sample;
                fade_samples = inst.volumes[vol_idx].fade_samples;
                current_vol = fade_to;
            }
            let gain = gain_at(
                sample,
                fade_start,
                fade_samples,
                fade_from,
                fade_to,
                current_vol,
            );
            let s_idx = (sample - inst.start) % src_len;
            left[sample] += inst.audio.ch0[s_idx] * gain * ACF_GAIN_SE;
            right[sample] += inst.audio.ch1[s_idx] * gain * ACF_GAIN_SE;
        }
    }
}

fn resolve_cue_loop_samples(
    cue: &BgmCueInput,
    audio: &PreparedAudio,
) -> (Option<usize>, Option<usize>) {
    let source_len = audio.ch0.len();
    let ls_sample = cue
        .loop_start_sample
        .or_else(|| audio.loop_meta.as_ref().and_then(|m| m.loop_start_sample));
    let le_sample = cue
        .loop_end_sample
        .or_else(|| audio.loop_meta.as_ref().and_then(|m| m.loop_end_sample));
    let src_sr = cue
        .source_sample_rate
        .or_else(|| audio.loop_meta.as_ref().and_then(|m| m.sample_rate));

    if let (Some(ls), Some(le)) = (ls_sample, le_sample)
        && le > ls
    {
        let ratio = src_sr
            .filter(|&r| r > 0)
            .map(|r| f64::from(MIX_RATE) / f64::from(r))
            .unwrap_or(1.0);
        let s = ((ls as f64) * ratio).round().max(0.0) as usize;
        let e = source_len.min(((le as f64) * ratio).round() as usize);
        if e > s {
            return (Some(s), Some(e));
        }
    }

    let ls_ms = cue
        .loop_start_ms
        .or_else(|| audio.loop_meta.as_ref().and_then(|m| m.loop_start_ms));
    let le_ms = cue
        .loop_end_ms
        .or_else(|| audio.loop_meta.as_ref().and_then(|m| m.loop_end_ms));
    if let (Some(ls), Some(le)) = (ls_ms, le_ms)
        && le > ls
    {
        let s = ((ls / 1000.0) * f64::from(MIX_RATE)).round().max(0.0) as usize;
        let e = source_len.min(((le / 1000.0) * f64::from(MIX_RATE)).round() as usize);
        if e > s {
            return (Some(s), Some(e));
        }
    }
    (None, None)
}

fn mix_bgm_plan(
    bgm: &BgmPlanInput,
    cache: &HashMap<String, PreparedAudio>,
    left: &mut [f32],
    right: &mut [f32],
    duck_gains: &[f32],
    tween_gains: &[f32],
) {
    let total_samples = left.len().min(right.len());
    if total_samples == 0 {
        return;
    }

    let has_story_files = bgm.cues.iter().any(|c| !c.stop && c.path.is_some());
    let mut cues = bgm.cues.clone();
    if !has_story_files
        && let Some(ref gp) = bgm.global_path
        && cache.contains_key(gp)
    {
        cues.insert(
            0,
            BgmCueInput {
                time_ms: 0.0,
                fade_ms: 0.0,
                stop: false,
                path: Some(gp.clone()),
                volume: Some(1.0),
                loop_start_ms: bgm.global_loop.as_ref().and_then(|l| l.loop_start_ms),
                loop_end_ms: bgm.global_loop.as_ref().and_then(|l| l.loop_end_ms),
                loop_start_sample: bgm.global_loop.as_ref().and_then(|l| l.loop_start_sample),
                loop_end_sample: bgm.global_loop.as_ref().and_then(|l| l.loop_end_sample),
                source_sample_rate: bgm.global_loop.as_ref().and_then(|l| l.sample_rate),
            },
        );
    }
    if cues.is_empty() {
        return;
    }

    cues.sort_by(|a, b| a.time_ms.total_cmp(&b.time_ms));
    let starts: Vec<usize> = cues
        .iter()
        .map(|c| {
            ((c.time_ms / 1000.0) * f64::from(MIX_RATE))
                .floor()
                .clamp(0.0, total_samples as f64) as usize
        })
        .collect();
    let master_gain = bgm.volume.max(0.0) * ACF_GAIN_BGM;

    for (idx, cue) in cues.iter().enumerate() {
        if cue.stop {
            continue;
        }
        let Some(audio) = cue.path.as_ref().and_then(|p| cache.get(p)) else {
            continue;
        };
        if audio.ch0.is_empty() {
            continue;
        }
        let start = starts[idx];
        let next = cues.get(idx + 1);
        let raw_fade_out = next
            .map(|n| {
                ((n.fade_ms.max(0.0) / 1000.0) * f64::from(MIX_RATE))
                    .round()
                    .min((total_samples - start) as f64) as usize
            })
            .unwrap_or(0);
        let end = total_samples.min(next.map(|_| starts[idx + 1]).unwrap_or(total_samples) + raw_fade_out);
        if end <= start {
            continue;
        }

        let duration = end - start;
        let fade_in = if cue.fade_ms > 0.0 {
            duration.min(((cue.fade_ms / 1000.0) * f64::from(MIX_RATE)).round() as usize)
        } else {
            0
        };
        let fade_out = raw_fade_out.min(duration);
        let pan = if audio.is_mono { MONO_PAN_GAIN } else { 1.0 };
        let cue_vol = cue.volume.unwrap_or(1.0).max(0.0) * pan * master_gain;
        let (loop_start, loop_end) = resolve_cue_loop_samples(cue, audio);

        let mut played = 0usize;
        for sample in start..end {
            let mut fade_gain = 1.0_f32;
            let local = sample - start;
            if fade_in > 0 && local < fade_in {
                fade_gain = (local as f32) / (fade_in as f32);
            }
            if fade_out > 0 {
                let remaining = end - sample;
                if remaining <= fade_out {
                    fade_gain = fade_gain.min((remaining as f32) / (fade_out as f32));
                }
            }
            let s_idx = resolve_loop_sample_index(played, audio.ch0.len(), loop_start, loop_end);
            let m = cue_vol * fade_gain * duck_gains[sample] * tween_gains[sample];
            left[sample] += audio.ch0[s_idx] * m;
            right[sample] += audio.ch1[s_idx] * m;
            played += 1;
        }
    }
}

fn float_to_i16_sample(sample: f32) -> i16 {
    let clamped = sample.clamp(-1.0, 1.0);
    if clamped < 0.0 {
        (clamped * 32768.0).round() as i16
    } else {
        (clamped * 32767.0).round() as i16
    }
}

pub fn write_stereo_wav(output: &Path, left: &[f32], right: &[f32]) -> Result<u64, String> {
    write_stereo_wav_at_rate(output, MIX_RATE, left, right)
}

pub fn write_stereo_wav_at_rate(
    output: &Path,
    sample_rate: u32,
    left: &[f32],
    right: &[f32],
) -> Result<u64, String> {
    let total_frames = left.len().min(right.len());
    let total_samples = total_frames * MIX_CHANNELS;
    let data_bytes = (total_samples * 2) as u32;
    let riff_size = 36u32.saturating_add(data_bytes);

    if let Some(parent) = output.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let file = File::create(output).map_err(|e| format!("create wav failed: {e}"))?;
    let mut w = BufWriter::with_capacity(256 * 1024, file);
    w.write_all(b"RIFF").map_err(|e| e.to_string())?;
    w.write_all(&riff_size.to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(b"WAVEfmt ").map_err(|e| e.to_string())?;
    w.write_all(&16u32.to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(&1u16.to_le_bytes()).map_err(|e| e.to_string())?;
    w.write_all(&(MIX_CHANNELS as u16).to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(&sample_rate.to_le_bytes())
        .map_err(|e| e.to_string())?;
    let byte_rate = sample_rate * (MIX_CHANNELS as u32) * 2;
    w.write_all(&byte_rate.to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(&((MIX_CHANNELS * 2) as u16).to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(&16u16.to_le_bytes())
        .map_err(|e| e.to_string())?;
    w.write_all(b"data").map_err(|e| e.to_string())?;
    w.write_all(&data_bytes.to_le_bytes())
        .map_err(|e| e.to_string())?;

    let mut chunk_bytes = Vec::with_capacity(64 * 1024);
    for i in 0..total_frames {
        chunk_bytes.extend_from_slice(&float_to_i16_sample(left[i]).to_le_bytes());
        chunk_bytes.extend_from_slice(&float_to_i16_sample(right[i]).to_le_bytes());
        if chunk_bytes.len() >= 64 * 1024 {
            w.write_all(&chunk_bytes).map_err(|e| e.to_string())?;
            chunk_bytes.clear();
        }
    }
    if !chunk_bytes.is_empty() {
        w.write_all(&chunk_bytes).map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())?;
    Ok(std::fs::metadata(output).map(|m| m.len()).unwrap_or(0))
}

fn write_stereo_aac(
    ffmpeg: &Path,
    output: &Path,
    bitrate: &str,
    sample_rate: u32,
    left: &[f32],
    right: &[f32],
) -> Result<u64, String> {
    if let Some(parent) = output.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
    }
    let mut child = Command::new(ffmpeg)
        .args([
            "-hide_banner",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "s16le",
            "-ar",
            &sample_rate.to_string(),
            "-ac",
            "2",
            "-i",
            "pipe:0",
            "-c:a",
            "aac",
            "-b:a",
            bitrate,
        ])
        .arg(output)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to spawn ffmpeg aac encoder: {e}"))?;

    let write_res: Result<(), String> = if let Some(mut stdin) = child.stdin.take() {
        let total_frames = left.len().min(right.len());
        let mut chunk = Vec::with_capacity(64 * 1024);
        let mut res = Ok(());
        for i in 0..total_frames {
            chunk.extend_from_slice(&float_to_i16_sample(left[i]).to_le_bytes());
            chunk.extend_from_slice(&float_to_i16_sample(right[i]).to_le_bytes());
            if chunk.len() >= 64 * 1024 {
                if let Err(e) = stdin.write_all(&chunk) {
                    res = Err(format!("ffmpeg aac stdin write failed: {e}"));
                    break;
                }
                chunk.clear();
            }
        }
        if res.is_ok()
            && !chunk.is_empty()
            && let Err(e) = stdin.write_all(&chunk)
        {
            res = Err(format!("ffmpeg aac stdin write failed: {e}"));
        }
        if res.is_ok()
            && let Err(e) = stdin.flush()
        {
            res = Err(format!("ffmpeg aac stdin flush failed: {e}"));
        }
        drop(stdin);
        res
    } else {
        Ok(())
    };
    if let Err(write_err) = write_res {
        let _ = child.kill();
        let _ = child.wait_with_output();
        return Err(write_err);
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("ffmpeg aac wait failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "ffmpeg aac failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(std::fs::metadata(output).map(|m| m.len()).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::decode_audio_file;

    fn make_tone_wav(path: &Path, frames: usize, amp: f32) {
        let data_bytes = (frames * 4) as u32;
        let mut raw = Vec::with_capacity(44 + data_bytes as usize);
        raw.extend_from_slice(b"RIFF");
        raw.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        raw.extend_from_slice(b"WAVEfmt ");
        raw.extend_from_slice(&16u32.to_le_bytes());
        raw.extend_from_slice(&1u16.to_le_bytes());
        raw.extend_from_slice(&2u16.to_le_bytes());
        raw.extend_from_slice(&MIX_RATE.to_le_bytes());
        raw.extend_from_slice(&(MIX_RATE * 4).to_le_bytes());
        raw.extend_from_slice(&4u16.to_le_bytes());
        raw.extend_from_slice(&16u16.to_le_bytes());
        raw.extend_from_slice(b"data");
        raw.extend_from_slice(&data_bytes.to_le_bytes());
        let s = (amp * 32767.0).round() as i16;
        for _ in 0..(frames * 2) {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        std::fs::write(path, &raw).unwrap();
    }

    #[test]
    fn wav_roundtrip_and_parallel_mix() {
        let tmp = std::env::temp_dir().join(format!("ournotes-mix-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let in_wav = tmp.join("tone.wav");
        let out_wav = tmp.join("mixed.wav");
        make_tone_wav(&in_wav, 4800, 0.25);

        let tracks = vec![MixTrack {
            path: in_wav.clone(),
            start_ms: 0.0,
            end_ms: Some(100.0),
            volume: 1.0,
            looping: false,
            fade_in_ms: 0.0,
            fade_out_ms: 0.0,
        }];
        let (n_frames, size) = mix_tracks_to_wav(100.0, &tracks, &out_wav).unwrap();
        assert_eq!(n_frames, 4800);
        assert_eq!(size, 44 + 4800 * 4);

        let decoded = decode_audio_file(&out_wav).unwrap();
        assert_eq!(decoded.sample_rate, MIX_RATE);
        assert_eq!(decoded.channels, 2);
        assert!((decoded.samples[10] - 0.25).abs() < 0.002);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn mix_recording_events_matches_bus_gain_and_fade() {
        let tmp = std::env::temp_dir().join(format!("ournotes-rec-mix-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let bgm_wav = tmp.join("bgm.wav");
        let out_wav = tmp.join("out.wav");
        make_tone_wav(&bgm_wav, 48_000, 0.5);

        let res = mix_recording_events(&RecordingMixPlan {
            frames: 60,
            fps: 30,
            sample_rate: MIX_RATE,
            bgm_enabled: None,
            bgm_volume: None,
            output_path: out_wav.to_string_lossy().into_owned(),
            output_format: None,
            audio_bitrate: None,
            ffmpeg_path: None,
            cues: vec![RecordingCueInput {
                sound_id: "1".into(),
                path: bgm_wav.to_string_lossy().into_owned(),
                sample_rate: Some(48_000.0),
                loop_start: None,
                loop_end: None,
            }],
            events: vec![RecordingEventInput {
                kind: "play".into(),
                t: 0.0,
                id: 1,
                sound_id: serde_json::json!(1),
                is_loop: true,
                category: Some(serde_json::json!(0)),
                cue_categories: vec!["Bgm".into()],
                volume: Some(1.0),
                ..Default::default()
            }],
        })
        .unwrap();

        assert!(res.ok);
        assert_eq!(res.mixed, 1);
        assert_eq!(res.samples, 96_000);
        let decoded = decode_audio_file(&out_wav).unwrap();
        // 0.5 * 0.7 (Ournotes Bgm bus gain) = 0.35
        assert!((decoded.samples[100] - 0.35).abs() < 0.002);

        // Custom BGM volume override (0.4 -> 0.5 * 0.4 = 0.2)
        let out_wav_vol = tmp.join("out-vol.wav");
        let res_vol = mix_recording_events(&RecordingMixPlan {
            frames: 60,
            fps: 30,
            sample_rate: MIX_RATE,
            bgm_enabled: Some(true),
            bgm_volume: Some(0.4),
            output_path: out_wav_vol.to_string_lossy().into_owned(),
            output_format: None,
            audio_bitrate: None,
            ffmpeg_path: None,
            cues: vec![RecordingCueInput {
                sound_id: "1".into(),
                path: bgm_wav.to_string_lossy().into_owned(),
                sample_rate: Some(48_000.0),
                loop_start: None,
                loop_end: None,
            }],
            events: vec![RecordingEventInput {
                kind: "play".into(),
                t: 0.0,
                id: 1,
                sound_id: serde_json::json!(1),
                is_loop: true,
                category: Some(serde_json::json!(0)),
                cue_categories: vec!["Bgm".into()],
                volume: Some(1.0),
                ..Default::default()
            }],
        })
        .unwrap();
        assert!(res_vol.ok);
        assert_eq!(res_vol.mixed, 1);
        let decoded_vol = decode_audio_file(&out_wav_vol).unwrap();
        assert!((decoded_vol.samples[100] - 0.2).abs() < 0.002);

        // BGM disabled skips BGM tracks cleanly
        let out_wav_off = tmp.join("out-off.wav");
        let res_off = mix_recording_events(&RecordingMixPlan {
            frames: 60,
            fps: 30,
            sample_rate: MIX_RATE,
            bgm_enabled: Some(false),
            bgm_volume: Some(0.7),
            output_path: out_wav_off.to_string_lossy().into_owned(),
            output_format: None,
            audio_bitrate: None,
            ffmpeg_path: None,
            cues: vec![RecordingCueInput {
                sound_id: "1".into(),
                path: bgm_wav.to_string_lossy().into_owned(),
                sample_rate: Some(48_000.0),
                loop_start: None,
                loop_end: None,
            }],
            events: vec![RecordingEventInput {
                kind: "play".into(),
                t: 0.0,
                id: 1,
                sound_id: serde_json::json!(1),
                is_loop: true,
                category: Some(serde_json::json!(0)),
                cue_categories: vec!["Bgm".into()],
                volume: Some(1.0),
                ..Default::default()
            }],
        })
        .unwrap();
        assert!(res_off.ok);
        assert_eq!(res_off.mixed, 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn bgm_plan_input_defaults_volume_to_0_35_and_handles_corrupt_audio_gracefully() {
        let parsed: BgmPlanInput = serde_json::from_str("{}").unwrap();
        assert!((parsed.volume - DEFAULT_BGM_VOLUME).abs() < 1e-6);
        assert!(parsed.enabled);

        let tmp = std::env::temp_dir().join(format!("ournotes-corrupt-audio-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let corrupt = tmp.join("bad.mp3");
        let out_wav = tmp.join("out.wav");
        std::fs::write(&corrupt, b"NOT_AN_AUDIO_FILE").unwrap();

        let res = mix_audio_plan(&AudioMixPlan {
            duration_ms: 200.0,
            output_path: out_wav.to_string_lossy().into_owned(),
            output_format: None,
            audio_bitrate: None,
            ffmpeg_path: None,
            bgm: Some(BgmPlanInput {
                enabled: true,
                volume: DEFAULT_BGM_VOLUME,
                global_path: Some(corrupt.to_string_lossy().into_owned()),
                global_loop: None,
                cues: Vec::new(),
                volume_tweens: Vec::new(),
            }),
            se: None,
            voices: Vec::new(),
        })
        .unwrap();
        assert!(res.ok);

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
