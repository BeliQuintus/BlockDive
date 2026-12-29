#!/usr/bin/env python3
"""Pure-Python OPC .vsix packager, standalone HTML preview generator, and VS Code installer."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape


ROOT_DIR = Path(__file__).resolve().parent.parent


def vscode_engine_to_vsix_range(engine_spec: str) -> str:
    spec = (engine_spec or "^1.80.0").strip()
    if spec.startswith("[") or spec.startswith("("):
        return spec
    cleaned = re.sub(r"^[~^>=<\s]+", "", spec)
    if not cleaned:
        cleaned = "1.80.0"
    return f"[{cleaned},)"


def build_content_types_xml() -> str:
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="json" ContentType="application/json" />\n'
        '  <Default Extension="js" ContentType="application/javascript" />\n'
        '  <Default Extension="html" ContentType="text/html" />\n'
        '  <Default Extension="css" ContentType="text/css" />\n'
        '  <Default Extension="svg" ContentType="image/svg+xml" />\n'
        '  <Default Extension="py" ContentType="text/x-python" />\n'
        '  <Default Extension="md" ContentType="text/markdown" />\n'
        '  <Default Extension="vsixmanifest" ContentType="text/xml" />\n'
        '  <Default Extension="txt" ContentType="text/plain" />\n'
        "</Types>\n"
    )


def build_vsix_manifest(pkg: dict) -> str:
    ext_id = escape(str(pkg["name"]))
    version = escape(str(pkg["version"]))
    publisher = escape(str(pkg["publisher"]))
    display_name = escape(str(pkg.get("displayName", pkg["name"])))
    description = escape(str(pkg.get("description", "")))
    categories = escape(",".join(pkg.get("categories", ["Other"])))
    vs_range = escape(vscode_engine_to_vsix_range(pkg.get("engines", {}).get("vscode", "^1.80.0")))

    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<PackageManifest Version="2.0.0" '
        'xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" '
        'xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">\n'
        "  <Metadata>\n"
        f'    <Identity Language="en-US" Id="{ext_id}" Version="{version}" Publisher="{publisher}" />\n'
        f"    <DisplayName>{display_name}</DisplayName>\n"
        f'    <Description xml:space="preserve">{description}</Description>\n'
        f"    <Categories>{categories}</Categories>\n"
        "  </Metadata>\n"
        "  <Installation>\n"
        f'    <InstallationTarget Id="Microsoft.VisualStudio.Code" Version="{vs_range}" />\n'
        "  </Installation>\n"
        "  <Dependencies />\n"
        "  <Assets>\n"
        '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />\n'
        "  </Assets>\n"
        "</PackageManifest>\n"
    )


def collect_extension_files(root_dir: Path) -> list[tuple[Path, str]]:
    files: list[tuple[Path, str]] = []
    for rel in ("package.json", "extension.js", "ARCHITECTURE.md", "flowgraph.schema.json"):
        src = root_dir / rel
        if src.is_file():
            files.append((src, f"extension/{rel}"))
        elif rel in ("package.json", "extension.js"):
            raise FileNotFoundError(f"Required extension file missing: {src}")

    media_dir = root_dir / "media"
    if media_dir.is_dir():
        for p in sorted(media_dir.rglob("*")):
            if p.is_file():
                rel_posix = p.relative_to(root_dir).as_posix()
                files.append((p, f"extension/{rel_posix}"))

    python_dir = root_dir / "python"
    if python_dir.is_dir():
        for p in sorted(python_dir.rglob("*.py")):
            if p.is_file() and "__pycache__" not in p.parts:
                rel_posix = p.relative_to(root_dir).as_posix()
                files.append((p, f"extension/{rel_posix}"))

    webview_dist_dir = root_dir / "webview-ui" / "dist"
    if webview_dist_dir.is_dir():
        for p in sorted(webview_dist_dir.rglob("*")):
            if p.is_file():
                rel_posix = p.relative_to(root_dir).as_posix()
                files.append((p, f"extension/{rel_posix}"))

    return files


def build_vsix(root_dir: Path, out_path: Path) -> Path:
    pkg_path = root_dir / "package.json"
    pkg = json.loads(pkg_path.read_text(encoding="utf-8"))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload_files = collect_extension_files(root_dir)

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", build_content_types_xml().encode("utf-8"))
        zf.writestr("extension.vsixmanifest", build_vsix_manifest(pkg).encode("utf-8"))
        for src, arcname in payload_files:
            zf.write(src, arcname)

    print(f"[build_vsix] Built {out_path} ({len(payload_files)} extension files)")
    return out_path


def escape_json_for_html_script(json_text: str) -> str:
    return json_text.replace("</", "<\\/")


def render_standalone_preview(
    html_tpl: str,
    css_text: str,
    js_text: str,
    graph_json_text: str,
) -> str:
    safe_json = escape_json_for_html_script(graph_json_text)
    initial_data_script = (
        '<script nonce="preview">'
        "window.__CODE_FLOW_MOCK_API__ = { "
        "postMessage(m) { "
        "(window.__CODE_FLOW_POSTED_MESSAGES__ = window.__CODE_FLOW_POSTED_MESSAGES__ || []).push(m); "
        "} }; "
        f"window.__INITIAL_FLOW_GRAPH__ = {safe_json};"
        "</script>"
    )
    replacements = {
        "CSP_META": "",
        "NONCE": "preview",
        "STYLE_URI": f"<style>\n{css_text}\n</style>",
        "INITIAL_DATA_SCRIPT": initial_data_script,
        "SCRIPT_URI": f'<script nonce="preview">\n{js_text}\n</script>',
    }
    return re.sub(
        r"\{\{(CSP_META|NONCE|STYLE_URI|INITIAL_DATA_SCRIPT|SCRIPT_URI)\}\}",
        lambda m: replacements[m.group(1)],
        html_tpl,
    )


def discover_preview_targets(root_dir: Path) -> list[tuple[Path, str, bool]]:
    targets: list[tuple[Path, str, bool]] = []
    seen_out: set[str] = set()

    fixture_map = {
        "pid_controller.py": ("preview_pid.html", False),
        "autograd_nn.py": ("preview_autograd.html", True),
        "etl_pipeline.py": ("preview_etl.html", False),
        "deep_nested.py": ("preview_deep.html", False),
    }

    fixtures_dir = root_dir / "tests" / "fixtures"
    if fixtures_dir.is_dir():
        for py_file in sorted(fixtures_dir.glob("*.py")):
            if py_file.name == "__init__.py":
                continue
            if py_file.name in fixture_map:
                out_name, follow = fixture_map[py_file.name]
            else:
                out_name, follow = f"preview_{py_file.stem}.html", False
            if out_name not in seen_out:
                targets.append((py_file, out_name, follow))
                seen_out.add(out_name)

    test_repos_dir = root_dir / "test_repos"
    if test_repos_dir.is_dir():
        repo_candidates: list[tuple[Path, list[Path], str]] = [
            (
                test_repos_dir / "simple-pid",
                [test_repos_dir / "simple-pid" / "simple_pid" / "pid.py"],
                "preview_simple_pid.html",
            ),
            (
                test_repos_dir / "micrograd",
                [
                    test_repos_dir / "micrograd" / "micrograd" / "nn.py",
                    test_repos_dir / "micrograd" / "micrograd" / "engine.py",
                ],
                "preview_micrograd.html",
            ),
            (
                test_repos_dir / "automated_data_engineering",
                [
                    test_repos_dir / "automated_data_engineering" / "main.py",
                    test_repos_dir / "automated_data_engineering" / "pipeline.py",
                    test_repos_dir / "automated_data_engineering" / "etl.py",
                ],
                "preview_automated_etl.html",
            ),
        ]
        for repo_dir, preferred_files, out_name in repo_candidates:
            if not repo_dir.is_dir():
                continue
            chosen = next((p for p in preferred_files if p.is_file()), None)
            if chosen is None:
                py_files = [
                    p
                    for p in sorted(repo_dir.rglob("*.py"))
                    if p.name != "__init__.py"
                    and "test" not in p.stem.lower()
                    and "__pycache__" not in p.parts
                ]
                if py_files:
                    chosen = max(py_files, key=lambda p: p.stat().st_size)
            if chosen is not None and out_name not in seen_out:
                targets.append((chosen, out_name, True))
                seen_out.add(out_name)

    return targets


def generate_previews(root_dir: Path) -> list[Path]:
    analyzer = root_dir / "python" / "ast_analyzer.py"
    html_path = root_dir / "media" / "webview.html"
    css_path = root_dir / "media" / "webview.css"
    js_path = root_dir / "media" / "webview.js"

    for required in (analyzer, html_path, css_path, js_path):
        if not required.is_file():
            raise FileNotFoundError(f"Cannot generate previews; missing required file: {required}")

    html_tpl = html_path.read_text(encoding="utf-8")
    css_text = css_path.read_text(encoding="utf-8")
    js_text = js_path.read_text(encoding="utf-8")

    targets = discover_preview_targets(root_dir)
    if not targets:
        print("[build_vsix] No preview targets found under tests/fixtures/ or test_repos/.")
        return []

    previews_dir = root_dir / "previews"
    previews_dir.mkdir(parents=True, exist_ok=True)
    generated: list[Path] = []

    for py_file, out_name, follow_imports in targets:
        cmd = [sys.executable, str(analyzer), "--file", str(py_file)]
        if follow_imports:
            cmd.append("--follow-imports")
        proc = subprocess.run(
            cmd,
            cwd=str(py_file.parent),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"ast_analyzer.py failed on {py_file} (exit {proc.returncode}): {proc.stderr}"
            )
        # Validate JSON output before embedding
        json.loads(proc.stdout)
        rendered = render_standalone_preview(html_tpl, css_text, js_text, proc.stdout.strip())
        out_file = previews_dir / out_name
        out_file.write_text(rendered, encoding="utf-8")
        generated.append(out_file)
        print(f"[build_vsix] Generated preview {out_file} (follow_imports={follow_imports})")

    # Also generate standalone Before vs After Agent Diff preview when graph_diff.py & scenario exist
    differ = root_dir / "python" / "graph_diff.py"
    before_pid = root_dir / "tests" / "fixtures" / "pid_controller.py"
    after_pid = root_dir / "tests" / "fixtures" / "diff_scenarios" / "pid_controller_after_agent.py"
    if differ.is_file() and before_pid.is_file() and after_pid.is_file():
        diff_proc = subprocess.run(
            [
                sys.executable,
                str(differ),
                "--before",
                str(before_pid),
                "--after",
                str(after_pid),
                "--diff-mode",
                "snapshot",
            ],
            cwd=str(root_dir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        )
        if diff_proc.returncode != 0:
            raise RuntimeError(
                f"graph_diff.py failed generating diff preview (exit {diff_proc.returncode}): {diff_proc.stderr}"
            )
        json.loads(diff_proc.stdout)
        diff_html = render_standalone_preview(html_tpl, css_text, js_text, diff_proc.stdout.strip())
        diff_out = previews_dir / "preview_agent_diff.html"
        diff_out.write_text(diff_html, encoding="utf-8")
        generated.append(diff_out)
        print(f"[build_vsix] Generated agent diff preview {diff_out}")

    return generated


def find_vscode_cli() -> str:
    for candidate in ("code.cmd", "code"):
        found = shutil.which(candidate)
        if found:
            return found
    default_win = Path.home() / "AppData" / "Local" / "Programs" / "Microsoft VS Code" / "bin" / "code.cmd"
    if default_win.is_file():
        return str(default_win)
    raise FileNotFoundError("Could not locate VS Code CLI (code.cmd / code) on PATH or default install directory.")


def install_vsix(vsix_path: Path) -> None:
    cli = find_vscode_cli()
    cmd = [cli, "--install-extension", str(vsix_path), "--force"]
    print(f"[build_vsix] Installing via: {' '.join(cmd)}")
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.stdout:
        print(proc.stdout.strip())
    if proc.stderr:
        print(proc.stderr.strip(), file=sys.stderr)
    if proc.returncode != 0:
        raise RuntimeError(f"VS Code extension install failed with exit code {proc.returncode}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build Code Flow Explorer .vsix package and optional standalone HTML previews."
    )
    parser.add_argument(
        "--out",
        default=None,
        help="Output .vsix path (default: dist/<name>-<version>.vsix from package.json).",
    )
    parser.add_argument(
        "--previews",
        action="store_true",
        help="Generate standalone HTML previews in previews/ from tests/fixtures/ and test_repos/.",
    )
    parser.add_argument(
        "--install",
        action="store_true",
        help="Install the built .vsix into VS Code using code.cmd --install-extension --force.",
    )
    args = parser.parse_args(argv)

    pkg = json.loads((ROOT_DIR / "package.json").read_text(encoding="utf-8"))
    default_vsix = ROOT_DIR / "dist" / f"{pkg['name']}-{pkg['version']}.vsix"
    out_path = Path(args.out).resolve() if args.out else default_vsix

    vsix_path = build_vsix(ROOT_DIR, out_path)

    if args.previews:
        generate_previews(ROOT_DIR)

    if args.install:
        install_vsix(vsix_path)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
