// The Shapeword engine for server.mjs: the WebAssembly module, its files (kept in memory) and its scenes.

import createCore from "./shapeword-core.mjs";

const FOLDER = "/work", FONTS = "/usr/share/fonts";

export async function createEngine() {
    // Standard output carries MCP messages only.
    const core = await createCore({ print: (text) => console.error(text), printErr: (text) => console.error(text) });
    const { FS } = core;
    FS.mkdirTree(FOLDER);
    FS.mkdirTree(FONTS);
    FS.chdir(FOLDER);

    // A scene of its own, with its own undo steps. { ok, data, images: [{ mimeType, bytes }] }
    const createScene = () => {
        const session = new core.Session(FOLDER);
        return {
            commands: () => JSON.parse(session.commands()),
            execute(name, args = {}) {
                const { ok, data, images } = session.execute(name, JSON.stringify(args));
                return { ok, data: JSON.parse(data), images };
            },
        };
    };

    // Paths are relative to FOLDER.
    const files = {
        makeFolder: (path) => FS.mkdirTree(`${FOLDER}/${path}`),
        write(path, data) {
            FS.mkdirTree(`${FOLDER}/${path}`.replace(/\/[^/]*$/, ""));
            FS.writeFile(`${FOLDER}/${path}`, data);
        },
        read: (path) => FS.readFile(`${FOLDER}/${path}`),
        remove: (path) => FS.unlink(`${FOLDER}/${path}`),
        // [path, "size time"] of every file
        list(folder = "") {
            return FS.readdir(`${FOLDER}/${folder}`).filter((name) => name !== "." && name !== "..").flatMap((name) => {
                const path = folder ? `${folder}/${name}` : name, stat = FS.stat(`${FOLDER}/${path}`);
                return FS.isDir(stat.mode) ? files.list(path) : [[path, `${stat.size} ${stat.mtime.getTime()}`]];
            });
        },
    };

    return {
        createScene,
        files,
        addFont(data) {
            FS.writeFile(`${FONTS}/font.ttf`, data);
            core.rescanFonts();
        },
    };
}
