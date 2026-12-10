"""Export the API contract consumed by the frontend type generator."""
import json
from pathlib import Path

from ordo.app import create_app

target = Path(__file__).resolve().parents[1] / "backend" / "openapi.json"
target.write_text(json.dumps(create_app().openapi(), indent=2) + "\n")
