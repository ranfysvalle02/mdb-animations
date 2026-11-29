from contextlib import asynccontextmanager
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from backend.auth import OpenAuth
from backend.main import app

ASSET_ID = "e8de20c1-5ad3-45a6-8ca0-abf2a40e4051"


@pytest.fixture
def payload():
    return {
        "name": "Green robot",
        "description": "A friendly robot",
        "tags": ["robot"],
        "layers": [{"name": "Ink", "strokes": [{
            "color": "#086b59", "width": 10,
            "points": [{"x": 0.1, "y": 0.2, "pressure": 0.5},
                       {"x": 0.8, "y": 0.7, "pressure": 1}],
        }]}],
    }


@pytest.fixture
def client(monkeypatch):
    library = Mock()
    library.ready.return_value = True
    ai = Mock()
    ai.describe.return_value = {"name": "Robot Face", "description": "A friendly robot face.", "tags": ["robot", "face"]}

    @asynccontextmanager
    async def offline_lifespan(application):
        application.state.library = library
        application.state.ai = ai
        application.state.assets = assets
        application.state.auth = OpenAuth("tester")
        yield

    assets = Mock()
    assets.ready.return_value = True
    assets.save_asset.side_effect = lambda asset, asset_id=None: {"id": asset_id or ASSET_ID, "tags": asset.tags}
    assets.add_spark.side_effect = lambda kind, prompt, **extra: {"id": f"{kind}-spark", "kind": kind}
    assets.filters.side_effect = lambda asset_type=None, hand_min=None, color=None: {
        "owner": "tester", **({"type": asset_type} if asset_type else {}), **({"hand_share": {"$gte": hand_min}} if hand_min is not None else {}),
        **({"colors": color} if color else {})}
    # Each request gets an owner-scoped view; offline, that view is the same mock.
    assets.scoped.return_value = assets
    library.scoped.return_value = library
    monkeypatch.setattr(app.router, "lifespan_context", offline_lifespan)
    with TestClient(app) as test_client:
        test_client.ai = ai
        test_client.assets = assets
        yield test_client, library
