"""Replace packed Blender image paths without retaining old bytes after the NUL."""

_PATH_BUFFER_CONTENT = "//" + "x" * 1021  # Blender 5.2 file paths have 1024 bytes including the NUL.


def set_relative_path(image, relative_path):
    """Use Blender RNA to overwrite both fixed-size path fields before assigning the new path."""
    for record in (image, *image.packed_files):
        record.filepath = _PATH_BUFFER_CONTENT
        if record.filepath != _PATH_BUFFER_CONTENT:
            raise ValueError("Blender did not overwrite the complete image path field")
        record.filepath = relative_path
        if record.filepath != relative_path:
            raise ValueError("Blender did not retain the relative packed image path")
