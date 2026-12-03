"""Read-only search and dependency queries on asset metadata."""

from collections import defaultdict

from tilepipe.asset_lifecycle import AssetStore


class AssetIndex:
    def __init__(self, records: list[dict]):
        self._records = {row["id"]: row for row in records if row["current"]}
        self._search_text = {key: f"{key} {row['title']}".casefold() for key, row in self._records.items()}
        self._filters = {name: defaultdict(set) for name in ("status", "tags", "descriptor_schema")}
        self._reverse = defaultdict(set)
        for key, row in self._records.items():
            self._filters["status"][row["status"]].add(key)
            self._filters["descriptor_schema"][row["compatibility"]["descriptor_schema"]].add(key)
            for tag in row["tags"]:
                self._filters["tags"][tag].add(key)
            for dependency in row["dependencies"]:
                self._reverse[dependency["id"]].add(key)

    def search(self, text="", *, status=None, tag=None, descriptor_schema=None) -> list[str]:
        matches = self._records.keys()
        for filter_name, value in (("status", status), ("tags", tag), ("descriptor_schema", descriptor_schema)):
            if value is not None:
                matches = matches & self._filters[filter_name].get(value, set())
        terms = text.casefold().split()
        return sorted(key for key in matches if all(term in self._search_text[key] for term in terms))

    def where_used(self, asset: str) -> dict:
        return AssetStore._uses(asset, self._reverse, {})
