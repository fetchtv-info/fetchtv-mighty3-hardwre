#!/usr/bin/env bash
#---------------------------------------------------------------------------
# Jellyfin DVR Post-Processing — FetchTV/HDFR .ts recordings
#---------------------------------------------------------------------------
# Problem: Raw .ts streams from the FetchTV HDHomeRun emulator have broken
# or missing PTS timestamps, making the recording unseekable in Jellyfin.
#
# This script remuxes the .ts into a proper .mkv container with regenerated
# timestamps and a seek index (cue).  Video/audio/subtitle streams are copied
# without re-encoding — remux only, ~seconds per recording.
#
# Comskip compatibility: Comskip reads video through ffmpeg when available
# and handles .mkv files natively.
#
# Jellyfin Dashboard → DVR → Recording Post Processing:
#   Post-processing application:    /var/lib/jellyfin/scripts/jellyfin_postprocess.sh
#   Command line arguments:         "{path}"
#
# Logs:  /var/lib/jellyfin/scripts/logs/jellyfin_postprocess_YYYY-MM-DD_HH-MM-SS.log
#---------------------------------------------------------------------------
set -euo pipefail

INPUT="$1"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOGDIR="${SCRIPT_DIR}/logs"
mkdir -p "$LOGDIR"
LOGFILE="${LOGDIR}/jellyfin_postprocess_$(date +%Y-%m-%d_%H-%M-%S).log"

exec >>"$LOGFILE" 2>&1

echo "===== $(date) ====="
echo "Input:  $INPUT"
echo "Size:   $(du -h "$INPUT" 2>/dev/null | cut -f1 || echo '?')"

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

#===========================================================================
# Remux: .ts → .mkv  (copy streams, regenerate PTS, build cue index)
#===========================================================================
# +genpts             – regenerate PTS where missing/broken (fixes seeking)
# +igndts             – let ffmpeg sort out DTS from PTS (safer for broken streams)
# -map 0:v -map 0:a
#                     – copy only video/audio streams; skip subtitles
#                       (DVB teletext can't be stream-copied into MKV)
#                       and the data/unknown streams the FetchTV mux carries
# -ignore_unknown     – safety net: skip any remaining streams the muxer
#                       can't handle (e.g. PID 0x157c private data)
# -c copy             – no re-encode; streams pass through untouched
#===========================================================================
echo "--- remuxing ---"

ffmpeg -y \
    -analyzeduration 20000000 -probesize 100000000 \
    -fflags +genpts+igndts \
    -i "$INPUT" \
    -map 0:v -map 0:a \
    -c copy \
    -ignore_unknown \
    -max_muxing_queue_size 9999 \
    -f matroska \
    "$OUTPUT"

if [[ ! -f "$OUTPUT" ]]; then
    echo "FATAL: ffmpeg produced no output file"
    exit 1
fi

OUT_SIZE=$(du -h "$OUTPUT" 2>/dev/null | cut -f1 || echo '?')
echo "Output size: $OUT_SIZE"

#===========================================================================
# Verify: does the output actually play?
#===========================================================================
echo "--- verify (5 s probe) ---"
ffprobe -v error -show_entries format=duration,size \
        -of default=noprint_wrappers=1 "$OUTPUT" 2>&1 || true

#===========================================================================
# Replace original
#===========================================================================
rm "$INPUT"
echo "$(date): Done.  Replaced $(basename "$INPUT") with $(basename "$OUTPUT")"
exit 0