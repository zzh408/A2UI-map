"""Offline cross-check of actual renderer traffic against the pinned SDK schemas."""
import json
from pathlib import Path
from urllib.parse import urljoin

from jsonschema import Draft202012Validator, FormatChecker
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parents[1]
SCHEMAS = ROOT / "node_modules/@a2ui/web_core/src/v1_0/schemas"
def read(path):
    return json.loads(path.read_text(encoding="utf-8"))

wire = read(ROOT / "checks/wire.json")
agent, renderer, common, definition = [
    read(SCHEMAS / (name + ".json")) for name in
    ["agent_to_renderer", "renderer_to_agent", "common_types", "catalog_definition"]
]
catalog = read(ROOT / "data/catalog.json")
assert wire["registered"] == list(catalog["components"])
registry = Registry()
for document in [agent, renderer, common, catalog]:
    registry = registry.with_resource(document["$id"], Resource.from_contents(document))
registry = registry.with_resource(urljoin(agent["$id"], "catalog.json"), Resource.from_contents(catalog))

def validate(schema, data):
    validator = Draft202012Validator(schema, registry=registry, format_checker=FormatChecker())
    errors = list(validator.iter_errors(data))
    if errors:
        def describe(error):
            if not error.context:
                print(error.json_path, error.message[:130])
            else:
                for child in error.context:
                    if "required property" not in child.message:
                        describe(child)
        describe(errors[0])
        raise ValueError("Invalid " + schema["title"])

validate(definition, catalog)
assert wire["messages"][0]["createSurface"]["catalogId"] == catalog["catalogId"]
for message in wire["messages"]:
    validate(renderer if "action" in message else agent, message)
print("PASS: catalog and", len(wire["messages"]), "captured envelopes, including SDK action")

