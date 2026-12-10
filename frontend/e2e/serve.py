import os
import sys
import tempfile
from pathlib import Path

import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
with tempfile.TemporaryDirectory(prefix="ordo-browser-") as directory:
    os.environ["ORDO_DATA_DIR"] = directory
    os.environ["ORDO_AI_PROVIDER"] = "fixture"
    uvicorn.run("ordo.app:app", host="127.0.0.1", port=18765, access_log=False)
