import sys

BLOCK_START = "    routing = {"
BLOCK_END = "    },"


def routing_block(lines):
    start = lines.index(BLOCK_START)
    end = next(i for i in range(start + 1, len(lines)) if lines[i] == BLOCK_END)
    return start, end


def merge(seed_text, live_text):
    seed = seed_text.split("\n")
    live = live_text.split("\n")
    s_start, s_end = routing_block(seed)
    if "        arrangements = {}," not in seed[s_start:s_end]:
        return seed_text
    try:
        l_start, l_end = routing_block(live)
    except (ValueError, StopIteration):
        return seed_text
    return "\n".join(seed[:s_start] + live[l_start : l_end + 1] + seed[s_end + 1 :])


def main(seed_path, live_path):
    with open(seed_path, encoding="utf-8") as f:
        seed_text = f.read()
    with open(live_path, encoding="utf-8") as f:
        live_text = f.read()
    sys.stdout.write(merge(seed_text, live_text))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: keep-luau-routing.py SEED LIVE")
    main(sys.argv[1], sys.argv[2])
