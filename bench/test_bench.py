"""Les bancs du mod. Ils demandent un dossier du serveur yah, dont ils prennent les fixtures ; depuis ce dossier :

    BENCH=<ce dossier> PYTHONPATH=tests:$BENCH uv run python -m pytest -p conftest -q --rootdir . $BENCH/test_bench.py

Chaque essai a son dossier personnel vide, sa copie du mod et sa base.
"""
import importlib.util
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from conftest import actor, seat, text
from yah.app import create_app
from yah.entry import ByPassword, new_hash

HERE = Path(__file__).resolve().parent
ROLES = ("essai dev", "essai ops", "essai nuit", "essai règles", "essai calculs", "essai pages", "essai doc")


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


def test_reveil_rate(tmp_path):
    run("reveil-rate.mts", tmp_path)


def test_fermeture(tmp_path):
    run("fermeture.mts", tmp_path)


def test_masque(tmp_path):
    run("masque.mts", tmp_path)


def test_rappel(tmp_path):
    run("rappel.mts", tmp_path)


def test_outils(app_database, machines, tmp_path):
    here, other = machines.values()
    seat(here, "essai", "essai dev", "essai cto")
    run_with_yah("outils.mts", app_database, machines, tmp_path)


@pytest.mark.skipif(importlib.util.find_spec("yah.departures") is None, reason="ce yah ne sait ni renommer ni dater un départ")
def test_suivi(app_database, machines, tmp_path):
    here, _ = machines.values()
    seat(here, "essai", *ROLES)
    assert actor(here, "essai ops", manager="essai dev").status_code == 200
    for role in ("chief alpha", *ROLES):
        assert text(here, f"/actors/{role.replace(' ', '%20')}/card", f"# {role}\nRôle : tu tiens {role}.\n").status_code == 200
    run_with_yah("suivi.mts", app_database, machines, tmp_path)


def run_with_yah(name, app_database, machines, tmp_path):
    here, other = machines.values()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    app = create_app(app_database, entry=ByPassword("Camille", new_hash("mot de passe d'essai")))
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.05)
    try:
        run(name, tmp_path, YAH_URL=f"http://127.0.0.1:{port}", MACHINE_HERE=here.name, TOKEN_HERE=here.token,
            MACHINE_OTHER=other.name, TOKEN_OTHER=other.token)
    finally:
        server.should_exit = True


def test_ecriture(tmp_path):
    run("ecriture.mts", tmp_path)
