export interface AIModelSession {
  modelId: string;
  session: any;
  inputName: string;
  outputNames: string[];
}

import { getAIModelConfig } from './AIModelConfigs';

class AIModelManager {
  private sessions: Map<string, AIModelSession> = new Map();
  private loadingPromises: Map<string, Promise<AIModelSession>> = new Map();
  private ort: any = null;
  private initialized: boolean = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      // Dynamic import to avoid Vite build-time resolution

      const ortModule = (await new Function('return import("onnxruntime-web")')()) as any;
      this.ort = ortModule;
      this.ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.16.0/dist/';
      this.initialized = true;
    } catch (error) {
      console.warn('ONNX Runtime Web not available, AI filters will use fallback:', error);
      this.ort = null;
      this.initialized = true;
    }
  }

  async loadModel(modelId: string): Promise<AIModelSession> {
    if (!this.initialized) {
      await this.initialize();
    }

    if (!this.ort) {
      throw new Error('ONNX Runtime Web not available - cannot load AI models');
    }

    if (this.sessions.has(modelId)) {
      return this.sessions.get(modelId)!;
    }

    if (this.loadingPromises.has(modelId)) {
      return this.loadingPromises.get(modelId)!;
    }

    const loadPromise = this.doLoadModel(modelId);
    this.loadingPromises.set(modelId, loadPromise);

    try {
      const session = await loadPromise;
      this.sessions.set(modelId, session);
      this.loadingPromises.delete(modelId);
      return session;
    } catch (error) {
      this.loadingPromises.delete(modelId);
      throw error;
    }
  }

  private async doLoadModel(modelId: string): Promise<AIModelSession> {
    const config = getAIModelConfig(modelId);
    if (!config) {
      throw new Error(`Unknown model: ${modelId}`);
    }

    if (!this.ort) {
      throw new Error('ONNX Runtime Web not available');
    }

    const session = await this.ort.InferenceSession.create(config.url, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });

    return {
      modelId,
      session,
      inputName: session.inputNames[0],
      outputNames: session.outputNames,
    };
  }

  async runInference(modelId: string, inputTensor: Float32Array, inputShape: number[]): Promise<Float32Array> {
    if (!this.ort) {
      throw new Error('ONNX Runtime Web not available');
    }

    const aiSession = await this.loadModel(modelId);
    const { session, inputName, outputNames } = aiSession;

    const feeds: Record<string, any> = {};
    feeds[inputName] = new this.ort.Tensor('float32', inputTensor, inputShape);

    const results = await session.run(feeds);
    const outputTensor = results[outputNames[0]];
    return outputTensor.data as Float32Array;
  }

  async runInferenceMultiple(
    modelId: string,
    inputs: Record<string, { data: Float32Array; shape: number[] }>
  ): Promise<Record<string, Float32Array>> {
    if (!this.ort) {
      throw new Error('ONNX Runtime Web not available');
    }

    const aiSession = await this.loadModel(modelId);
    const { session } = aiSession;

    const feeds: Record<string, any> = {};
    for (const [name, { data, shape }] of Object.entries(inputs)) {
      feeds[name] = new this.ort.Tensor('float32', data, shape);
    }

    const results = await session.run(feeds);
    const outputs: Record<string, Float32Array> = {};
    for (const outputName of aiSession.outputNames) {
      outputs[outputName] = results[outputName].data as Float32Array;
    }
    return outputs;
  }

  isModelLoaded(modelId: string): boolean {
    return this.sessions.has(modelId);
  }

  getLoadedModels(): string[] {
    return Array.from(this.sessions.keys());
  }

  unloadModel(modelId: string): boolean {
    const session = this.sessions.get(modelId);
    if (session) {
      session.session.release();
      this.sessions.delete(modelId);
      return true;
    }
    return false;
  }

  unloadAll(): void {
    for (const session of this.sessions.values()) {
      session.session.release();
    }
    this.sessions.clear();
  }
}

export const aiModelManager = new AIModelManager();

export async function initializeAIModels(): Promise<void> {
  await aiModelManager.initialize();
}

export async function loadAIModel(modelId: string): Promise<AIModelSession> {
  return aiModelManager.loadModel(modelId);
}

export async function runAIInference(
  modelId: string,
  inputTensor: Float32Array,
  inputShape: number[]
): Promise<Float32Array> {
  return aiModelManager.runInference(modelId, inputTensor, inputShape);
}

export function isAIModelLoaded(modelId: string): boolean {
  return aiModelManager.isModelLoaded(modelId);
}

export function getLoadedAIModels(): string[] {
  return aiModelManager.getLoadedModels();
}

export function unloadAIModel(modelId: string): boolean {
  return aiModelManager.unloadModel(modelId);
}

export function unloadAllAIModels(): void {
  aiModelManager.unloadAll();
}
