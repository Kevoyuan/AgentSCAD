"""Install a private AgentSCAD runtime and a command for the current user."""

import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2]
PREFIX = Path.home() / ".local"
ROOT = PREFIX / "share/agentscad"
COMMAND = PREFIX / "bin/agentscad"
MARKER = "# AgentSCAD user launcher v1"


def executable(name):
    binary = shutil.which(name)
    if not binary:
        raise SystemExit(f"Install {name} and put it on PATH first.")
    return str(Path(binary).absolute())


def install():
    bun, uv, openscad = map(executable, ("bun", "uv", "openscad"))
    if COMMAND.is_symlink() or (
        COMMAND.exists()
        and not COMMAND.read_bytes().startswith(f"#!/bin/sh\n{MARKER}\n".encode())
    ):
        raise SystemExit(f"Existing unmanaged command at {COMMAND}")
    COMMAND.parent.mkdir(parents=True, exist_ok=True)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    state = ROOT / ".agentscad"
    state.mkdir(mode=0o700, exist_ok=True)
    db = ROOT / "db/dev.db"
    db.parent.mkdir(exist_ok=True)
    runtime = Path(tempfile.mkdtemp(prefix="runtime-", dir=ROOT))
    try:
        for directory in (
            "src",
            "skills",
            "agent-skills/agentscad",
            "cad_knowledge",
            "config",
            "bench/cadgenbench",
        ):
            shutil.copytree(
                SOURCE / directory,
                runtime / directory,
                ignore=shutil.ignore_patterns(
                    "__tests__", "__pycache__", "*.pyc", "test_*.py", ".env*"
                ),
            )
        for file in (
            "package.json",
            "bun.lock",
            "tsconfig.json",
            "prisma/schema.prisma",
            "scripts/step_pipeline.py",
            "scripts/step_intent.py",
            "scripts/step_compound_review.py",
            "scripts/validate_stl.py",
            "scripts/openscad-wasm-worker.cjs",
            "scripts/openscad-wasm-sandbox.cjs",
        ):
            (runtime / file).parent.mkdir(exist_ok=True, parents=True)
            shutil.copy2(SOURCE / file, runtime / file)
        (runtime / ".agentscad").symlink_to(state, target_is_directory=True)
        (runtime / "db").symlink_to(db.parent, target_is_directory=True)

        def run(*cmd):
            subprocess.run(
                cmd,
                cwd=runtime,
                check=True,
                env={**os.environ, "DATABASE_URL": "file:" + str(db)},
            )

        run(bun, "install", "--frozen-lockfile")
        run(bun, "run", "db:generate")
        if not db.exists():
            initial = runtime / "initial.db"
            initial.touch()
            subprocess.run(
                [bun, "run", "db:push", "--skip-generate"],
                cwd=runtime,
                check=True,
                env={**os.environ, "DATABASE_URL": "file:" + str(initial)},
            )
            initial.rename(db)
        python = state / "python/bin/python"
        if not python.exists():
            run(uv, "venv", "--python", "3.12", str(state / "python"))
        run(
            uv,
            "pip",
            "install",
            "--python",
            str(python),
            "build123d==0.10.0",
            "cadquery-ocp<8",
            "trimesh",
            "manifold3d",
            "scipy",
            "opencv-python-headless",
            "pyyaml",
        )
        run(str(python), "-c", "import build123d, cv2, trimesh, yaml, OCP.HLRBRep")
        quote = shlex.quote
        launcher = runtime / "launcher"
        launcher.write_text(f"""#!/bin/sh
{MARKER}
set -eu
export AGENTSCAD_CALLER_DIRECTORY="$PWD"
export PATH={quote(str(python.parent))}:{quote(str(Path(bun).parent))}:{quote(str(Path(openscad).parent))}:"$PATH"
export DATABASE_URL="file:"{quote(str(db))}
cd {quote(str(runtime))}
exec {quote(bun)} src/cli/agentscad.ts "$@"
""")
        launcher.chmod(0o755)
        run(str(launcher), "--version")
        launcher.replace(COMMAND)
    except BaseException:
        shutil.rmtree(runtime)
        raise
    print(f"Installed {COMMAND} from {SOURCE}")


if __name__ == "__main__":
    install()
