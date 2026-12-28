#!/bin/bash
# CLO-1018 picture-encode test: encodes one PNG sequence with several settings and reports bytes,
# encoder and decoder CPU seconds, and SSIM/PSNR against the source. Offline (not realtime) and
# picture-only: no capture transport, no viewer. Runs inside the disposable clo1018 ffmpeg image.
# Usage: encode.sh <frame-dir> <out-dir> <fps>
set -eu
src="$1"; out="$2"; fps="$3"
mkdir -p "$out"
frames=$(ls "$src"/frame-*.png | wc -l)
TIMEFORMAT='%U %S'

# quality of $1 (decoded) against the source frames, printed as "ssim psnr"
quality() {
  local file="$1"
  local ssim psnr
  ssim=$(ffmpeg -hide_banner -nostats -i "$file" -framerate "$fps" -i "$src/frame-%04d.png" \
    -lavfi "[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]ssim" -f null - 2>&1 | grep -o 'All:[0-9.]*' | tail -1 | cut -d: -f2)
  psnr=$(ffmpeg -hide_banner -nostats -i "$file" -framerate "$fps" -i "$src/frame-%04d.png" \
    -lavfi "[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]psnr" -f null - 2>&1 | grep -o 'average:[0-9.inf]*' | tail -1 | cut -d: -f2)
  echo "$ssim $psnr"
}

report() { # name bytes encodeCpu decodeCpu quality
  local name="$1" bytes="$2" enc="$3" dec="$4" q="$5"
  local ssim="${q% *}" psnr="${q#* }"
  awk -v n="$name" -v b="$bytes" -v f="$frames" -v fps="$fps" -v e="$enc" -v d="$dec" -v s="$ssim" -v p="$psnr" \
    'BEGIN { printf "{\"config\":\"%s\",\"frames\":%d,\"bytesPerFrame\":%.0f,\"kbps\":%.0f,\"encodeCpuMsPerFrame\":%.2f,\"decodeCpuMsPerFrame\":%.2f,\"ssim\":%s,\"psnrDb\":%s}\n", n, f, b/f, b*8*fps/f/1000, e*1000/f, d*1000/f, s, p }'
}

# Reference: per-frame JPEG, the codec family Chromium's screencast and the current poll use.
jpgdir="$out/jpeg"; mkdir -p "$jpgdir"
enc=$( { time ffmpeg -v error -y -framerate "$fps" -i "$src/frame-%04d.png" -c:v mjpeg -q:v 5 -pix_fmt yuvj420p "$jpgdir/frame-%04d.jpg"; } 2>&1 | tail -1 )
bytes=$(cat "$jpgdir"/frame-*.jpg | wc -c)
dec=$( { time ffmpeg -v error -framerate "$fps" -i "$jpgdir/frame-%04d.jpg" -f null -; } 2>&1 | tail -1 )
q=$(ffmpeg -hide_banner -nostats -framerate "$fps" -i "$jpgdir/frame-%04d.jpg" -framerate "$fps" -i "$src/frame-%04d.png" \
  -lavfi "[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]ssim" -f null - 2>&1 | grep -o 'All:[0-9.]*' | tail -1 | cut -d: -f2)
qp=$(ffmpeg -hide_banner -nostats -framerate "$fps" -i "$jpgdir/frame-%04d.jpg" -framerate "$fps" -i "$src/frame-%04d.png" \
  -lavfi "[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]psnr" -f null - 2>&1 | grep -o 'average:[0-9.inf]*' | tail -1 | cut -d: -f2)
report "jpeg-q5-per-frame" "$bytes" "$(echo "$enc" | awk '{print $1+$2}')" "$(echo "$dec" | awk '{print $1+$2}')" "$q $qp"

run_case() { # name extension encoder-args...
  local name="$1" ext="$2"; shift 2
  local file="$out/$name.$ext"
  local enc dec
  enc=$( { time ffmpeg -v error -y -framerate "$fps" -i "$src/frame-%04d.png" "$@" "$file"; } 2>&1 | tail -1 )
  dec=$( { time ffmpeg -v error -i "$file" -f null -; } 2>&1 | tail -1 )
  local bytes; bytes=$(wc -c < "$file")
  report "$name" "$bytes" "$(echo "$enc" | awk '{print $1+$2}')" "$(echo "$dec" | awk '{print $1+$2}')" "$(quality "$file")"
}

# H.264: libx264 realtime-oriented settings (zerolatency, no B-frames, baseline profile).
run_case "h264-crf23-zerolatency" mp4 -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0 -crf 23 -g 60 -pix_fmt yuv420p
run_case "h264-crf30-zerolatency" mp4 -c:v libx264 -preset ultrafast -tune zerolatency -profile:v baseline -bf 0 -crf 30 -g 60 -pix_fmt yuv420p
# VP8: libvpx with the realtime deadline and cpu-used 8, constrained quality (-crf with -b:v 0).
run_case "vp8-crf10-realtime" webm -c:v libvpx -deadline realtime -cpu-used 8 -b:v 0 -crf 10 -g 60 -pix_fmt yuv420p
run_case "vp8-crf30-realtime" webm -c:v libvpx -deadline realtime -cpu-used 8 -b:v 0 -crf 30 -g 60 -pix_fmt yuv420p
