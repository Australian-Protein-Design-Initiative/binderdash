import asyncio
import json
import logging
import time
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from ..auth import get_current_user_optional
from ..auth_providers.base import AuthUser
from ..cache import (
    designs_cache,
    get_designs_for_run_ids,
    get_run_metadata,
    patch_design_in_cache,
    refresh_designs_cache,
    reload_runs_in_cache,
)
from ..download_tokens import (
    DownloadTokenError,
    assert_designs_download_claims,
    verify_designs_download_token,
)
from ..util.design_list import (
    designs_to_tsv,
    paginate_designs,
    parse_run_ids_param,
    trim_designs_for_list,
)
from ..routers.files import _resolve_structure_path
from ..run_discovery import (
    update_design_good_flag,
    update_design_sequence_and_binder_chain,
    update_design_tag,
)
from ..util.pdb_to_fasta import get_chain_sequences
from ..design_merge import apply_merge_table_upload
from ..schemas import (
    DesignGoodUpdate,
    DesignTagUpdate,
    MergeTableResponse,
    SequenceExtractRequest,
    SequenceExtractResponse,
    SequenceExtractResultRow,
    ShortNameBulkRequest,
    ShortNameBulkResponse,
    StructuralMetricsRequest,
    StructuralMetricsResponse,
    StructuralMetricsRow,
    TagMetricsResponse,
    TagMetricsRow,
    TagPlacementRequest,
    TagPlacementResponse,
    TagPlacementResultRow,
)
from ..persistence.factory import get_designs_repository
from ..tag_placement import compute_tag_metrics_for_structure_file
from ..filtering.chain_roles import resolve_chain_roles_cached
from ..filtering.structural_metrics import (
    amino_acid_composition_fractions,
    compute_structural_metrics,
    hydrophobicity_score,
)


logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/designs", tags=["designs"])


async def _authorize_list_designs(
    request: Request,
    run_ids: Optional[str] = Query(None),
    response_format: Literal["json", "tsv"] = Query("json", alias="format"),
    download_token: Optional[str] = Query(
        None,
        description=(
            "Short-lived JWT scoped to one run_id + format. When valid, no Bearer "
            "session or API key is required."
        ),
    ),
) -> Optional[AuthUser]:
    """Session/API-key auth, or a matching object-scoped download_token."""
    if download_token:
        try:
            claims = verify_designs_download_token(download_token)
            parsed = parse_run_ids_param(run_ids)
            sole = parsed[0] if parsed and len(parsed) == 1 else None
            assert_designs_download_claims(
                claims, run_id=sole, fmt=response_format
            )
        except DownloadTokenError as e:
            raise HTTPException(status_code=403, detail=str(e)) from e
        return None
    return await get_current_user_optional(request)


def _log_list_designs_timing(
    *,
    run_ids: Optional[List[str]],
    row_count: int,
    started: float,
    source: str,
    response_bytes: int,
) -> None:
    """Emit INFO timing for list_designs (source: run_scoped, full_cache, etc.)."""
    elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
    logger.info(
        "list_designs run_ids=%s rows=%s source=%s duration_ms=%s response_bytes=%s",
        len(run_ids) if run_ids else 0,
        row_count,
        source,
        elapsed_ms,
        response_bytes,
    )


