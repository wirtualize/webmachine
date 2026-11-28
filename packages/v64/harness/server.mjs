// Server for the v64 SDK browser harness and Playwright proof.
//
// It reuses experiments/v64/server.mjs: that server already serves the pinned
// v64 build, BIOS and the Alpine ISO with HTTP Range support and records range
// statistics. This wrapper only points it at the package's harness page and at
// the built SDK modules in packages/v64/dist.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { start_server } from "../../../experiments/v64/server.mjs";

export const HARNESS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DIST_DIR = path.resolve(HARNESS_DIR, "../dist");

export async function startV64HarnessServer({ port = 0, host = "127.0.0.1" } = {})
{
    const index = path.join(DIST_DIR, "index.js");
    if(!fs.existsSync(index))
    {
        throw new Error(`missing ${index}: run \`pnpm build\` before the v64 proof`);
    }
    return start_server({ port, host, harnessDir: HARNESS_DIR, sdkDir: DIST_DIR });
}

if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    const running = await startV64HarnessServer({ port: Number(process.env.PORT || 0) });
    console.log(`v64 SDK harness: ${running.url}/`);
    console.log(`ISO: ${running.artifacts.iso.name} (${running.artifacts.iso.size} bytes, sha256 ${running.artifacts.iso.sha256})`);
    console.log("call window.startV64() from the console, or load /?boot=0");
}
