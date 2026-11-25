import type { FilterGraph } from '../types';
import { filterTemplates } from '../graph/FilterTemplates';
import { FilterGraphImpl } from '../graph/FilterGraph';
import type { SmartFilter } from './LayerFilters';

export interface FilterGraphMetadata {
  version: number;
  createdAt: number;
  modifiedAt: number;
  width: number;
  height: number;
  layerId: string;
  layerName: string;
  appVersion: string;
  filterCount: number;
}

export interface PSFFile {
  metadata: FilterGraphMetadata;
  graph: FilterGraph;
  filters: SmartFilter[];
}

const PSF_MAGIC = 'PH-FILTER-1';
const PSF_VERSION = 1;

/**
 * Serialize a filter graph to PSF (Photoshop Smart Filter) format
 */
export function serializeToPSF(
  graph: FilterGraph,
  filters: SmartFilter[],
  metadata: Partial<FilterGraphMetadata>
): string {
  const fullMetadata: FilterGraphMetadata = {
    version: PSF_VERSION,
    createdAt: Date.now(),
    modifiedAt: Date.now(),
    width: metadata.width || 0,
    height: metadata.height || 0,
    layerId: metadata.layerId || '',
    layerName: metadata.layerName || 'Unknown Layer',
    appVersion: '1.0.0',
    filterCount: filters.length,
    ...metadata,
  };

  const psf: PSFFile = {
    metadata: fullMetadata,
    graph,
    filters,
  };

  // Create binary header + JSON payload
  const jsonPayload = JSON.stringify(psf);
  const header = `${PSF_MAGIC}\n${PSF_VERSION}\n${jsonPayload.length}\n`;

  return header + jsonPayload;
}

/**
 * Deserialize a PSF file back to filter graph and filters
 */
export function deserializeFromPSF(data: string): PSFFile | null {
  try {
    // Parse header
    const lines = data.split('\n');
    if (lines[0] !== PSF_MAGIC) {
      console.error('Invalid PSF file: magic number mismatch');
      return null;
    }

    const version = parseInt(lines[1], 10);
    if (version !== PSF_VERSION) {
      console.error(`Unsupported PSF version: ${version}`);
      return null;
    }

    const payloadLength = parseInt(lines[2], 10);
    const jsonPayload = lines.slice(3).join('\n');

    if (jsonPayload.length !== payloadLength) {
      console.warn('PSF payload length mismatch');
    }

    const psf = JSON.parse(jsonPayload) as PSFFile;
    return psf;
  } catch (error) {
    console.error('Failed to deserialize PSF:', error);
    return null;
  }
}

/**
 * Export filter graph as .psf file download
 */
export function exportFilterGraph(
  graph: FilterGraph,
  filters: SmartFilter[],
  metadata: Partial<FilterGraphMetadata>,
  filename?: string
): void {
  const psfData = serializeToPSF(graph, filters, metadata);
  const blob = new Blob([psfData], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename || `filter-${Date.now()}.psf`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Import filter graph from .psf file
 */
export function importFilterGraph(file: File): Promise<PSFFile | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const data = e.target?.result as string;
      const psf = deserializeFromPSF(data);
      resolve(psf);
    };
    reader.onerror = () => resolve(null);
    reader.readAsText(file);
  });
}

/**
 * Save filter graph to localStorage for persistence
 */
const STORAGE_KEY_PREFIX = 'ph-filter-graph-';

export function saveFilterGraphToStorage(layerId: string, graph: FilterGraph, filters: SmartFilter[]): void {
  const key = `${STORAGE_KEY_PREFIX}${layerId}`;
  const psfData = serializeToPSF(graph, filters, {
    layerId,
    width: 0,
    height: 0,
  });
  try {
    localStorage.setItem(key, psfData);
  } catch (error) {
    console.error('Failed to save filter graph to storage:', error);
  }
}

/**
 * Load filter graph from localStorage
 */
export function loadFilterGraphFromStorage(layerId: string): PSFFile | null {
  const key = `${STORAGE_KEY_PREFIX}${layerId}`;
  const data = localStorage.getItem(key);
  if (!data) return null;
  return deserializeFromPSF(data);
}

/**
 * Clear saved filter graph from storage
 */
export function clearFilterGraphFromStorage(layerId: string): void {
  const key = `${STORAGE_KEY_PREFIX}${layerId}`;
  localStorage.removeItem(key);
}

/**
 * List all saved filter graphs in storage
 */
export function listSavedFilterGraphs(): string[] {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(STORAGE_KEY_PREFIX)) {
      keys.push(key.replace(STORAGE_KEY_PREFIX, ''));
    }
  }
  return keys;
}

/**
 * Create a FilterGraphImpl from a PSF file
 */
export function createGraphFromPSF(psf: PSFFile): FilterGraphImpl {
  const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(psf.graph), filterTemplates);
  return graphImpl;
}

/**
 * Apply a PSF file to a layer
 */
export function applyPSFToLayer(
  psf: PSFFile,
  _layerId: string
): { graphImpl: FilterGraphImpl; filters: SmartFilter[] } {
  const graphImpl = createGraphFromPSF(psf);

  // Restore smart filters
  const filters = psf.filters.map((f) => ({
    ...f,
    graphNodeId: '', // Will be reconnected by graph
  }));

  return { graphImpl, filters };
}
