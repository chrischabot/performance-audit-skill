import sys

from ingest.enrich import tariff_for
from ingest.load import save_readings
from ingest.parse import read_export
from ingest.report import summary


def main(path: str) -> None:
    rows = read_export(path)
    for row in rows:
        row["tariff"] = tariff_for(row["region"])
    count = save_readings(rows)
    print(summary(count))


if __name__ == "__main__":
    main(sys.argv[1])
