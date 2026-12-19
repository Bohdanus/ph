import { createMedianProofEndpoint, type ProofMessage, type ProofReply } from './core.ts';

// Browser entry for the isolated proof. No editor or production worker registration.
const scope = self as unknown as {
  postMessage: (reply: ProofReply, transfer: ArrayBuffer[]) => void;
  onmessage: ((event: MessageEvent<ProofMessage>) => void) | null;
};
const endpoint = createMedianProofEndpoint((reply, transfer) => scope.postMessage(reply, transfer));
scope.onmessage = (event) => { void endpoint(event.data); };
