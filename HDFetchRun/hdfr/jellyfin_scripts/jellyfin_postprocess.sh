#!/usr/bin/env bash
#---------------------------------------------------------------------------
# Jellyfin DVR Post-Processing — FetchTV/HDFR .ts recordings
#---------------------------------------------------------------------------
# Problem: Raw .ts streams from the FetchTV HDHomeRun emulator carry the
# broadcast codecs (MPEG-2 video + MP2 audio) and, being live captures,
# timestamps that start mid-stream. The .ts itself seeks badly; a proper .mkv
# with regenerated timestamps and a cue index fixes the container. Whether the
# CLIENT can seek ALSO depends on the codecs, because Android/TV/browser
# clients cannot decode MPEG-2 and make Jellyfin transcode at playback — and a
# live transcode only lets you seek within what it has already produced.
#
# So there are two jobs this script can do, chosen by MODE below:
#
#   MODE=copy     remux only (~seconds). Keeps MPEG-2/MP2. Playback still needs
#                 a Jellyfin transcode on most clients, so seeking is limited.
#   MODE=x264     one encode per recording, software H.264. Best quality per
#                 bit, slowest. Afterwards every client direct-plays and seeks.
#   MODE=qsv      one encode on Intel Quick Sync. Much faster, slightly worse
#                 per bit. Needs an Intel GPU render node (/dev/dri/renderD*).
#   MODE=nvenc    one encode on NVIDIA NVENC. Fast; needs a driver and
#                 /dev/nvidia*. Quality knob is -cq (with -b:v 0).
#   MODE=vaapi    one encode on AMD (or Intel) VAAPI, Linux. Fast; quality knob
#                 is -qp (VAAPI has no CRF). AMD's h264_amf is Windows-only.
#
# Quality numbers are NOT comparable between encoders. The defaults are roughly
# matched for 576-line interlaced material and are meant to be eyeballed:
#       libx264      -crf 22              0-51, lower better, default 23
#       h264_qsv     -global_quality 21   Intel ICQ; never combine with -b:v
#       h264_nvenc   -cq 23 -b:v 0        constant-quality VBR
#       h264_vaapi   -qp 22               CQP
#
# Switch modes with one word at the top of the file, or per-run without editing:
#       POSTPROC_MODE=qsv /var/lib/jellyfin/scripts/jellyfin_postprocess.sh "<path>"
#
# Encoder not found where you expect it? Jellyfin ships its own ffmpeg with QSV
# at /usr/lib/jellyfin-ffmpeg/ffmpeg; point FFMPEG at it if the system one lacks
# the encoder:  FFMPEG=/usr/lib/jellyfin-ffmpeg/ffmpeg
#
# Comskip compatibility: runs after this script and handles .mkv natively.
#
# Jellyfin Dashboard → DVR → Recording Post Processing:
#   Post-processing application:    /var/lib/jellyfin/scripts/jellyfin_postprocess.sh
#   Command line arguments:         "{path}"
#
# Logs:  /var/lib/jellyfin/scripts/logs/jellyfin_postprocess_YYYY-MM-DD_HH-MM-SS.log
#---------------------------------------------------------------------------
set -euo pipefail

#---------------------------------------------------------------------------
# Configuration
#---------------------------------------------------------------------------
# copy | x264 | qsv | nvenc | vaapi
MODE="${POSTPROC_MODE:-copy}"

# Which ffmpeg to use; the jellyfin build has the hardware encoders compiled in.
FFMPEG="${FFMPEG:-ffmpeg}"

# Only keep the first audio track. Broadcast muxes carry a second, "visual
# impaired" description track that logs "Header missing" on every packet.
AUDIO_MAP="0:a:0"

# Deinterlacer for the re-encode modes (source is 25i top-field-first).
# Use "bwdif=mode=send_field" instead for 50p with full motion (~40% more bit).
DEINT="yadif"