@router.get("")
async def list_designs(
    run_ids: Optional[str] = Query(
        None,
        description="Comma-separated run_id values to filter designs; omit for all designs.",
    ),
    include_heavy: bool = Query(
        False,
        description="Include params, target_sequence, and run_path on each design (larger payload).",
    ),
    page: Optional[int] = Query(None, ge=0, description="Page index when paginating."),
    page_size: Optional[int] = Query(
        50, ge=1, le=1000, description="Page size when page is set."
    ),
    response_format: Literal["json", "tsv"] = Query(
        "json",
        alias="format",
        description="Response format: json envelope (default) or tab-separated values.",
    ),
    download_token: Optional[str] = Query(
        None,
        description=(
            "Short-lived JWT scoped to one run_id + format. When valid, no Bearer "
            "session or API key is required."
        ),
    ),
    current_user: Optional[AuthUser] = Depends(_authorize_list_designs),
):
    """List designs from cache/DB; run_ids scopes load to selected runs only."""
    started = time.perf_counter()
    try:
        parsed_run_ids = parse_run_ids_param(run_ids)
        source = "cache"

        if parsed_run_ids is not None:
            rows = get_designs_for_run_ids(parsed_run_ids)
            source = "run_scoped"
        else:
            if not designs_cache:
                refresh_designs_cache()
            rows = list(designs_cache)
            source = "full_cache"

        rows, page_meta = paginate_designs(rows, page, page_size)
        rows = trim_designs_for_list(rows, include_heavy=include_heavy)

        if response_format == "tsv":
            body = designs_to_tsv(rows).encode("utf-8")
            _log_list_designs_timing(
                run_ids=parsed_run_ids,
                row_count=len(rows),
                started=started,
                source=f"{source}_tsv",
                response_bytes=len(body),
            )
            filename = "designs.tsv"
            if parsed_run_ids is not None and len(parsed_run_ids) == 1:
                filename = f"designs_{parsed_run_ids[0]}.tsv"
            return Response(
                content=body,
                media_type="text/tab-separated-values; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )

        payload: Dict[str, Any] = {"designs": rows}
        if page_meta is not None:
            payload.update(page_meta)

        body = json.dumps(payload, default=str).encode("utf-8")
        _log_list_designs_timing(
            run_ids=parsed_run_ids,
            row_count=len(rows),
            started=started,
            source=source,
            response_bytes=len(body),
        )
        return payload
    except Exception as e:
        logger.error("Error in list_designs: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.delete("")
async def clear_designs(
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        from ..cache import designs_by_run_id

        designs_cache.clear()
        designs_by_run_id.clear()
        return {"message": "All designs cleared from cache"}
    except Exception as e:
        logger.error(f"Error in clear_designs: {str(e)}")
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/good")
async def patch_design_good(
    body: DesignGoodUpdate,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    run = get_run_metadata(body.run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")

    try:
        update_design_good_flag(
            run,
            body.design_id,
            body.good,
            source_path=body.source_path,
        )
    except ValueError as e:
        msg = str(e)
        if "not found" in msg.lower() or "no results" in msg.lower():
            raise HTTPException(status_code=404, detail=msg) from e
        raise HTTPException(status_code=400, detail=msg) from e

    updates: Dict[str, Any] = {"good": body.good}
    if not patch_design_in_cache(
        body.run_id, body.design_id, body.source_path, updates
    ):
        reload_runs_in_cache([body.run_id])
    return {"ok": True, "run_id": body.run_id, "design_id": body.design_id, "good": body.good}


@router.patch("/tag")
async def patch_design_tag(
    body: DesignTagUpdate,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    run = get_run_metadata(body.run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")

    tag = body.tag
    if tag is not None:
        u = tag.strip().upper()
        if u not in ("N", "C"):
            raise HTTPException(
                status_code=400,
                detail="tag must be 'N', 'C', or omitted to clear",
            )
        tag = u

    try:
        update_design_tag(
            run,
            body.design_id,
            tag,
            source_path=body.source_path,
        )
    except ValueError as e:
        msg = str(e)
        if "not found" in msg.lower() or "no results" in msg.lower():
            raise HTTPException(status_code=404, detail=msg) from e
        raise HTTPException(status_code=400, detail=msg) from e

    updates: Dict[str, Any] = {"tag": tag}
    if not patch_design_in_cache(
        body.run_id, body.design_id, body.source_path, updates
    ):
        reload_runs_in_cache([body.run_id])
    return {"ok": True, "run_id": body.run_id, "design_id": body.design_id, "tag": tag}


@router.post("/short-names")
async def post_short_names(
    body: ShortNameBulkRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    """Bulk-persist Prepare Sequences short names (Twist) without changing design_id."""
    repo = get_designs_repository()
    items = [u.model_dump() for u in body.updates]
    count = 0
    if repo.is_enabled():
        count = repo.update_design_short_names_bulk(items)
        if body.refresh_cache_after:
            reload_runs_in_cache(u.run_id for u in body.updates)
        else:
            for u in body.updates:
                patch_design_in_cache(
                    u.run_id,
                    u.design_id,
                    u.source_path,
                    {"short_name": u.short_name},
                )
    else:
        for u in body.updates:
            patch_design_in_cache(
                u.run_id,
                u.design_id,
                u.source_path,
                {"short_name": u.short_name},
            )
    return ShortNameBulkResponse(updated=count)


def _tag_placement_sync(body: TagPlacementRequest) -> TagPlacementResponse:
    results: list[TagPlacementResultRow] = []
    repo = get_designs_repository()
    tc = (body.target_chains or "").strip()
    df = (body.distant_from or "").strip()
    binder = body.binder_chain.strip() or "B"
    for item in body.designs:
        run = get_run_metadata(item.run_id)
        if not run:
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="Run not found",
                )
            )
            continue
        fn_raw = (item.pdb_file or "").strip()
        if not fn_raw:
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="No structure file for design",
                )
            )
            continue
        fn = Path(fn_raw).name
        pdb_path = _resolve_structure_path(
            run.get("pdb_files", []), fn, run.get("method")
        )
        if pdb_path is None or not pdb_path.is_file():
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="Structure file not found on disk",
                )
            )
            continue
        metrics, err = compute_tag_metrics_for_structure_file(
            Path(pdb_path),
            binder_chain=binder,
            distant_from=body.distant_from,
            target_chains=body.target_chains,
            sasa_probe_radius=body.sasa_probe_radius,
            sasa_n_points=body.sasa_n_points,
            sasa_threshold=body.sasa_threshold,
            more_distant_threshold=body.more_distant_threshold,
        )
        if err:
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=err,
                )
            )
            continue
        tag = metrics.get("predicted_tag") if metrics else None
        try:
            update_design_tag(
                run,
                item.design_id,
                tag,
                source_path=item.source_path,
            )
        except ValueError as e:
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=str(e),
                )
            )
            continue
        seq_val: Optional[str] = None
        if metrics and isinstance(metrics.get("sequence"), str):
            seq_val = metrics["sequence"]
        try:
            update_design_sequence_and_binder_chain(
                run,
                item.design_id,
                source_path=item.source_path,
                sequence=seq_val,
                binder_chain=binder,
            )
        except ValueError as e:
            results.append(
                TagPlacementResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=str(e),
                )
            )
            continue
        cache_updates: Dict[str, Any] = {"tag": tag}
        if seq_val is not None:
            cache_updates["Sequence"] = seq_val
        cache_updates["binder_chain"] = binder
        patch_design_in_cache(
            item.run_id,
            item.design_id,
            item.source_path,
            cache_updates,
        )
        if repo.is_enabled():
            sp = (item.source_path or "").strip()
            if metrics:
                repo.upsert_tag_metrics_cache(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    source_path=sp,
                    structure_filename=fn,
                    binder_chain=binder,
                    target_chains=tc,
                    distant_from=df,
                    sasa_probe_radius=body.sasa_probe_radius,
                    sasa_n_points=body.sasa_n_points,
                    sasa_threshold=body.sasa_threshold,
                    more_distant_threshold=body.more_distant_threshold,
                    metrics=metrics,
                )
        results.append(
            TagPlacementResultRow(
                run_id=item.run_id,
                design_id=item.design_id,
                tag=tag,
            )
        )
    return TagPlacementResponse(results=results)


