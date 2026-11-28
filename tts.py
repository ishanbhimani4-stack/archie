"""Local neural text-to-speech (Kokoro) with refined British male voices.

Runs entirely on your computer, free, and costs no Claude usage. The model
(~350 MB) is downloaded once into ~/.archie/models on first launch. If anything
goes wrong, the HUD falls back to your system's built-in voices.
"""
from __future__ import annotations

import io
import re
import threading
import urllib.request
import wave
from pathlib import Path

from tools import DATA_DIR

MODEL_DIR = DATA_DIR / "models"
BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
FILES = {"kokoro-v1.0.onnx": 325_532_387, "voices-v1.0.bin": 28_214_398}

VOICES = {
    "bm_george": "George: composed, deep British butler (recommended)",
    "bm_fable": "Fable: smooth, warm British",
    "bm_lewis": "Lewis: low, measured British",
    "bm_daniel": "Daniel: crisp, lighter British",
}


class NeuralVoice:
    def __init__(self):
        self.state = "idle"   # idle | unavailable | downloading | loading | ready | error
        self.progress = 0.0
        self.error = ""
        self._kokoro = None
        self._lock = threading.Lock()

    def status(self) -> dict:
        return {"state": self.state, "progress": round(self.progress, 3), "error": self.error,
                "voices": VOICES}

    def start(self) -> None:
        threading.Thread(target=self._prepare, daemon=True).start()

    def _prepare(self) -> None:
        try:
            import kokoro_onnx  # noqa: F401
        except Exception as e:  # noqa: BLE001
            self.state, self.error = "unavailable", f"neural voice package not installed ({e.__class__.__name__})"
            return
        try:
            MODEL_DIR.mkdir(parents=True, exist_ok=True)
            missing = [f for f, size in FILES.items()
                       if not (MODEL_DIR / f).exists() or (MODEL_DIR / f).stat().st_size != size]
            if missing:
                self.state = "downloading"
                total = sum(FILES[f] for f in missing)
                done = 0
                for name in missing:
                    part = MODEL_DIR / (name + ".part")
                    with urllib.request.urlopen(BASE + name, timeout=60) as r, open(part, "wb") as out:
                        while chunk := r.read(1 << 20):
                            out.write(chunk)
                            done += len(chunk)
                            self.progress = done / total
                    part.rename(MODEL_DIR / name)
            self.state = "loading"
            from kokoro_onnx import Kokoro
            self._kokoro = Kokoro(str(MODEL_DIR / "kokoro-v1.0.onnx"), str(MODEL_DIR / "voices-v1.0.bin"))
            self.synth("Ready.", "bm_george", 1.0)  # warm up
            self.state, self.progress = "ready", 1.0
        except Exception as e:  # noqa: BLE001
            self.state, self.error = "error", str(e)

    def synth(self, text: str, voice: str, speed: float) -> bytes:
        if self._kokoro is None:
            raise RuntimeError("voice not ready")
        text = _prep(text)
        if voice not in VOICES:
            voice = "bm_george"
        speed = max(0.6, min(1.5, float(speed or 1.0)))
        import numpy as np
        with self._lock:
            samples, sr = self._kokoro.create(text, voice=voice, speed=speed, lang="en-gb")
        pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(pcm)
        return buf.getvalue()


def _prep(text: str) -> str:
    text = re.sub(r"A\.R\.C\.H\.I\.(E\.)?", "Archie", text)
    text = re.sub(r"\bARCHI\b|\bArchi\b", "Archie", text)  # pronounce "Archie"
    text = text.replace("&", " and ").replace("%", " percent")
    return text.strip()[:1200] or "."


VOICE = NeuralVoice()
