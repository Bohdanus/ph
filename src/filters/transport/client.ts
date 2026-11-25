import type {
  FilterWorkerIncomingMessage,
  FilterWorkerOutgoingMessage,
  FilterGraphData,
  WorkerCapabilities,
  RenderStats,
} from './protocol';

type MessageHandler = (message: FilterWorkerOutgoingMessage) => void;

export class FilterWorkerClient {
  private worker: Worker;
  private sessionId: string;
  private generation: number = 0;
  private requestCounter: number = 0;
  private pendingRequests: Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }> = new Map();
  private messageHandlers: Set<MessageHandler> = new Set();
  private currentCapabilities: WorkerCapabilities | null = null;
  private initialized: boolean = false;

  constructor(workerUrl: string) {
    this.worker = new Worker(workerUrl, { type: 'module' });
    this.sessionId = crypto.randomUUID();
    this.worker.onmessage = this.handleMessage.bind(this);
    this.worker.onerror = this.handleError.bind(this);
  }

  private handleMessage(event: MessageEvent): void {
    const message = event.data as FilterWorkerOutgoingMessage;

    if (message.type === 'progress') {
      this.messageHandlers.forEach((handler) => handler(message));
      return;
    }

    const pending = this.pendingRequests.get(message.requestId);
    if (pending) {
      this.pendingRequests.delete(message.requestId);
      if (message.type === 'result' || message.type === 'capabilities') {
        pending.resolve(message.payload);
      } else if (message.type === 'error') {
        const error = new Error(message.payload.message);
        error.name = message.payload.code;
        pending.reject(error);
      }
    }
  }

  private handleError(event: ErrorEvent): void {
    console.error('Filter worker error:', event);
    this.pendingRequests.forEach(({ reject }) => {
      reject(new Error('Worker error: ' + event.message));
    });
    this.pendingRequests.clear();
  }

  private send(message: FilterWorkerIncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(message.requestId, { resolve, reject });
      this.worker.postMessage(message);
    });
  }

  private nextRequestId(): string {
    return `${this.sessionId}-${++this.requestCounter}`;
  }

  async initialize(options: {
    width: number;
    height: number;
    proxyLevel?: number;
    useFloatTextures?: boolean;
  }): Promise<WorkerCapabilities> {
    const message: FilterWorkerIncomingMessage = {
      type: 'init',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: ++this.generation,
      payload: options,
    };

    const capabilities = await this.send(message);
    this.currentCapabilities = capabilities;
    this.initialized = true;
    return capabilities;
  }

  async openSource(sourceId: string, imageBitmap: ImageBitmap): Promise<void> {
    const message: FilterWorkerIncomingMessage = {
      type: 'open-source',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: this.generation,
      payload: { sourceId, imageBitmap },
    };

    await this.send(message);
  }

  async preview(
    graph: FilterGraphData,
    options: {
      quality: 'interactive' | 'settled' | 'final';
      roi?: { x: number; y: number; width: number; height: number };
      previewExtent?: { width: number; height: number };
      seed?: number;
    }
  ): Promise<{ imageBitmap: ImageBitmap; stats: RenderStats; proxyLevel: number }> {
    const message: FilterWorkerIncomingMessage = {
      type: 'preview',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: ++this.generation,
      payload: {
        graph,
        quality: options.quality,
        roi: options.roi,
        previewExtent: options.previewExtent,
        seed: options.seed,
      },
    };

    return this.send(message);
  }

  async final(
    graph: FilterGraphData,
    options: { seed?: number } = {}
  ): Promise<{ imageBitmap: ImageBitmap; stats: RenderStats; proxyLevel: number }> {
    const message: FilterWorkerIncomingMessage = {
      type: 'final',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: ++this.generation,
      payload: {
        graph,
        quality: 'final',
        seed: options.seed,
      },
    };

    return this.send(message);
  }

  cancel(): void {
    const message: FilterWorkerIncomingMessage = {
      type: 'cancel',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: ++this.generation,
    };

    this.worker.postMessage(message);
    this.pendingRequests.forEach(({ reject }) => {
      reject(new Error('Cancelled'));
    });
    this.pendingRequests.clear();
  }

  async releaseSource(sourceId: string): Promise<void> {
    const message: FilterWorkerIncomingMessage = {
      type: 'release-source',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: this.generation,
      payload: { sourceId },
    };

    await this.send(message);
  }

  onProgress(handler: (stage: string, fraction: number) => void): () => void {
    const wrapper: MessageHandler = (message) => {
      if (message.type === 'progress') {
        handler(message.payload.stage, message.payload.fraction);
      }
    };
    this.messageHandlers.add(wrapper);
    return () => this.messageHandlers.delete(wrapper);
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  getCapabilities(): WorkerCapabilities | null {
    return this.currentCapabilities;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  terminate(): void {
    const message: FilterWorkerIncomingMessage = {
      type: 'shutdown',
      sessionId: this.sessionId,
      requestId: this.nextRequestId(),
      generation: ++this.generation,
    };
    this.worker.postMessage(message);
    this.worker.terminate();
    this.pendingRequests.forEach(({ reject }) => {
      reject(new Error('Worker terminated'));
    });
    this.pendingRequests.clear();
  }
}

export function createFilterWorkerClient(): FilterWorkerClient {
  const workerUrl = new URL('./filter-worker.ts', import.meta.url).href;
  return new FilterWorkerClient(workerUrl);
}
