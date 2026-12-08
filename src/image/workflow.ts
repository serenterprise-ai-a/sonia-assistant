/**
 * The ComfyUI node graph of one render (CHO-1527) — the API form of `~/ai/comfy-t2i.py`
 * on sr-zh-1, node for node, with the pipeline file names coming from the config. Pure:
 * the graph is built, the caller submits it (`POST /prompt`).
 *
 * Two things the graph must NOT carry:
 *  - `control_after_generate` on the KSampler — the UI workflow has it, the API rejects
 *    it (the reference script pops it before posting);
 *  - GGUF loader nodes — the GGUF loader does not support the `qwen_image21`
 *    architecture, so the INT8 safetensors are the only option.
 *
 * `TextEncodeQwenImage21.resolution` stays 1024 for the non-square sizes: only the
 * latent (`EmptyLatentImage`) and `ModelSamplingFlux` take the real width/height.
 */

import type { Config } from "../config";

export type WorkflowArgs = {
  prompt: string;
  seed: number;
  width: number;
  height: number;
  /** The server-generated image id: SaveImage writes `sonia/<imageId>_….png`. */
  imageId: string;
};

export type WorkflowNode = { class_type: string; inputs: Record<string, unknown> };
export type Workflow = Record<string, WorkflowNode>;

/** The node graph, keyed by the same node ids the reference script uses. */
export function buildWorkflow(args: WorkflowArgs, cfg: Config): Workflow {
  const { prompt, seed, width, height, imageId } = args;
  return {
    "3": {
      class_type: "CLIPLoader",
      inputs: { clip_name: cfg.comfyClipModel, type: "qwen_image", device: "default" },
    },
    "4": {
      class_type: "VAELoader",
      inputs: { vae_name: cfg.comfyVaeModel },
    },
    "5": {
      class_type: "TextEncodeQwenImage21",
      inputs: {
        clip: ["3", 0],
        prompt,
        negative_prompt: "",
        resolution: 1024,
        images: {},
        vae: ["4", 0],
      },
    },
    "9": {
      class_type: "EmptyLatentImage",
      inputs: { width, height, batch_size: 1 },
    },
    "10": {
      class_type: "UNETLoader",
      inputs: { unet_name: cfg.comfyUnetModel, weight_dtype: "default" },
    },
    "11": {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: ["10", 0], lora_name: cfg.comfyLoraModel, strength_model: 1.0 },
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
        width,
        height,
      },
    },
    "14": {
      class_type: "KSampler",
      inputs: {
        model: ["13", 0],
        positive: ["5", 0],
        negative: ["5", 1],
        latent_image: ["9", 0],
        seed,
        steps: 8,
        cfg: 1.0,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1.0,
      },
    },
    "15": {
      class_type: "VAEDecode",
      inputs: { samples: ["14", 0], vae: ["4", 0] },
    },
    "16": {
      class_type: "SaveImage",
      inputs: { images: ["15", 0], filename_prefix: `sonia/${imageId}` },
    },
  };
}

// ── PNG inspection ──────────────────────────────────────────────────────────

/** The 8-byte PNG magic every file starts with. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/**
 * The pixel size of a PNG buffer, from the IHDR's big-endian u32 width/height (byte
 * offsets 16/20), or `null` when the bytes are not a PNG at all (bad signature, or too
 * short to carry an IHDR). This is the check that the renderer answered what was asked.
 */
export function pngSize(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
