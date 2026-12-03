#!/usr/bin/env python3
"""Deterministic generator for Ghost Stream public donor assets & demo fixtures.

Produces three compact, browser-playable fMP4 HLS streams under packages/donors/assets/:
1. donor-video-2s          — 4x2.0s blue-slate video-only (timescale 1000, ~30KB)
2. donor-av-beat           — 4x1.92s blue-slate H.264 + 48kHz AAC click track (~59KB)
3. sample-confidential     — 4x2.0s crimson CONFIDENTIAL Q4 BOARD MEETING demo (timescale 90000)
                             with a real +1.25s TFDT jump on segment 2 (s2..s4 shifted)
"""

import hashlib
import io
import json
import os
import struct
import subprocess
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent / "assets"
FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Courier New Bold.ttf",
    "/System/Library/Fonts/Supplemental/Andale Mono.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
]


def load_font(size: int):
    for p in FONT_CANDIDATES:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()


def parse_top_boxes(buf: bytes):
    boxes = []
    pos = 0
    n = len(buf)
    while pos < n:
        size, typ = struct.unpack_from(">I4s", buf, pos)
        assert size >= 8 and pos + size <= n, f"Invalid box at {pos}"
        boxes.append((typ.decode("ascii"), pos, pos + size))
        pos += size
    return boxes


def find_mdat_sha256(seg: bytes) -> str:
    for typ, start, end in parse_top_boxes(seg):
        if typ == "mdat":
            return hashlib.sha256(seg[start + 8 : end]).hexdigest()
    raise ValueError("No mdat box in segment")


def split_fmp4(blob: bytes):
    boxes = parse_top_boxes(blob)
    moov_end = next(end for typ, _, end in boxes if typ == "moov")
    init_seg = blob[:moov_end]
    media_segs = []
    i = 0
    while i < len(boxes):
        if boxes[i][0] == "moof":
            assert i + 1 < len(boxes) and boxes[i + 1][0] == "mdat"
            media_segs.append(blob[boxes[i][1] : boxes[i + 1][2]])
            i += 2
        else:
            i += 1
    return init_seg, media_segs


def patch_tfdt_v1(seg: bytes, delta_ticks: int) -> bytes:
    out = bytearray(seg)
    def walk(start: int, end: int):
        pos = start
        while pos < end:
            size, typ = struct.unpack_from(">I4s", out, pos)
            if typ in (b"moof", b"traf"):
                walk(pos + 8, pos + size)
            elif typ == b"tfdt":
                ver = out[pos + 8]
                if ver == 1:
                    val = struct.unpack_from(">Q", out, pos + 12)[0]
                    struct.pack_into(">Q", out, pos + 12, val + delta_ticks)
                else:
                    val = struct.unpack_from(">I", out, pos + 12)[0]
                    struct.pack_into(">I", out, pos + 12, val + delta_ticks)
            pos += size
    walk(0, len(out))
    return bytes(out)


def write_hls_dir(name: str, init_seg: bytes, segs: list[bytes], seg_dur: float, timescale: int, has_audio: bool, notes: str):
    out_dir = ROOT / name
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "init.mp4").write_bytes(init_seg)

    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        f"#EXT-X-TARGETDURATION:{int(round(seg_dur))}",
        "#EXT-X-MEDIA-SEQUENCE:1",
        "#EXT-X-PLAYLIST-TYPE:VOD",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-MAP:URI="init.mp4"',
    ]
    seg_meta = []
    for idx, seg in enumerate(segs, start=1):
        fname = f"s{idx}.m4s"
        (out_dir / fname).write_bytes(seg)
        lines.append(f"#EXTINF:{seg_dur:.3f},")
        lines.append(fname)
        seg_meta.append({
            "file": fname,
            "bytes": len(seg),
            "mdatSha256": find_mdat_sha256(seg),
        })
    lines.append("#EXT-X-ENDLIST")
    m3u8 = "\n".join(lines) + "\n"
    (out_dir / "index.m3u8").write_text(m3u8, encoding="utf-8")

    total_bytes = len(init_seg) + sum(len(s) for s in segs) + len(m3u8.encode("utf-8"))
    return {
        "id": name,
        "version": "1.0.0",
        "segmentDurationSec": seg_dur,
        "videoTimescale": timescale,
        "hasAudio": has_audio,
        "totalBytes": total_bytes,
        "initBytes": len(init_seg),
        "initSha256": hashlib.sha256(init_seg).hexdigest(),
        "segments": seg_meta,
        "notes": notes,
    }


