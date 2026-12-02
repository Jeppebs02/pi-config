"""engagement.yaml: strict parser and validator.

Fail-closed by design: unknown keys, wrong types, duplicate keys, inline
credentials and malformed hosts make the whole manifest invalid. Only the
optional sections (oob_collab, notes, code) may be absent.

Pure parsing: nothing here touches the network or the engagement folder,
except checking that code.source_paths exist inside it.
"""
from __future__ import annotations

import hashlib
import ipaddress
import re
from pathlib import Path

try:
    import yaml
except ImportError as e:  # fail closed: never run without the real parser
    raise SystemExit(
        "engagement: PyYAML is required. Install it with: "
        "pip install -r pi/agent/skills/cyber/engagement/scripts/requirements.txt"
    ) from e


class ManifestError(Exception):
    """Invalid manifest. str(e) lists every problem found."""


REPO_ROOT_MARKER = ".git"
TOP_REQUIRED = ("program", "scope", "rules", "origin", "identity")
TOP_OPTIONAL = ("oob_collab", "notes", "code", "backstop")
RULE_KEYS = (
    "rate_limit_rps", "autonomous", "human_directed", "never_submit",
    "one_vuln_per_report", "social_eng", "dos", "own_accounts_only", "automated_scanning",
)
SECRET_KEY = re.compile(r"token|secret|passw|api_?key|credential", re.I)
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
ENV_NAME = re.compile(r"[A-Z_][A-Z0-9_]{0,63}")
HEADER_NAME = re.compile(r"[A-Za-z0-9-]{1,64}")
LABEL = re.compile(r"(?!-)[a-z0-9-]{1,63}(?<!-)")
ANDROID_PKG = re.compile(r"[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+")
IOS_APP = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{2,199}")


class _Errs:
    def __init__(self) -> None:
        self.items: list[str] = []

    def add(self, where: str, msg: str) -> None:
        self.items.append(f"{where or '<root>'}: {msg}")


class _StrictLoader(yaml.SafeLoader):
    """SafeLoader that rejects duplicate mapping keys instead of keeping the last."""


def _construct_unique_mapping(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=True)
        if key in seen:
            raise ManifestError(f"duplicate key {key!r} (line {key_node.start_mark.line + 1})")
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep=deep)


_StrictLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping)


def _p(where: str, key: str) -> str:
    return f"{where}.{key}" if where else key


def _obj(v, where, errs, allowed, required=()):
    """Mapping check. None (absent section) returns {}; the caller reports absence."""
    if v is None:
        return {}
    if not isinstance(v, dict):
        errs.add(where, "must be a mapping")
        return {}
    for k in v:
        if k not in allowed:
            errs.add(_p(where, str(k)), "unknown key (typo, or not supported by this schema)")
    for k in required:
        if k not in v:
            errs.add(_p(where, k), "required")
    return v


def _str(v, where, errs, pattern=None, max_len=500):
    if not isinstance(v, str) or not v.strip():
        errs.add(where, "must be a non-empty string")
        return None
    if len(v) > max_len:
        errs.add(where, f"longer than {max_len} characters")
        return None
    if pattern is not None and not pattern.fullmatch(v):
        errs.add(where, f"invalid value {v!r}")
        return None
    return v


def _bool(v, where, errs, must=None):
    if not isinstance(v, bool):
        errs.add(where, "must be true or false")
        return None
    if must is not None and v is not must:
        errs.add(where, f"must be {str(must).lower()} (see references/schema.md)")
        return None
    return v


def _num(v, where, errs, hi):
    if not isinstance(v, (int, float)) or isinstance(v, bool):
        errs.add(where, "must be a number")
        return None
    if not (0 < v <= hi):
        errs.add(where, f"must be > 0 and <= {hi}")
        return None
    return float(v)


def _enum(v, where, errs, choices):
    if v not in choices:
        errs.add(where, f"must be one of {', '.join(choices)}")
        return None
    return v


def _valid_domain(s: str) -> bool:
    labels = s.split(".")
    return len(labels) >= 2 and all(LABEL.fullmatch(lbl) for lbl in labels)


def _host(raw, where, errs):
    """Return (kind, value) with kind in host | wildcard | cidr, or None after recording an error."""
    if not isinstance(raw, str) or not raw.strip():
        errs.add(where, "must be a non-empty string")
        return None
    s = raw.strip().lower().rstrip(".")
    if "/" in s:
        try:
            return ("cidr", str(ipaddress.ip_network(s, strict=True)))
        except ValueError:
            errs.add(where, f"{raw!r} is not a valid CIDR (hosts only: no scheme, port or path)")
            return None
    try:
        ip = ipaddress.ip_address(s)
        return ("cidr", f"{ip}/{ip.max_prefixlen}")
    except ValueError:
        pass
    if s.startswith("*."):
        if _valid_domain(s[2:]):
            return ("wildcard", s[2:])
    elif _valid_domain(s):
        return ("host", s)
    errs.add(where, f"{raw!r} is not a valid host, *.wildcard or CIDR (no scheme, port or path)")
    return None


