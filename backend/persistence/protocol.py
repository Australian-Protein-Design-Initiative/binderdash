from __future__ import annotations

from typing import Any, Dict, List, Optional, Protocol, runtime_checkable


@runtime_checkable
class DesignsRepository(Protocol):
    """Swappable persistence for ingested runs and design rows (SQLite supported; Postgres later)."""

    def is_enabled(self) -> bool:
        """False when DATABASE is unset and persistence is disabled."""
        ...

    def init_schema(self) -> None:
        ...

    def get_run_by_group_key(self, run_group_key: str) -> Optional[Dict[str, Any]]:
        """Return row dict with run_id, run_json (parsed dict), or None."""
        ...

    def upsert_run_and_replace_designs(
        self,
        run_group_key: str,
        run_id: str,
        run_dict: Dict[str, Any],
        designs: List[Dict[str, Any]],
    ) -> None:
        """Replace all designs for run_id; upsert runs row."""
        ...

    def list_run_records(self) -> List[Dict[str, Any]]:
        """Rows with run_id, run_group_key, project_id, method, run_name, run_path, run_json, ingested_at."""
        ...

    def list_all_design_dicts(self) -> List[Dict[str, Any]]:
        """Flattened design dicts for cache (merged from DB columns + data_json)."""
        ...

    def list_design_dicts_for_run_ids(
        self, run_ids: List[str]
    ) -> List[Dict[str, Any]]:
        """Design rows for the given run_ids only (same shape as list_all_design_dicts)."""
        ...

    def count_designs_by_run_id(
        self, run_ids: Optional[List[str]] = None
    ) -> Dict[str, int]:
        """Return ``{run_id: design_count}`` for all runs or the given subset.

        Runs with zero designs are omitted (caller treats missing as 0).
        """
        ...

    def update_design_tag(
        self,
        run_id: str,
        design_id: str,
        tag: Optional[str],
        source_path: Optional[str] = None,
    ) -> bool:
        """Return True if a row was updated."""
        ...

    def update_design_good(
        self,
        run_id: str,
        design_id: str,
        good: Optional[bool],
        source_path: Optional[str] = None,
    ) -> bool:
        ...

    def update_design_sequence_and_binder_chain(
        self,
        run_id: str,
        design_id: str,
        *,
        source_path: Optional[str] = None,
        sequence: Optional[str] = None,
        binder_chain: Optional[str] = None,
    ) -> bool:
        """Merge Sequence into extra_data; set binder_chain column when provided. At least one of sequence or binder_chain must be set."""
        ...

    def merge_design_extra_data_bulk(
        self,
        run_id: str,
        items: List[Dict[str, Any]],
    ) -> Dict[str, int]:
        """Each item: design_id, source_path (optional), fields (dict). Adds keys only when absent from data_json and extra_data."""
        ...

    def list_data_json_keys_for_runs(self, run_ids: List[str]) -> List[str]:
        """Distinct keys present in pipeline data_json for the given runs."""
        ...

    def update_design_short_names_bulk(
        self,
        items: List[Dict[str, Any]],
    ) -> int:
        """Each item: run_id, design_id, source_path (optional), short_name (str or None). Returns number of rows updated."""
        ...

    def delete_run(self, run_id: str) -> bool:
        ...

    def get_tag_metrics_cache(
        self,
        *,
        run_id: str,
        design_id: str,
        source_path: str,
        structure_filename: str,
        binder_chain: str,
        target_chains: str,
        distant_from: str,
        sasa_probe_radius: float,
        sasa_n_points: int,
        sasa_threshold: float,
        more_distant_threshold: float,
    ) -> Optional[Dict[str, Any]]:
        """Return cached metrics fields for TagMetricsRow (no run_id/design_id/pdb_file/error), or None."""
        ...

    def upsert_tag_metrics_cache(
        self,
        *,
        run_id: str,
        design_id: str,
        source_path: str,
        structure_filename: str,
        binder_chain: str,
        target_chains: str,
        distant_from: str,
        sasa_probe_radius: float,
        sasa_n_points: int,
        sasa_threshold: float,
        more_distant_threshold: float,
        metrics: Dict[str, Any],
    ) -> None:
        ...

    def get_structural_metrics_cache(
        self,
        *,
        run_id: str,
        design_id: str,
        source_path: str,
        structure_filename: str,
        binder_chains: str,
        target_chains: str,
    ) -> Optional[Dict[str, Any]]:
        """Return cached structural metrics dict (see filtering.structural_metrics), or None."""
        ...

    def upsert_structural_metrics_cache(
        self,
        *,
        run_id: str,
        design_id: str,
        source_path: str,
        structure_filename: str,
        binder_chains: str,
        target_chains: str,
        metrics: Dict[str, Any],
    ) -> None:
        ...

    # --- Target contacts (see filtering.target_contacts) ------------------

    def get_target_contacts_cache(
        self,
        *,
        run_id: str,
        design_id: str,
        source_path: str,
        structure_filename: str,
        binder_chains: str,
        target_chains: str,
        params_key: str,
    ) -> Optional[Dict[str, Any]]:
        """Return a cached per-residue contact record, or None."""
        ...

    def upsert_target_contacts_cache_bulk(self, items: List[Dict[str, Any]]) -> int:
        """Upsert a batch of contact records; returns the number written."""
        ...

    def list_target_contacts_for_runs(
        self, run_ids: List[str], params_key: str, design_ids: Optional[List[str]] = None
    ) -> List[Dict[str, Any]]:
        """Cached contact records for these runs, for filtering and profiling.

        ``design_ids`` narrows the read to those designs, which is what keeps a live
        filter edit from deserialising every record in the run scope.
        """
        ...

    def count_target_contacts_by_run(
        self, run_ids: List[str], params_key: str
    ) -> Dict[str, int]:
        """How many designs per run have a cached record, for the coverage banner."""
        ...

    def get_target_residues(
        self,
        *,
        run_id: str,
        params_key: str,
        binder_chains: str,
        target_chains: str,
    ) -> Optional[Dict[str, Any]]:
        """Return the run's target residue catalogue plus target_key/target_moves."""
        ...

    def upsert_target_residues(
        self,
        *,
        run_id: str,
        params_key: str,
        binder_chains: str,
        target_chains: str,
        target_key: str,
        residues: List[Dict[str, Any]],
        target_moves: bool = False,
    ) -> None:
        ...

    # --- Users, identities, API keys -------------------------------------
    #
    # A user is a person; an identity is one way that person signs in
    # (local/pam/google). Identities are keyed by (provider, identifier) and
    # link to a user. Two identities collapse onto one user only when they
    # assert the same *verified* email -- local and PAM supply no email, so
    # they stay separate unless the operator opts in to GECOS email lookup.

    def upsert_login_identity(
        self,
        *,
        provider: str,
        identifier: str,
        email: Optional[str] = None,
        display_name: Optional[str] = None,
        picture_url: Optional[str] = None,
        is_admin: bool = False,
    ) -> Optional[Dict[str, Any]]:
        """Find-or-create the identity and its user, then record the login.

        ``is_admin`` is passed in rather than read from settings so the
        persistence layer stays free of settings imports (tests monkeypatch
        ``settings`` per-module). Returns the user dict, or None when
        persistence is disabled.
        """
        ...

    def get_user_by_id(self, user_id: int) -> Optional[Dict[str, Any]]:
        ...

    def get_user_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        ...

    def get_user_by_identity(
        self, provider: str, identifier: str
    ) -> Optional[Dict[str, Any]]:
        ...

    def list_users(self) -> List[Dict[str, Any]]:
        """All users with an ``api_key_count`` of live keys. Admin-facing."""
        ...

    def list_user_identities(self, user_id: int) -> List[Dict[str, Any]]:
        ...

    def set_user_admin(self, user_id: int, is_admin: bool) -> bool:
        ...

    def sync_admin_flags(self, admin_user_ids: List[int]) -> int:
        """Set is_admin=1 for exactly these users and 0 for everyone else.

        Run at startup so a demotion in BINDERDASH_ADMIN_USERS takes effect
        even for a user who never logs in again (their API keys would
        otherwise keep admin rights indefinitely). Returns rows changed.
        """
        ...

    def create_api_key(
        self,
        *,
        user_id: int,
        name: str,
        key_hash: str,
        key_prefix: str,
        expires_at: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        ...

    def list_api_keys(self, user_id: Optional[int] = None) -> List[Dict[str, Any]]:
        """Keys for one user, or every key when user_id is None (admin)."""
        ...

    def get_api_key(self, key_id: int) -> Optional[Dict[str, Any]]:
        ...

    def get_api_key_by_hash(self, key_hash: str) -> Optional[Dict[str, Any]]:
        """Key joined to its owner, for authenticating a request in one query."""
        ...

    def rename_api_key(
        self, key_id: int, name: str, *, user_id: Optional[int] = None
    ) -> bool:
        """Rename; when user_id is given, ownership is enforced in SQL."""
        ...

    def revoke_api_key(self, key_id: int, *, user_id: Optional[int] = None) -> bool:
        """Soft-revoke; when user_id is given, ownership is enforced in SQL."""
        ...

    def touch_api_keys_last_used(self, items: List[Dict[str, Any]]) -> int:
        """Batch-write debounced last_used_at stamps. Items: {id, last_used_at}."""
        ...

    def create_saved_set(
        self,
        *,
        saved_set_id: str,
        name: str,
        source_run_ids: List[str],
        filter_params: Dict[str, Any],
        result_summary: Dict[str, Any],
    ) -> None:
        """Persist a new Saved Set (filter/rank/diversity result). Designs are added
        separately via ``add_saved_set_designs``.
        """
        ...

    def list_saved_sets(self) -> List[Dict[str, Any]]:
        """Rows with id, name, created_at, source_run_ids (list), filter_params (dict),
        result_summary (dict).
        """
        ...

    def get_saved_set(self, saved_set_id: str) -> Optional[Dict[str, Any]]:
        ...

    def delete_saved_set(self, saved_set_id: str) -> bool:
        ...

    def rename_saved_set(self, saved_set_id: str, name: str) -> bool:
        ...

    def add_saved_set_designs(
        self, saved_set_id: str, designs: List[Dict[str, Any]]
    ) -> None:
        """Each item: design_id, run_id, source_path, final_rank, quality_score,
        in_diverse_set, metrics (dict of all metric values for this design).
        """
        ...

    def list_saved_set_designs(self, saved_set_id: str) -> List[Dict[str, Any]]:
        ...

    def create_saved_filter(
        self, *, filter_id: str, name: str, created_at: str, params: Dict[str, Any]
    ) -> None:
        ...

    def list_saved_filters(self) -> List[Dict[str, Any]]:
        """Favourites first, then newest first. Rows: id, name, created_at,
        is_favorite (bool), params (dict).
        """
        ...

    def get_saved_filter(self, filter_id: str) -> Optional[Dict[str, Any]]:
        ...

    def update_saved_filter(
        self,
        filter_id: str,
        *,
        name: Optional[str] = None,
        is_favorite: Optional[bool] = None,
    ) -> bool:
        """Set only the non-None fields. False when the id does not exist."""
        ...

    def delete_saved_filter(self, filter_id: str) -> bool:
        ...


def design_dedupe_key(design_id: str, source_path: Optional[str]) -> str:
    return f"{design_id}\x1f{source_path or ''}"


RESERVED_TOP_LEVEL_KEYS = frozenset(
    {
        "design_id",
        "run_id",
        "project_id",
        "method",
        "tag",
        "good",
        "source_path",
        "binder_chain",
        "short_name",
        "run_name",
        "run_path",
        "backbone_id",
        "pdb_file",
        "target_sequence",
        "params",
    }
)

SEQUENCE_EXTRA_KEYS = frozenset({"Sequence", "sequence", "binder_sequence"})


def split_design_for_storage(
    design: Dict[str, Any],
) -> tuple[
    str,
    str,
    str,
    str,
    Optional[str],
    Optional[bool],
    Optional[str],
    Optional[str],
    Dict[str, Any],
]:
    """Return design_id, project_id, method, source_path_str, tag, good, binder_chain, short_name, payload_for_json."""
    design_id = str(design.get("design_id", ""))
    project_id = str(design.get("project_id", ""))
    method = str(design.get("method", ""))
    sp = design.get("source_path")
    source_path_str = str(sp) if sp is not None and str(sp).strip() else ""
    tag_v = design.get("tag")
    if tag_v is None:
        tag = None
    else:
        try:
            if hasattr(tag_v, "item") and callable(tag_v.item):
                tag_v = tag_v.item()
        except (ValueError, AttributeError):
            pass
        s = str(tag_v).strip()
        tag = s if s else None
    raw_good = design.get("good")
    good: Optional[bool]
    if raw_good is None or (isinstance(raw_good, float) and str(raw_good) == "nan"):
        good = None
    elif raw_good is True or raw_good is False:
        good = bool(raw_good)
    elif raw_good in (0, 1):
        good = bool(raw_good)
    elif isinstance(raw_good, str):
        low = raw_good.strip().lower()
        if low in ("true", "1", "yes"):
            good = True
        elif low in ("false", "0", "no"):
            good = False
        else:
            good = None
    else:
        good = None

    bc_v = design.get("binder_chain")
    if bc_v is None:
        binder_chain: Optional[str] = None
    else:
        s_bc = str(bc_v).strip()
        binder_chain = s_bc if s_bc else None

    sn_v = design.get("short_name")
    if sn_v is None:
        short_name: Optional[str] = None
    else:
        s_sn = str(sn_v).strip()
        short_name = s_sn if s_sn else None

    skip = {
        "design_id",
        "run_id",
        "project_id",
        "method",
        "tag",
        "good",
        "source_path",
        "binder_chain",
        "short_name",
    }
    payload = {k: v for k, v in design.items() if k not in skip}
    return (
        design_id,
        project_id,
        method,
        source_path_str,
        tag,
        good,
        binder_chain,
        short_name,
        payload,
    )


def merge_design_from_storage(
    run_id: str,
    design_id: str,
    project_id: str,
    method: str,
    source_path: str,
    tag: Optional[str],
    good: Optional[bool],
    data: Dict[str, Any],
    binder_chain: Optional[str] = None,
    short_name: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    out = {**data, **(extra or {})}
    out["design_id"] = design_id
    out["run_id"] = run_id
    out["project_id"] = project_id
    out["method"] = method
    if source_path:
        out["source_path"] = source_path
    if tag is not None:
        out["tag"] = tag
    if good is not None:
        out["good"] = good
    if binder_chain is not None:
        out["binder_chain"] = binder_chain
    if short_name is not None:
        out["short_name"] = short_name
    return out


def run_group_key(run: Dict[str, Any]) -> str:
    project_id = run.get("project_id", "unknown")
    run_name = (run.get("metadata") or {}).get("name", "unknown")
    return f"{project_id}/{run_name}"
