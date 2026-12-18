import os

import psycopg

INSERT = "INSERT INTO readings (meter_id, read_at, kwh, tariff) VALUES (%s, %s, %s, %s)"


def save_readings(rows: list[dict]) -> int:
    saved = 0
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        for row in rows:
            conn.execute(INSERT, (row["meter_id"], row["read_at"], row["kwh"], row["tariff"]))
            conn.commit()
            saved += 1
    return saved
