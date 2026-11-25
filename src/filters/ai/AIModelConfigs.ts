export interface AIModelConfig {
  id: string;
  name: string;
  url: string;
  inputShape: number[];
  outputShape: number[];
  mean?: number[];
  std?: number[];
  preprocessing?: 'standard' | 'imagenet' | 'none';
}

export interface AIModelSession {
  modelId: string;
  session: any;
  inputName: string;
  outputNames: string[];
}

const MODEL_CONFIGS: Record<string, AIModelConfig> = {
  'mobile-sam': {
    id: 'mobile-sam',
    name: 'MobileSAM',
    url: 'https://huggingface.co/datasets/opencv/mobile-sam/resolve/main/mobile_sam.onnx',
    inputShape: [1, 3, 1024, 1024],
    outputShape: [1, 256, 64, 64],
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    preprocessing: 'imagenet',
  },
  'sam2-tiny': {
    id: 'sam2-tiny',
    name: 'SAM2 Tiny',
    url: 'https://huggingface.co/datasets/opencv/sam2/resolve/main/sam2_tiny.onnx',
    inputShape: [1, 3, 1024, 1024],
    outputShape: [1, 256, 64, 64],
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    preprocessing: 'imagenet',
  },
  'efficient-sam-ti': {
    id: 'efficient-sam-ti',
    name: 'EfficientSAM-Ti',
    url: 'https://huggingface.co/datasets/opencv/efficient-sam/resolve/main/efficient_sam_ti.onnx',
    inputShape: [1, 3, 1024, 1024],
    outputShape: [1, 256, 64, 64],
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    preprocessing: 'imagenet',
  },
  'real-esrgan': {
    id: 'real-esrgan',
    name: 'Real-ESRGAN 4x',
    url: 'https://huggingface.co/datasets/opencv/realesrgan/resolve/main/realesrgan_x4.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 1024, 1024],
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    preprocessing: 'standard',
  },
  'real-esrgan-anime': {
    id: 'real-esrgan-anime',
    name: 'Real-ESRGAN Anime 4x',
    url: 'https://huggingface.co/datasets/opencv/realesrgan/resolve/main/realesrgan_anime_x4.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 1024, 1024],
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    preprocessing: 'standard',
  },
  'swinir-2x': {
    id: 'swinir-2x',
    name: 'SwinIR 2x',
    url: 'https://huggingface.co/datasets/opencv/swinir/resolve/main/swinir_2x.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 512, 512],
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    preprocessing: 'standard',
  },
  'swinir-4x': {
    id: 'swinir-4x',
    name: 'SwinIR 4x',
    url: 'https://huggingface.co/datasets/opencv/swinir/resolve/main/swinir_4x.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 1024, 1024],
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    preprocessing: 'standard',
  },
  ffdnet: {
    id: 'ffdnet',
    name: 'FFDNet',
    url: 'https://huggingface.co/datasets/opencv/ffdnet/resolve/main/ffdnet.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 256, 256],
    mean: [0.0, 0.0, 0.0],
    std: [1.0, 1.0, 1.0],
    preprocessing: 'none',
  },
  dncnn: {
    id: 'dncnn',
    name: 'DnCNN',
    url: 'https://huggingface.co/datasets/opencv/dncnn/resolve/main/dncnn.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 256, 256],
    mean: [0.0, 0.0, 0.0],
    std: [1.0, 1.0, 1.0],
    preprocessing: 'none',
  },
  ridnet: {
    id: 'ridnet',
    name: 'RIDNet',
    url: 'https://huggingface.co/datasets/opencv/ridnet/resolve/main/ridnet.onnx',
    inputShape: [1, 3, 256, 256],
    outputShape: [1, 3, 256, 256],
    mean: [0.0, 0.0, 0.0],
    std: [1.0, 1.0, 1.0],
    preprocessing: 'none',
  },
  ddcolor: {
    id: 'ddcolor',
    name: 'DDColor',
    url: 'https://huggingface.co/datasets/opencv/ddcolor/resolve/main/ddcolor.onnx',
    inputShape: [1, 1, 256, 256],
    outputShape: [1, 2, 256, 256],
    mean: [0.5],
    std: [0.5],
    preprocessing: 'standard',
  },
  'inst-colorization': {
    id: 'inst-colorization',
    name: 'InstColorization',
    url: 'https://huggingface.co/datasets/opencv/inst-colorization/resolve/main/inst_colorization.onnx',
    inputShape: [1, 1, 256, 256],
    outputShape: [1, 2, 256, 256],
    mean: [0.5],
    std: [0.5],
    preprocessing: 'standard',
  },
  lama: {
    id: 'lama',
    name: 'LaMA Inpainting',
    url: 'https://huggingface.co/datasets/opencv/lama/resolve/main/lama.onnx',
    inputShape: [1, 4, 256, 256],
    outputShape: [1, 3, 256, 256],
    mean: [0.5, 0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5, 0.5],
    preprocessing: 'standard',
  },
};

export function getAIModelConfig(modelId: string): AIModelConfig | undefined {
  return MODEL_CONFIGS[modelId];
}

export function getAllAIModelConfigs(): AIModelConfig[] {
  return Object.values(MODEL_CONFIGS);
}

export function getAIModelsByCategory(category: string): AIModelConfig[] {
  const categoryMap: Record<string, string[]> = {
    segmentation: ['mobile-sam', 'sam2-tiny', 'efficient-sam-ti'],
    'super-resolution': ['real-esrgan', 'real-esrgan-anime', 'swinir-2x', 'swinir-4x'],
    denoise: ['ffdnet', 'dncnn', 'ridnet'],
    colorize: ['ddcolor', 'inst-colorization'],
    inpaint: ['lama'],
  };
  const modelIds = categoryMap[category] || [];
  return modelIds.map((id) => MODEL_CONFIGS[id]).filter(Boolean);
}