#---------------------------------------------------------------------------
# Setup
#---------------------------------------------------------------------------
INPUT="$1"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOGDIR="${SCRIPT_DIR}/logs"
mkdir -p "$LOGDIR"
LOGFILE="${LOGDIR}/jellyfin_postprocess_$(date +%Y-%m-%d_%H-%M-%S).log"

exec >>"$LOGFILE" 2>&1

echo "===== $(date) ====="
echo "Input:  $INPUT"
echo "Size:   $(du -h "$INPUT" 2>/dev/null | cut -f1 || echo '?')"
echo "Mode:   $MODE  (ffmpeg: $(command -v "$FFMPEG" || echo 'NOT FOUND'))"

if [[ ! -f "$INPUT" ]]; then
    echo "FATAL: file not found: $INPUT"
    exit 1
fi

if [[ "$INPUT" != *.ts ]]; then
    echo "SKIP: not a .ts file: $INPUT"
    exit 0
fi

BASENAME="${INPUT%.ts}"
OUTPUT="${BASENAME}.mkv"

echo "Output: $OUTPUT"

# Quick probe: codec info
echo "--- ffprobe ---"
ffprobe -v error -show_entries stream=codec_name,codec_type,width,height \
        -of default=noprint_wrappers=1 "$INPUT" 2>&1 || true

#---------------------------------------------------------------------------
# Command construction
#---------------------------------------------------------------------------
# Input options.
# -analyzeduration/-probesize: the capture starts mid-stream, so give the
#   demuxer room to find the PSI and the first keyframe.
# +genpts: regenerate presentation timestamps where the capture broke them.
IN_OPTS=( -analyzeduration 20000000 -probesize 100000000 -i "$INPUT" )

# Output options shared by every mode.
# -map 0:v:0 + AUDIO_MAP: one video, one audio (see AUDIO_MAP above).
# -sn -dn: no subtitles (DVB teletext cannot be copied into Matroska) and no
#   data streams (the FetchTV mux carries carousels no player needs).
OUT_OPTS=( -map 0:v:0 -map "$AUDIO_MAP" -sn -dn
           -max_muxing_queue_size 9999 -f matroska "$OUTPUT" )

# Encoder availability, so a missing encoder says so instead of failing vaguely.
have_encoder() {
    "$FFMPEG" -hide_banner -encoders 2>/dev/null | awk '{print $2}' | grep -qx "$1"
}

