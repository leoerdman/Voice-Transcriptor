# Screen-mode annotations an agent can read

Status: decisions shipped in 1.6.45 (2026-12-10). This document is the one
place for the research behind how screen mode marks screenshots and writes
its result; `docs/PRODUCT.md` links here. The raw notes of 2026-12-10 held
nothing beyond the sources listed below and were folded in.

## The reader

A screen take is dictation while drawing on the screen; on stop the result
is pasted into the target app. Its usual reader is an agent — often an
orchestrator that reads only text and hands the work to lanes. The owner's
main case: a large change to a site's front end, a dozen screenshots, one
dictation. The result must let that agent cut the work into tasks from ONE
text, without opening a picture, and lose none of them.

## Feedback from the orchestrator (2026-12-10, real takes on 1.6.43–1.6.44)

- The text digest was clearly better than the PDF: marks `[✏️N …] … [/N]`
  next to the words, the stroke frames in percent, the folder path. The PDF
  forced a reader subagent (the orchestrator never opens images or PDFs)
  and lost the % frames.
- Asked for: where each shot was taken (page / section) visible in the shot
  info; every thing talked about is stroked (the owner's habit); one
  dictation = one page of work (habit).

## Sources

| Source | What it shows |
| --- | --- |
| Set-of-Mark prompting — arXiv [2310.11441](https://arxiv.org/abs/2310.11441) | Numbered marks over regions make a VLM refer to them reliably by number; alphanumeric tags + boxes/masks work best. |
| ViP-LLaVA — arXiv [2312.00784](https://arxiv.org/abs/2312.00784) | Arbitrary visual prompts (boxes, arrows, scribbles) are understood; rectangles are the most reliable. |
| Red circle — arXiv [2304.06712](https://arxiv.org/abs/2304.06712) | A drawn red circle steers attention to the region it encloses (CLIP-level). |
| VP-Bench — arXiv [2511.11438](https://arxiv.org/abs/2511.11438) | Visual-prompt benchmark: box ≈ 87.5 % vs scribble ≈ 69 % recognition; contrast against the background matters, thin/medium lines are fine, low-contrast marks are missed. |
| OmniParser — arXiv [2408.00203](https://arxiv.org/abs/2408.00203) | A text description next to numbered marks lifts element identification 0.705 → 0.938. |
| Anthropic docs — [Vision](https://docs.anthropic.com/en/docs/build-with-claude/vision), [PDF support](https://docs.anthropic.com/en/docs/build-with-claude/pdf-support) | Claude downsizes an image whose long side exceeds ~1568 px (or ~1.15 MP); PDF pages are read as images within the same budget. |

## What is confirmed, what is inferred

Confirmed by the sources:

1. Numbered tags beside the marks are the best handle (SoM); boxes beat
   scribbles (VP-Bench, ViP-LLaVA).
2. A text description beside the marks cuts identification mistakes
   (OmniParser) — the digest's per-stroke lines are exactly that.
3. Contrast against the background decides whether a mark is seen at all
   (VP-Bench); line thickness matters much less.
4. Images are read at most ~1568 px on the long side.

Inferred for our pictures (arithmetic, not measured on Claude yet):

- With the 1.6.44 disc (radius 10 pt, 12 pt digit) a MacBook screenshot
  (3024 × 1964 px) is read at ~0.44 px/px: the disc was ~13 px wide and the
  digit 7–8 px — at the edge of legibility. A 5K display shot is read at
  ~0.28 px/px: a 6 px digit.
- Yellow (`#ffcc00`) and white strokes have almost no contrast on light
  interfaces, which most web pages are.

## Decisions in 1.6.45

| Decision | Why |
| --- | --- |
| **Text is the default result**; the PDF is an opt-in toggle. A stored `screen_pdf: true` from 1.6.43–44 is dropped once (config schema v4, `backend/config.py`). | The orchestrator reads text only; the PDF cost a subagent and lost the frames. The old `true` was the shipped default saved with every preference, not a choice (same reasoning as config v3). |
| **Stroke ID `N.K`** (shot N, number K on its picture) in marks and lines; the picture keeps K. | Numbers restart at 1 on every shot; in a long digest, and in a fragment copied out of it, `1` is ambiguous. A stroke left on screen by a failed capture is drawn before a later shot and lands in an earlier section by time — only `N.K` names it right. |
| **One line per stroke, facts first**: `2.1 — красная рамка, вверху слева, 15–79% × 49–84% · shot-02-n1.jpg`. Marks in speech stay short: `[✏️2.1 красная рамка] … [/2.1]`. | OmniParser: text beside marks. The orchestrator called the in-speech marks the main value; place and frame now live once, in the line, so the speech reads easier. |
| **Shot heading names where it was taken**: `### Скрин 2 · 01:28–01:35 · Safari — Alerts · shot-02-preview.jpg`; a display shot says `весь экран (впереди …)`. From `kCGWindowOwnerName` / `kCGWindowName` (manifest v4 `app` / `title`). | The orchestrator asked for the page/section. The window title usually carries the page name. A URL would need AppleScript and an Automation prompt per browser — not taken. |
| **Summary in the header** (date, screenshots, strokes, clicks, apps) and **flags** on a heading: `без пометок` (nothing drawn), `ничего не сказано` (nothing said in its span). | Deterministic checks that nothing was lost: the orchestrator can count tasks against strokes and see a shot that has marks but no words (or the reverse) without an LLM on our side. |
| **Disc radius 14, 16 pt bold black digit** (owner's call on the digit), thin double edge (light inside, dark outside). In a screenshot the disc grows so its digit is ≥ 14 px font (≈ 10 px glyph) in the preview. | Legibility after Claude's downscale; the edge keeps the disc apart from any background. On the screen it keeps its size (hit-test unchanged). |
| **A dark edge under a white line only** (`lineCasingColor`, `SCREEN_MODE.casing.under`); no edge on any other colour. Width stays 2.5 (owner's call). 1.6.45 shipped an edge under every line (dark under light colours, light under dark); the owner's decision 2026-12-10, after the first live dictation, kept it only around white (1.6.46). | The light edge around red and yellow got in the way of reading the marks. White is the one palette colour that vanishes on a light page; the large discs stay as they are (owner: they read well). The gap from a disc to its line keeps room for the edge on every colour, so a number sits at the same place whatever the colour. |
| **Dashed frame around a pen stroke**, in the picture only. Its frame is the stroke's `%` in the digest. | Boxes are understood far better than scribbles. On the screen a box growing under the pen would hide what is being pointed at. |
| **The PDF shows the same stroke lines** (from the same source as the text) and draws the disc like the picture. | One source of truth; the PDF had lost the frames. |

## Example (fixture of `frontend/tests/screen-annotations.test.ts`)

```
Диктовка с рисованием по экрану · 15.11.2023 05:13 · 3 скрина, 3 штриха, 1 клик · Safari, Finder
Папка: /rec/Screen Sessions/20261121-100000.screens
Как читать: «### Скрин N» — где снято, штрихи N.K, потом сказанное с прошлого скрина до этого. [✏️N.K …] — начал рисовать, [/N.K] — отпустил, [🖱 клик …] — клик (кольцо на картинке); N.K — штрих K на скрине N (на картинке K в кружке); x × y — границы штриха в % снятой области от левого верхнего угла; цвет смысла не несёт. Файлы: shot-NN.png — скрин, shot-NN-preview.jpg — уменьшенная копия, shot-NN-nK.jpg — вырезка штриха K.

### Скрин 1 · 00:00–00:25 · Safari — Alerts · shot-01-preview.jpg
1.1 — жёлтая рамка, вверху слева, 5–25% × 8–18% · shot-01-n1.jpg
1.2 — красная обводка, в центре, 60–70% × 40–52% · shot-01-n2.jpg
сейчас жёлтым [✏️1.1 жёлтая рамка] обведу [/1.1] вот [✏️1.2 красная обводка] эту

### Скрин 2 · 00:25–00:40 · весь экран (впереди Finder — Загрузки) · shot-02-preview.jpg · без пометок
шапку она съехала

### Скрин 3 · 00:40–01:00 · Safari · shot-03.png
3.1 — линия, внизу по центру, 40–70% × 85%
а [🖱 клик, справа] здесь [✏️3.1 линия] всё нормально

### После последнего скрина
спасибо пока
```

In the shot lines "рамка" names the shape (a rectangle); the
coordinates are called "границы" (bounds), so the two never collide. The
`ничего не сказано` flag is set on a section with no words even when it has
marks; it is not set when the whole take was silent (the stop reason says
that once).

## To check on live dictations

- First live take on 1.6.45: `main.log` shows `via=helper` and `app=1` on
  shots; the numbers read in `shot-NN-preview.jpg`; no palette or capsule in
  the shot.
- A/B sizes: give the same screenshot with discs 10 / 14 / 18 pt to Claude
  (preview size) and ask it to list the numbers and what each encloses;
  count misreads. Same for lines with and without the edge on a white page.
- After 1.6.46 (edge only under white): yellow on a white page and red or
  blue on a dark one still read in the preview without an edge; a white
  line reads on a light page with its dark edge.
- Ask the orchestrator to split a 10-shot take into tasks from the text
  alone; compare the task count with the stroke count in the summary.
- Whether the window title is enough to name the page, or the owner wants
  the URL (that would need an Automation grant per browser).
