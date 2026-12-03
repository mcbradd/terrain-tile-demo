"""Build a local revision with a different generator enclosure finish."""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "blender/scripts"))
import make_portable_generator as generator


if __name__ == "__main__":
    _base, roughness, metalness = generator.PALETTE[0]
    generator.PALETTE = (((164, 187, 175), roughness, metalness), *generator.PALETTE[1:])
    generator.build_generator(Path(sys.argv[sys.argv.index("--") + 1]))
