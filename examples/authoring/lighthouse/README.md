# How the lighthouse glows

Follow the railing under the lamp. Four numbered pictures show how to blur only the lights. Two close-ups show what happens to the railing when the whole coast blurs instead. The [cards report](cards.report.yaml) puts that same lighthouse sequence beside four cards from a local circuit breaker run.

The [picture report](lighthouse.report.yaml) uses the [source snapshot](source/bloom.js) and five PNGs. The [cards report](cards.report.yaml) reuses those images for its lighthouse sequence and adds the invented [breaker source](source/breaker.js). ArchLens reads both source files as text and checks that cited lines exist. It does not run the source or check whether the author's summaries and fact values are correct. The author supplied the pictures and chose which lines to show.

## Render from the workspace root

Use a fresh directory outside the source folder. Both sides capture the same directory, so the [report](lighthouse.report.yaml) uses `revision: directory`. For other inputs copy the binding from `report facts`. A change needs both revisions and the fingerprint.

```sh
example=examples/authoring/lighthouse
out=$(mktemp -d)
cargo run -p archlens-cli -- review --base-dir "$example/source" --head-dir "$example/source" --no-html --out "$out/review"
cargo run -p archlens-cli -- report facts --review "$out/review"
cargo run -p archlens-cli -- report render --report "$example/lighthouse.report.yaml" --review "$out/review" --art "$example/art" --out "$out/page"
cargo run -p archlens-cli -- report check --render --report "$example/lighthouse.report.yaml" --review "$out/review" --art "$example/art" --out "$out/checked"
cargo run -p archlens-cli -- report render --report "$example/cards.report.yaml" --review "$out/review" --art "$example/art" --out "$out/cards"
cargo run -p archlens-cli -- report check --render --report "$example/cards.report.yaml" --review "$out/review" --art "$example/art" --out "$out/cards-checked"
```

Open `$out/page/report.html` and select `bloom.js:6` to see the blur call and its definition together. Open `$out/cards/report.html` for the lighthouse and breaker card sequences. Read either `report.txt` for the same source-linked sequence without pixels. The card marks compare exact fact strings with the preceding card; fault marks are author supplied.

At 1,240 CSS px each of four pictures gets about 294 px. Check lettering at 255 px and repeat essential words in captions. **A crop embeds the whole PNG.** Remove private pixels before rendering.
