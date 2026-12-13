// Validates with vgpu the WGSL of each text program that ./build_glsl.js
// generates from.
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEXT_SHADERS, shader_wgsl } from "./build_glsl.js";

const repository_root = fileURLToPath(new URL("../", import.meta.url));

const scratch = await mkdtemp(join(tmpdir(), "folly-text-shader-"));

try {
  for (const shader of TEXT_SHADERS) {
    const wgsl = await shader_wgsl(shader);
    const shader_path = join(scratch, `${shader.name}.wgsl`);
    await writeFile(shader_path, wgsl);
    const check = Bun.spawn(
      ["bunx", "vgpu", "check", shader_path, "--require-validation"],
      { cwd: repository_root, stdout: "pipe", stderr: "pipe" },
    );
    const [exit_code, stdout, stderr] = await Promise.all([
      check.exited,
      new Response(check.stdout).text(),
      new Response(check.stderr).text(),
    ]);
    if (exit_code !== 0) {
      throw new Error(
        `${shader.name}: ${stderr || stdout || "VGPU text shader validation failed."}`,
      );
    }
    console.log(`text shader ${shader.name} ok (${wgsl.length} chars)`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