def _sequences_extract_sync(body: SequenceExtractRequest) -> SequenceExtractResponse:
    results: list[SequenceExtractResultRow] = []
    repo = get_designs_repository()
    if not repo.is_enabled():
        for item in body.designs:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="DATABASE is not configured; cannot persist sequences",
                )
            )
        return SequenceExtractResponse(results=results)

    for item in body.designs:
        run = get_run_metadata(item.run_id)
        if not run:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="Run not found",
                )
            )
            continue
        fn_raw = (item.pdb_file or "").strip()
        if not fn_raw:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="No structure file for design",
                )
            )
            continue
        fn = Path(fn_raw).name
        pdb_path = _resolve_structure_path(
            run.get("pdb_files", []), fn, run.get("method")
        )
        if pdb_path is None or not pdb_path.is_file():
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="Structure file not found on disk",
                )
            )
            continue
        chain = (item.chain or "").strip() or "B"
        try:
            seqs = get_chain_sequences(str(pdb_path), [chain])
        except Exception as e:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=str(e),
                )
            )
            continue
        seq = seqs.get(chain)
        if not seq:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=f"Chain {chain!r} not found or has no residues",
                )
            )
            continue
        try:
            update_design_sequence_and_binder_chain(
                run,
                item.design_id,
                source_path=item.source_path,
                sequence=seq,
                binder_chain=chain,
            )
        except ValueError as e:
            results.append(
                SequenceExtractResultRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error=str(e),
                )
            )
            continue
        patch_design_in_cache(
            item.run_id,
            item.design_id,
            item.source_path,
            {"Sequence": seq, "binder_chain": chain},
        )
        results.append(
            SequenceExtractResultRow(
                run_id=item.run_id,
                design_id=item.design_id,
                sequence=seq,
            )
        )
    return SequenceExtractResponse(results=results)