case "$MODE" in
    copy)
        # Remux only: copy the elementary streams into Matroska. +igndts is
        # right here (the .ts has broken DTS and nothing re-reads it);
        # -ignore_unknown stops it failing on private data PIDs.
        echo "--- remuxing (copy) ---"
        run=( "$FFMPEG" -y -nostdin -fflags +genpts+igndts
              "${IN_OPTS[@]}" -c copy -ignore_unknown "${OUT_OPTS[@]}" )
        ;;
    x264)
        have_encoder libx264 || { echo "FATAL: this ffmpeg has no libx264"; exit 1; }
        echo "--- transcoding (libx264) ---"
        run=( "$FFMPEG" -y -nostdin -fflags +genpts "${IN_OPTS[@]}"
              -vf "$DEINT" -c:v libx264 -preset veryfast -crf 22
              -c:a aac -b:a 192k -ac 2 "${OUT_OPTS[@]}" )
        ;;
    qsv)
        have_encoder h264_qsv || { echo "FATAL: no h264_qsv (try FFMPEG=/usr/lib/jellyfin-ffmpeg/ffmpeg)"; exit 1; }
        compgen -G "/dev/dri/renderD*" >/dev/null || { echo "FATAL: h264_qsv needs an Intel GPU (/dev/dri/renderD* missing)"; exit 1; }
        echo "--- transcoding (Intel QSV) ---"
        run=( "$FFMPEG" -y -nostdin -fflags +genpts "${IN_OPTS[@]}"
              -vf "$DEINT" -c:v h264_qsv -global_quality 21 -preset veryfast -look_ahead 1
              -c:a aac -b:a 192k -ac 2 "${OUT_OPTS[@]}" )
        ;;
    nvenc)
        have_encoder h264_nvenc || { echo "FATAL: no h264_nvenc (NVIDIA driver + capable card needed)"; exit 1; }
        compgen -G "/dev/nvidia[0-9]*" >/dev/null || { echo "FATAL: h264_nvenc needs /dev/nvidia0"; exit 1; }
        echo "--- transcoding (NVIDIA NVENC) ---"
        run=( "$FFMPEG" -y -nostdin -fflags +genpts "${IN_OPTS[@]}"
              -vf "$DEINT" -c:v h264_nvenc -preset p5 -tune hq -rc vbr -cq 23 -b:v 0
              -c:a aac -b:a 192k -ac 2 "${OUT_OPTS[@]}" )
        ;;
    vaapi)
        have_encoder h264_vaapi || { echo "FATAL: no h264_vaapi in this ffmpeg"; exit 1; }
        VAAPI_DEVICE="${VAAPI_DEVICE:-/dev/dri/renderD128}"
        [[ -e "$VAAPI_DEVICE" ]] || { echo "FATAL: $VAAPI_DEVICE missing (set VAAPI_DEVICE=...)"; exit 1; }
        echo "--- transcoding (VAAPI, $VAAPI_DEVICE) ---"
        run=( "$FFMPEG" -y -nostdin -vaapi_device "$VAAPI_DEVICE" -fflags +genpts "${IN_OPTS[@]}"
              -vf "$DEINT,format=nv12,hwupload" -c:v h264_vaapi -qp 22
              -c:a aac -b:a 192k -ac 2 "${OUT_OPTS[@]}" )
        ;;
    *)
        echo "FATAL: unknown MODE '$MODE' (copy, x264, qsv, nvenc, vaapi)"
        exit 2
        ;;
esac

echo "--- running ---"
printf '  %q' "${run[@]}"; printf '\n'
"${run[@]}"

if [[ ! -f "$OUTPUT" ]]; then
    echo "FATAL: ffmpeg produced no output file"
    exit 1
fi

OUT_SIZE=$(du -h "$OUTPUT" 2>/dev/null | cut -f1 || echo '?')
echo "Output size: $OUT_SIZE"

#---------------------------------------------------------------------------
# Verify: does the output actually play, and does it cover the recording?
#---------------------------------------------------------------------------
probe_duration() {
    ffprobe -v error -show_entries format=duration -of csv=p=0 "$1" 2>/dev/null | head -1
}

IN_DUR=$(probe_duration "$INPUT")
OUT_DUR=$(probe_duration "$OUTPUT")

echo "--- verify ---"
echo "input  duration: ${IN_DUR:-unknown}"
echo "output duration: ${OUT_DUR:-unknown}"
ffprobe -v error -show_entries format=duration,size \
        -of default=noprint_wrappers=1 "$OUTPUT" 2>&1 || true

# Refuse to delete the original when the result is short. Truncation is the one
# failure worth catching: a killed ffmpeg still leaves a file that "exists".
SHORT=0
if [[ "$IN_DUR" =~ ^[0-9.]+$ && "$OUT_DUR" =~ ^[0-9.]+$ ]]; then
    SHORT=$(awk -v i="$IN_DUR" -v o="$OUT_DUR" 'BEGIN { print (o < i * 0.98) ? 1 : 0 }')
fi

if [[ "$SHORT" == "1" ]]; then
    echo "KEEPING BOTH: output is shorter than the input (${OUT_DUR}s vs ${IN_DUR}s)."
    echo "The .ts has been left in place so the recording is not lost."
    exit 1
fi

#---------------------------------------------------------------------------
# Replace original
#---------------------------------------------------------------------------
rm "$INPUT"
echo "$(date): Done.  Replaced $(basename "$INPUT") with $(basename "$OUTPUT")"
exit 0
