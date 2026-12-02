"""Mutating endpoints must leave the cache matching the database.

These paths used to call refresh_designs_cache(), which reloaded every design of every
run. They now reload only the runs they touched. That is a real behaviour change with
no existing coverage: the suite almost everywhere seeds designs_by_run_id by hand and
never exercises a mutation-then-read cycle, so a mutation that silently stopped
updating the cache would not have failed anything.

Each test therefore asserts both halves:
  - the touched run's cache reflects what was persisted, and
  - an untouched run's cache is left exactly as it was.
"""

from pathlib import Path

import pytest

import backend.cache as cache_mod

TOUCHED = "run-touched"
UNTOUCHED = "run-untouched"


def _run_dict(run_id: str, path: Path) -> dict:
    return {
        "run_id": run_id,
        "project_id": "p1",
        "method": "bindcraft",
        "path": str(path),
        "metadata": {"name": run_id},
    }


def _design(run_id: str, design_id: str, **extra) -> dict:
    d = {
        "design_id": design_id,
        "run_id": run_id,
        "project_id": "p1",
        "method": "bindcraft",
        "source_path": f"/{run_id}/{design_id}.csv",
    }
    d.update(extra)
    return d


@pytest.fixture
def two_runs(api_client, tmp_path: Path):
    """Two runs in the DB, both loaded into the in-memory cache.

    Seeded after api_client, because the app's lifespan installs its own repository
    and re-hydrates (clearing) run_cache on startup.
    """
    from backend.persistence.factory import get_designs_repository

    repo = get_designs_repository()
    for rid in (TOUCHED, UNTOUCHED):
        repo.upsert_run_and_replace_designs(
            f"p1/{rid}",
            rid,
            _run_dict(rid, tmp_path),
            [_design(rid, "d1"), _design(rid, "d2")],
        )
    cache_mod.run_cache.clear()
    cache_mod.designs_cache.clear()
    cache_mod.designs_by_run_id.clear()
    cache_mod.run_cache[TOUCHED] = _run_dict(TOUCHED, tmp_path)
    cache_mod.run_cache[UNTOUCHED] = _run_dict(UNTOUCHED, tmp_path)
    cache_mod.ensure_designs_loaded_for_run_ids([TOUCHED, UNTOUCHED])
    yield repo
    cache_mod.run_cache.clear()
    cache_mod.designs_cache.clear()
    cache_mod.designs_by_run_id.clear()


def _cached(run_id: str, design_id: str) -> dict:
    for d in cache_mod.designs_by_run_id[run_id]:
        if d["design_id"] == design_id:
            return d
    raise AssertionError(f"{design_id} missing from cache for {run_id}")