def _hosts(v, where, errs):
    if v is None:
        return []
    if not isinstance(v, list):
        errs.add(where, "must be a list")
        return []
    out = []
    for i, x in enumerate(v):
        h = _host(x, f"{where}[{i}]", errs)
        if h and h not in out:
            out.append(h)
    return out


def _items(v, where, errs, field, pattern):
    if not isinstance(v, list):
        errs.add(where, "must be a list")
        return []
    out = []
    for i, item in enumerate(v):
        it = _obj(item, f"{where}[{i}]", errs, {field}, (field,))
        val = _str(it.get(field), f"{where}[{i}].{field}", errs, pattern)
        if val:
            out.append(val)
    return out


def _find_secrets(node, where, errs):
    if isinstance(node, dict):
        for k, v in node.items():
            p = _p(where, str(k))
            if isinstance(k, str) and SECRET_KEY.search(k) and not k.endswith("_env"):
                errs.add(p, "looks like a credential: never inline secrets; put the value in an env var "
                            "and reference it with a *_env key")
            _find_secrets(v, p, errs)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            _find_secrets(v, f"{where}[{i}]", errs)


def _program(v, errs):
    keys = ("name", "platform", "private", "first_blood_taken")
    p = _obj(v, "program", errs, keys, keys)
    return {
        "name": _str(p.get("name"), "program.name", errs, SLUG, max_len=63),
        "platform": _str(p.get("platform"), "program.platform", errs),
        "private": _bool(p.get("private"), "program.private", errs),
        "first_blood_taken": _bool(p.get("first_blood_taken"), "program.first_blood_taken", errs),
    }


def _scope(v, errs):
    keys = ("web", "android", "ios", "backend", "leniency", "deny", "on_unknown_asset")
    s = _obj(v, "scope", errs, keys, ("web", "android", "ios", "backend", "deny", "on_unknown_asset"))
    backend = _obj(s.get("backend"), "scope.backend", errs, ("rule", "hosts"), ("rule", "hosts"))
    out = {
        "web": _hosts(s.get("web"), "scope.web", errs),
        "android": _items(s.get("android", []), "scope.android", errs, "package", ANDROID_PKG),
        "ios": _items(s.get("ios", []), "scope.ios", errs, "app_id", IOS_APP),
        "backend": {
            "rule": _enum(backend.get("rule"), "scope.backend.rule", errs,
                          ("explicit_only", "subdomains_of_web")),
            "hosts": _hosts(backend.get("hosts"), "scope.backend.hosts", errs),
        },
        "deny": _hosts(s.get("deny"), "scope.deny", errs),
        "on_unknown_asset": _enum(s.get("on_unknown_asset"), "scope.on_unknown_asset", errs, ("block", "ask")),
        "leniency": s.get("leniency") if isinstance(s.get("leniency"), str) else "",
    }
    if "leniency" in s and not isinstance(s["leniency"], str):
        errs.add("scope.leniency", "must be a string (informational; not enforced)")
    if not (out["web"] or out["backend"]["hosts"] or out["android"] or out["ios"]):
        errs.add("scope", "no in-scope asset listed")
    return out


def _rules(v, errs):
    r = _obj(v, "rules", errs, RULE_KEYS, RULE_KEYS)
    return {
        "rate_limit_rps": _num(r.get("rate_limit_rps"), "rules.rate_limit_rps", errs, 1000),
        "autonomous": _enum(r.get("autonomous"), "rules.autonomous", errs, ("prohibited", "allowed")),
        "human_directed": _bool(r.get("human_directed"), "rules.human_directed", errs),
        "never_submit": _bool(r.get("never_submit"), "rules.never_submit", errs, must=True),
        "one_vuln_per_report": _bool(r.get("one_vuln_per_report"), "rules.one_vuln_per_report", errs),
        "social_eng": _bool(r.get("social_eng"), "rules.social_eng", errs),
        "dos": _bool(r.get("dos"), "rules.dos", errs),
        "own_accounts_only": _bool(r.get("own_accounts_only"), "rules.own_accounts_only", errs),
        "automated_scanning": _bool(r.get("automated_scanning"), "rules.automated_scanning", errs),
    }


def _origin(v, errs):
    o = _obj(v, "origin", errs, ("authorized_only", "note"), ("authorized_only", "note"))
    return {
        "authorized_only": _bool(o.get("authorized_only"), "origin.authorized_only", errs, must=True),
        "note": _str(o.get("note"), "origin.note", errs, max_len=2000),
    }


def _identity(v, errs):
    keys = ("user_agent", "fallback_header", "token_env")
    i = _obj(v, "identity", errs, keys, ("user_agent",))
    ua = _str(i.get("user_agent"), "identity.user_agent", errs, max_len=200)
    if ua is not None and not re.fullmatch(r"[\x20-\x7e]+", ua):
        errs.add("identity.user_agent", "printable ASCII only")
    fallback = None
    if i.get("fallback_header") is not None:
        f = _obj(i["fallback_header"], "identity.fallback_header", errs, ("name", "value"), ("name", "value"))
        fallback = {
            "name": _str(f.get("name"), "identity.fallback_header.name", errs, HEADER_NAME),
            "value": _str(f.get("value"), "identity.fallback_header.value", errs, max_len=200),
        }
    token_env = None
    if i.get("token_env") is not None:
        token_env = _str(i["token_env"], "identity.token_env", errs, ENV_NAME)
    return {"user_agent": ua, "fallback_header": fallback, "token_env": token_env}


