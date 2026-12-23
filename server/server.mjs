// Shapeword as a local MCP server for Node 22 or newer: JSON-RPC over stdin and stdout, one message a line.
//
// The engine is shapeword-core.wasm, built from https://github.com/thenail/shapeword. It has no access to the
// computer: this file copies the files a tool call names into its memory, and writes out what it makes. Both stay
// inside one folder (see workFolder). Nothing here opens a network connection or starts another program.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "./engine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(HERE, "version.json"), "utf8"));
const instructions = fs.readFileSync(path.join(HERE, "instructions.txt"), "utf8");

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PREVIEW = ".preview.shapeword", PREVIEW_CAMERA = "__preview_camera";
const FILE = /\.(shapeword|glb|gltf|fbx|obj|stl|3mf|ply|png|jpe?g|hdr|gif)$/i;
const COMPANION = /\.(bin|mtl|png|jpe?g)$/i;  // what a .gltf, .obj or .fbx may name next to it
const MOST_BYTES = 1024 ** 3;
// Listed with their arguments; the others with a sentence, as tool_help has the rest (as in the desktop program).
const LISTED_WHOLE = new Set(["apply_scene", "get_scene_document", "run_tools", "tool_help", "capture_view"]);

const CAPTURE_VIEW = {
    name: "capture_view",
    description:
        "Draw a small, quick picture of the scene to check shapes, placement and colors. 'camera' looks through the scene's " +
        "active camera (or the one named in 'camera'); the other views look from that side and frame the whole scene, or only " +
        "the 'focus' objects. Front looks along +Y, right along -X, top looks down. Takes a few seconds.",
    inputSchema: {
        type: "object",
        properties: {
            view: { type: "string", enum: ["perspective", "front", "back", "left", "right", "top", "bottom", "camera"], description: "Default: camera if there is one, else perspective." },
            camera: { type: "string", description: "Look through this camera object (implies view \"camera\")." },
            focus: { type: "array", items: { type: "string" }, minItems: 1, description: "Names of objects to frame instead of the whole scene." },
            width: { type: "integer", minimum: 64, maximum: 1024, description: "Default 480." },
            height: { type: "integer", minimum: 64, maximum: 1024, description: "Default 360." },
            time: { type: "number", minimum: 0, description: "Seconds into the animation. Default: the scene's time." },
        },
        additionalProperties: false,
    },
    readOnly: true,
    destructive: false,
};
// Where the camera stands for each view, seen from what it looks at.
const DIRECTIONS = { perspective: [0.55, -0.7, 0.45], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0], top: [0, -0.001, 1], bottom: [0, -0.001, -1] };

class ToolError extends Error {}

// The one folder files are read from and written to: SHAPEWORD_FOLDER, the project, or Shapeword in the home folder.
// Some apps say in the environment which folder the project is, others when asked (MCP's roots).
const named = [process.env.SHAPEWORD_FOLDER, process.env.CLAUDE_PROJECT_DIR].find((f) => f && !f.includes("${"));

function workFolder(project) {
    let folder = path.resolve(named ?? project ?? process.cwd());
    const inside = (parent) => folder === parent || folder.startsWith(parent + path.sep);
    if (!named && !project && (folder === path.parse(folder).root || folder === os.homedir() || inside(path.dirname(HERE)))) folder = path.join(os.homedir(), "Shapeword");
    fs.mkdirSync(folder, { recursive: true });
    return fs.realpathSync(folder);
}

let root = null;  // settled at the first tool call
const engine = await createEngine();
const { files } = engine;
engine.addFont(fs.readFileSync(path.join(HERE, "DejaVuSans.ttf")));
const scene = engine.createScene();
let drawer = null;  // a second scene: draws views that need a camera of their own, so the user's gets none
let sceneFile = null;  // where the scene was last saved or opened, relative to root
let previewed = false;  // the engine takes the copy for the drawer for the scene's file
const inMemory = new Map();  // files copied into the engine: relative path -> "size mtime" on disk
const told = new Set();  // warnings about pictures already given

// --- files ---

// A path as given by the AI, as one relative to root with forward slashes.
function relative(text) {
    const full = path.resolve(root, text);
    const rel = path.relative(root, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new ToolError(`'${text}' is outside the folder Shapeword may use, ${root}. Give a path in it; copy a file there first to open it.`);
    }
    // A link in the folder must not lead out of it.
    let real = full;
    while (!fs.existsSync(real)) real = path.dirname(real);
    real = fs.realpathSync(real);
    if (real !== root && !real.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) throw new ToolError(`'${text}' leads outside ${root} through a link`);
    return rel.split(path.sep).join("/");
}

const stamp = (stat) => `${stat.size} ${stat.mtimeMs}`;

