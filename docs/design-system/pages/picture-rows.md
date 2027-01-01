# Picture rows

## Job

Show which source operation changes a visible detail. Give readers a fixed landmark to follow from picture to picture.

## Use

Show intermediate stages in order or compare two ways of doing the same job.

## Don't use

Use prose when there are no pictures. Explain an unavailable stage in a neighbouring caption.

## Realised by

Rust reports use `Illustration` and `IllustrationMode` from `archlens_report_model::model`. The HTML renderer uses the existing `data-open` code panel and [colour-roles](colour-roles.md) tokens.

## States

Number one to four steps from 1 in each row. Leave comparisons of two to four views unnumbered. Split longer sequences into titled rows. Align titles, images, source excerpts and captions across each group. Use the same proportions or the same crop across a row. Describe the visible area in the alt text.

| Available width in CSS pixels | Pictures | Notes |
| --- | --- | --- |
| 1,100 or more | Up to four across | Beside one to three, below four |
| 830–1,099 | Up to three across, four in two pairs | Below |
| 610–829 | Pairs stay together, triples stack, four in two pairs | Below |
| Below 610 | Stack in reading order | Below |

Measure the space left when the code panel opens. At 1,240 px four pictures have about 294 px each. Check lettering at 255 px. Repeat essential words in captions. Let excerpts wrap and keep horizontal scrolling inside the open code panel.

Show one to three source lines below the picture. Underline the file and range, including the side on changes. Open all the frame’s locations together on click, Enter or Space. Use the focus outline on hover and keyboard focus. Escape closes the panel. Use the [system colour tokens](colour-roles.md) for the page, numbers, source block and focus ring. Keep the original picture colours in both themes.

Credit the pictures once under “Author images”. ArchLens checks that the source lines exist. The author is responsible for linking each picture to the right code and explaining any missing stage. A crop still embeds the whole PNG. Remove private pixels before rendering.

Missing files or unsuitable dimensions stop rendering before output. If the browser cannot decode a PNG, the alt text and source button remain available.

## Example

In the [lighthouse example](../../../examples/authoring/lighthouse/README.md), the bars beneath the lamp stay sharp when only the lights blur. The two close-ups show the same patch of railing.

## Counterexample

Moving the crop between close-ups makes the bars appear to vanish even if the code left them untouched.

## Decision

“Picture rows now, cards right after” — product owner, 2026-12-28, approving the lighthouse design for picture rows. This entry covers picture rows only.
