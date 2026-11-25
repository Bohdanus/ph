export type FilterWorkerMessageType =
  | 'init'
  | 'capabilities'
  | 'open-source'
  | 'preview'
  | 'final'
  | 'cancel'
  | 'release-source'
  | 'progress'
  | 'result'
  | 'error'
  | 'context-lost'
  | 'shutdown';

export interface FilterWorkerMessageBase {
  type: FilterWorkerMessageType;
  sessionId: string;
  requestId: string;
  generation: number;
}

export interface InitMessage extends FilterWorkerMessageBase {
  type: 'init';
  payload: {
    width: number;
    height: number;
    proxyLevel?: number;
    useFloatTextures?: boolean;
  };
}

export interface CapabilitiesMessage extends FilterWorkerMessageBase {
  type: 'capabilities';
  payload: {
    webgl2: boolean;
    floatTextures: boolean;
    halfFloatTextures: boolean;
    maxTextureSize: number;
    maxRenderbufferSize: number;
  };
}

export interface OpenSourceMessage extends FilterWorkerMessageBase {
  type: 'open-source';
  payload: {
    sourceId: string;
    imageBitmap: ImageBitmap;
  };
}

export interface PreviewMessage extends FilterWorkerMessageBase {
  type: 'preview';
  payload: {
    graph: FilterGraphData;
    quality: 'interactive' | 'settled' | 'final';
    roi?: { x: number; y: number; width: number; height: number };
    previewExtent?: { width: number; height: number };
    seed?: number;
  };
}

export interface FinalMessage extends FilterWorkerMessageBase {
  type: 'final';
  payload: {
    graph: FilterGraphData;
    quality: 'final';
    seed?: number;
  };
}

export interface CancelMessage extends FilterWorkerMessageBase {
  type: 'cancel';
}

export interface ReleaseSourceMessage extends FilterWorkerMessageBase {
  type: 'release-source';
  payload: {
    sourceId: string;
  };
}

export interface ProgressMessage extends FilterWorkerMessageBase {
  type: 'progress';
  payload: {
    stage: string;
    fraction: number;
  };
}

export interface ResultMessage extends FilterWorkerMessageBase {
  type: 'result';
  payload: {
    imageBitmap: ImageBitmap;
    stats: RenderStats;
    proxyLevel: number;
  };
}

export interface ErrorMessage extends FilterWorkerMessageBase {
  type: 'error';
  payload: {
    code: string;
    message: string;
    recoverable: boolean;
  };
}

export interface ContextLostMessage extends FilterWorkerMessageBase {
  type: 'context-lost';
}

export interface ShutdownMessage extends FilterWorkerMessageBase {
  type: 'shutdown';
}

export type FilterWorkerIncomingMessage =
  | InitMessage
  | CapabilitiesMessage
  | OpenSourceMessage
  | PreviewMessage
  | FinalMessage
  | CancelMessage
  | ReleaseSourceMessage
  | ShutdownMessage;

export type FilterWorkerOutgoingMessage =
  ProgressMessage | ResultMessage | ErrorMessage | ContextLostMessage | CapabilitiesMessage;

export interface FilterGraphData {
  nodes: FilterNodeData[];
  edges: EdgeData[];
  inputNodeId: string;
  outputNodeId: string;
}

export interface FilterNodeData {
  id: string;
  type: string;
  label: string;
  enabled: boolean;
  opacity: number;
  blendMode: string;
  params: Record<string, FilterParamData>;
  inputs: FilterNodeInputData[];
  outputs: FilterNodeOutputData[];
  position: { x: number; y: number };
}

export interface FilterNodeInputData {
  id: string;
  name: string;
  type: 'source' | 'mask' | 'aux';
  connectedNodeId: string | null;
  connectedOutputId: string | null;
}

export interface FilterNodeOutputData {
  id: string;
  name: string;
  type: 'bitmap' | 'mask' | 'data';
}

export interface EdgeData {
  sourceNodeId: string;
  sourceOutputId: string;
  targetNodeId: string;
  targetInputId: string;
}

export interface FilterParamData {
  value: number | boolean | string | number[];
  min?: number;
  max?: number;
  step?: number;
  label: string;
  type: 'slider' | 'checkbox' | 'color' | 'curve' | 'select' | 'gradient';
  options?: { label: string; value: string }[];
}

export interface RenderStats {
  nodesProcessed: number;
  gpuTimeMs: number;
  memoryUsedMB: number;
  proxyLevel: number;
}

export interface WorkerCapabilities {
  webgl2: boolean;
  floatTextures: boolean;
  halfFloatTextures: boolean;
  maxTextureSize: number;
  maxRenderbufferSize: number;
}