function copyIn(rel) {
    const full = path.join(root, rel);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {  // a scene saved as a folder
        if (/\.shapeword$/i.test(rel)) for (const name of fs.readdirSync(full)) copyIn(relative(path.join(full, name)));
        return;
    }
    if (!stat.isFile() || inMemory.get(rel) === stamp(stat)) return;
    if (stat.size > MOST_BYTES) throw new ToolError(`'${rel}' is larger than 1 GB`);
    files.write(rel, fs.readFileSync(full));
    inMemory.set(rel, stamp(stat));
}

// Makes the paths in a tool's arguments relative and copies the files they name into the engine.
function prepare(args, key = "") {
    if (Array.isArray(args)) return args.map((v) => prepare(v, key));
    if (args && typeof args === "object") return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, prepare(v, k)]));
    if (typeof args !== "string" || !(key === "path" || key === "image" || key.endsWith("_map")) || !FILE.test(args)) return args;
    const rel = relative(args);
    const folder = path.posix.dirname(rel), name = path.posix.basename(rel), onDisk = path.join(root, folder);
    files.makeFolder(folder);
    copyIn(rel);
    if (!fs.existsSync(onDisk)) return rel;
    // Frames of an animation ("walk_####.png") that are there already.
    if (/\.png$/i.test(name)) {
        const start = name.replace(/\.png$/i, "").replace(/#+.*$/, "");
        for (const other of fs.readdirSync(onDisk)) if (other.startsWith(start) && /\d+\.png$/i.test(other)) copyIn(path.posix.join(folder, other));
    }
    if (/\.(gltf|obj|fbx)$/i.test(name) && fs.existsSync(path.join(root, rel))) copyCompanions(folder, 2);
    return rel;
}

function copyCompanions(folder, depth) {
    for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const rel = path.posix.join(folder, entry.name);
        if (entry.isFile() && COMPANION.test(entry.name)) copyIn(rel);
        else if (entry.isDirectory() && depth > 1 && !entry.name.startsWith(".") && entry.name !== "node_modules") copyCompanions(rel, depth - 1);
    }
}

// Writes the files a tool made to disk, each complete or not at all.
function copyOut(before) {
    const written = [];
    for (const [rel, time] of files.list()) {
        if (rel === PREVIEW || before.get(rel) === time) continue;
        const full = path.join(root, relative(rel)), temporary = `${full}.saving`;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(temporary, files.read(rel));
        fs.renameSync(temporary, full);
        written.push(full);
        if (/\.(shapeword|json|bin)$/i.test(rel)) inMemory.set(rel, stamp(fs.statSync(full)));
        else {  // read again from disk if a later call needs it
            files.remove(rel);
            inMemory.delete(rel);
        }
    }
    return written;
}

// --- tools ---

function addWarnings(data, more) {
    const fresh = (more ?? []).filter((w) => !JSON.stringify(w).includes(PREVIEW_CAMERA) && !told.has(JSON.stringify(w)));
    for (const w of fresh) told.add(JSON.stringify(w));
    if (fresh.length) data.warnings = [...(data.warnings ?? []), ...fresh];
}

function captureView(given) {
    const args = given ?? {};
    for (const key of Object.keys(args)) if (!(key in CAPTURE_VIEW.inputSchema.properties)) throw new ToolError(`capture_view has no argument '${key}'; it takes ${Object.keys(CAPTURE_VIEW.inputSchema.properties).join(", ")}`);
    const objects = scene.execute("get_scene").data.objects ?? [];
    const hasCamera = objects.some((o) => o.kind === "camera");
    const view = args.camera ? "camera" : args.view ?? (hasCamera && !args.focus ? "camera" : "perspective");
    if (view !== "camera" && !DIRECTIONS[view]) throw new ToolError(`unknown view '${view}' (expected ${Object.keys(DIRECTIONS).join(", ")} or camera)`);
    const render = { width: args.width ?? 480, height: args.height ?? 360, samples: 4, bounces: 3, max_seconds: 8 };
    if (args.time !== undefined) render.time = args.time;
    let result;
    if (view === "camera") {
        if (args.focus) throw new ToolError("'focus' does not go with a camera's view");
        if (args.camera) render.camera = args.camera;
        result = scene.execute("render_image", render);
    } else {
        const solid = (o) => !["camera", "empty"].includes(o.kind) && !/light/.test(o.kind);
        const frames = args.focus ?? objects.filter(solid).map((o) => o.name);
        if (!frames.length) throw new ToolError("the scene has no objects to look at yet");
        drawPreview(view, frames);
        result = drawer.execute("render_image", { ...render, camera: PREVIEW_CAMERA });
    }
    if (!result.ok) return result;
    const data = { view: result.data.camera && view === "camera" ? `camera ${result.data.camera}` : view, width: render.width, height: render.height };
    addWarnings(data, result.data.warnings);
    return { ok: true, data, images: result.images };
}

