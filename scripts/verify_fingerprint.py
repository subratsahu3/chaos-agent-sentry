#!/usr/bin/env python3
"""Verify or update repository SHA-256 file fingerprints and Merkle root.

Zero external dependencies. Normalizes CRLF/CR line endings to LF for text
files so checksums match identically across Windows, macOS, and Linux CI.
"""

from __future__ import annotations

import argparse
import hashlib
import subprocess
import sys
from pathlib import Path

MANIFEST_NAME = "SHA256SUMS.txt"
SKIP_DIRS = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    "dist",
    "build",
    ".next",
    ".pytest_cache",
    ".test-dist",
    "security-artifacts",
}
SKIP_SUFFIXES = {".pyc", ".pyo", ".egg-info"}


def normalize_bytes(data: bytes) -> bytes:
    """Normalize line endings for UTF-8 text files; leave binary bytes intact."""
    if b"\x00" in data:
        return data
    return data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def merkle_root(digests: list[str]) -> str:
    """Compute a deterministic binary SHA-256 Merkle root from sorted hex digests."""
    if not digests:
        return hashlib.sha256(b"").hexdigest()
    layer = sorted(digests)
    while len(layer) > 1:
        if len(layer) % 2 == 1:
            layer.append(layer[-1])
        next_layer = []
        for i in range(0, len(layer), 2):
            combined = f"{layer[i]}:{layer[i + 1]}".encode("ascii")
            next_layer.append(hashlib.sha256(combined).hexdigest())
        layer = next_layer
    return layer[0]


def list_target_files(root: Path, extra_paths: list[str] | None = None) -> list[str]:
    """List tracked repository files eligible for integrity fingerprinting."""
    files: set[str] = set()
    try:
        r = subprocess.run(
            ["git", "ls-files"],
            cwd=root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=True,
        )
        candidates = [line.strip().replace("\\", "/") for line in r.stdout.splitlines() if line.strip()]
    except (subprocess.SubprocessError, FileNotFoundError):
        candidates = [
            p.relative_to(root).as_posix()
            for p in root.rglob("*")
            if p.is_file()
        ]

    if extra_paths:
        candidates.extend(p.replace("\\", "/") for p in extra_paths)

    for rel in candidates:
        if rel == MANIFEST_NAME:
            continue
        parts = rel.split("/")
        if any(part in SKIP_DIRS for part in parts):
            continue
        if any(rel.endswith(suf) for suf in SKIP_SUFFIXES):
            continue
        fp = root / rel
        if fp.is_file():
            files.add(rel)
    return sorted(files)


def compute_manifest(root: Path, extra_paths: list[str] | None = None) -> tuple[list[tuple[str, str]], str]:
    entries: list[tuple[str, str]] = []
    for rel in list_target_files(root, extra_paths=extra_paths):
        raw = (root / rel).read_bytes()
        digest = hashlib.sha256(normalize_bytes(raw)).hexdigest()
        entries.append((digest, rel))
    root_hash = merkle_root([d for d, _ in entries])
    return entries, root_hash


def write_manifest(root: Path, extra_paths: list[str] | None = None) -> str:
    entries, root_hash = compute_manifest(root, extra_paths=extra_paths)
    lines = [
        "# SHA-256 repository integrity fingerprint manifest (LF-normalized for text)",
        f"# MERKLE_ROOT_SHA256: {root_hash}",
    ]
    lines.extend(f"{digest}  {rel}" for digest, rel in entries)
    (root / MANIFEST_NAME).write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print(f"Updated {MANIFEST_NAME}: {len(entries)} files | MERKLE_ROOT_SHA256={root_hash}")
    return root_hash


def verify_manifest(root: Path) -> int:
    manifest = root / MANIFEST_NAME
    if not manifest.is_file():
        print(f"ERROR: {MANIFEST_NAME} not found.", file=sys.stderr)
        return 1

    expected_root = ""
    expected: dict[str, str] = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("# MERKLE_ROOT_SHA256:"):
            expected_root = line.split(":", 1)[1].strip()
            continue
        if line.startswith("#"):
            continue
        parts = line.split("  ", 1)
        if len(parts) != 2:
            print(f"ERROR: Malformed manifest line: {line}", file=sys.stderr)
            return 1
        expected[parts[1]] = parts[0]

    actual_entries, actual_root = compute_manifest(root)
    actual = {rel: digest for digest, rel in actual_entries}

    errors: list[str] = []
    for rel, exp_hash in sorted(expected.items()):
        if rel not in actual:
            errors.append(f"MISSING: {rel}")
        elif actual[rel] != exp_hash:
            errors.append(f"MODIFIED: {rel} (expected {exp_hash[:12]}..., got {actual[rel][:12]}...)")

    for rel in sorted(actual.keys() - expected.keys()):
        errors.append(f"UNTRACKED_IN_MANIFEST: {rel}")

    if expected_root and actual_root != expected_root:
        errors.append(f"MERKLE_MISMATCH: expected {expected_root}, got {actual_root}")

    if errors:
        print("FINGERPRINT VERIFICATION FAILED:", file=sys.stderr)
        for err in errors[:30]:
            print(f"  - {err}", file=sys.stderr)
        if len(errors) > 30:
            print(f"  ... and {len(errors) - 30} more", file=sys.stderr)
        return 1

    print(f"FINGERPRINT VERIFIED: {len(actual)} files | MERKLE_ROOT_SHA256={actual_root}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify or update SHA-256 repository fingerprints.")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--verify", action="store_true", help="Verify files against SHA256SUMS.txt (default).")
    group.add_argument("--update", action="store_true", help="Regenerate SHA256SUMS.txt from tracked files.")
    parser.add_argument("--root", default=".", help="Repository root directory.")
    parser.add_argument("--extra", nargs="*", default=None, help="Extra relative paths to include with --update.")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if args.update:
        write_manifest(root, extra_paths=args.extra)
        return 0
    return verify_manifest(root)


if __name__ == "__main__":
    raise SystemExit(main())