def build_video_2s(name: str, bg: str, title: str, accent: str, timescale: int, jump_ticks: int = 0):
    w, h, fps, count = 384, 216, 10, 80
    f_lg = load_font(34)
    f_sm = load_font(16)
    frames = io.BytesIO()
    for i in range(count):
        im = Image.new("RGB", (w, h), bg)
        d = ImageDraw.Draw(im)
        d.text((18, 16), title, font=f_sm, fill="#e2e8f0")
        d.text((18, 62), f"SEG {i // 20 + 1:02d}/04", font=f_lg, fill="#ffffff")
        d.text((18, 118), f"FRAME {i:02d}  |  {i / fps:.1f}s", font=f_sm, fill="#cbd5e1")
        d.rectangle((18, 174, 18 + int(348 * i / (count - 1)), 184), fill=accent)
        frames.write(im.tobytes())

    cmd = [
        "ffmpeg", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(fps), "-i", "pipe:0",
        "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "baseline",
        "-g", "20", "-keyint_min", "20", "-sc_threshold", "0", "-bf", "0",
        "-video_track_timescale", str(timescale),
        "-movflags", "+empty_moov+frag_keyframe+default_base_moof",
        "-f", "mp4", "pipe:1",
    ]
    blob = subprocess.run(cmd, input=frames.getvalue(), stdout=subprocess.PIPE, check=True).stdout
    init_seg, segs = split_fmp4(blob)
    assert len(segs) == 4, f"Expected 4 segments, got {len(segs)}"
    if jump_ticks != 0:
        segs = [segs[0]] + [patch_tfdt_v1(s, jump_ticks) for s in segs[1:]]
    return init_seg, segs


def build_av_beat():
    w, h, fps, count = 320, 180, 25, 192
    f_md = load_font(18)
    frames = io.BytesIO()
    for n in range(count):
        im = Image.new("RGB", (w, h), (15, 39, 75))
        d = ImageDraw.Draw(im)
        d.text((14, 24), f"GHOST  FRAME {n:03d}", font=f_md, fill="#ffffff")
        d.text((14, 66), f"BEAT {n // 24 + 1}   {n / fps:04.2f}s", font=f_md, fill="#38bdf8")
        flash = "#ffffff" if (n % 24) < 2 else "#334155"
        d.rectangle((14, 118, 84, 158), fill=flash)
        d.text((98, 128), "FLASH=BEAT", font=f_md, fill="#94a3b8")
        frames.write(im.tobytes())

    tone = r"aevalsrc=if(lt(mod(t\,0.96)\,0.035)\,0.58*sin(2*PI*(740+mod(floor(t/0.96)\,3)*180)*t)\,0):s=48000:d=7.68"
    cmd = [
        "ffmpeg", "-v", "error",
        "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{w}x{h}", "-framerate", str(fps), "-i", "pipe:0",
        "-f", "lavfi", "-i", tone,
        "-map", "0:v", "-map", "1:a", "-t", "7.68",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0",
        "-g", "48", "-keyint_min", "48", "-sc_threshold", "0", "-crf", "23",
        "-c:a", "aac", "-b:a", "48k",
        "-video_track_timescale", "90000",
        "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
        "-f", "mp4", "pipe:1",
    ]
    blob = subprocess.run(cmd, input=frames.getvalue(), stdout=subprocess.PIPE, check=True).stdout
    init_seg, segs = split_fmp4(blob)
    assert len(segs) == 4, f"Expected 4 AV segments, got {len(segs)}"
    return init_seg, segs


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    manifest = {"schemaVersion": 1, "donors": {}, "samples": {}}

    init1, segs1 = build_video_2s(
        "donor-video-2s", "#0f274b", "GHOST STREAM / DONOR", "#38bdf8", timescale=1000
    )
    manifest["donors"]["donor-video-2s"] = write_hls_dir(
        "donor-video-2s", init1, segs1, 2.0, 1000, False,
        "Public blue-slate 4x2.0s video donor for F1/F2/F4/F5 timeline grafting."
    )

    init2, segs2 = build_av_beat()
    manifest["donors"]["donor-av-beat"] = write_hls_dir(
        "donor-av-beat", init2, segs2, 1.92, 90000, True,
        "Public blue-slate 4x1.92s muxed H.264 + 48kHz AAC click-track donor for F3 A/V drift."
    )

    # Simulated confidential stream: 90k timescale, +1.25s (+112500 ticks) TFDT jump at segment 2
    init3, segs3 = build_video_2s(
        "sample-confidential-board", "#581c22", "CONFIDENTIAL / Q4 BOARD", "#f87171",
        timescale=90000, jump_ticks=112500
    )
    manifest["samples"]["sample-confidential-board"] = write_hls_dir(
        "sample-confidential-board", init3, segs3, 2.0, 90000, False,
        "Simulated confidential stream (90k timescale) with +1.25s TFDT jump on seg 2."
    )

    (ROOT / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        k: {id_: info["totalBytes"] for id_, info in v.items()}
        for k, v in manifest.items() if isinstance(v, dict)
    }, indent=2))


if __name__ == "__main__":
    main()