// The scene, copied to the second one, with a camera there on the given side of the named objects.
function drawPreview(view, frames) {
    const saved = scene.execute("save_scene", { path: PREVIEW, overwrite: true });
    if (!saved.ok) throw new ToolError(saved.data.error);
    previewed = true;
    drawer ??= engine.createScene();
    const run = (name, args) => {
        const result = drawer.execute(name, args);
        if (!result.ok) throw new ToolError(result.data.error);
        return result.data;
    };
    try {
        run("open_scene", { path: PREVIEW });
    } finally {
        files.remove(PREVIEW);
    }
    const [x, y, z] = DIRECTIONS[view];
    run("apply_scene", { objects: { [PREVIEW_CAMERA]: { camera: { lens: 50, active: true }, location: [x * 10, y * 10, z * 10], frames } }, capture: false });
}

// save_scene without a path saves where the scene was saved last, which the engine forgets when a preview is drawn.
function savingWhere(args) {
    if (args.path === undefined && previewed) {
        if (!sceneFile) throw new ToolError("the scene has not been saved yet; give a 'path' such as \"scene.shapeword\"");
        return { ...args, path: sceneFile, overwrite: true };
    }
    return sceneFile && args.path === sceneFile ? { ...args, overwrite: true } : args;
}

function call(name, given) {
    if (name === "capture_view") return captureView(given);
    let args = prepare(given ?? {});
    // The desktop program's viewer takes the pictures; here they are drawn after the engine is done.
    let capture = null;
    if (name === "apply_scene") {
        if (args.capture !== undefined && typeof args.capture !== "boolean" && (args.capture === null || typeof args.capture !== "object")) throw new ToolError("'capture' must be true, false or an object of capture_view's arguments");
        if (args.capture !== false && !args.dry_run) capture = typeof args.capture === "object" ? args.capture : {};
        args = { ...args, capture: false };
    } else if (name === "run_tools" && Array.isArray(args.steps)) {
        const pictures = args.steps.filter((step) => step?.tool === "capture_view");
        if (pictures.length) capture = pictures.at(-1).arguments ?? {};
        const steps = args.steps.filter((step) => step?.tool !== "capture_view");
        if (capture && !steps.length) return captureView(capture);
        args = { ...args, steps: steps.map((step) => (step?.tool === "save_scene" ? { ...step, arguments: savingWhere(step.arguments ?? {}) } : step)) };
    } else if (name === "save_scene") {
        args = savingWhere(args);
    }
    if (name === "open_scene" || name === "clear_scene") told.clear();

    const before = new Map(files.list());
    const result = scene.execute(name, args);
    const written = copyOut(before);
    if (result.ok) {
        for (const step of name === "run_tools" ? args.steps : [{ tool: name, arguments: args }]) {
            if (step.tool !== "save_scene" && step.tool !== "open_scene") continue;
            sceneFile = step.arguments?.path ?? sceneFile;
            previewed = false;
        }
    }
    if (written.length) result.data.written = written;
    if (result.data.file?.endsWith?.(PREVIEW)) {
        if (sceneFile) result.data.file = sceneFile;
        else delete result.data.file;
    }
    if (result.ok && capture) {
        try {
            const picture = captureView(capture);
            if (!picture.ok) throw new ToolError(picture.data.error);
            result.data.picture = picture.data.view;
            if (picture.data.warnings) result.data.warnings = [...(result.data.warnings ?? []), ...picture.data.warnings];
            result.images = [...result.images, ...picture.images];
        } catch (error) {
            if (!(error instanceof ToolError)) throw error;
            result.data.picture = `none: ${error.message}`;  // what was changed stands
        }
    }
    if (!result.ok && !LISTED_WHOLE.has(name)) result.data.help = `tool_help {"tools": ["${name}"]} gives its arguments`;
    return result;
}

function firstSentence(text) {
    const first = text.split("\n")[0].split(". ")[0];
    return first.length <= 170 ? first : `${first.slice(0, first.lastIndexOf(" ", 169))}...`;
}

const commands = [...scene.commands(), CAPTURE_VIEW];
const WRITES_FILES = new Set(["render_image", "export_gltf", "export_mesh", "save_scene"]);
const tools = commands.map((c) => {
    const title = c.name.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase()), whole = LISTED_WHOLE.has(c.name);
    return {
        name: c.name,
        title,
        description: whole ? c.description : firstSentence(c.description),
        inputSchema: whole ? c.inputSchema : { type: "object" },
        annotations: { title, readOnlyHint: c.readOnly && !WRITES_FILES.has(c.name), destructiveHint: c.destructive || WRITES_FILES.has(c.name), openWorldHint: false },
    };
});
const names = new Set(tools.map((t) => t.name));

