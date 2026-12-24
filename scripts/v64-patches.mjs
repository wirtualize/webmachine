// The committed v64 patch set (patches/v64/) and how it is applied to the
// pinned checkout. Used by fetch-v64.mjs, prepare-v64-demo.mjs and the tests.
//
// Detection is by content, not by markers: the tree git would get from
// "pin + patches" is computed in a scratch index and compared with the tree of
// the files actually on disk. A dirty, differently patched or half-patched
// checkout therefore cannot be mistaken for the wanted one. Git-ignored files
// (build outputs, the Closure jar, node_modules) are not part of either tree.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const PATCHES_DIR = path.join(ROOT, "patches/v64");

/**
 * The series in application order: patches/v64/*.patch by name, then (only
 * with diagnostics) patches/v64/diagnostics/*.patch.
 */
export function loadPatchSet({ diagnostics = false, dir = PATCHES_DIR } = {})
{
    const groups = diagnostics ? ["", "diagnostics"] : [""];
    return groups.flatMap(group =>
        fs.readdirSync(path.join(dir, group))
            .filter(name => name.endsWith(".patch"))
            .sort()
            .map(name => {
                const file = path.join(dir, group, name);
                return {
                    name: path.posix.join(group, name),
                    path: file,
                    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
                };
            }));
}

/** The provenance form recorded in build metadata and manifests. */
export function patchRecords(patches)
{
    return patches.map(({ name, sha256 }) => ({ name, sha256 }));
}

export function samePatches(a, b)
{
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
        a.every((patch, i) => patch.name === b[i].name && patch.sha256 === b[i].sha256);
}

function git(checkout, args, env = {})
{
    const result = spawnSync("git", ["-C", checkout, "-c", "core.autocrlf=false", "-c", "core.excludesFile=/dev/null", ...args], {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, ...env },
    });
    if(result.error) throw result.error;
    if(result.status !== 0) throw new Error(`git ${args.join(" ")} failed (${result.status})\n${result.stderr}`);
    return result.stdout;
}

/** Run `body` with a throwaway index holding `commit`; the real index is not touched. */
function with_index(checkout, commit, body)
{
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "wm-v64-index-"));
    const env = { GIT_INDEX_FILE: path.join(directory, "index") };
    try
    {
        git(checkout, ["read-tree", commit], env);
        return body(args => git(checkout, args, env));
    }
    finally
    {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

/** The tree of `commit` with the series applied. Throws if a patch does not apply. */
export function expectedTree(checkout, commit, patches)
{
    return with_index(checkout, commit, run => {
        for(const patch of patches)
        {
            try
            {
                run(["apply", "--cached", "--whitespace=nowarn", path.resolve(patch.path)]);
            }
            catch(error)
            {
                throw new Error(`v64 patch ${patch.name} does not apply to ${commit}; ` +
                    `fix or drop it (docs/decisions/0014-v64-patch-set.md)\n${error.message}`);
            }
        }
        return run(["write-tree"]).trim();
    });
}

/** The tree of the files on disk, and their diff against `commit`. */
function working_tree(checkout, commit)
{
    return with_index(checkout, commit, run => {
        run(["add", "-A"]);
        return { tree: run(["write-tree"]).trim(), diff: () => run(["diff", "--cached", "--binary", commit]) };
    });
}

/**
 * Make the checkout (already at `commit`) hold exactly commit + patches.
 * Anything else found there is discarded; changes this script did not make
 * (`known_tree` is what it applied last time) are saved to `backup_dir` first.
 *
 * Returns the resulting tree and whether any source file had to be rewritten.
 */
export function syncCheckout({ checkout, commit, patches, known_tree, backup_dir, log = () => {} })
{
    const head = git(checkout, ["rev-parse", "HEAD"]).trim();
    if(head !== commit) throw new Error(`v64 checkout is at ${head}, not the pin ${commit}`);
    const wanted = expectedTree(checkout, commit, patches);
    const found = working_tree(checkout, commit);
    if(found.tree === wanted) return { tree: wanted, changed: false };

    const pristine = git(checkout, ["rev-parse", `${commit}^{tree}`]).trim();
    if(found.tree !== pristine && found.tree !== known_tree)
    {
        fs.mkdirSync(backup_dir, { recursive: true });
        const backup = path.join(backup_dir, `discarded-${found.tree.slice(0, 12)}.patch`);
        fs.writeFileSync(backup, found.diff());
        log(`v64: the checkout has changes that are not the wanted patch set; saved to ${backup}`);
    }
    log(`v64: restoring the pin and applying ${patches.length} patch(es): ${patches.map(patch => patch.name).join(", ") || "none"}`);
    git(checkout, ["reset", "-q", "--hard", commit]);
    git(checkout, ["clean", "-q", "-f", "-d"]);
    for(const patch of patches)
    {
        git(checkout, ["apply", "--whitespace=nowarn", path.resolve(patch.path)]);
    }
    const result = working_tree(checkout, commit).tree;
    if(result !== wanted) throw new Error(`v64 checkout tree is ${result} after patching, expected ${wanted}`);
    return { tree: wanted, changed: true };
}
