import type { FilterNode, FilterType } from '../types';
import { getAIModelConfig } from './AIModelConfigs';
import { runAIInference } from './AIModelManager';
import type { AIModelConfig } from './AIModelConfigs';
import type { BitmapSource } from '../../contexts/layer-types';

export interface AIFilterOptions {
  modelId: string;
  inputBitmap: BitmapSource;
  parameters: Record<string, unknown>;
  onProgress?: (stage: string, progress: number) => void;
}

export interface AIFilterResult {
  outputBitmap: BitmapSource;
  maskBitmap?: BitmapSource;
  stats: {
    inferenceTimeMs: number;
    modelId: string;
  };
}

async function bitmapToTensor(
  bitmap: BitmapSource,
  config: AIModelConfig
): Promise<{ data: Float32Array; shape: number[] }> {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bitmap as any, 0, 0);

  const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  const { data } = imageData;

  const [batch, channels, targetH, targetW] = config.inputShape;
  const inputH = targetH || bitmap.height;
  const inputW = targetW || bitmap.width;

  let resizedCanvas: OffscreenCanvas;
  let resizedData: Uint8ClampedArray;

  if (inputH !== bitmap.height || inputW !== bitmap.width) {
    resizedCanvas = new OffscreenCanvas(inputW, inputH);
    const rctx = resizedCanvas.getContext('2d')!;
    rctx.drawImage(bitmap as any, 0, 0, inputW, inputH);
    resizedData = rctx.getImageData(0, 0, inputW, inputH).data;
  } else {
    resizedData = data;
  }

  const tensorData = new Float32Array(channels * inputH * inputW);
  const mean = config.mean || [0, 0, 0];
  const std = config.std || [1, 1, 1];

  if (config.preprocessing === 'imagenet' || config.preprocessing === 'standard') {
    for (let y = 0; y < inputH; y++) {
      for (let x = 0; x < inputW; x++) {
        const idx = (y * inputW + x) * 4;
        for (let c = 0; c < channels; c++) {
          const pixelValue = resizedData[idx + c] / 255.0;
          tensorData[c * inputH * inputW + y * inputW + x] = (pixelValue - mean[c]) / std[c];
        }
      }
    }
  } else {
    for (let y = 0; y < inputH; y++) {
      for (let x = 0; x < inputW; x++) {
        const idx = (y * inputW + x) * 4;
        for (let c = 0; c < channels; c++) {
          tensorData[c * inputH * inputW + y * inputW + x] = resizedData[idx + c] / 255.0;
        }
      }
    }
  }

  const shape = [batch, channels, inputH, inputW];
  return { data: tensorData, shape };
}

async function tensorToBitmap(
  tensorData: Float32Array,
  outputShape: number[],
  originalWidth: number,
  originalHeight: number,
  config: AIModelConfig
): Promise<BitmapSource> {
  const [_batch, channels, outputH, outputW] = outputShape;

  const canvas = new OffscreenCanvas(outputW, outputH);
  const ctx = canvas.getContext('2d')!;
  const imageData = ctx.createImageData(outputW, outputH);
  const { data } = imageData;

  const mean = config.mean || [0, 0, 0];
  const std = config.std || [1, 1, 1];

  if (config.preprocessing === 'imagenet' || config.preprocessing === 'standard') {
    for (let y = 0; y < outputH; y++) {
      for (let x = 0; x < outputW; x++) {
        const idx = (y * outputW + x) * 4;
        for (let c = 0; c < Math.min(channels, 3); c++) {
          const tensorIdx = c * outputH * outputW + y * outputW + x;
          let value = tensorData[tensorIdx] * std[c] + mean[c];
          value = Math.max(0, Math.min(1, value));
          data[idx + c] = Math.round(value * 255);
        }
        data[idx + 3] =
          channels > 3
            ? Math.round(Math.max(0, Math.min(1, tensorData[3 * outputH * outputW + y * outputW + x])) * 255)
            : 255;
      }
    }
  } else {
    for (let y = 0; y < outputH; y++) {
      for (let x = 0; x < outputW; x++) {
        const idx = (y * outputW + x) * 4;
        for (let c = 0; c < Math.min(channels, 3); c++) {
          const tensorIdx = c * outputH * outputW + y * outputW + x;
          let value = tensorData[tensorIdx];
          value = Math.max(0, Math.min(1, value));
          data[idx + c] = Math.round(value * 255);
        }
        data[idx + 3] =
          channels > 3
            ? Math.round(Math.max(0, Math.min(1, tensorData[3 * outputH * outputW + y * outputW + x])) * 255)
            : 255;
      }
    }
  }

  ctx.putImageData(imageData, 0, 0);

  if (outputW !== originalWidth || outputH !== originalHeight) {
    const finalCanvas = new OffscreenCanvas(originalWidth, originalHeight);
    const fctx = finalCanvas.getContext('2d')!;
    fctx.drawImage(canvas, 0, 0, originalWidth, originalHeight);
    return finalCanvas.transferToImageBitmap();
  }

  return canvas.transferToImageBitmap();
}