def _tag_metrics_sync(body: TagPlacementRequest) -> TagMetricsResponse:
    repo = get_designs_repository()
    results: list[TagMetricsRow] = []
    binder = body.binder_chain.strip() or "B"
    tc = (body.target_chains or "").strip()
    df = (body.distant_from or "").strip()
    allow_compute = bool(body.ignore_cache or not body.cache_only)
    use_cache_read = bool(not body.ignore_cache and repo.is_enabled())

    for item in body.designs:
        run = get_run_metadata(item.run_id)
        if not run:
            results.append(
                TagMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="Run not found",
                )
            )
            continue
        fn_raw = (item.pdb_file or "").strip()
        if not fn_raw:
            results.append(
                TagMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="No structure file for design",
                )
            )
            continue
        fn = Path(fn_raw).name
        sp = (item.source_path or "").strip()
        pdb_path = _resolve_structure_path(
            run.get("pdb_files", []), fn, run.get("method")
        )
        if pdb_path is None or not pdb_path.is_file():
            results.append(
                TagMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    error="Structure file not found on disk",
                )
            )
            continue
        if use_cache_read:
            cached = repo.get_tag_metrics_cache(
                run_id=item.run_id,
                design_id=item.design_id,
                source_path=sp,
                structure_filename=fn,
                binder_chain=binder,
                target_chains=tc,
                distant_from=df,
                sasa_probe_radius=body.sasa_probe_radius,
                sasa_n_points=body.sasa_n_points,
                sasa_threshold=body.sasa_threshold,
                more_distant_threshold=body.more_distant_threshold,
            )
            if cached is not None:
                results.append(
                    TagMetricsRow(
                        run_id=item.run_id,
                        design_id=item.design_id,
                        pdb_file=fn,
                        **cached,
                    )
                )
                continue

        if not allow_compute:
            results.append(
                TagMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                )
            )
            continue

        metrics, err = compute_tag_metrics_for_structure_file(
            Path(pdb_path),
            binder_chain=binder,
            distant_from=body.distant_from,
            target_chains=body.target_chains,
            sasa_probe_radius=body.sasa_probe_radius,
            sasa_n_points=body.sasa_n_points,
            sasa_threshold=body.sasa_threshold,
            more_distant_threshold=body.more_distant_threshold,
        )
        if err:
            results.append(
                TagMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    error=err,
                )
            )
            continue
        results.append(
            TagMetricsRow(
                run_id=item.run_id,
                design_id=item.design_id,
                pdb_file=fn,
                **metrics,
            )
        )
        if repo.is_enabled():
            repo.upsert_tag_metrics_cache(
                run_id=item.run_id,
                design_id=item.design_id,
                source_path=sp,
                structure_filename=fn,
                binder_chain=binder,
                target_chains=tc,
                distant_from=df,
                sasa_probe_radius=body.sasa_probe_radius,
                sasa_n_points=body.sasa_n_points,
                sasa_threshold=body.sasa_threshold,
                more_distant_threshold=body.more_distant_threshold,
                metrics=metrics,
            )
            seq_m: Optional[str] = None
            if isinstance(metrics.get("sequence"), str):
                seq_m = metrics["sequence"]
            try:
                update_design_sequence_and_binder_chain(
                    run,
                    item.design_id,
                    source_path=item.source_path,
                    sequence=seq_m,
                    binder_chain=binder,
                )
            except ValueError:
                pass
            else:
                mu: Dict[str, Any] = {"binder_chain": binder}
                if seq_m is not None:
                    mu["Sequence"] = seq_m
                patch_design_in_cache(
                    item.run_id,
                    item.design_id,
                    item.source_path,
                    mu,
                )
    return TagMetricsResponse(results=results)


