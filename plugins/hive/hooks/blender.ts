// Installed by /hive-blender as scripts/startup/hive_progress.py in Blender's user folder.
// Blender runs it at every start; it writes ~/.claude/hive/blender/<pid>.json for the pane.
export const BLENDER_PY = String.raw`"""Hive progress reporter. Installed by /hive-blender, removed by /hive-blender off."""
import json, os, re, sys, time
import bpy
import bpy.ops as _ops

DIR = os.path.join(os.path.expanduser("~"), ".claude", "hive", "blender")
FILE = os.path.join(DIR, "%d.json" % os.getpid())
HISTORY = os.path.join(DIR, "history.json")
S = {"pid": os.getpid(), "startedAt": int(time.time() * 1000), "script": "", "job": None, "done": [], "count": 0}
_last = 0.0
_anim = False
_patched = None


def _arg(*names):
    for i, a in enumerate(sys.argv[:-1]):
        if a in names:
            return sys.argv[i + 1]
    return ""


def _write(force=True):
    global _last
    now = time.time()
    if not force and now - _last < 0.5:
        return
    _last = now
    try:
        S["at"] = int(now * 1000)
        with open(FILE + ".tmp", "w") as f:
            json.dump(S, f)
        os.replace(FILE + ".tmp", FILE)
    except OSError:
        pass


def _history():
    try:
        with open(HISTORY) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _begin(kind, name, expect=False):
    S["job"] = {"kind": kind, "name": name, "startedAt": int(time.time() * 1000)}
    if expect:
        # Blender reports nothing during a scripted bake: the pane estimates from the last run's time
        key = "%s|%s|%s|%s" % (S["script"], kind, name, bpy.context.scene.cycles.samples if hasattr(bpy.context.scene, "cycles") else 0)
        S["job"]["key"] = key
        last = _history().get(key)
        if last:
            S["job"]["expectMs"] = last
    _write()


def _end(ok=True):
    job = S["job"]
    if not job:
        return
    ms = int(time.time() * 1000) - job["startedAt"]
    if ok and job.get("key"):
        h = _history()
        h[job["key"]] = ms
        try:
            with open(FILE + ".history", "w") as f:
                json.dump(dict(list(h.items())[-200:]), f)
            os.replace(FILE + ".history", HISTORY)
        except OSError:
            pass
    S["done"] = (S["done"] + [{"kind": job["kind"], "name": job["name"], "ms": ms, "ok": ok}])[-4:]
    S["count"] += 1
    S["job"] = None
    _write()


def _safe(fn):
    # a reporter bug must never break the user's render
    def run(*a):
        try:
            fn(*a)
        except Exception:
            pass
    return bpy.app.handlers.persistent(run)


def _frames(scene):
    return (scene.frame_end - scene.frame_start) // max(1, scene.frame_step) + 1


@_safe
def _init(scene, *_):
    name = os.path.basename(bpy.path.abspath(scene.render.filepath).rstrip("/\\")) or (scene.camera.name if scene.camera else "render")
    _begin("render", name)
    if _anim or "-a" in sys.argv or "--render-anim" in sys.argv:
        S["job"].update(frame=0, frames=_frames(scene))


@_safe
def _stats(text, *_):
    job = S["job"]
    if not job or job["kind"] != "render" or time.time() - _last < 0.5:
        return
    m = re.search(r"Sample (\d+)/(\d+)", text) or re.search(r"Rendering (\d+) / (\d+) samples", text)
    if m:
        job["sample"], job["samples"] = int(m.group(1)), int(m.group(2))
        job["now"] = "sampling"
    else:
        part = [p.strip() for p in text.split("|") if p.strip() and not re.match(r"(Mem|Time|Remaining|Fra|Peak)\b", p.strip())]
        if part:
            job["now"] = part[0][:60]
    left = re.search(r"Remaining: ([\d:]+)", text)
    job["left"] = left.group(1) if left else ""
    _write(False)


@_safe
def _post(scene, *_):
    job = S["job"]
    if job and job["kind"] == "render":
        job["posts"] = job.get("posts", 0) + 1
        if job["posts"] == 2:  # Render Animation from Blender's own menu: only the second frame tells
            job.setdefault("frames", _frames(scene))
        if "frames" in job:
            job["frame"] = job["posts"]
            job["sample"] = 0
            _write(False)


@_safe
def _bake_pre(*_):
    if not S["job"]:  # started from Blender's own button, not from a script
        o = bpy.context.active_object
        _begin("bake", o.name if o else "object", True)


@_safe
def _done(*_):
    _end(True)


@_safe
def _cancel(*_):
    _end(False)


class _Op:
    """Times one operator call; everything else goes to the real operator."""

    def __init__(self, op, kind):
        self._op, self._kind = op, kind

    def __getattr__(self, name):
        return getattr(self._op, name)

    def __call__(self, *a, **k):
        global _anim
        if self._kind == "render":
            _anim = bool(k.get("animation"))
            try:
                return self._op(*a, **k)
            finally:
                _anim = False
        mine = False
        try:
            if not S["job"]:
                o = bpy.context.active_object
                name = (o.name if o else "object") if self._kind == "bake" else os.path.basename(str(k.get("filepath", ""))) or self._kind
                _begin(self._kind, name, self._kind == "bake")
                mine = True
        except Exception:
            pass
        ok = False
        try:
            r = self._op(*a, **k)
            ok = "FINISHED" in r
            if "RUNNING_MODAL" in r:
                mine = False  # a UI bake goes on after the call: object_bake_complete ends it
            return r
        finally:
            if mine:
                try:
                    _end(ok)
                except Exception:
                    pass


def _kind(module, func):
    if module == "render" and func == "render":
        return "render"
    if module == "object" and func in ("bake", "bake_image"):
        return "bake"
    if module == "export_scene" or (module == "wm" and func.endswith("_export")):
        return "export"
    if module == "wm" and func in ("save_as_mainfile", "save_mainfile"):
        return "save"
    return None


@_safe
def _finish(*_):
    _end(False)  # a job still open here was cut short
    S["endedAt"] = int(time.time() * 1000)
    err = getattr(sys, "last_value", None)
    if err is not None:
        S["error"] = ("%s: %s" % (type(err).__name__, err))[:160]
    _write()


HANDLERS = {
    "render_init": _init, "render_stats": _stats, "render_post": _post, "render_complete": _done, "render_cancel": _cancel,
    "object_bake_pre": _bake_pre, "object_bake_complete": _done, "object_bake_cancel": _cancel,
    "exit_pre": _finish,
}


def register():
    global _patched
    try:
        os.makedirs(DIR, exist_ok=True)
        for n in os.listdir(DIR):  # reports older than a day
            p = os.path.join(DIR, n)
            if n[0].isdigit() and time.time() - os.path.getmtime(p) > 86400:
                os.remove(p)
    except OSError:
        pass
    S["script"] = os.path.basename(_arg("-P", "--python")) or next((os.path.basename(a) for a in sys.argv[1:] if a.endswith(".blend")), "")
    S["ui"] = not bpy.app.background
    for name, fn in HANDLERS.items():
        if hasattr(bpy.app.handlers, name):
            getattr(bpy.app.handlers, name).append(fn)
    # private name in bpy/ops.py: when a Blender version lacks it, only bake/export/save timing is lost
    real = getattr(_ops, "_bpy_ops_submodule__getattr__", None)
    if real and not _patched:
        def wrapped(module, func):
            op, kind = real(module, func), _kind(module, func)
            return _Op(op, kind) if kind else op
        _ops._bpy_ops_submodule__getattr__ = wrapped
        _patched = real
    _write()


def unregister():
    global _patched
    for name, fn in HANDLERS.items():
        h = getattr(bpy.app.handlers, name, None)
        if h is not None and fn in h:
            h.remove(fn)
    if _patched:
        _ops._bpy_ops_submodule__getattr__ = _patched
        _patched = None
`
