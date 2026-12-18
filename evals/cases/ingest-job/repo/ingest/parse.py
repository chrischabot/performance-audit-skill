import csv
import io


def read_export(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as f:
        text = f.read()
    return list(csv.DictReader(io.StringIO(text)))
