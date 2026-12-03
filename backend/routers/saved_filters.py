import asyncio
import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException

from ..auth import get_current_user_optional
from ..auth_providers.base import AuthUser
from ..filtering import service
from ..filtering.schemas import (
    SavedFilter,
    SavedFilterCreateRequest,
    SavedFilterListResponse,
    SavedFilterUpdateRequest,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/saved-filters", tags=["saved-filters"])


@router.get("", response_model=SavedFilterListResponse)
async def list_saved_filters(
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        return await asyncio.to_thread(service.list_saved_filters)
    except Exception as e:
        logger.error("list saved filters failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post("", response_model=SavedFilter)
async def create_saved_filter(
    body: SavedFilterCreateRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        return await asyncio.to_thread(service.create_saved_filter, body.name, body.params)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@router.patch("/{saved_filter_id}", response_model=SavedFilter)
async def update_saved_filter(
    saved_filter_id: str,
    body: SavedFilterUpdateRequest,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    try:
        result = await asyncio.to_thread(
            service.update_saved_filter, saved_filter_id, body.name, body.is_favorite
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if result is None:
        raise HTTPException(status_code=404, detail="Saved filter not found")
    return result


@router.delete("/{saved_filter_id}")
async def delete_saved_filter(
    saved_filter_id: str,
    current_user: Optional[AuthUser] = Depends(get_current_user_optional),
):
    deleted = await asyncio.to_thread(service.delete_saved_filter, saved_filter_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Saved filter not found")
    return {"ok": True}
