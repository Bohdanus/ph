import { parentPort } from 'node:worker_threads';
import { createMedianProofEndpoint } from './core.ts';

if (!parentPort) throw new Error('Run this entry in a Node worker thread.');
const endpoint = createMedianProofEndpoint((reply, transfer) => parentPort.postMessage(reply, transfer));
parentPort.on('message', (message) => { void endpoint(message); });
