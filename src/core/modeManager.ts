import * as vscode from "vscode";
import { LayerSelection, ModeConfig } from "../shared/protocol";

export { deriveModes, assignNodeModes } from "./modeDerivation";

/**
 * Holds the active mode + layer selection and persists them via a Memento.
 */
export class ModeManager {
  private _activeMode: string | null;
  private _activeLayer: LayerSelection;
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly memento: vscode.Memento) {
    this._activeMode = memento.get<string | null>("agentflow.activeMode", null);
    this._activeLayer = memento.get<LayerSelection>(
      "agentflow.activeLayer",
      "all",
    );
  }

  get activeMode(): string | null {
    return this._activeMode;
  }

  get activeLayer(): LayerSelection {
    return this._activeLayer;
  }

  async setActiveMode(modeId: string | null): Promise<void> {
    this._activeMode = modeId;
    await this.memento.update("agentflow.activeMode", modeId);
    this._onDidChange.fire();
  }

  async setActiveLayer(layer: LayerSelection): Promise<void> {
    this._activeLayer = layer;
    await this.memento.update("agentflow.activeLayer", layer);
    this._onDidChange.fire();
  }

  /** Reset the active mode if it no longer exists in the current topology. */
  reconcile(modes: ModeConfig[]): void {
    if (this._activeMode && !modes.some((m) => m.id === this._activeMode)) {
      this._activeMode = null;
    }
  }

  dispose(): void {
    this._onDidChange.dispose();
  }
}
