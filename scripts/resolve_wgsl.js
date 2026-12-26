// Resolves the WGSL imports of one shader into one source.
// vgpu names an imported declaration after a hash of its module's path. The
// modules go in under their path from the repository root, so every checkout
// gives the same names and `glsl:check` can compare the text as it is.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveShader } from "@vgpu/wgsl/runtime";

const root = fileURLToPath(new URL("../", import.meta.url));
const STD = "node_modules/@vgpu/wgsl-std/src/";

const read_modules = async () => {
  const modules = {};

  for (const directory of ["src/", STD]) {
    const files = new Bun.Glob("**/*.wgsl").scan(join(root, directory));

    for await (const file of files) {
      const path = directory + file.replaceAll("\\", "/");
      modules[path] = await readFile(join(root, path), "utf8");
    }
  }

  return modules;
};

let modules;

// `path` is the path of the shader from the repository root. The imports of a
// shader that a JS module exports resolve from that JS module.
export const resolve_wgsl = async (path, source) => {
  modules ??= await read_modules();
  const { wgsl, diagnostics } = await resolveShader({
    entry: path,
    modules: { ...modules, [path]: source },
    packageMap: { "@vgpu/wgsl-std/": STD },
    validate: false,
  });
  const fault = diagnostics.find(({ severity }) => severity === "error");

  if (fault) throw new Error(`${path}: ${fault.message}`);

  return wgsl.replace(/^\/\/ vgsl-module:.*\n/gmu, "");
};
