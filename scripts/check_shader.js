// Validates with vgpu, on a WebGPU device, the WGSL that ./build_glsl.js
// generates from.
//   bun scripts/check_shader.js text      each text program
//   bun scripts/check_shader.js terminal  the terminal
//   bun scripts/check_shader.js playbooks each playbook
//   bun scripts/check_shader.js atlas     instanced nodes and edges
//   bun scripts/check_shader.js burn      paper burn
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATLAS_SHADER, BURN_SHADER, OPTICS_SHADERS, PLAYBOOK_SHADERS, TERMINAL_SHADER, TEXT_SHADERS, VISION_SHADER, shader_wgsl } from "./build_glsl.js";

const shaders = {
  text: TEXT_SHADERS, terminal: [TERMINAL_SHADER], playbooks: PLAYBOOK_SHADERS,
  atlas: [ATLAS_SHADER], burn: [BURN_SHADER], optics: OPTICS_SHADERS, vision: [VISION_SHADER],
}[process.argv[2]];

if (!shaders) throw new Error("Usage: bun scripts/check_shader.js text|terminal|playbooks|atlas|burn|optics|vision");

const repository_root = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "folly-shader-"));
try {
  for (const shader of shaders) {
    const name = shader.key ?? shader.name;
    const wgsl = await shader_wgsl(shader);
    const shader_path = join(scratch, `${name}.wgsl`);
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
        `${name}: ${stderr || stdout || "VGPU shader validation failed."}`,
      );
    }
    console.log(`shader ${name} ok (${wgsl.length} chars)`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
