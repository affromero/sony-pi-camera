"""SAM 3.1 vehicle segmentation and clean-plate timelapse generation."""

from camera.clean.plate import (
    CleanPlateFn,
    VehicleMaskerFn,
    build_sam3_masker,
    compute_tile_boxes,
    remove_masked_vehicles,
)
from camera.clean.sync import (
    CLEAN_MANIFEST_NAME,
    CLEAN_PHOTOS_DIRNAME,
    DEFAULT_CLEAN_MODEL_ID,
    DEFAULT_CLEAN_MODEL_LABEL,
    DEFAULT_VEHICLE_PROMPTS,
    VEHICLE_MASKS_DIRNAME,
    CleanSyncConfig,
    CleanSyncReport,
    clean_photo_key,
    sync_clean_timelapses,
)

__all__ = [
    "CLEAN_MANIFEST_NAME",
    "CLEAN_PHOTOS_DIRNAME",
    "DEFAULT_CLEAN_MODEL_ID",
    "DEFAULT_CLEAN_MODEL_LABEL",
    "DEFAULT_VEHICLE_PROMPTS",
    "VEHICLE_MASKS_DIRNAME",
    "CleanPlateFn",
    "CleanSyncConfig",
    "CleanSyncReport",
    "VehicleMaskerFn",
    "build_sam3_masker",
    "clean_photo_key",
    "compute_tile_boxes",
    "remove_masked_vehicles",
    "sync_clean_timelapses",
]
