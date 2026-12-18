from functools import lru_cache

import httpx

client = httpx.Client(base_url="https://tariffs.internal", timeout=5.0)


@lru_cache(maxsize=64)
def tariff_for(region: str) -> str:
    response = client.get(f"/regions/{region}")
    response.raise_for_status()
    return response.json()["tariff"]
