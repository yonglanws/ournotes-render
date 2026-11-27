#!/usr/bin/env bash
set -euo pipefail

# =============================================================================
# ournotes-player Docker Entrypoint
# =============================================================================
# - Works with zero config.yaml (pure environment variables) or mounted /app/config.yaml
# - Auto-discovers full Chromium binary (never falls back to headless-shell)
# - Applies OURNOTES_GPU_PROFILE / OURNOTES_GPU_MODE presets without clobbering explicit overrides
# - Logs a clean startup summary without ever printing secrets or API keys
# =============================================================================

discover_full_chromium() {
  local browsers_dir="${PLAYWRIGHT_BROWSERS_PATH:-/ms-playwright}"
  local candidate=""
  local matches=()

  # Search full Chromium installations first (Playwright <1.56: chrome-linux/chrome,
  # Playwright >=1.56: chrome-linux64/chrome). Never match chromium_headless_shell.
  if [ -d "${browsers_dir}" ]; then
    local prev_nullglob
    prev_nullglob="$(shopt -p nullglob || true)"
    shopt -s nullglob
    for candidate in \
      "${browsers_dir}"/chromium-*/chrome-linux/chrome \
      "${browsers_dir}"/chromium-*/chrome-linux64/chrome; do
      if [ -f "${candidate}" ] && [ -x "${candidate}" ]; then
        matches+=("${candidate}")
      fi
    done
    eval "${prev_nullglob}"
    if [ "${#matches[@]}" -gt 0 ]; then
      if [ "${#matches[@]}" -eq 1 ]; then
        printf '%s\n' "${matches[0]}"
      else
        printf '%s\n' "${matches[@]}" | sort -V | tail -n 1
      fi
      return 0
    fi
  fi

  # Fallback to system full Chrome/Chromium binaries if present
  for candidate in /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser; do
    if [ -f "${candidate}" ] && [ -x "${candidate}" ]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  return 1
}

# 1. Auto-discover full Chromium if OURNOTES_CHROME is unset/empty
if [ -z "${OURNOTES_CHROME:-}" ]; then
  if detected_chrome="$(discover_full_chromium)"; then
    export OURNOTES_CHROME="${detected_chrome}"
  fi
fi

# 2. Apply GPU mode defaults when OURNOTES_GPU_PROFILE / OURNOTES_GPU_MODE is set
#    (OURNOTES_GPU_PROFILE takes precedence over OURNOTES_GPU_MODE to match host/config.js).
#    Explicit OURNOTES_CHROME_ARGS / OURNOTES_RENDER_GPU / OURNOTES_FFMPEG_ENCODER / OURNOTES_VIDEO_ENCODER always win.
gpu_mode_raw="${OURNOTES_GPU_PROFILE:-${OURNOTES_GPU_MODE:-}}"
gpu_mode="$(printf '%s' "${gpu_mode_raw}" | tr '[:upper:]' '[:lower:]')"

case "${gpu_mode}" in
  intel)
    if [ -z "${OURNOTES_CHROME_ARGS:-}" ]; then
      export OURNOTES_CHROME_ARGS="--use-gl=angle --use-angle=vulkan --enable-features=Vulkan"
    fi
    if [ -z "${OURNOTES_RENDER_GPU+x}" ]; then
      export OURNOTES_RENDER_GPU="true"
    fi
    if [ -z "${OURNOTES_FFMPEG_ENCODER:-}" ] && [ -z "${OURNOTES_VIDEO_ENCODER:-}" ]; then
      export OURNOTES_FFMPEG_ENCODER="intel"
    fi
    ;;
  nvidia)
    if [ -z "${OURNOTES_CHROME_ARGS:-}" ]; then
      export OURNOTES_CHROME_ARGS="--use-angle=vulkan"
    fi
    if [ -z "${OURNOTES_RENDER_GPU+x}" ]; then
      export OURNOTES_RENDER_GPU="true"
    fi
    if [ -z "${OURNOTES_FFMPEG_ENCODER:-}" ] && [ -z "${OURNOTES_VIDEO_ENCODER:-}" ]; then
      export OURNOTES_FFMPEG_ENCODER="nvidia"
    fi
    ;;
  amd)
    if [ -z "${OURNOTES_FFMPEG_ENCODER:-}" ] && [ -z "${OURNOTES_VIDEO_ENCODER:-}" ]; then
      export OURNOTES_FFMPEG_ENCODER="amd"
    fi
    ;;
  cpu)
    if [ -z "${OURNOTES_RENDER_GPU+x}" ]; then
      export OURNOTES_RENDER_GPU="false"
    fi
    if [ -z "${OURNOTES_FFMPEG_ENCODER:-}" ] && [ -z "${OURNOTES_VIDEO_ENCODER:-}" ]; then
      export OURNOTES_FFMPEG_ENCODER="libx264"
    fi
    ;;
  ""|auto)
    ;;
  *)
    echo "[entrypoint] WARN: unrecognized OURNOTES_GPU_PROFILE/OURNOTES_GPU_MODE='${gpu_mode_raw}' (expected: auto|intel|nvidia|amd|cpu); using default GPU settings." >&2
    ;;