// Codex shows only the first 1000 characters of a description and of the instructions, repeats the latter with every tool,
// and leaves out the tools past 60,000 characters in all: with ours, everything after "mirror_object". It gets two
// sentences instead, and the rest as a topic of tool_help, whose results it shows whole.
const SHORT = 'Shapeword is a 3D modeling engine. Before anything else, call tool_help once with {"topics": ["start"]}: the guide to these tools.';
const toolsForCodex = tools.map((t) => {
    if (t.name !== "tool_help") return t;
    const inputSchema = structuredClone(t.inputSchema), items = inputSchema.properties.topics.items;
    if (items?.enum) items.enum = ["start", ...items.enum];
    return { ...t, inputSchema };
});

function guide(args) {
    const topics = args.topics.filter((topic) => topic !== "start");
    const more = topics.length || args.tools?.length ? call("tool_help", { ...args, topics: topics.length ? topics : undefined }) : { ok: true, data: {}, images: [] };
    return { ...more, data: { start: instructions, apply_scene: tools.find((t) => t.name === "apply_scene").description, ...more.data } };
}

// --- MCP ---

let asking = null;  // the time limit for the app's answer about its folders
let project;
let asksRoots = false;
let codex = false;
const held = [];  // tool calls that came before that answer

function askForProject() {
    send({ id: "roots", method: "roots/list" });
    asking = setTimeout(projectIs, 3000);
}

function projectIs(roots) {
    if (!asking) return;
    clearTimeout(asking);
    asking = null;
    for (const { uri } of Array.isArray(roots) ? roots : []) {
        try {
            const folder = fileURLToPath(uri);
            if (fs.statSync(folder).isDirectory()) {
                project = folder;
                break;
            }
        } catch { /* not a folder on this computer */ }
    }
    held.splice(0).forEach(respond);
}

// Codex has no roots, but names the folder it works in with every call, if asked to.
function codexFolder(params) {
    try {
        const folder = fileURLToPath(params._meta["codex/sandbox-state-meta"].sandboxCwd);
        return fs.statSync(folder).isDirectory() ? folder : undefined;
    } catch {
        return undefined;
    }
}

function answer(method, params) {
    switch (method) {
        case "initialize":
            codex = /^codex/i.test(params?.clientInfo?.name ?? "");
            return {
                protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
                capabilities: { tools: {}, ...(codex && { experimental: { "codex/sandbox-state-meta": {} } }) },
                serverInfo: { name: "shapeword", title: "Shapeword", version },
                instructions: codex ? SHORT : instructions,
            };
        case "ping":
            return {};
        case "tools/list":
            return { tools: codex ? toolsForCodex : tools };
        case "tools/call": {
            if (!names.has(params?.name)) throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
            let result;
            try {
                root ??= workFolder(project ?? (codex ? codexFolder(params) : undefined));
                const start = codex && params.name === "tool_help" && Array.isArray(params.arguments?.topics) && params.arguments.topics.includes("start");
                result = start ? guide(params.arguments) : call(params.name, params.arguments);
            } catch (error) {
                if (!(error instanceof ToolError)) console.error(error);
                result = { ok: false, data: { error: error.message }, images: [] };
            }
            // The engine knows its folder as /work.
            const text = JSON.stringify(result.data).replaceAll("/work/", "");
            return {
                content: [{ type: "text", text }, ...result.images.map((i) => ({ type: "image", data: Buffer.from(i.bytes).toString("base64"), mimeType: i.mimeType }))],
                isError: !result.ok,
            };
        }
        default:
            throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

function receive(line) {
    if (!line.trim()) return;
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        return send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (message === null || typeof message !== "object" || typeof message.method !== "string") {
        if (message?.id === "roots") projectIs(message.result?.roots);
        else if (message?.result === undefined && message?.error === undefined) send({ id: message?.id ?? null, error: { code: -32600, message: "Invalid request" } });
        return;
    }
    if (message.method === "initialize") asksRoots = !named && Boolean(message.params?.capabilities?.roots);
    if (message.method === "notifications/initialized" && asksRoots) askForProject();
    if (message.id === undefined) return;  // a notification: nothing to answer
    if (asking && message.method === "tools/call") held.push(message);
    else respond(message);
}

function respond(message) {
    try {
        send({ id: message.id, result: answer(message.method, message.params) });
    } catch (error) {
        send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } });
    }
}

let rest = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop();
    lines.forEach(receive);
});
process.stdin.on("end", () => receive(rest));
