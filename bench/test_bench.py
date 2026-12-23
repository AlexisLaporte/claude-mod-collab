"""Les bancs du mod. Ils demandent un dossier du serveur yah, dont ils prennent les fixtures ; depuis ce dossier :

    BENCH=<ce dossier> PYTHONPATH=tests:$BENCH uv run python -m pytest -p conftest -q --rootdir . $BENCH/test_bench.py

Chaque essai a son dossier personnel vide, sa copie du mod et sa base.
"""
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import uvicorn
from conftest import seat
from yah.app import create_app
from yah.entry import ByPassword, new_hash

HERE = Path(__file__).resolve().parent


def run(name: str, tmp_path: Path, **env: str) -> None:
    home, mod = tmp_path / "maison", tmp_path / "mod"
    home.mkdir()
    shutil.copytree(HERE.parent, mod, ignore=shutil.ignore_patterns(".git", "node_modules", "types", "bench"))
    # Un substitut de « claude-code » : hors d'une session, le mod n'a pas le vrai.
    shutil.copytree(HERE / "claude-code", mod / "node_modules" / "claude-code")
    done = subprocess.run(["npx", "-y", "tsx", str(HERE / name)], capture_output=True, text=True, timeout=120,
                          env={**os.environ, **env, "BENCH_HOME": str(home), "BENCH_MOD": str(mod)}, cwd=home)
    print(done.stdout[-30000:], done.stderr[-6000:])
    assert done.returncode == 0


def test_classement(tmp_path):
    run("classement.mts", tmp_path)


def test_renommage(tmp_path):
    run("renommage.mts", tmp_path)


def test_depart(tmp_path):
    run("depart.mts", tmp_path)


def test_outils(app_database, machines, tmp_path):
    here, other = machines.values()
    seat(here, "essai", "essai dev", "essai cto")
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    app = create_app(app_database, entry=ByPassword("Camille", new_hash("mot de passe d'essai")))
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.05)
    try:
        run("outils.mts", tmp_path, YAH_URL=f"http://127.0.0.1:{port}", MACHINE_HERE=here.name, TOKEN_HERE=here.token,
            MACHINE_OTHER=other.name, TOKEN_OTHER=other.token)
    finally:
        server.should_exit = True
