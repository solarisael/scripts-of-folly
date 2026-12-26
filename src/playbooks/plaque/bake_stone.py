"""Bakes the marble of the plaque to one picture.

    blender -b --factory-startup --python-exit-code 1 -P src/playbooks/plaque/bake_stone.py

Red is how dark the vein is, green how much warm ore runs beside it, and blue is
the height of the worn polish: white is high. The shader reads it at one texel
per CSS pixel and mirrors it, so the picture needs no seamless edge.
"""
from pathlib import Path

import bpy
import numpy as np

SIZE = 1024
SEED = 4.7
TARGET = Path(__file__).with_name("stone.webp")

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 16
scene.cycles.use_denoising = False
scene.render.resolution_x = scene.render.resolution_y = SIZE
scene.view_settings.view_transform = "Raw"

bpy.ops.mesh.primitive_plane_add(size=2)
plane = bpy.context.object
camera_data = bpy.data.cameras.new("camera")
camera_data.type = "ORTHO"
camera_data.ortho_scale = 2
camera = bpy.data.objects.new("camera", camera_data)
camera.location.z = 2
scene.collection.objects.link(camera)
scene.camera = camera

material = bpy.data.materials.new("height")
material.use_nodes = True
plane.data.materials.append(material)
nodes, links = material.node_tree.nodes, material.node_tree.links
nodes.clear()

place = nodes.new("ShaderNodeTexCoord").outputs["Object"]


def noise(scale, detail, rough, vector=place, w=SEED):
    node = nodes.new("ShaderNodeTexNoise")
    node.noise_dimensions = "4D"
    node.inputs["Scale"].default_value = scale
    node.inputs["Detail"].default_value = detail
    node.inputs["Roughness"].default_value = rough
    node.inputs["W"].default_value = w
    links.new(vector, node.inputs["Vector"])
    return node


def math(operation, a, b=None, c=None, clamp=False):
    node = nodes.new("ShaderNodeMath")
    node.operation = operation
    node.use_clamp = clamp
    for index, value in enumerate((a, b, c)):
        if value is None:
            continue
        if isinstance(value, (int, float)):
            node.inputs[index].default_value = value
        else:
            links.new(value, node.inputs[index])
    return node.outputs[0]


def ramp(value, low, high):
    node = nodes.new("ShaderNodeMapRange")
    node.interpolation_type = "SMOOTHSTEP"
    links.new(value, node.inputs["Value"])
    node.inputs["From Min"].default_value = low
    node.inputs["From Max"].default_value = high
    return node.outputs["Result"]


def turned(angle, stretch):
    node = nodes.new("ShaderNodeMapping")
    node.inputs["Rotation"].default_value = (0, 0, angle)
    node.inputs["Scale"].default_value = (1, stretch, 1)
    links.new(place, node.inputs["Vector"])
    return node.outputs[0]


def bent(vector, scale, detail, amount, w):
    node = nodes.new("ShaderNodeVectorMath")
    node.operation = "MULTIPLY_ADD"
    links.new(noise(scale, detail, 0.55, vector, w).outputs["Color"], node.inputs[0])
    node.inputs[1].default_value = (amount,) * 3
    links.new(vector, node.inputs[2])
    return node.outputs[0]


def vein(vector, scale, width, w):
    """A thin line where a slow noise crosses its middle."""
    middle = math("SUBTRACT", noise(scale, 5, 0.46, vector, w).outputs["Fac"], 0.5)
    return math("SUBTRACT", 1.0, ramp(math("ABSOLUTE", middle), 0.0, width))


# Pressure ran one way through the bed, so the veins lean together. Each finer
# set bends more than the one before it.
bed = bent(turned(0.62, 1.9), 1.3, 6, 0.55, SEED)
shattered = bent(turned(0.86, 1.5), 2.6, 7, 0.5, SEED + 2)
where = noise(1.5, 3, 0.5, place, SEED + 4).outputs["Fac"]

river = math("MULTIPLY", vein(bed, 0.85, 0.022, SEED + 11), ramp(where, 0.36, 0.56))
shore = math("MULTIPLY", vein(bed, 0.85, 0.12, SEED + 11), ramp(where, 0.3, 0.6))
branch = math("MULTIPLY", vein(shattered, 1.7, 0.014, SEED + 13), ramp(where, 0.44, 0.62))
hair = math("MULTIPLY", vein(shattered, 3.6, 0.011, SEED + 17), ramp(where, 0.5, 0.66))
cloud = ramp(noise(1.1, 5, 0.55, bed, SEED + 19).outputs["Fac"], 0.42, 0.72)

dark = math("MULTIPLY", river, 0.72)
dark = math("MULTIPLY_ADD", shore, 0.12, dark)
dark = math("MULTIPLY_ADD", branch, 0.5, dark)
dark = math("MULTIPLY_ADD", hair, 0.3, dark)
dark = math("MULTIPLY_ADD", cloud, 0.13, dark, clamp=True)

# Ore stains one bank of the large veins and never both.
ore = math("MULTIPLY", shore, ramp(noise(2.3, 4, 0.6, bed, SEED + 23).outputs["Fac"], 0.48, 0.62))

# The polish is flat here. The shader adds the slow wear, because eight bits
# would turn it into steps. An old crack follows a vein.
crack = math("MULTIPLY", vein(bed, 0.85, 0.004, SEED + 11), ramp(where, 0.5, 0.6))
height = math("MULTIPLY_ADD", crack, -0.4, 0.9, clamp=True)

join = nodes.new("ShaderNodeCombineColor")
for index, value in enumerate((dark, ore, height)):
    links.new(value, join.inputs[index])
emission = nodes.new("ShaderNodeEmission")
links.new(join.outputs[0], emission.inputs["Color"])
output = nodes.new("ShaderNodeOutputMaterial")
links.new(emission.outputs[0], output.inputs["Surface"])

raw = Path(bpy.app.tempdir) / "stone.exr"
scene.render.image_settings.file_format = "OPEN_EXR"
scene.render.image_settings.color_depth = "32"
scene.render.filepath = str(raw)
bpy.ops.render.render(write_still=True)

image = bpy.data.images.load(str(raw))
pixels = np.empty(SIZE * SIZE * 4, dtype=np.float32)
image.pixels.foreach_get(pixels)
marble = np.clip(pixels.reshape(-1, 4), 0, 1).astype(np.float32)
marble[:, 3] = 1

final = bpy.data.images.new("plaque", SIZE, SIZE)
final.colorspace_settings.name = "Non-Color"
final.pixels.foreach_set(marble.ravel())
TARGET.parent.mkdir(parents=True, exist_ok=True)
scene.render.image_settings.file_format = "WEBP"
scene.render.image_settings.quality = 92
final.filepath_raw = str(TARGET.resolve())
final.file_format = "WEBP"
final.save(quality=92)
print("plaque stone", TARGET, TARGET.stat().st_size, "bytes")
