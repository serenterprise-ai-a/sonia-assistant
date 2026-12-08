/**
 * `buildWorkflow` + `pngSize` (CHO-1527): the ComfyUI graph must equal the tested
 * reference workflow `~/ai/comfy-t2i.py` on sr-zh-1 node for node, with the pipeline
 * file names from the config and the requested width/height only where they belong
 * (latent + ModelSamplingFlux — TextEncode's `resolution` stays 1024). `pngSize` is the
 * verification that what came back is a PNG of exactly the requested size.
 */
import { describe, expect, test } from "bun:test";
import { Config } from "../../src/config";
import { buildWorkflow, pngSize, type Workflow } from "../../src/image/workflow";

const cfg = new Config();

const ARGS = {
  prompt: "a red fox in snow",
  seed: 1234567,
  width: 1024,
  height: 1536,
  imageId: "img-20261208-090503-abcdef",
};

/** The reference graph, verbatim (the KSampler's `control_after_generate` is popped by
 *  the reference script before posting — the API rejects it, so it must not be here). */
function reference(): Workflow {
  return {
    "3": {
      class_type: "CLIPLoader",
      inputs: {
        clip_name: "qwen3vl_8b_int8_convrot.safetensors",
        type: "qwen_image",
        device: "default",
      },
    },
    "4": { class_type: "VAELoader", inputs: { vae_name: "qwen_image_2.1_vae_bf16.safetensors" } },
    "5": {
      class_type: "TextEncodeQwenImage21",
      inputs: {
        clip: ["3", 0],
        prompt: "a red fox in snow",
        negative_prompt: "",
        resolution: 1024,
        images: {},
        vae: ["4", 0],
      },
    },
    "9": { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1536, batch_size: 1 } },
    "10": {
      class_type: "UNETLoader",
      inputs: {
        unet_name: "qwen-image-2.1-step90000-INT8-ConvRot-comfy.safetensors",
        weight_dtype: "default",
      },
    },
    "11": {
      class_type: "LoraLoaderModelOnly",
      inputs: {
        model: ["10", 0],
        lora_name: "chatrlabs-omni-turbo-8step-fp32.safetensors",
        strength_model: 1.0,
      },
    },
    "12": {
      class_type: "QwenImage21Cache",
      inputs: { model: ["11", 0], device: "auto", dtype: "default" },
    },
    "13": {
      class_type: "ModelSamplingFlux",
      inputs: {
        model: ["12", 0],
        max_shift: 0.6935483870967742,
        base_shift: 0.5,
        width: 1024,
        height: 1536,
      },
    },
    "14": {
      class_type: "KSampler",
      inputs: {
        model: ["13", 0],
        positive: ["5", 0],
        negative: ["5", 1],
        latent_image: ["9", 0],
        seed: 1234567,
        steps: 8,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1.0,
      },
    },
    "15": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: ["4", 0] } },
    "16": {
      class_type: "SaveImage",
      inputs: { images: ["15", 0], filename_prefix: "sonia/img-20261208-090503-abcdef" },
    },
  };
}

describe("buildWorkflow", () => {
  test("node-for-node equal to the reference graph", () => {
    const w = buildWorkflow(ARGS, cfg);
    expect(w).toEqual(reference());
  });

  test("the pipeline file names come from the config", () => {
    const custom = new Config();
    custom.comfyClipModel = "clip-x.safetensors";
    custom.comfyVaeModel = "vae-x.safetensors";
    custom.comfyUnetModel = "unet-x.safetensors";
    custom.comfyLoraModel = "lora-x.safetensors";
    const w = buildWorkflow(ARGS, custom);
    expect(w["3"]!.inputs.clip_name).toBe("clip-x.safetensors");
    expect(w["4"]!.inputs.vae_name).toBe("vae-x.safetensors");
    expect(w["10"]!.inputs.unet_name).toBe("unet-x.safetensors");
    expect(w["11"]!.inputs.lora_name).toBe("lora-x.safetensors");
  });

  test("width/height land in the latent and ModelSamplingFlux only; resolution stays 1024", () => {
    const w = buildWorkflow({ ...ARGS, width: 1536, height: 1024 }, cfg);
    expect(w["9"]!.inputs).toMatchObject({ width: 1536, height: 1024 });
    expect(w["13"]!.inputs).toMatchObject({ width: 1536, height: 1024 });
    expect(w["5"]!.inputs.resolution).toBe(1024);
  });

  test("no node carries control_after_generate (the API rejects it)", () => {
    const w = buildWorkflow(ARGS, cfg);
    for (const [id, node] of Object.entries(w)) {
      expect(Object.keys(node.inputs), `node ${id}`).not.toContain("control_after_generate");
    }
  });

  test("the seed and the SaveImage prefix carry the request through", () => {
    const w = buildWorkflow(ARGS, cfg);
    expect(w["14"]!.inputs.seed).toBe(1234567);
    expect(w["16"]!.inputs.filename_prefix).toBe("sonia/img-20261208-090503-abcdef");
  });
});

describe("pngSize", () => {
  function pngBytes(width: number, height: number): Uint8Array {
    const buf = new Uint8Array(33);
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(buf.buffer);
    view.setUint32(12, 13); // IHDR length
    buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
    view.setUint32(16, width);
    view.setUint32(20, height);
    return buf;
  }

  test("reads the IHDR width/height of a PNG", () => {
    expect(pngSize(pngBytes(1024, 1024))).toEqual({ width: 1024, height: 1024 });
    expect(pngSize(pngBytes(1024, 1536))).toEqual({ width: 1024, height: 1536 });
    expect(pngSize(pngBytes(1536, 1024))).toEqual({ width: 1536, height: 1024 });
  });

  test("a bad signature is not a PNG", () => {
    const buf = pngBytes(1024, 1024);
    buf[0] = 0x00;
    expect(pngSize(buf)).toBeNull();
    expect(pngSize(new TextEncoder().encode('<?xml version="1.0"?><svg></svg>'))).toBeNull();
  });

  test("a buffer too short for the IHDR is not a PNG", () => {
    expect(pngSize(new Uint8Array(0))).toBeNull();
    expect(pngSize(pngBytes(1, 1).slice(0, 20))).toBeNull();
  });

  test("a subarray view is read at its own offset", () => {
    const padded = new Uint8Array(64 + 33);
    padded.set(pngBytes(640, 480), 64);
    expect(pngSize(padded.subarray(64))).toEqual({ width: 640, height: 480 });
  });
});
