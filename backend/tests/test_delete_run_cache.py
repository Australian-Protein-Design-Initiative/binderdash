"""DELETE /api/runs/{id} must drop one run from cache, not reload every run.

A full refresh_designs_cache() on each delete re-read all designs from the DB
(~14s and a multi-GB spike at 140k designs), which OOM-killed the container.
"""

from unittest.mock import patch

import backend.cache as cache_mod
import backend.routers.runs as runs_mod


def _seed(rows: list) -> None:
    cache_mod.run_cache.clear()
    cache_mod.designs_cache.clear()
    cache_mod.designs_by_run_id.clear()
    for row in rows:
        rid = str(row["run_id"])
        cache_mod.run_cache.setdefault(rid, {"run_id": rid})
        cache_mod.designs_by_run_id.setdefault(rid, []).append(row)
    cache_mod._rebuild_flat_cache_from_index()


def test_delete_run_drops_only_that_run_without_full_refresh(api_client) -> None:
    _seed(
        [
            {"run_id": "run-a", "design_id": "d1"},
            {"run_id": "run-b", "design_id": "d2"},
        ]
    )
    with patch.object(runs_mod, "refresh_designs_cache") as full_refresh:
        r = api_client.delete("/api/runs/run-a")
    assert r.status_code == 200
    full_refresh.assert_not_called()
    assert "run-a" not in cache_mod.run_cache
    assert "run-a" not in cache_mod.designs_by_run_id
    assert [d["design_id"] for d in cache_mod.designs_cache] == ["d2"]
    assert cache_mod.designs_by_run_id["run-b"] == [
        {"run_id": "run-b", "design_id": "d2"}
    ]


def test_drop_run_leaves_partial_flat_cache_empty() -> None:
    """A partially loaded index must not populate designs_cache.

    list_designs with no run_ids serves designs_cache verbatim and only reloads when it
    is empty, so filling it from a partial index would silently serve a subset.
    """
    cache_mod.run_cache.clear()
    cache_mod.designs_cache.clear()
    cache_mod.designs_by_run_id.clear()
    cache_mod.run_cache.update({"run-a": {"run_id": "run-a"}, "run-b": {"run_id": "run-b"}})
    # only run-a has been loaded on demand; run-b is still absent from the index
    cache_mod.designs_by_run_id["run-a"] = [{"run_id": "run-a", "design_id": "d1"}]

    cache_mod.drop_run_from_cache("run-a")

    assert cache_mod.designs_cache == []


def test_reload_runs_in_cache_only_reloads_named_runs() -> None:
    cache_mod.run_cache.clear()
    cache_mod.designs_cache.clear()
    cache_mod.designs_by_run_id.clear()
    cache_mod.designs_by_run_id["run-a"] = [{"run_id": "run-a", "design_id": "stale"}]
    cache_mod.designs_by_run_id["run-b"] = [{"run_id": "run-b", "design_id": "d2"}]
    cache_mod._rebuild_flat_cache_from_index()

    def fake_load(run_ids):
        assert run_ids == ["run-a"], "must not reload untouched runs"
        cache_mod.designs_by_run_id["run-a"] = [{"run_id": "run-a", "design_id": "fresh"}]

    with patch.object(cache_mod, "ensure_designs_loaded_for_run_ids", fake_load):
        cache_mod.reload_runs_in_cache(["run-a"])

    assert cache_mod.designs_by_run_id["run-a"] == [
        {"run_id": "run-a", "design_id": "fresh"}
    ]
    assert cache_mod.designs_by_run_id["run-b"] == [{"run_id": "run-b", "design_id": "d2"}]
    # the flat list was fully populated, so it must follow the reload
    assert [d["design_id"] for d in cache_mod.designs_cache] == ["fresh", "d2"]