esac

# 3. Inspect config.yaml status (pure-env startup works with no config.yaml)
config_path="${OURNOTES_CONFIG:-${OURNOTES_CONFIG_PATH:-/app/config.yaml}}"
if [ -f "${config_path}" ]; then
  config_status="mounted (${config_path})"
elif [ -d "${config_path}" ]; then
  config_status="WARNING: ${config_path} is a directory (create config.yaml before mounting!)"
  echo "[entrypoint] WARN: ${config_path} is a directory, not a file. Ignoring it and running in pure-env mode." >&2
else
  config_status="none (pure-env / built-in defaults)"
fi

# 4. Ensure runtime directories exist (non-fatal if read-only)
mkdir -p "${OURNOTES_OUTPUT:-/app/output}" "${OURNOTES_CACHE:-/app/cache}" 2>/dev/null || true

# 5. Determine secret presence booleans (NEVER print actual secret values)
llm_key_env_name="${OURNOTES_LLM_API_KEY_ENV:-OURNOTES_LLM_API_KEY}"
if [[ "${llm_key_env_name}" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && [ -n "${!llm_key_env_name:-}" ]; then
  llm_key_status="set (${llm_key_env_name})"
else
  llm_key_status="unset (${llm_key_env_name})"
fi

if [ -n "${OURNOTES_API_KEY:-}" ]; then
  api_auth_status="enabled"
else
  api_auth_status="disabled"
fi

persona_dirs_trimmed="${OURNOTES_STORY_PERSONA_DIRS:-}"
persona_dirs_trimmed="${persona_dirs_trimmed#"${persona_dirs_trimmed%%[![:space:]]*}"}"
persona_dirs_trimmed="${persona_dirs_trimmed%"${persona_dirs_trimmed##*[![:space:]]}"}"
if [ -n "${persona_dirs_trimmed}" ]; then
  persona_status="${persona_dirs_trimmed}"
elif [ -d "/app/personas" ]; then
  persona_status="built-in (/app/personas)"
else
  persona_status="default"
fi

# 6. Print clean startup summary
cat <<EOF
================================================================================
 ournotes-player (Docker)
--------------------------------------------------------------------------------
 Config file      : ${config_status}
 Listen           : ${OURNOTES_HOST:-0.0.0.0}:${OURNOTES_PORT:-9881} (API auth: ${api_auth_status})
 Browser          : ${OURNOTES_CHROME:-auto-detect}
 GPU mode         : ${gpu_mode:-auto} (render.gpu=${OURNOTES_RENDER_GPU:-default})
 FFmpeg           : ${OURNOTES_FFMPEG:-auto} (encoder: ${OURNOTES_FFMPEG_ENCODER:-${OURNOTES_VIDEO_ENCODER:-auto}})
 Chrome args      : ${OURNOTES_CHROME_ARGS:-default}
 Video            : preset=${OURNOTES_RENDER_PRESET:-standard} (${OURNOTES_VIDEO_WIDTH:-default}x${OURNOTES_VIDEO_HEIGHT:-default} @ ${OURNOTES_VIDEO_FPS:-30}fps, codec: ${OURNOTES_VIDEO_CODEC:-h264}, rust: ${OURNOTES_USE_RUST_EXPORTER:-true})
 Memory / Queue   : profile=${OURNOTES_MEMORY_PROFILE:-standard}, concurrency=${OURNOTES_QUEUE_CONCURRENCY:-1}
 Cloud / BGM      : cloudOnly=${OURNOTES_ASSETS_CLOUD_ONLY:-true}, bgmEnabled=${OURNOTES_BGM_ENABLED:-true}, bgmVolume=${OURNOTES_BGM_VOLUME:-0.7}
 LLM              : enabled=${OURNOTES_LLM_ENABLED:-true}, model=${OURNOTES_LLM_MODEL:-default}, pipeline=${OURNOTES_LLM_PIPELINE:-default}, personas=${persona_status}, key=${llm_key_status}
 TTS              : enabled=${OURNOTES_TTS_ENABLED:-default}, provider=${OURNOTES_TTS_PROVIDER:-default}
================================================================================
EOF

exec "$@"
