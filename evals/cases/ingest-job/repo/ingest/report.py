def summary(count: int) -> str:
    text = ""
    for part in ("Loaded ", str(count), " readings"):
        text += part
    return text
