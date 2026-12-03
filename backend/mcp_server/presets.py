"""Saved filter presets as MCP tool arguments.

A stored recipe is the UI's own serialisation, so it keeps rows the user switched off
(``enabled: false``) and carries settings the MCP tools have no equivalent for. Every
path here drops disabled rows first: ``FilterSpec`` and ``RankingMetric`` ignore an
unknown ``enabled`` key, so a disabled row passed through would silently be applied.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from . import errors

PRESET_ARG = (
    "Id of a saved filter from saved_filters(action='list'), used as defaults. Anything "
    "you pass explicitly wins, and run_ids always comes from you. {applies}"
)


def _enabled(rows: Any) -> List[Dict[str, Any]]:
    return [dict(r) for r in rows or [] if isinstance(r, dict) and r.get("enabled") is not False]


def normalise(params: Dict[str, Any]) -> Dict[str, Any]:
    """A recipe as arguments rank_designs and friends accept, disabled rows removed."""
    groups = []
    for group in _enabled(params.get("target_contact_groups")):
        group["filters"] = [
            {k: v for k, v in f.items() if k != "enabled"} for f in _enabled(group.get("filters"))
        ]
        # A group scoped to the runs the preset was saved against would exempt every
        # design in the caller's runs from its conditions.
        group.pop("run_ids", None)
        group.pop("enabled", None)
        if group["filters"]:
            groups.append(group)
    return {
        "filters": [{k: v for k, v in f.items() if k != "enabled"} for f in _enabled(params.get("filters"))],
        "target_contact_groups": groups,
        "metrics": [{k: v for k, v in m.items() if k != "enabled"} for m in _enabled(params.get("metrics"))],
        "ranking_mode": params.get("ranking_mode"),
        "budget": params.get("budget"),
        "alpha": params.get("alpha"),
    }


def warnings_for(params: Dict[str, Any]) -> List[Dict[str, Any]]:
    # ponytail: size_buckets is not reported; add it here if agents start relying on it.
    if params.get("best_mpnn_only") is True:
        return [
            errors.warning(
                errors.PRESET_SETTING_UNSUPPORTED,
                "This saved filter has best_mpnn_only=true, which has no MCP equivalent, "
                "so these results can include designs the web UI would have excluded.",
            )
        ]
    return []


def load(saved_filter_id: str) -> Dict[str, Any]:
    """The stored row, or a DESIGN_NOT_FOUND error naming the next call."""
    from ..persistence.factory import get_designs_repository

    repo = get_designs_repository()
    row = repo.get_saved_filter(saved_filter_id) if repo.is_enabled() else None
    if row is None:
        errors.fail(
            errors.DESIGN_NOT_FOUND,
            f"No saved filter {saved_filter_id!r}. Call saved_filters(action='list').",
        )
    return row


def merge(
    saved_filter_id: Optional[str],
    *,
    filters: Optional[List[Dict[str, Any]]],
    target_contact_groups: Optional[List[Dict[str, Any]]],
    metrics: Optional[List[Dict[str, Any]]] = None,
    ranking_mode: Optional[str] = None,
    budget: Optional[int] = None,
    alpha: Optional[float] = None,
) -> Dict[str, Any]:
    """Explicit arguments over preset defaults. None means "not passed"; [] is passed."""
    out: Dict[str, Any] = {
        "filters": filters,
        "target_contact_groups": target_contact_groups,
        "metrics": metrics,
        "ranking_mode": ranking_mode,
        "budget": budget,
        "alpha": alpha,
        "warnings": [],
    }
    if saved_filter_id:
        params = load(saved_filter_id)["params"]
        preset = normalise(params)
        for key, value in preset.items():
            if out[key] is None:
                out[key] = value
        out["warnings"] = warnings_for(params)
    return out