def test_short_names_bulk_updates_cache_from_db(two_runs, api_client) -> None:
    before_untouched = [dict(d) for d in cache_mod.designs_by_run_id[UNTOUCHED]]

    r = api_client.post(
        "/api/designs/short-names",
        json={
            "updates": [
                {
                    "run_id": TOUCHED,
                    "design_id": "d1",
                    "short_name": "SN1",
                    "source_path": f"/{TOUCHED}/d1.csv",
                }
            ],
            "refresh_cache_after": True,
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["updated"] == 1

    assert _cached(TOUCHED, "d1")["short_name"] == "SN1"
    assert cache_mod.designs_by_run_id[UNTOUCHED] == before_untouched


def test_patch_good_reaches_cache_when_design_was_not_cached(two_runs, api_client) -> None:
    """The reload fallback fires only when the design is absent from the cache."""
    cache_mod.designs_by_run_id.pop(TOUCHED)
    before_untouched = [dict(d) for d in cache_mod.designs_by_run_id[UNTOUCHED]]

    r = api_client.patch(
        "/api/designs/good",
        json={
            "run_id": TOUCHED,
            "design_id": "d1",
            "good": True,
            "source_path": f"/{TOUCHED}/d1.csv",
        },
    )
    assert r.status_code == 200, r.text

    # the run was reloaded from the DB, carrying the persisted flag
    assert _cached(TOUCHED, "d1")["good"] is True
    assert cache_mod.designs_by_run_id[UNTOUCHED] == before_untouched


def test_merge_table_updates_cache_for_target_run_only(two_runs, api_client) -> None:
    before_untouched = [dict(d) for d in cache_mod.designs_by_run_id[UNTOUCHED]]
    table = "design_id\tnew_metric\nd1\t42\n"

    r = api_client.post(
        "/api/designs/merge-table",
        data={"run_ids": TOUCHED, "preview": "false"},
        files={"file": ("merge.tsv", table.encode(), "text/tab-separated-values")},
    )
    assert r.status_code == 200, r.text

    assert str(_cached(TOUCHED, "d1")["new_metric"]) == "42"
    assert "new_metric" not in _cached(TOUCHED, "d2")
    assert cache_mod.designs_by_run_id[UNTOUCHED] == before_untouched


def test_merge_table_preview_leaves_cache_alone(two_runs, api_client) -> None:
    before = {rid: [dict(d) for d in rows] for rid, rows in cache_mod.designs_by_run_id.items()}
    table = "design_id\tnew_metric\nd1\t42\n"

    r = api_client.post(
        "/api/designs/merge-table",
        data={"run_ids": TOUCHED, "preview": "true"},
        files={"file": ("merge.tsv", table.encode(), "text/tab-separated-values")},
    )
    assert r.status_code == 200, r.text
    assert cache_mod.designs_by_run_id == before


def test_merge_table_does_not_read_other_runs_designs(two_runs, monkeypatch) -> None:
    """design_merge used to load the whole designs table and filter it in Python."""
    from backend.design_merge import apply_merge_table_upload

    seen: list[list[str]] = []
    real = two_runs.list_design_dicts_for_run_ids

    def spy(run_ids):
        seen.append(list(run_ids))
        return real(run_ids)

    monkeypatch.setattr(two_runs, "list_design_dicts_for_run_ids", spy)

    def boom():
        raise AssertionError("merge must not load every run's designs")

    monkeypatch.setattr(two_runs, "list_all_design_dicts", boom)

    apply_merge_table_upload(
        b"design_id\tnew_metric\nd1\t42\n",
        "merge.tsv",
        [TOUCHED],
        preview=False,
    )
    assert seen and all(ids == [TOUCHED] for ids in seen)


EXAMPLE_RUN = Path(__file__).resolve().parents[2] / "example_runs" / "pdl1" / "pdl1-bindcraft"


@pytest.mark.skipif(not EXAMPLE_RUN.is_dir(), reason="example_runs/pdl1/pdl1-bindcraft not present")
def test_reingest_drops_the_stale_bucket_for_that_run(tmp_path: Path, monkeypatch) -> None:
    """Re-ingest reuses the run_id, so its cached designs must not survive.

    Ingesting a *new* run is masked by lazy loading (the first read would load it
    anyway), which is why this covers the re-ingest case instead.
    """
    import backend.auth as auth_mod
    import backend.main as main_mod
    import backend.settings as settings_mod
    from backend.auth import get_current_user_optional
    from backend.routers.designs import _authorize_list_designs
    from fastapi.testclient import TestClient

    original_base_dirs = list(settings_mod.settings.run_base_dirs)
    settings_mod.update_run_base_dirs([str(EXAMPLE_RUN)])
    patched = main_mod.settings.model_copy(update={"auth_disabled": True})
    for mod in (main_mod, settings_mod, auth_mod):
        monkeypatch.setattr(mod, "settings", patched)
    monkeypatch.setattr(main_mod, "default_sqlite_url", lambda: f"sqlite:///{tmp_path}/api.sqlite")

    async def _auth_bypass():
        return None

    app = main_mod.app
    app.dependency_overrides[get_current_user_optional] = _auth_bypass
    app.dependency_overrides[_authorize_list_designs] = _auth_bypass
    try:
        with TestClient(app) as client:
            scan = client.post(
                "/api/runs/scan",
                json={"folders": [str(EXAMPLE_RUN)], "force_rescan_of_ingested": True},
            )
            assert scan.status_code == 200, scan.text
            runs = scan.json()["runs"]
            assert runs
            first = client.post("/api/runs/ingest", json={"runs": runs})
            assert first.status_code == 200, first.text
            run_id = first.json()["runs"][0]["run_id"]

            real = client.get("/api/designs", params={"run_ids": run_id}).json()["designs"]
            assert real, "fixture run has no designs"

            # poison the cache: re-ingest must not leave this behind
            cache_mod.designs_by_run_id[run_id] = [{"run_id": run_id, "design_id": "STALE"}]

            again = client.post("/api/runs/ingest", json={"runs": runs})
            assert again.status_code == 200, again.text
            assert again.json()["runs"][0]["run_id"] == run_id, "re-ingest should reuse the run_id"

            cached_ids = {d["design_id"] for d in cache_mod.designs_by_run_id[run_id]}
            assert "STALE" not in cached_ids
            assert cached_ids == {d["design_id"] for d in real}
    finally:
        app.dependency_overrides.clear()
        settings_mod.update_run_base_dirs(original_base_dirs)
        cache_mod.run_cache.clear()
        cache_mod.designs_cache.clear()
        cache_mod.designs_by_run_id.clear()
