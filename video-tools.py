# /// script
# requires-python = ">=3.10,<3.13"
# dependencies = ["imageio-ffmpeg>=0.5", "faster-whisper>=1.1", "claude-real-video[speakers]==2.1.2"]
# ///
"""
video-tools.py: the part of the Videos tab that needs more than Node.js. It runs on this computer only.

    uv run --script video-tools.py prepare <job folder> [--fps 30] [--model large-v3-turbo] [--words "Kafa, Neon"]

The job folder holds source.mp4. This writes, next to it:
    frames/t000012_033.jpg  pictures at up to 30 a second, minus those that look like the one before (12_033 = 12.033 s), at most 1280 px wide;
                         where only a camera moves, one every 3 s (thin())
    audio.wav            the sound, mono 16 kHz (only when the video has sound)
    transcript.json      every spoken segment and word with its time
    transcript.txt       the same as lines "[mm:ss] text"
    speakers.json        who speaks when: {"engine", "turns": [{"start", "end", "speaker": "SPEAKER_00"}]} (or "error")
    manifest.json        length, pictures and their times, language

Who speaks when comes from claude-real-video (pinned 2.1.2, MIT, github.com/HUANGCHIHHUNGLeo/claude-real-video), the user's choice on
2026-12-30: its speaker detection (sherpa-onnx: pyannote segmentation 3.0 + a 3D-Speaker voice model, about 47 MB, downloaded once from
the sherpa-onnx releases on GitHub into ~/.cache/claude-real-video). The words keep coming from faster-whisper here, because they need
their own times to be matched with the pictures. --words is a list of names and terms Whisper should spell right (hotwords, as in crv).

Progress goes to stdout as one JSON object a line: {"step": "frames" | "audio" | "transcribe" | "done", ...}.
uv fetches ffmpeg (imageio-ffmpeg) and the speech model (faster-whisper) the first time; nothing else is installed.
The sound never leaves this computer: Whisper runs here.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path


def say(**kw):
    print(json.dumps(kw), flush=True)


def ffmpeg_exe():
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def probe(ff, src):
    """Length in seconds and whether there is sound, from ffmpeg's own report (there is no ffprobe in imageio-ffmpeg)."""
    r = subprocess.run([ff, "-hide_banner", "-i", str(src)], capture_output=True, text=True)
    text = r.stderr
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", text)
    duration = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else 0.0
    video = re.search(r"Stream #\S+.*?: Video: (\w+).*?(\d{2,5})x(\d{2,5})", text)
    return {
        "duration": duration,
        "has_audio": bool(re.search(r"Stream #\S+.*?: Audio:", text)),
        "has_video": bool(video),
        "codec": video[1] if video else None,
        "width": int(video[2]) if video else None,
        "height": int(video[3]) if video else None,
    }


# Telling a camera from a screen (the user's plan, 2026-12-30): moving faces would make 30 pictures a second. The picture is looked at
# in blocks (8x8 on a 640x360 grey copy). A block that changed in 2 pictures of a second, in at least 4 of the 17 seconds around a
# moment, is "busy":
# something keeps moving there, like a face on a camera (a scroll, a slide change or typing lasts a second or two). Busy areas are
# widened by two blocks. A change in any other block (a slide, a table cell, a scroll, the outline that shows who speaks) keeps the
# picture at once; a change only in busy blocks keeps at most one picture every 3 s. The last picture before the screen goes still
# is always kept, so the end of a scroll or of typing is never lost.
GREY_W, GREY_H, BLOCK = 640, 360, 8
PIXEL_CHANGE, BLOCK_PIXELS = 24, 3                 # a block changed: at least 3 of its 64 pixels moved by more than 24 of 255
BUSY_SLOTS, BUSY_SPAN, WIDEN, SLOT_FRAMES, CAMERA_EVERY, STILL = 4, 8, 2, 2, 3.0, 0.5


