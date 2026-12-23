# Shapeword

Describe a 3D scene and your AI builds it: models, materials, lights, cameras and animation, then a path-traced
picture. Scenes stay editable, so "make the table longer" or "warmer light" changes what is there.

![The Shapeword icon](icon.png)

## Try it

- *Build a breakfast table by a window: a coffee cup, a stack of pancakes and a vase of flowers in the morning sun. Build it piece by piece so I can watch it come together, then render it.*
- *Load `planter.stl`, show it in terracotta, white and sage green, and save a picture of each.*
- *Make a low-poly island with pine trees at sunset and export it as a .glb for my game.*

Pictures, scenes and models are saved in the folder you are working in.

## Install

Claude Code:

```
/plugin install shapeword --marketplace thenail/shapeword-plugin
```

Codex CLI:

```
codex plugin marketplace add thenail/shapeword-plugin
codex plugin add shapeword@shapeword
```

Antigravity CLI:

```
agy plugin install https://github.com/thenail/shapeword-plugin
```

Gemini CLI:

```
gemini extensions install https://github.com/thenail/shapeword-plugin
```

## What it needs

[Node.js](https://nodejs.org) 22 or newer, on Windows, macOS or Linux. Nothing else: no account, no API key and no
other packages.

It is a local MCP server, so it works in apps that can run one on your computer, such as Claude Code, Cowork, Codex
and Antigravity. It does not work in Claude's web or mobile chat.

## What it runs, reads and sends

- **Runs** one program: `node server/server.mjs`. That file and `server/engine.mjs` are plain JavaScript you can read.
  They load the engine, `server/shapeword-core.wasm` with its loader `server/shapeword-core.mjs`, compiled with Emscripten from
  [the C++ source](https://github.com/thenail/shapeword). The engine has no access of its own to your files, the network
  or other programs.
- **Reads and writes** files in one folder only: your project, or `Shapeword` in your home folder when there is no
  project. Set the environment variable `SHAPEWORD_FOLDER` for another one. Existing files are not replaced unless the
  tool call asks for it.
- **Sends** nothing: it makes no network connections, and has no telemetry, accounts or ads. What you ask, and the
  results, go to the AI app you use, under that app's own privacy policy. See
  [Privacy](https://github.com/thenail/shapeword/blob/main/PRIVACY.md).

## The desktop version

Rendering here uses one processor core. The free [desktop version](https://shapeword.app) has a window to watch the
scene in, renders on all cores or the graphics card, and saves .mp4 videos.

## License

MIT, see `LICENSE`. The licenses of the libraries inside the engine are in `THIRD_PARTY_NOTICES.md`.
Shapeword is an independent project, not made or endorsed by the makers of the AI apps it works with.

Questions and problems: https://github.com/thenail/shapeword/issues
