"""What scripts/mac-cards-check.sh expects of each step the app went through."""
import json, sys

steps = {step["name"]: step for step in json.load(open(sys.argv[1]))}
wrong = []

# The card in front: a title, or its place for one with no title of its own.
front = {
    "没有旁问时打开": ("list", None), "有旁问时打开": ("entry", "第二个旁问"),
    "收起再打开 1": ("entry", "第二个旁问"), "收起再打开 2": ("entry", "第二个旁问"), "收起再打开 3": ("entry", "第二个旁问"),
    "收起再点开列表": ("list", None), "再打开回到上次的旁问": ("entry", "第二个旁问"), "没收完就点开列表": ("list", None),
    "新的旁问": ("newAside", None), "空旁问收起再打开": ("entry", "第二个旁问"), "写了字收起再打开": ("newAside", None),
}
for name in [*front, "平铺", "平铺到底", "回到叠放"]:
    step = steps.get(name)
    if not step or not step["cards"]:
        wrong.append(f"{name}：没有卡片")
        continue
    cards = step["cards"]
    sizes = {(round(card["width"], 1), round(card["height"], 1)) for card in cards if card["width"]}
    if len(sizes) != 1:
        wrong.append(f"{name}：卡片大小不一样：" + "，".join(f"{card['title']} {card['width']:.1f}×{card['height']:.1f}" for card in cards))
    elif not step["tiled"] and any(abs(a - b) > 0.2 for a, b in zip(next(iter(sizes)), step["size"])):
        wrong.append(f"{name}：卡片不是应有的大小 {step['size']}")
    if name in front:
        kind, title = front[name]
        if cards[0]["kind"] != kind or (title and cards[0]["title"] != title):
            wrong.append(f"{name}：最前面是“{cards[0]['title']}”（{cards[0]['kind']}）")
    if any(card["alpha"] < 1 for card in cards):
        wrong.append(f"{name}：有卡片是透明的：" + "，".join(card["title"] for card in cards if card["alpha"] < 1))
    if step["tiled"] and any(card["shadow"] for card in cards):
        wrong.append(f"{name}：格子有阴影")
    if not step["tiled"] and not cards[0]["shadow"]:
        wrong.append(f"{name}：前面的卡片没有阴影")
    print(f"{name}：最前面“{cards[0]['title']}”，{len(cards)} 张，" + "、".join(f"{w}×{h}" for w, h in sorted(sizes)))
if "写了没发的字" not in steps.get("写了字收起再打开", {"cards": [{"draft": ""}]})["cards"][0]["draft"]:
    wrong.append("写了没发的字没有留住")
for line in wrong:
    print("不对：" + line)
print("通过" if not wrong else f"{len(wrong)} 项不对")
sys.exit(1 if wrong else 0)
