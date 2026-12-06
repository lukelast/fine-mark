# fine-mark

A benchmark: AI agents redraw the "This Is Fine" meme as an SVG.

**[See the report](https://lukelast.github.io/fine-mark/)**

A contestant is one model at one thinking level. Each takes two tests, each in a fresh session:

| Test | What the contestant draws from |
|---|---|
| From memory | Memory alone: closed book, offline |
| From reference | The reference image |

Every tool call a contestant makes is audited for cheating, and the report shows each drawing beside its time, cost, token use, the contestant's own account of how it worked, and what it did, call by call.

## Running it

The benchmark is run by an AI agent acting as orchestrator. Start a session in this directory and tell it to read `ORCHESTRATOR.md`, which covers launching contestants, auditing them and building the report.

- `prompts/`: the two test prompts and the follow-up question, word for word what contestants are sent.
- `tools/`: the orchestrator's Node scripts. They need Node 22.13 or later and no packages, and `publish.mjs` needs git. The rest is optional:
  - Chrome or Edge, for `render.mjs`.
  - Python with Pillow, for the small pictures of what each call returned. Without it the report leaves those pictures out.
  - Python with `resvg_py` and Pillow, or Chrome or Edge, for the picture that stands in for a drawing above 400 KB. Without them the report carries the SVG whole.
- `results/`: one folder per contestant. Kept out of the repository; the drawings are published with the report.

`node tools/build-report.mjs` writes `report.html` and, beside it, `how-it-works.html`, the page that explains the test to a visitor. `node tools/publish.mjs` puts both online.

## Credit

"This Is Fine" is by [KC Green](https://kcgreendotcom.com/), from the webcomic [Gunshow](https://gunshowcomic.com/648). © KC Green. The image appears here, beside redrawings of it, for comparison and commentary. fine-mark is not affiliated with or endorsed by the artist.

## Licence

The code, the prompts and the instruction files are under the [MIT licence](LICENSE). The licence does not cover the reference image or the drawings of it.
