"""Build the north-first, pixel-is-area terrain photograph from a pinned RGB crop."""
import json
import math
import warnings
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
import rasterio
from rasterio.crs import CRS
from rasterio.enums import ColorInterp, Resampling
from rasterio.errors import NotGeoreferencedWarning, RasterioError
from rasterio.io import MemoryFile
from rasterio.transform import from_bounds
from rasterio.warp import reproject, transform

from tilepipe.config import RuleFailure, UsageError
from tilepipe.hashing import sha256_file

SIZE = 1024
JPEG_NAME = "imagery.jpg"
JPEG_QUALITY = 85
MAX_JPEG_BYTES = 650 * 1024
_RGB = (ColorInterp.red, ColorInterp.green, ColorInterp.blue)
# The pinned NAIP export requests red, green and blue explicitly, but its
# GeoTIFF leaves the color interpretations undefined.
_UNTAGGED_RGB = (ColorInterp.undefined,) * 3
_CREDIT_FIELDS = ("provider", "product", "attribution", "license", "license_url")


def _read_provenance(source_path: Path) -> dict:
    provenance_path = source_path.with_suffix(".provenance.json")
    try:
        metadata = json.loads(provenance_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise UsageError(f"Cannot read imagery provenance {provenance_path.name}") from exc
    if not isinstance(metadata, dict) or metadata.get("schema_version") != 1:
        raise UsageError(f"Unrecognized imagery provenance format in {provenance_path.name}")
    if (source_path.stat().st_size != metadata.get("bytes")
            or sha256_file(source_path) != metadata.get("sha256")):
        raise RuleFailure(f"Imagery crop does not match its provenance: {source_path.name}")
    return metadata


def _public_source(metadata: dict) -> dict:
    acquisition_type = metadata.get("acquisition_type")
    year = metadata.get("acquisition_year")
    dates = metadata.get("acquisition_dates", [])
    native_resolution = metadata.get("native_resolution_m")
    if (any(not isinstance(metadata.get(key), str) or not metadata[key].strip() for key in _CREDIT_FIELDS)
            or acquisition_type not in ("aerial", "satellite")
            or (year is not None and (type(year) is not int or year < 1))
            or not isinstance(dates, list) or any(not isinstance(date, str) or not date for date in dates)
            or type(native_resolution) not in (float, int)
            or not math.isfinite(native_resolution) or native_resolution <= 0):
        raise UsageError("Imagery provenance must identify the source, license, acquisition and native resolution")
    return {
        **{key: metadata[key] for key in _CREDIT_FIELDS},
        "acquisition_type": acquisition_type,
        "acquisition_year": year,
        "acquisition_dates": dates,
        "native_resolution_m": native_resolution,
    }


def _require_coverage(source, bounds: tuple[float, float, float, float], crs: CRS) -> None:
    # Check outer edges independently of GDAL's samples at pixel centers. Densifying
    # the edges catches curved boundaries when the source CRS differs from the tile.
    west, south, east, north = bounds
    along_x = np.linspace(west, east, 65)
    along_y = np.linspace(south, north, 65)
    x = np.concatenate((along_x, along_x, np.full(65, west), np.full(65, east)))
    y = np.concatenate((np.full(65, south), np.full(65, north), along_y, along_y))
    if source.crs != crs:
        x, y = transform(crs, source.crs, x, y)
    columns, rows = ~source.transform @ (np.asarray(x), np.asarray(y))
    tolerance = 1e-6  # Source pixels, for projection and affine rounding at the boundary.
    if not (np.all((columns >= -tolerance) & (columns <= source.width + tolerance))
            and np.all((rows >= -tolerance) & (rows <= source.height + tolerance))):
        raise RuleFailure("Imagery crop does not cover the terrain bounds")


def _warp_crop(source_path: Path, metadata: dict, bounds: tuple[float, float, float, float], crs: CRS) -> np.ndarray:
    # Restrict the build to the pinned crop bytes. GDAL can otherwise load
    # neighboring masks, overviews or georeferencing sidecars automatically.
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"), rasterio.open(source_path) as source:
        if (source.crs is None or source.colorinterp not in (_RGB, _UNTAGGED_RGB) or source.dtypes != ("uint8",) * 3
                or source.tags().get("AREA_OR_POINT") == "Point" or source.transform.is_degenerate
                or not all(map(math.isfinite, source.transform))):
            raise UsageError("Imagery crop must have a CRS and three pixel-is-area uint8 RGB bands")
        if (metadata.get("source_crs") != source.crs.to_string()
                or metadata.get("bounds") != list(source.bounds)
                or metadata.get("width") != source.width or metadata.get("height") != source.height):
            raise RuleFailure("Imagery crop geometry does not match its provenance")
        _require_coverage(source, bounds, crs)
        if np.any(source.read_masks() != 255):
            raise RuleFailure("Imagery crop contains nodata pixels")
        # Floating output lets us distinguish uncovered cells from valid black pixels.
        pixels = np.empty((3, SIZE, SIZE), dtype=np.float32)
        reproject(source.read(), pixels, src_transform=source.transform, src_crs=source.crs,
                  dst_transform=from_bounds(*bounds, SIZE, SIZE), dst_crs=crs, dst_nodata=np.nan,
                  resampling=Resampling.average, num_threads=1)
    if not np.isfinite(pixels).all():
        raise RuleFailure("Imagery reprojection left uncovered terrain pixels")
    return np.rint(pixels).astype(np.uint8)


def _encode_jpeg(pixels: np.ndarray) -> bytes:
    # The web image carries no georeferencing. Its registration is in the descriptor.
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", NotGeoreferencedWarning)
        with MemoryFile(ext=".jpg") as output:
            with output.open(driver="JPEG", width=SIZE, height=SIZE, count=3, dtype="uint8",
                             quality=JPEG_QUALITY) as image:
                image.write(pixels)
            return output.read()


def build_imagery(source_path: Path, output_dir: Path, *, epsg: int,
                  bounds: tuple[float, float, float, float]) -> dict:
    """Write an sRGB JPEG and describe its north-up UTM outer bounds and rendered pixel size."""
    if len(bounds) != 4 or not all(map(math.isfinite, bounds)):
        raise UsageError("Imagery bounds must define a finite UTM square")
    west, south, east, north = bounds
    extent = east - west
    if not math.isfinite(extent) or extent <= 0 or extent != north - south:
        raise UsageError("Imagery bounds must define a finite UTM square")
    if type(epsg) is not int or not 32601 <= epsg <= 32660:
        raise UsageError("Imagery target CRS must be WGS84 UTM north")
    if not source_path.is_file():
        raise UsageError(f"Missing imagery source crop: {source_path.name}")

    metadata = _read_provenance(source_path)
    public_source = _public_source(metadata)
    try:
        pixels = _warp_crop(source_path, metadata, bounds, CRS.from_epsg(epsg))
        data = _encode_jpeg(pixels)
    except RasterioError as exc:
        raise RuleFailure(f"Could not prepare imagery for {source_path.name}: {exc}") from exc
    if len(data) > MAX_JPEG_BYTES:
        raise RuleFailure(f"Imagery JPEG uses {len(data)} bytes; limit is {MAX_JPEG_BYTES}")

    output_dir.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=output_dir, delete=False) as temp:
        staged_path = Path(temp.name)
        try:
            temp.write(data)
            temp.close()
            staged_path.replace(output_dir / JPEG_NAME)
        finally:
            temp.close()
            staged_path.unlink(missing_ok=True)

    return {
        "url": JPEG_NAME,
        "sha256": sha256(data).hexdigest(),
        "bytes": len(data),
        "width": SIZE,
        "height": SIZE,
        "bounds": list(bounds),
        "epsg": epsg,
        "resolution_m": extent / SIZE,
        "source": public_source,
    }