def _oob(v, errs):
    if v is None:
        return None
    o = _obj(v, "oob_collab", errs, ("host", "provider"), ("host",))
    h = _host(o.get("host"), "oob_collab.host", errs)
    if h and h[0] != "host":
        errs.add("oob_collab.host", "must be a plain hostname (no wildcard or IP)")
        h = None
    return {"host": h[1] if h else None,
            "provider": o.get("provider") if isinstance(o.get("provider"), str) else None}


def _notes(v, errs):
    if v is None:
        return {"free": "", "out_of_scope_classes": []}
    n = _obj(v, "notes", errs, ("free", "out_of_scope_classes"), ())
    free = n.get("free", "")
    if not isinstance(free, str):
        errs.add("notes.free", "must be a string")
        free = ""
    classes = n.get("out_of_scope_classes", [])
    if not isinstance(classes, list):
        errs.add("notes.out_of_scope_classes", "must be a list")
        classes = []
    out = []
    for i, c in enumerate(classes):
        val = _str(c, f"notes.out_of_scope_classes[{i}]", errs, max_len=100)
        if val:
            out.append(val)
    return {"free": free, "out_of_scope_classes": out}


def _backstop(v, errs):
    if v is None:
        return {"nftables": False}
    b = _obj(v, "backstop", errs, ("nftables",), ())
    nft = b.get("nftables", False)
    return {"nftables": _bool(nft, "backstop.nftables", errs) or False}


def _code(v, base: Path, errs):
    if v is None:
        return {"source_paths": []}
    c = _obj(v, "code", errs, ("source_paths",), ())
    raw = c.get("source_paths", [])
    if not isinstance(raw, list):
        errs.add("code.source_paths", "must be a list")
        return {"source_paths": []}
    out = []
    base_real = base.resolve()
    for i, p in enumerate(raw):
        where = f"code.source_paths[{i}]"
        if not isinstance(p, str) or not p:
            errs.add(where, "must be a non-empty string")
            continue
        rel = Path(p)
        if rel.is_absolute() or ".." in rel.parts:
            errs.add(where, "must be relative to the engagement folder, without ..")
            continue
        full = (base / rel).resolve()
        if not full.is_relative_to(base_real):
            errs.add(where, "resolves outside the engagement folder (symlink?)")
        elif not full.exists():
            errs.add(where, f"does not exist: {p}")
        else:
            out.append(p)
    return {"source_paths": out}


def parse_manifest(text: str, base_dir: Path) -> dict:
    """Validate manifest text. Returns a normalized dict or raises ManifestError listing every problem."""
    try:
        data = yaml.load(text, Loader=_StrictLoader)
    except yaml.YAMLError as e:
        raise ManifestError(f"YAML parse error: {e}") from None
    if not isinstance(data, dict):
        raise ManifestError("engagement.yaml must be a mapping at the top level")

    errs = _Errs()
    _find_secrets(data, "", errs)
    _obj(data, "", errs, set(TOP_REQUIRED) | set(TOP_OPTIONAL), TOP_REQUIRED)

    out = {
        "program": _program(data.get("program"), errs),
        "scope": _scope(data.get("scope"), errs),
        "rules": _rules(data.get("rules"), errs),
        "origin": _origin(data.get("origin"), errs),
        "identity": _identity(data.get("identity"), errs),
        "oob_collab": _oob(data.get("oob_collab"), errs),
        "notes": _notes(data.get("notes"), errs),
        "code": _code(data.get("code"), base_dir, errs),
        "backstop": _backstop(data.get("backstop"), errs),
    }
    if errs.items:
        raise ManifestError("\n".join(errs.items))
    return out


def load_manifest(path: Path) -> tuple[dict, str]:
    """Read and validate a manifest file. Returns (normalized manifest, sha256 of the raw bytes)."""
    path = Path(path)
    try:
        raw = path.read_bytes()
    except OSError as e:
        raise ManifestError(f"cannot read {path}: {e}") from None
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise ManifestError(f"{path} is not valid UTF-8: {e}") from None
    return parse_manifest(text, path.parent), hashlib.sha256(raw).hexdigest()


def repo_root() -> Path:
    """The pi-config repo that contains this script (found by walking up to .git)."""
    here = Path(__file__).resolve()
    for parent in here.parents:
        if (parent / REPO_ROOT_MARKER).exists():
            return parent
    raise ManifestError("cannot locate the pi-config repo root (no .git above this script)")


def inside_repo(path: Path) -> bool:
    try:
        Path(path).resolve().relative_to(repo_root())
        return True
    except ValueError:
        return False