def _structural_metrics_sync(body: StructuralMetricsRequest) -> StructuralMetricsResponse:
    repo = get_designs_repository()
    results: list[StructuralMetricsRow] = []
    allow_compute = bool(body.ignore_cache or not body.cache_only)
    use_cache_read = bool(not body.ignore_cache and repo.is_enabled())

    for item in body.designs:
        run = get_run_metadata(item.run_id)
        if not run:
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id, design_id=item.design_id, error="Run not found"
                )
            )
            continue
        fn_raw = (item.pdb_file or "").strip()
        if not fn_raw:
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    error="No structure file for design",
                )
            )
            continue
        fn = Path(fn_raw).name
        sp = (item.source_path or "").strip()
        pdb_path = _resolve_structure_path(
            run.get("pdb_files", []), fn, run.get("method")
        )
        if pdb_path is None or not pdb_path.is_file():
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    error="Structure file not found on disk",
                )
            )
            continue

        if body.binder_chain_ids is not None and body.target_chain_ids is not None:
            binder_ids = list(body.binder_chain_ids)
            target_ids = list(body.target_chain_ids)
        else:
            roles = resolve_chain_roles_cached(
                item.run_id, run.get("method") or "", run.get("pdb_files", [])
            )
            binder_ids = roles.binder_chain_ids
            target_ids = roles.target_chain_ids

        if not binder_ids or not target_ids:
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    binder_chain_ids=binder_ids,
                    target_chain_ids=target_ids,
                    error="Could not resolve binder/target chain roles for this run",
                )
            )
            continue

        binder_key = ",".join(sorted(binder_ids))
        target_key = ",".join(sorted(target_ids))

        if use_cache_read:
            cached = repo.get_structural_metrics_cache(
                run_id=item.run_id,
                design_id=item.design_id,
                source_path=sp,
                structure_filename=fn,
                binder_chains=binder_key,
                target_chains=target_key,
            )
            if cached is not None:
                results.append(
                    StructuralMetricsRow(
                        run_id=item.run_id,
                        design_id=item.design_id,
                        pdb_file=fn,
                        binder_chain_ids=binder_ids,
                        target_chain_ids=target_ids,
                        metrics=cached,
                    )
                )
                continue

        if not allow_compute:
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    binder_chain_ids=binder_ids,
                    target_chain_ids=target_ids,
                )
            )
            continue

        try:
            metrics = compute_structural_metrics(str(pdb_path), binder_ids, target_ids)
            chain_seqs = get_chain_sequences(str(pdb_path), binder_ids)
            binder_sequence = "".join(chain_seqs.get(c, "") for c in binder_ids)
            metrics.update(amino_acid_composition_fractions(binder_sequence))
            metrics["binderdash_hydrophobicity"] = hydrophobicity_score(binder_sequence)
        except Exception as e:
            results.append(
                StructuralMetricsRow(
                    run_id=item.run_id,
                    design_id=item.design_id,
                    pdb_file=fn,
                    binder_chain_ids=binder_ids,
                    target_chain_ids=target_ids,
                    error=str(e),
                )
            )
            continue

        results.append(
            StructuralMetricsRow(
                run_id=item.run_id,
                design_id=item.design_id,
                pdb_file=fn,
                binder_chain_ids=binder_ids,
                target_chain_ids=target_ids,
                metrics=metrics,
            )
        )
        if repo.is_enabled():
            repo.upsert_structural_metrics_cache(
                run_id=item.run_id,
                design_id=item.design_id,
                source_path=sp,
                structure_filename=fn,
                binder_chains=binder_key,
                target_chains=target_key,
                metrics=metrics,
            )

    return StructuralMetricsResponse(results=results)