export async function runSegmentationFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown segmentation model: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);

  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running segmentation', 0.3);

  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);

  const outputShape = config.outputShape;
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  let maskBitmap: BitmapSource | undefined;
  if (options.parameters.outputMask !== false) {
    maskBitmap = outputBitmap;
  }

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    maskBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

export async function runSuperResolutionFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown super-resolution model: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);

  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running super-resolution', 0.3);

  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);

  const scale = parseInt(options.parameters.scale as string) || 4;
  const outputW = options.inputBitmap.width * scale;
  const outputH = options.inputBitmap.height * scale;

  const outputBitmap = await tensorToBitmap(outputTensor, [1, 3, outputH, outputW], outputW, outputH, config);

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

export async function runDenoiseFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown denoise model: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);

  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running denoise', 0.3);

  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);

  const outputBitmap = await tensorToBitmap(
    outputTensor,
    config.outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

export async function runColorizeFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown colorize model: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);

  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running colorization', 0.3);

  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);

  const outputBitmap = await tensorToBitmap(
    outputTensor,
    config.outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

export async function runInpaintFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown inpaint model: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);

  const sourceBitmap = options.inputBitmap;
  const maskBitmap = options.parameters.mask as BitmapSource;

  if (!maskBitmap) throw new Error('Inpaint requires a mask');

  const { data: inputTensor, shape } = await bitmapToTensor(sourceBitmap, config);
  const { data: maskTensor } = await bitmapToTensor(maskBitmap, {
    ...config,
    inputShape: [1, 1, shape[2], shape[3]],
    mean: [0.5],
    std: [0.5],
  });

  const combinedInput = new Float32Array(inputTensor.length + maskTensor.length);
  combinedInput.set(inputTensor);
  combinedInput.set(maskTensor, inputTensor.length);

  options.onProgress?.('Running inpainting', 0.3);

  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, combinedInput, [...shape]);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);

  const outputBitmap = await tensorToBitmap(
    outputTensor,
    config.outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

export async function runAIFilter(
  node: FilterNode,
  sourceBitmap: BitmapSource,
  onProgress?: (stage: string, progress: number) => void
): Promise<AIFilterResult> {
  const modelId = node.params.model?.value as string;
  const filterType = node.type as FilterType;

  const options: AIFilterOptions = {
    modelId,
    inputBitmap: sourceBitmap,
    parameters: Object.fromEntries(Object.entries(node.params).map(([k, v]) => [k, v.value])),
    onProgress,
  };

  switch (filterType) {
    case 'ai.segmentation':
      return runSegmentationFilter(options);
    case 'ai.super-resolution':
      return runSuperResolutionFilter(options);
    case 'ai.denoise':
      return runDenoiseFilter(options);
    case 'ai.colorize':
      return runColorizeFilter(options);
    case 'ai.inpaint':
      return runInpaintFilter(options);
    case 'neural.skin-smoothing':
      return runSkinSmoothingFilter(options);
    case 'neural.jpeg-removal':
      return runJpegRemovalFilter(options);
    case 'neural.style-transfer':
      return runStyleTransferFilter(options);
    case 'neural.colorize':
      return runColorizeFilter(options);
    case 'neural.super-zoom':
      return runSuperResolutionFilter(options);
    case 'neural.depth-blur':
      return runDepthBlurFilter(options);
    case 'neural.landscape-mixer':
      return runLandscapeMixerFilter(options);
    case 'neural.smart-portrait':
      return runSmartPortraitFilter(options);
    case 'neural.makeup-transfer':
      return runMakeupTransferFilter(options);
    case 'neural.harmonization':
      return runHarmonizationFilter(options);
    default:
      throw new Error(`Unknown AI filter type: ${filterType}`);
  }
}

async function runSkinSmoothingFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown segmentation model for skin smoothing: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running segmentation', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing skin smoothing', 0.7);
  const smoothness = (options.parameters.smoothness as number) || 50;

  const outputShape = config.outputShape;
  const maskBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  const canvas = new OffscreenCanvas(options.inputBitmap.width, options.inputBitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(options.inputBitmap as any, 0, 0);
  ctx.filter = `blur(${smoothness * 0.1}px)`;
  ctx.globalCompositeOperation = 'source-in';
  ctx.drawImage(maskBitmap as any, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';
  ctx.drawImage(options.inputBitmap as any, 0, 0);

  const outputBitmap = canvas.transferToImageBitmap();

  options.onProgress?.('Complete', 1.0);

  return {
    outputBitmap,
    maskBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

async function runJpegRemovalFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const config = getAIModelConfig(options.modelId);
  if (!config) throw new Error(`Unknown denoise model for JPEG removal: ${options.modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running JPEG artifact removal', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(options.modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape;
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  const strength = (options.parameters.strength as number) || 75;
  if (strength < 100) {
    const blendCanvas = new OffscreenCanvas(options.inputBitmap.width, options.inputBitmap.height);
    const bctx = blendCanvas.getContext('2d')!;
    bctx.drawImage(options.inputBitmap as any, 0, 0);
    bctx.globalAlpha = 1 - strength / 100;
    bctx.drawImage(outputBitmap as any, 0, 0);
    const blended = blendCanvas.transferToImageBitmap();
    options.onProgress?.('Complete', 1.0);
    return {
      outputBitmap: blended,
      stats: { inferenceTimeMs, modelId: options.modelId },
    };
  }

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId: options.modelId },
  };
}

async function runStyleTransferFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  let config = getAIModelConfig(modelId);
  if (!config) {
    config = getAIModelConfig('ddcolor');
    if (!config) throw new Error('No fallback model for style transfer');
  }

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config!);

  options.onProgress?.('Running style transfer', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape || [1, 3, shape[2], shape[3]];
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}

async function runDepthBlurFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  const config = getAIModelConfig(modelId);
  if (!config) throw new Error(`Unknown depth model: ${modelId}`);

  options.onProgress?.('Estimating depth', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running depth estimation', 0.3);
  const startTime = performance.now();
  const depthTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Applying depth-aware blur', 0.7);
  const blurRadius = (options.parameters.blurRadius as number) || 30;
  const outputShape = config.outputShape;
  const depthBitmap = await tensorToBitmap(
    depthTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  const canvas = new OffscreenCanvas(options.inputBitmap.width, options.inputBitmap.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(options.inputBitmap as any, 0, 0);
  ctx.filter = `blur(${blurRadius}px)`;
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(depthBitmap as any, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';

  const outputBitmap = canvas.transferToImageBitmap();

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    maskBitmap: depthBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}

async function runLandscapeMixerFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  const config = getAIModelConfig(modelId);
  if (!config) throw new Error(`Unknown landscape mixer model: ${modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running landscape mixing', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape || [1, 3, shape[2], shape[3]];
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}

async function runSmartPortraitFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  const config = getAIModelConfig(modelId);
  if (!config) throw new Error(`Unknown smart portrait model: ${modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running portrait editing', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape || [1, 3, shape[2], shape[3]];
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}

async function runMakeupTransferFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  const config = getAIModelConfig(modelId);
  if (!config) throw new Error(`Unknown makeup transfer model: ${modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running makeup transfer', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape || [1, 3, shape[2], shape[3]];
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}

async function runHarmonizationFilter(options: AIFilterOptions): Promise<AIFilterResult> {
  const modelId = options.modelId;
  const config = getAIModelConfig(modelId);
  if (!config) throw new Error(`Unknown harmonization model: ${modelId}`);

  options.onProgress?.('Preparing input', 0.1);
  const { data: inputTensor, shape } = await bitmapToTensor(options.inputBitmap, config);

  options.onProgress?.('Running color harmonization', 0.3);
  const startTime = performance.now();
  const outputTensor = await runAIInference(modelId, inputTensor, shape);
  const inferenceTimeMs = performance.now() - startTime;

  options.onProgress?.('Post-processing', 0.8);
  const outputShape = config.outputShape || [1, 3, shape[2], shape[3]];
  const outputBitmap = await tensorToBitmap(
    outputTensor,
    outputShape,
    options.inputBitmap.width,
    options.inputBitmap.height,
    config
  );

  options.onProgress?.('Complete', 1.0);
  return {
    outputBitmap,
    stats: { inferenceTimeMs, modelId },
  };
}
