// A gpu leg with the shape of vgpu and of ../../src/webgl2/, for
// create_gpu_backend. It keeps what the backend asks of it: each resize of the
// surface, each pass with the values of its draws, and each texture.
export function fake_leg() {
  const record = { surface: null, resizes: [], passes: [], textures: [], targets: [] };
  const api = {
    target(gpu, { size }) {
      const target = {
        size, color: {}, releases: 0,
        destroy() { this.releases++; },
      };
      record.targets.push(target);
      return target;
    },
    surface(gpu, canvas, { size }) {
      const surface = {
        size: [...size],
        resize(next) {
          record.resizes.push([...next]);
          surface.size = [...next];
        },
        dispose() {},
      };
      record.surface = surface;
      return surface;
    },
    draw() {
      const values = {};
      return {
        values,
        set(next) {
          Object.assign(values, next);
        },
        async compile() {},
        dispose() {},
      };
    },
    sampler: () => ({}),
    frame(gpu, body) {
      body({
        pass(options, encode) {
          const pass = { options, draws: [] };
          record.passes.push(pass);
          encode({
            target: options.target ?? options,
            draw({ values }) {
              pass.draws.push({
                frame: [...values.frame],
                rect: [...values.rect],
                clip: [...values.clip],
                awake: values.base?.[3] ?? values.amount?.[0],
                ...(values.amount && {
                  letters: [...values.letters], image: values.image, glyph: values.glyph,
                }),
              });
            },
          });
        },
      });
    },
  };
  const gpu = {
    device: {
      createTexture(descriptor) {
        record.textures.push(descriptor);
        return { descriptor, gpu: {}, dispose() {} };
      },
    },
    gpu: { queue: { copyExternalImageToTexture() {} } },
    onError: () => () => {},
    async settled() {},
    dispose() {},
  };
  return { opened: { kind: "webgl2", api, gpu }, record };
}