@router.post("/merge-table", response_model=MergeTableResponse)
async def post_merge_table(
    file: UploadFile = File(...),
    run_ids: str = Form(
        ...,
        description="Comma-separated run_id values for designs to update",
    ),
    preview: bool = Form(False),
    design_id_column: Optional[str] = Form(None),
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    allowed = [rid.strip() for rid in run_ids.split(",") if rid.strip()]
    if not allowed:
        raise HTTPException(status_code=400, detail="At least one run_id is required")
    for rid in allowed:
        if not get_run_metadata(rid):
            raise HTTPException(status_code=404, detail=f"Run not found: {rid}")
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty")
    try:
        result = await asyncio.to_thread(
            apply_merge_table_upload,
            content,
            file.filename or "upload.tsv",
            allowed,
            design_id_column=design_id_column,
            preview=preview,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        logger.error("merge-table failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e
    if not preview:
        reload_runs_in_cache(allowed)
    return MergeTableResponse(**result)


@router.post("/refresh-cache")
async def post_refresh_designs_cache(
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        refresh_designs_cache()
        return {"ok": True}
    except Exception as e:
        logger.error("refresh-designs-cache failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/tag-metrics", response_model=TagMetricsResponse)
async def post_tag_metrics(
    body: TagPlacementRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        return await asyncio.to_thread(_tag_metrics_sync, body)
    except Exception as e:
        logger.error("tag-metrics failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/structural-metrics", response_model=StructuralMetricsResponse)
async def post_structural_metrics(
    body: StructuralMetricsRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        return await asyncio.to_thread(_structural_metrics_sync, body)
    except Exception as e:
        logger.error("structural-metrics failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/tag-placement", response_model=TagPlacementResponse)
async def post_tag_placement(
    body: TagPlacementRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        out = await asyncio.to_thread(_tag_placement_sync, body)
        if body.refresh_cache_after:
            reload_runs_in_cache(d.run_id for d in body.designs)
        return out
    except Exception as e:
        logger.error("tag-placement batch failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("/sequences", response_model=SequenceExtractResponse)
async def post_extract_sequences(
    body: SequenceExtractRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        out = await asyncio.to_thread(_sequences_extract_sync, body)
        if body.refresh_cache_after:
            reload_runs_in_cache(d.run_id for d in body.designs)
        return out
    except Exception as e:
        logger.error("sequences extract batch failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e
