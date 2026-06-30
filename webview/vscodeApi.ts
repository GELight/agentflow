import type { FromWebviewMessage } from "../src/shared/protocol";

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

const api: VsCodeApi = acquireVsCodeApi();

export function postMessage(message: FromWebviewMessage): void {
  api.postMessage(message);
}
