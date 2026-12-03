"""Screen a publication tree without writing into it or echoing private matches."""
import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from tilepipe.evidence import canonical_bytes, parse_json
from tilepipe.release_privacy import scan_candidate


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--private-sentinels", type=Path,
                        help="local-only JSON array of private phrases; never copied to the report")
    args = parser.parse_args()
    root, output = args.candidate.resolve(), args.out.resolve()
    if output.is_relative_to(root):
        parser.error("write the scan result outside the publication tree")
    sentinels = parse_json(args.private_sentinels.read_bytes()) if args.private_sentinels else []
    if not isinstance(sentinels, list):
        parser.error("private sentinel input must be a JSON array")
    result = scan_candidate(root, forbidden_text=sentinels)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("xb") as file:
        file.write(canonical_bytes(result))
    print(json.dumps({"status": result["status"], "files": result["file_count"],
                      "findings": len(result["findings"])}))
    return 0 if result["status"] == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