def thin(times, masks):
    """Which pictures to keep, from their times and the blocks each one changed against the picture before (packed with packbits)."""
    import numpy as np
    n = len(times)
    if n <= 2:
        return list(range(n))
    rows, cols = GREY_H // BLOCK, GREY_W // BLOCK
    unpack = lambda m: np.unpackbits(m, count=rows * cols).reshape(rows, cols).astype(bool)
    last_slot = int(times[-1]) + 1
    per_slot = np.zeros((last_slot + 1, rows, cols), np.uint8)    # in how many pictures of each second a block changed
    for t, m in zip(times, masks):
        k = int(t)
        per_slot[k] = np.minimum(per_slot[k] + unpack(m), 255)
    slots = per_slot >= SLOT_FRAMES                   # a second counts for a block when it changed in 2 pictures of it, like a moving face;
    #                                                   the outline that shows who speaks switches in one picture and never makes a block busy
    counts = np.cumsum(np.concatenate([np.zeros((1, rows, cols), np.int32), slots.astype(np.int32)]), axis=0)

    def busy_at(t):
        a, b = max(0, int(t) - BUSY_SPAN), min(last_slot, int(t) + BUSY_SPAN) + 1
        busy = (counts[b] - counts[a]) >= BUSY_SLOTS
        for _ in range(WIDEN):                        # wider on every side: the edge of a moving head crosses a block only now and then
            w = busy.copy()
            w[1:] |= busy[:-1]; w[:-1] |= busy[1:]; w[:, 1:] |= busy[:, :-1]; w[:, :-1] |= busy[:, 1:]
            busy = w
        return busy

    keep, last = [0], times[0]
    union = np.zeros((rows, cols), bool)
    cache = {}
    for i in range(1, n):
        t = times[i]
        busy = cache.get(int(t))
        if busy is None:
            busy = cache.setdefault(int(t), busy_at(t))
        union |= unpack(masks[i])
        if not union.any():
            continue
        settles = i == n - 1 or times[i + 1] - t > STILL
        if (union & ~busy).any() or t - last >= CAMERA_EVERY or settles:
            keep.append(i); last = t; union[:] = False
    return keep


def frames(ff, src, out, fps, duration):
    """One picture each 1/fps seconds, minus pictures that look like the one before (mpdecimate), but at least one a minute;
    then thin() drops camera-only changes down to one picture every few seconds."""
    out.mkdir(exist_ok=True)
    for old in out.glob("*.jpg"):
        old.unlink()
    tmp = out / "all"                                  # every picture mpdecimate kept; only the ones thin() keeps move to frames/
    tmp.mkdir(exist_ok=True)
    for old in tmp.glob("*.jpg"):
        old.unlink()
    keep_every = max(1, int(60 * fps))
    graph = (f"[0:v]fps={fps},mpdecimate=max={keep_every}:hi=768:lo=320:frac=0.33,split=2[a][b];"
             f"[a]scale='min(1280,iw)':-2[big];[b]scale={GREY_W}:{GREY_H},format=gray[small]")
    cmd = [ff, "-hide_banner", "-nostdin", "-loglevel", "error", "-progress", "pipe:2", "-i", str(src), "-filter_complex", graph,
           "-map", "[big]", "-fps_mode", "vfr", "-frame_pts", "1", "-q:v", "3", str(tmp / "p%08d.jpg"),
           "-map", "[small]", "-fps_mode", "vfr", "-f", "rawvideo", "pipe:1"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    errors, state = [], {"last": 0.0}

    def progress():
        for raw in p.stderr:
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("out_time_us=") and duration:
                try:
                    t = int(line.split("=")[1]) / 1e6
                except ValueError:
                    continue
                if t - state["last"] >= max(1.0, duration / 100):
                    state["last"] = t
                    say(step="frames", done=round(min(t, duration), 1), total=round(duration, 1))
            elif line and "=" not in line:
                errors.append(line)
    import threading
    reader = threading.Thread(target=progress, daemon=True)
    reader.start()
    try:
        import numpy as np
    except ImportError:                                # without numpy every picture mpdecimate kept stays
        np = None
    size, prev, masks = GREY_W * GREY_H, None, []
    while True:
        buf = p.stdout.read(size)
        if not buf or len(buf) < size:
            break
        if np is None:
            continue
        cur = np.frombuffer(buf, np.uint8).reshape(GREY_H, GREY_W).astype(np.int16)
        if prev is None:
            mask = np.ones((GREY_H // BLOCK, GREY_W // BLOCK), bool)
        else:
            moved = np.abs(cur - prev) > PIXEL_CHANGE
            mask = moved.reshape(GREY_H // BLOCK, BLOCK, GREY_W // BLOCK, BLOCK).sum(axis=(1, 3)) >= BLOCK_PIXELS
        masks.append(np.packbits(mask))
        prev = cur
    code = p.wait()
    reader.join(timeout=5)
    if code != 0:
        raise RuntimeError(f"ffmpeg could not take pictures from the video: {' '.join(errors)[-500:]}")
    # The number in the name is the picture's place at `fps` pictures a second: turn it into seconds.
    found = sorted(tmp.glob("p*.jpg"), key=lambda f: int(f.stem[1:]))
    times = [int(f.stem[1:]) / fps for f in found]
    chosen = set(thin(times, masks)) if np is not None and len(masks) == len(found) else set(range(len(found)))
    pics = []
    for i, (f, t) in enumerate(zip(found, times)):
        if i not in chosen:
            f.unlink()                                 # a camera-only moment between two kept pictures, never a result
            continue
        name = f"t{int(t):06d}" + (f"_{int(round((t % 1) * 1000)):03d}" if fps > 1 else "") + ".jpg"
        f.rename(out / name)
        pics.append({"file": f"frames/{name}", "t": round(t, 3)})
    try:
        tmp.rmdir()
    except OSError:
        pass
    say(step="frames", done=round(duration, 1), total=round(duration, 1), note=f"{len(pics)} pictures kept of {len(found)} that looked different")
    return pics


def audio(ff, src, dst):
    r = subprocess.run([ff, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", str(dst)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg could not take the sound from the video: {r.stderr.strip()[-500:]}")


def stamp(t):
    t = int(t)
    return f"{t // 3600}:{t // 60 % 60:02d}:{t % 60:02d}" if t >= 3600 else f"{t // 60:02d}:{t % 60:02d}"


def read_wav(wav):
    """The 16 kHz mono sound as numbers. Read here, because faster-whisper's own reader (PyAV) breaks with some PyAV versions."""
    import wave
    import numpy as np
    with wave.open(str(wav), "rb") as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0


def speakers(wav, job):
    """Who speaks when, with claude-real-video's speaker detection. A failure does not stop the job: the report then has no speakers."""
    say(step="speakers", note="Finding who speaks when (on this computer; the voice models download once, about 47 MB)")
    try:
        import contextlib
        from importlib.metadata import version
        from claude_real_video import speakers as crv
        if not hasattr(crv, "_load_samples"):
            raise RuntimeError("this claude-real-video has no _load_samples")
        # crv reads the sound with an ffmpeg on PATH; there may be none (ours comes from imageio-ffmpeg). Give it our 16 kHz WAV instead.
        crv._load_samples = lambda _path: (read_wav(wav), 16000)
        with contextlib.redirect_stdout(sys.stderr):              # its own progress lines would mix with ours
            turns = crv.diarize(str(wav))
        data = {"engine": f"claude-real-video {version('claude-real-video')} (sherpa-onnx)", "turns": turns}
    except Exception as e:  # noqa: BLE001
        data = {"error": str(e)[:300], "turns": []}
    (job / "speakers.json").write_text(json.dumps(data, indent=1), encoding="utf-8")
    return data


def transcribe(wav, model_name, duration, job, words=""):
    from faster_whisper import WhisperModel
    say(step="transcribe", done=0, total=round(duration, 1), note=f"loading speech model {model_name}")
    model = WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=max(1, (os.cpu_count() or 2) - 2))
    # vad_filter skips long silence, where Whisper can invent words; condition_on_previous_text=False stops it repeating itself.
    segs, info = model.transcribe(read_wav(wav), beam_size=5, word_timestamps=True, vad_filter=True,
                                  vad_parameters={"min_silence_duration_ms": 1500, "speech_pad_ms": 400},
                                  condition_on_previous_text=False, **({"hotwords": words} if words else {}))
    out = []
    for s in segs:
        out.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(),
                    "words": [{"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word, "p": round(w.probability, 3)} for w in (s.words or [])]})
        say(step="transcribe", done=round(min(s.end, duration), 1), total=round(duration, 1))
    data = {"language": info.language, "language_probability": round(info.language_probability, 3), "model": model_name, "segments": out}
    (job / "transcript.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    (job / "transcript.txt").write_text("".join(f"[{stamp(s['start'])}] {s['text']}\n" for s in out), encoding="utf-8")
    return data


def prepare(job, fps, model, words=""):
    src = job / "source.mp4"
    if not src.is_file():
        raise RuntimeError(f"No source.mp4 in {job}")
    started = time.time()
    ff = ffmpeg_exe()
    info = probe(ff, src)
    if not info["has_video"]:
        raise RuntimeError("This file has no picture in it.")
    say(step="frames", done=0, total=round(info["duration"], 1))
    pics = frames(ff, src, job / "frames", fps, info["duration"])
    lang, segments, voices = None, 0, 0
    if info["has_audio"]:
        say(step="audio")
        audio(ff, src, job / "audio.wav")
        t = transcribe(job / "audio.wav", model, info["duration"], job, words)
        lang, segments = t["language"], len(t["segments"])
        if segments:
            who = speakers(job / "audio.wav", job)
            voices = len({x["speaker"] for x in who["turns"]})
    else:
        (job / "transcript.txt").write_text("", encoding="utf-8")
    manifest = {**info, "fps": fps, "frames": pics, "language": lang, "segments": segments, "speakers": voices, "words": words,
                "model": model if info["has_audio"] else None,
                "seconds": round(time.time() - started, 1)}
    (job / "manifest.json").write_text(json.dumps(manifest, indent=1), encoding="utf-8")
    say(step="done", frames=len(pics), segments=segments, language=lang, duration=round(info["duration"], 1), seconds=manifest["seconds"])


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("job")
    p.add_argument("--fps", type=float, default=30.0)
    p.add_argument("--model", default="large-v3-turbo")
    p.add_argument("--words", default="", help="names and terms to spell right, comma separated")
    fr = sub.add_parser("frames")                     # only the pictures (frames/ and frames.json), for checks
    fr.add_argument("job")
    fr.add_argument("--fps", type=float, default=30.0)
    sub.add_parser("ffmpeg")                           # prints where ffmpeg is, for tests
    a = ap.parse_args()
    try:
        if a.cmd == "ffmpeg":
            print(ffmpeg_exe())
        elif a.cmd == "frames":
            job = Path(a.job).resolve()
            ff = ffmpeg_exe()
            pics = frames(ff, job / "source.mp4", job / "frames", a.fps, probe(ff, job / "source.mp4")["duration"])
            (job / "frames.json").write_text(json.dumps(pics, indent=1), encoding="utf-8")
        else:
            prepare(Path(a.job).resolve(), a.fps, a.model, a.words.strip())
    except Exception as e:  # noqa: BLE001 - every problem goes to the page as one line
        say(step="error", message=str(e))
        sys.exit(1)


if __name__ == "__main__":
    main()
